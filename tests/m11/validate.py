"""Generate disposable test identities in memory. Never consult a real credential store.

The one exception adds test certificates to the Windows store. It only runs on a
build machine, which is thrown away afterwards.
"""
import base64
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from asn1crypto import x509 as asn1
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization as ser
from cryptography.hazmat.primitives.asymmetric import ec, rsa, padding
from pyhanko.sign import signers
from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/signatures'))
import worker
from providers import (
    PlatformSigner, above, apple_certificates, issuers, windows_certificates, windows_store)


def certificate(key, ca=None, issuer=None, expired=False, tsa=False):
    now = datetime.now(timezone.utc)
    subject = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME,
                         "FolioKite TEST signer" if ca else "FolioKite TEST root")])
    cert = (x509.CertificateBuilder().subject_name(subject).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).issuer_name(ca.subject if ca else subject)
            .not_valid_before(now - timedelta(days=5))
            .not_valid_after(now + timedelta(days=-1 if expired else 2))
            .add_extension(x509.BasicConstraints(ca=not ca, path_length=None), True)
            .add_extension(x509.KeyUsage(True, bool(ca), False, False, False, not ca, not ca,
                                        False, False), True))
    if tsa:
        cert=cert.add_extension(x509.ExtendedKeyUsage([x509.ExtendedKeyUsageOID.TIME_STAMPING]),True)
    return cert.sign(issuer or key, hashes.SHA256())


def der(cert):
    return cert.public_bytes(ser.Encoding.DER)


def identity(rsa_key=False):
    issuer = ec.generate_private_key(ec.SECP256R1())
    ca = certificate(issuer)
    key = rsa.generate_private_key(65537, 2048) if rsa_key else ec.generate_private_key(ec.SECP256R1())
    leaf = asn1.Certificate.load(der(certificate(key, ca, issuer)))
    def sign(data):
        if rsa_key:
            return key.sign(data, padding.PKCS1v15(), hashes.SHA256())
        return key.sign(data, ec.ECDSA(hashes.SHA256()))
    return ca, PlatformSigner(leaf, sign)


