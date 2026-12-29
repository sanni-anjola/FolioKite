"""One offline PDF job. The host owns the source path and the staged destination."""
import asyncio
import hashlib
import json
import logging
import os
import shutil
import sys
import unicodedata
from datetime import datetime, timezone

from asn1crypto import x509
from cryptography import x509 as crypto
from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign import fields, signers, validation
from pyhanko.sign.validation.settings import KeyUsageConstraints
from pyhanko_certvalidator import ValidationContext

from providers import identities

logging.disable(logging.CRITICAL)
MAX_SIGNATURES = 64
CHUNK = 1024 * 1024
USAGE = {"digital_signature", "non_repudiation"}


class Refused(Exception):
    """Only these fixed identifiers may leave the process on failure."""


def clean(text):
    return "".join(c for c in str(text) if not unicodedata.category(c).startswith("C"))[:200]


def name(cert):
    return clean(cert.subject.native.get("common_name") or cert.subject.human_friendly)


def describe(cert):
    return dict(name=name(cert), issuer=clean(cert.issuer.human_friendly),
                fingerprint=cert.sha256.hex(), expires=cert.not_valid_after.date().isoformat())


def eligible(cert):
    now = datetime.now(timezone.utc)
    usage = cert.key_usage_value
    extended = cert.extended_key_usage_value
    # Do not offer TLS-only, application signing or CA identities for PDF approval.
    if extended is not None and not any(
        item.dotted in ("1.3.6.1.5.5.7.3.36", "1.3.6.1.4.1.311.10.3.12", "2.5.29.37.0")
        for item in extended
    ):
        return False
    key = cert.public_key
    return (not cert.ca and cert.not_valid_before <= now <= cert.not_valid_after
            and (usage is None or bool(usage.native & USAGE))
            and ((key.algorithm == "rsa" and 2048 <= key.bit_size <= 8192)
                 or (key.algorithm == "ec" and key.bit_size in (256, 384, 521))))


def anchor(path):
    # A specific, independently selected CA for this check only.
    try:
        with open(path, "rb") as f:
            data = f.read(65537)
        if len(data) > 65536 or b"PRIVATE KEY" in data:
            raise ValueError()
        if b"-----BEGIN CERTIFICATE-----" in data:
            cert, = crypto.load_pem_x509_certificates(data)
        else:
            cert = crypto.load_der_x509_certificate(data)
        cert.verify_directly_issued_by(cert)
        from cryptography.hazmat.primitives.serialization import Encoding
        root = x509.Certificate.load(cert.public_bytes(Encoding.DER))
        if not root.ca or not root.not_valid_before <= datetime.now(timezone.utc) <= root.not_valid_after:
            raise ValueError()
        return root
    except Exception:
        raise Refused("root") from None


def date(value):
    return value.astimezone(timezone.utc).isoformat() if value else None


async def inspect_one(reader, field, ref, roots, size):
    result = dict(field=clean(field), integrity="unknown", coverage="unknown", trust="unknown",
                  timestamp="unknown", changes="unknown", policy="unknown")
    try:
        sig = validation.EmbeddedPdfSignature(reader, ref, field)
        sub = str(sig.sig_object.get("/SubFilter"))
        stamp = sub == "/ETSI.RFC3161"
        result.update(format=clean(sub), revision=sig.signed_revision+1, isTimestamp=stamp)
        if sub not in ("/ETSI.CAdES.detached", "/adbe.pkcs7.detached", "/ETSI.RFC3161"):
            return result
        # Reject malformed ranges before handing the stream to the digest reader.
        region = sig.byte_range
        if (len(region) != 4 or not all(isinstance(n, int) for n in region)
                or region[0] != 0 or not (0 < region[1] < region[2] <= size)
                or not (0 <= region[3] <= size-region[2])):
            result["integrity"] = "invalid"
            return result
        result.update(describe(sig.signer_cert))
        def context():
            return ValidationContext(trust_roots=roots, allow_fetching=False, revocation_mode="soft-fail")
        if stamp:
            status = await validation.async_validate_pdf_timestamp(sig, context())
        else:
            status = await validation.async_validate_pdf_signature(
                sig, signer_validation_context=context(), ts_validation_context=context(),
                key_usage_settings=KeyUsageConstraints(key_usage=USAGE))
        covered = status.coverage.name if status.coverage else "UNCLEAR"
        result["coverage"] = {"ENTIRE_FILE": "file", "ENTIRE_REVISION": "revision"}.get(covered, "partial")
        if not status.intact or not status.valid:
            result["integrity"] = "invalid"
        elif result["coverage"] != "partial":
            result["integrity"] = "intact"
        result["digest"] = clean(status.md_algorithm.upper())
        level = status.modification_level
        if result["coverage"] == "file":
            result["changes"] = "none"
        elif region[2] + region[3] < size:
            result["changes"] = "later"
        if level is not None:
            result["modification"] = level.name
        if status.docmdp_ok is False or not getattr(status, "seed_value_ok", True):
            result["policy"] = "violation"
        elif status.docmdp_ok is True:
            result["policy"] = "ok"
        if status.revoked:
            result["trust"] = "revoked"
        elif roots and result["integrity"] == "intact":
            result["trust"] = "chained" if status.trusted else "unconfirmed"
        ts = status if stamp else status.timestamp_validity
        if ts is None:
            result["timestamp"] = "absent"
        else:
            result["timestamp"] = ("invalid" if not ts.valid or not ts.intact else
                                   "chained" if roots and ts.trusted else "unknown")
            result["timestampTime"] = date(ts.timestamp)
        if not stamp:
            result["claimedTime"] = date(status.signer_reported_dt)
    except Exception:
        # Keep a malformed or unsupported signature visible, never silently skip it.
        result.update(integrity="unknown", trust="unknown")
    return result


