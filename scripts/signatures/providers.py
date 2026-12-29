"""Enumerate public certificates. Open the selected key only for signing."""
import ctypes as c
import hashlib
import sys
from pathlib import Path

from asn1crypto import x509
from pyhanko.sign import signers

Ptr, Size, UInt = c.c_void_p, c.c_long, c.c_uint32


def api(lib, name, result, *args):
    func = getattr(lib, name)
    func.restype = result
    func.argtypes = args
    return func


class PlatformSigner(signers.Signer):
    def __init__(self, cert, sign):
        super().__init__(signing_cert=cert)
        self.platform_sign = sign

    async def async_sign_raw(self, data, digest_algorithm, dry_run=False):
        if digest_algorithm != "sha256":
            raise ValueError()
        if dry_run:
            key = self.signing_cert.public_key
            return bytes((key.bit_size+7)//8 if key.algorithm == "rsa" else 144)
        return self.platform_sign(data)


def apple_sign(key, cert, data):
    cf = c.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    sec = c.CDLL("/System/Library/Frameworks/Security.framework/Security")
    algo = ("RSASignatureMessagePKCS1v15SHA256" if cert.public_key.algorithm == "rsa"
            else "ECDSASignatureMessageX962SHA256")
    algorithm = Ptr.in_dll(sec, "kSecKeyAlgorithm" + algo)
    message = api(cf, "CFDataCreate", Ptr, Ptr, Ptr, Size)(None, data, len(data))
    create_signature = api(sec, "SecKeyCreateSignature", Ptr, Ptr, Ptr, Ptr, Ptr)
    signature = create_signature(key, algorithm, message, None)
    if not signature:
        raise ValueError()
    n = api(cf, "CFDataGetLength", Size, Ptr)(signature)
    return c.string_at(api(cf, "CFDataGetBytePtr", Ptr, Ptr)(signature), n)


def keychain():
    cf = c.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    sec = c.CDLL("/System/Library/Frameworks/Security.framework/Security")
    def symbol(name):
        return Ptr.in_dll(sec, "kSec" + name).value

    def blob(data):
        if not data:
            raise ValueError()
        n = api(cf, "CFDataGetLength", Size, Ptr)(data)
        return c.string_at(api(cf, "CFDataGetBytePtr", Ptr, Ptr)(data), n)

    # Query only identities in the user's keychain search list.
    create = api(cf, "CFDictionaryCreateMutable", Ptr, Ptr, Size, Ptr, Ptr)
    query = create(None, 0, None, None)
    put = api(cf, "CFDictionarySetValue", None, Ptr, Ptr, Ptr)
    put(query, symbol("Class"), symbol("ClassIdentity"))
    put(query, symbol("MatchLimit"), symbol("MatchLimitAll"))
    put(query, symbol("ReturnRef"), Ptr.in_dll(cf, "kCFBooleanTrue").value)
    items = Ptr()
    status = api(sec, "SecItemCopyMatching", c.c_int, Ptr, Ptr)(query, c.byref(items))
    if status == -25300:  # errSecItemNotFound
        return
    if status or not items:
        raise ValueError()
    for i in range(api(cf, "CFArrayGetCount", Size, Ptr)(items)):
        identity = api(cf, "CFArrayGetValueAtIndex", Ptr, Ptr, Size)(items, i)
        handle = Ptr()
        if api(sec, "SecIdentityCopyCertificate", c.c_int, Ptr, Ptr)(identity, c.byref(handle)):
            continue
        der = blob(api(sec, "SecCertificateCopyData", Ptr, Ptr)(handle))
        cert = x509.Certificate.load(der)

        def sign(data, identity=identity, cert=cert):
            key = Ptr()
            if api(sec, "SecIdentityCopyPrivateKey", c.c_int, Ptr, Ptr)(identity, c.byref(key)):
                raise ValueError()
            return apple_sign(key, cert, data)

        yield cert, lambda cert=cert, sign=sign: PlatformSigner(cert, sign)


def windows_store():
    from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

    class Context(c.Structure):
        _fields_ = [("encoding", UInt), ("der", Ptr), ("length", UInt)]

    crypt = c.WinDLL("crypt32", winmode=0x800)
    ncrypt = c.WinDLL("ncrypt", winmode=0x800)
    store = api(crypt, "CertOpenSystemStoreW", Ptr, Ptr, c.c_wchar_p)(None, "MY")
    if not store:
        raise ValueError()
    ctx = None
    get = api(crypt, "CertEnumCertificatesInStore", c.POINTER(Context), Ptr, Ptr)
    while (ctx := get(store, ctx)):
        # CERT_KEY_PROV_INFO_PROP_ID, no private key acquisition during discovery.
        size = UInt()
        if not api(crypt, "CertGetCertificateContextProperty", c.c_int, Ptr, UInt, Ptr, Ptr)(
                ctx, 2, None, c.byref(size)):
            continue
        cert = x509.Certificate.load(c.string_at(ctx.contents.der, ctx.contents.length))

        def sign(data, ctx=ctx, cert=cert):
            acquire = api(crypt, "CryptAcquireCertificatePrivateKey", c.c_int,
                          Ptr, UInt, Ptr, Ptr, Ptr, Ptr)
            key, spec, release = Ptr(), UInt(), UInt()
            # ONLY_NCRYPT_KEY | COMPARE_KEY. Authentication belongs to the provider.
            if not acquire(ctx, 0x40004, None, c.byref(key), c.byref(spec), c.byref(release)):
                raise ValueError()
            try:
                rsa = cert.public_key.algorithm == "rsa"
                algorithm = c.c_wchar_p("SHA256")
                digest = hashlib.sha256(data).digest()
                result = c.create_string_buffer(1024)
                n = UInt()
                sign_hash = api(ncrypt, "NCryptSignHash", c.c_long, Ptr, Ptr, Ptr,
                                UInt, Ptr, UInt, Ptr, UInt)
                if sign_hash(key, c.byref(algorithm) if rsa else None, digest, len(digest),
                             result, len(result), c.byref(n), 2 if rsa else 0):
                    raise ValueError()
                raw = result.raw[:n.value]
                if rsa:
                    return raw
                mid = len(raw)//2
                return encode_dss_signature(int.from_bytes(raw[:mid], "big"),
                                            int.from_bytes(raw[mid:], "big"))
            finally:
                if release.value:
                    api(ncrypt, "NCryptFreeObject", c.c_long, Ptr)(key)

        yield cert, lambda cert=cert, sign=sign: PlatformSigner(cert, sign)


def hardware():
    # Use a fixed system OpenSC module and only readers with a protected PIN pad.
    import pkcs11 as p11
    from pyhanko.sign.pkcs11 import PKCS11Signer

    module = next((p for p in ("/usr/lib/x86_64-linux-gnu/opensc-pkcs11.so",
                               "/usr/lib64/opensc-pkcs11.so", "/usr/lib/opensc-pkcs11.so")
                   if Path(p).is_file()), None)
    if not module:
        return
    attr = p11.Attribute
    for token in p11.lib(module).get_tokens():
        if not token.flags & p11.TokenFlag.PROTECTED_AUTHENTICATION_PATH:
            continue
        certs=[]
        with token.open() as session:
            for obj in session.get_objects({attr.CLASS: p11.ObjectClass.CERTIFICATE}):
                key_id = obj[attr.ID]
                if not key_id:
                    continue
                cert = x509.Certificate.load(obj[attr.VALUE])

                certs.append((key_id, cert))
        for key_id,cert in certs:
            def create(key_id=key_id, token=token, cert=cert):
                active = token.open(user_pin=p11.PROTECTED_AUTH)
                return PKCS11Signer(active, key_id=key_id, signing_cert=cert)

            yield cert, create


def identities():
    if sys.platform == "darwin":
        yield from keychain()
    elif sys.platform == "win32":
        yield from windows_store()
    elif sys.platform == "linux":
        yield from hardware()