class Signatures(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.src = ROOT/"apps/desktop/public/alpine.pdf"
        self.dest = self.dir/"signed.pdf"
        self.anchor = self.dir/"root.cer"
        self.ca, self.signer = identity()
        self.anchor.write_bytes(der(self.ca))

    def make(self):
        cert = self.signer.signing_cert
        with patch.object(worker, "identities", return_value=[(cert, lambda: self.signer)]):
            info = worker.run(["list", self.src], {})
            self.assertEqual(len(info["identities"]), 1)
            self.dest.touch()
            return worker.run(["sign", self.src, self.dest], dict(
                digest=info["digest"], fingerprint=cert.sha256.hex()))

    def check(self, *roots):
        return worker.run(["verify", self.dest, *roots], {})["signatures"]

    def independent(self, *also):
        """Another PDF reader has to agree. The Windows build machine has none."""
        if sys.platform == "win32" and not shutil.which("pdfsig"):
            return
        # Keep NSS in the disposable test directory, away from personal stores.
        args = ["pdfsig", "-nocert", "-no-ocsp"]
        if shutil.which("certutil") and sys.platform != "win32":
            db = self.dir/"nss"
            if not db.exists():
                db.mkdir()
                subprocess.run(["certutil","-N","--empty-password","-d",f"sql:{db}"], check=True)
            args += ["-nssdir", f"sql:{db}"]
        report = subprocess.check_output([*args,self.dest])
        for text in (b"Signature is Valid", *also):
            self.assertIn(text, report)

    def test_round_trip(self):
        for use_rsa in [False, True]:
            self.ca, self.signer = identity(use_rsa)
            self.anchor.write_bytes(der(self.ca))
            result = self.make()
            self.assertEqual(result["trust"], "unknown")
            self.assertEqual(result["timestamp"], "absent")
            self.assertEqual(result["coverage"], "file")
            self.assertTrue(self.dest.read_bytes().startswith(self.src.read_bytes()))
            self.assertEqual(self.check(self.anchor)[0]["trust"], "chained")
            self.anchor.write_bytes(der(identity()[0]))
            self.assertEqual(self.check(self.anchor)[0]["trust"], "unconfirmed")
            self.independent(b"Total document signed")
            engine = ROOT/"apps/desktop/src-tauri/engine/signatures"/(
                "signatures.exe" if sys.platform == "win32" else "signatures")
            if engine.is_file():
                staged = json.loads(subprocess.check_output([engine, "verify", self.dest], stdin=subprocess.DEVNULL))
                self.assertEqual(staged["signatures"][0]["integrity"], "intact")
            self.dest.unlink()

    @unittest.skipUnless(sys.platform=="darwin","Apple Security framework")
    def test_apple_signing_api(self):
        # Import disposable in-memory keys only. Never query a personal keychain.
        from providers import api, apple_sign, Ptr, Size, c
        cf = c.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        sec = c.CDLL("/System/Library/Frameworks/Security.framework/Security")
        for is_rsa in (True, False):
            key = rsa.generate_private_key(65537,2048) if is_rsa else ec.generate_private_key(ec.SECP256R1())
            ca_key = ec.generate_private_key(ec.SECP256R1())
            self.ca = certificate(ca_key)
            leaf = asn1.Certificate.load(der(certificate(key,self.ca,ca_key)))
            if is_rsa:
                data=key.private_bytes(ser.Encoding.DER,ser.PrivateFormat.TraditionalOpenSSL,ser.NoEncryption())
            else:
                data=key.public_key().public_bytes(ser.Encoding.X962,ser.PublicFormat.UncompressedPoint)
                data+=key.private_numbers().private_value.to_bytes(32,"big")
            blob=api(cf,"CFDataCreate",Ptr,Ptr,Ptr,Size)(None,data,len(data))
            options=api(cf,"CFDictionaryCreateMutable",Ptr,Ptr,Size,Ptr,Ptr)(None,0,None,None)
            def put(k,v):
                api(cf,"CFDictionarySetValue",None,Ptr,Ptr,Ptr)(options,Ptr.in_dll(sec,k),Ptr.in_dll(sec,v))
            put("kSecAttrKeyClass","kSecAttrKeyClassPrivate")
            put("kSecAttrKeyType","kSecAttrKeyTypeRSA" if is_rsa else "kSecAttrKeyTypeECSECPrimeRandom")
            handle=api(sec,"SecKeyCreateWithData",Ptr,Ptr,Ptr,Ptr)(blob,options,None)
            self.assertTrue(handle)
            self.signer=PlatformSigner(leaf,lambda raw:apple_sign(handle,leaf,raw))
            self.make()
            self.independent()
            self.dest.unlink()

    def test_intermediate_travels_with_the_signature(self):
        now = datetime.now(timezone.utc)

        def middle(name, key, ca, issuer, days=2):
            subject = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, name)])
            return (x509.CertificateBuilder().subject_name(subject).issuer_name(ca.subject)
                    .public_key(key.public_key()).serial_number(x509.random_serial_number())
                    .not_valid_before(now-timedelta(days=5)).not_valid_after(now+timedelta(days=days))
                    .add_extension(x509.BasicConstraints(ca=True, path_length=None), True)
                    .add_extension(x509.KeyUsage(True, False, False, False, False, True, True,
                                                 False, False), True)
                    .sign(issuer, hashes.SHA256()))
        root_key, upper_key, lower_key, key, stranger = (
            ec.generate_private_key(ec.SECP256R1()) for _ in range(5))
        root = certificate(root_key)
        upper = middle("TEST upper", upper_key, root, root_key)
        lower = middle("TEST lower", lower_key, upper, upper_key)
        leaf = asn1.Certificate.load(der(certificate(key, lower, lower_key)))
        # The right name with another key, the root, one that has expired, one
        # that has nothing to do with it and something that is no certificate.
        others = [middle("TEST lower", stranger, upper, upper_key), root,
                  middle("TEST lower", lower_key, upper, upper_key, days=-1),
                  middle("TEST unrelated", stranger, root, root_key)]
        store = [b"junk", *map(der, others), der(upper), der(lower)]
        chain = issuers(leaf, store)
        self.assertEqual([cert.dump() for cert in chain], [der(lower), der(upper)])
        self.anchor.write_bytes(der(root))
        for path, trust in ((chain, "chained"), ([], "unconfirmed")):
            self.signer = PlatformSigner(
                leaf, lambda data: key.sign(data, ec.ECDSA(hashes.SHA256())), path)
            self.make()
            result, = self.check(self.anchor)
            self.assertEqual((result["integrity"], result["trust"]), ("intact", trust))
            self.dest.unlink()

        def broken():
            raise OSError()
        self.assertEqual(above(leaf, broken), [])

    @unittest.skipUnless(sys.platform == "darwin", "Apple Security framework")
    def test_apple_certificates(self):
        # Apple's own public roots, not a personal keychain.
        found = apple_certificates("/System/Library/Keychains/SystemRootCertificates.keychain")
        self.assertGreater(len(found), 50)
        self.assertTrue(asn1.Certificate.load(found[0]).ca)

    @unittest.skipUnless(sys.platform == "win32", "Windows certificate store")
    def test_windows_certificates(self):
        # Reads public certificates only. A new machine can have none.
        for data in windows_certificates():
            asn1.Certificate.load(data)

    @unittest.skipUnless(sys.platform == "win32" and os.environ.get("CI"),
                         "Adds test certificates to the Windows store")
    def test_windows_store(self):
        script = """
$ErrorActionPreference = 'Stop'
$common = @{ CertStoreLocation = 'Cert:\\CurrentUser\\My'; NotAfter = (Get-Date).AddDays(2) }
$ca = @{ KeyUsage = 'CertSign', 'CRLSign'; KeyLength = 2048
         TextExtension = '2.5.29.19={critical}{text}ca=TRUE' }
$root = New-SelfSignedCertificate @common @ca -Type Custom -Subject 'CN=FolioKite TEST store root'
$middle = New-SelfSignedCertificate @common @ca -Type Custom -Subject 'CN=FolioKite TEST store middle' -Signer $root
$leaf = @{ Type = 'Custom'; KeyUsage = 'DigitalSignature'; Signer = $middle }
$rsa = New-SelfSignedCertificate @common @leaf -Subject 'CN=FolioKite TEST store rsa' -KeyLength 2048
$ec = New-SelfSignedCertificate @common @leaf -Subject 'CN=FolioKite TEST store ec' -KeyAlgorithm ECDSA_nistP256 -CurveExport CurveName
$root, $middle, $rsa, $ec | ForEach-Object { [Convert]::ToBase64String($_.RawData) }
"""
        made = subprocess.check_output(["pwsh", "-NoProfile", "-Command", script], text=True)
        root, middle, *leaves = [base64.b64decode(line) for line in made.split()]
        self.assertEqual(len(leaves), 2)
        thumbs = [hashlib.sha1(data).hexdigest() for data in (root, middle, *leaves)]
        self.addCleanup(subprocess.run, ["pwsh", "-NoProfile", "-Command", "; ".join(
            f"Remove-Item Cert:\\CurrentUser\\My\\{thumb} -DeleteKey" for thumb in thumbs)])
        self.assertIn(middle, windows_certificates())
        self.anchor.write_bytes(root)
        # Nothing is replaced here: the worker finds, opens and uses the keys itself.
        listed = {c["fingerprint"] for c in worker.run(["list", self.src], {})["identities"]}
        for leaf in leaves:
            fingerprint = hashlib.sha256(leaf).hexdigest()
            self.assertIn(fingerprint, listed)
            signer = next(create() for cert, create in windows_store() if cert.dump() == leaf)
            known = [cert.dump() for cert in signer.cert_registry]
            self.assertIn(middle, known)
            self.assertNotIn(root, known)
            self.dest.touch()
            worker.run(["sign", self.src, self.dest], dict(
                digest=hashlib.sha256(self.src.read_bytes()).hexdigest(), fingerprint=fingerprint))
            # Only the root is given, so the signed file has to bring the middle.
            result, = self.check(self.anchor)
            self.assertEqual((result["integrity"], result["trust"]), ("intact", "chained"))
            self.dest.unlink()

    def test_changed_bytes_and_invalid_input(self):
        self.make()
        data = self.dest.read_bytes()
        index = data.index(b"%PDF-1.") + 7
        self.dest.write_bytes(data[:index] + (b'6' if data[index] != 54 else b'5') + data[index+1:])
        self.assertEqual(self.check(self.anchor)[0]["integrity"], "invalid")
        self.dest.write_bytes(data.replace(b"/ETSI.CAdES.detached", b"/NONE.CAdES.detached"))
        self.assertEqual(self.check()[0]["integrity"], "unknown")
        with self.assertRaises(worker.Refused):
            worker.run(["list", self.dest], {})
        with self.assertRaises(worker.Refused):
            worker.anchor(self.src)

    def test_timestamp_and_later_edits(self):
        from pyhanko.sign.timestamps import DummyTimeStamper
        from asn1crypto.keys import PrivateKeyInfo
        issuer = ec.generate_private_key(ec.SECP256R1())
        ca = certificate(issuer)
        # pyHanko's test timestamper only signs with RSA.
        key = rsa.generate_private_key(65537, 2048)
        tsa = asn1.Certificate.load(der(certificate(key,ca,issuer,tsa=True)))
        self.assertFalse(worker.eligible(tsa))
        self.anchor.write_bytes(der(ca))
        private=PrivateKeyInfo.load(key.private_bytes(ser.Encoding.DER,ser.PrivateFormat.PKCS8,ser.NoEncryption()))
        clock=DummyTimeStamper(tsa,private)
        self.make()
        with self.dest.open("r+b") as f:
            signers.PdfTimeStamper(clock).timestamp_pdf(IncrementalPdfFileWriter(f),"sha256",in_place=True)
        a,b=self.check(self.anchor)
        self.assertEqual(a["changes"],"later")
        self.assertTrue(b["isTimestamp"])
        self.assertEqual(b["timestamp"],"chained")
        self.assertEqual(self.check()[1]["timestamp"],"unknown")

    def test_multiple_revisions(self):
        self.make()
        with self.dest.open("r+b") as f:
            writer = IncrementalPdfFileWriter(f)
            signers.PdfSigner(signers.PdfSignatureMetadata(field_name="Second"), identity()[1]).sign_pdf(
                writer, in_place=True)
        a,b = self.check()
        self.assertEqual((a["integrity"],a["coverage"],a["changes"]), ("intact","revision","later"))
        self.assertEqual((b["integrity"],b["coverage"],b["changes"]), ("intact","file","none"))
        self.assertLess(a["revision"],b["revision"])

    def test_binding_and_expiry(self):
        self.assertFalse(worker.eligible(asn1.Certificate.load(der(self.ca))))
        key = ec.generate_private_key(ec.SECP256R1())
        ca = certificate(key)
        self.assertFalse(worker.eligible(asn1.Certificate.load(der(certificate(key,ca,key,True)))))
        with self.src.open('rb') as src, self.dest.open('w+b') as out:
            with self.assertRaisesRegex(worker.Refused,"changed"):
                worker.make_copy(src,out,self.signer,'0'*64)
        with self.assertRaisesRegex(worker.Refused,"restricted"):
            worker.run(["list", ROOT/'crates/engines/tests/data/application.pdf'], {})

    @unittest.skipUnless("--large" in sys.argv, "Generate the M0 large scan and pass --large")
    def test_large(self):
        self.src = ROOT/'tmp/pdfs/m0/large.pdf'
        start = time.monotonic()
        self.make()
        print("Signed and checked", self.src.stat().st_size, "bytes", time.monotonic()-start, flush=True)
        start = time.monotonic()
        self.assertEqual(self.check(self.anchor)[0]["trust"], "chained")
        print("Verified", time.monotonic()-start, flush=True)
        with self.dest.open('rb') as copy, self.src.open('rb') as original:
            while chunk := original.read(1024*1024):
                self.assertTrue(chunk == copy.read(len(chunk)))
        self.independent()
        import resource
        print("Peak RSS",resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0]], verbosity=2)