async def verify(stream, root=None):
    stream.seek(0, os.SEEK_END)
    size = stream.tell()
    stream.seek(0)
    reader = PdfFileReader(stream, strict=True)
    if reader.encrypted:
        raise Refused("restricted")
    results = []
    for field, _, ref in fields.enumerate_sig_fields(reader, filled_status=True):
        if len(results) >= MAX_SIGNATURES:
            raise Refused("limit")
        results.append(await inspect_one(reader, field, ref, [root] if root else [], size))
    results.sort(key=lambda r: r.get("revision", 0))
    return dict(signatures=results, root=describe(root) if root else None,
                restricted=bool(results or "/Perms" in reader.root or "/AcroForm" in reader.root))


def unsigned(stream):
    stream.seek(0)
    reader = PdfFileReader(stream, strict=True)
    if reader.encrypted or "/Perms" in reader.root or "/AcroForm" in reader.root:
        raise Refused("restricted")
    return reader


def digest(stream):
    stream.seek(0)
    return hashlib.file_digest(stream, "sha256").hexdigest()


def make_copy(source, output, signer, expected):
    # Bind approval to the exact input shown to the user. Work only on a
    # disposable staged file and append the PDF revision in place.
    source.seek(0)
    shutil.copyfileobj(source, output, CHUNK)
    output.flush()
    if digest(output) != expected:
        raise Refused("changed")
    reader = unsigned(output)
    writer = IncrementalPdfFileWriter(output, prev=reader)
    meta = signers.PdfSignatureMetadata(
        field_name="FolioKiteApproval", md_algorithm="sha256",
        subfilter=fields.SigSeedSubFilter.PADES)
    field = fields.SigFieldSpec(sig_field_name=meta.field_name, box=None)
    try:
        signers.PdfSigner(meta, signer, new_field_spec=field).sign_pdf(
            writer, in_place=True, chunk_size=CHUNK)
    except Exception:
        raise Refused("key") from None
    output.flush()
    check = asyncio.run(verify(output))["signatures"]
    if (len(check) != 1 or check[0]["integrity"] != "intact"
            or check[0]["coverage"] != "file" or check[0]["policy"] != "ok"
            or check[0].get("fingerprint") != signer.signing_cert.sha256.hex()):
        raise Refused("validation")
    return check[0]


def run(args, request):
    if args == ["check"]:
        return {"ready": True}
    command, path, *extra = args
    with open(path, "rb") as src:
        if command == "verify":
            return asyncio.run(verify(src, anchor(extra[0]) if extra else None))
        unsigned(src)
        if command == "list":
            options = {}
            for cert, _ in identities():
                if eligible(cert):
                    options[cert.sha256.hex()] = describe(cert)
                if len(options) >= 64:
                    break
            return dict(identities=list(options.values()), digest=digest(src) if options else "")
        if command == "sign":
            for cert, create in identities():
                if cert.sha256.hex() == request["fingerprint"] and eligible(cert):
                    with open(extra[0], "r+b") as out:
                        return make_copy(src, out, create(), request["digest"])
            raise Refused("identity")
    raise Refused("unsupported")


if __name__ == "__main__":
    try:
        request = json.loads(sys.stdin.buffer.read(2048) or b"{}")
        response = run(sys.argv[1:], request)
    except Refused as exc:
        response = {"error": str(exc)}
    except Exception:
        response = {"error": "unsupported"}
    print(json.dumps(response, ensure_ascii=True, allow_nan=False))
