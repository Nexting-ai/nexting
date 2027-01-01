import importlib.util
import json
from pathlib import Path
import struct
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("verify_framework", Path(__file__).with_name("verify-framework.py"))
verifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verifier)


def binary(code=b"original code", signature=b"signature one", cpu=0x0100000C):
    # Thin arm64 Mach-O with a UUID, one executable section and signing data
    # outside sections. The latter may change when Xcode signs the app.
    command_size = 24 + 152
    offset = 32 + command_size
    header = struct.pack("<8I", 0xFEEDFACF, cpu, 0, 6, 2, command_size, 0, 0)
    uuid = struct.pack("<II", 0x1B, 24) + bytes(range(16))
    segment = struct.pack("<II16sQQQQIIII", 0x19, 152, b"__TEXT", 0, 4096, 0,
                          offset + len(code), 7, 5, 1, 0)
    section = struct.pack("<16s16sQQIIIIIIII", b"__text", b"__TEXT", 0, len(code),
                          offset, 0, 0, 0, 0, 0, 0, 0)
    return header + uuid + segment + section + code + signature


class FrameworkVerificationTests(unittest.TestCase):
    def test_universal_sdk_can_be_thinned_but_architecture_must_match(self):
        arm = binary()
        intel = binary(cpu=0x01000007)
        table = (struct.pack(">II", 0xCAFEBABE, 2)
                 + struct.pack(">IIIII", 0x0100000C, 0, 48, len(arm), 0)
                 + struct.pack(">IIIII", 0x01000007, 0, 48 + len(arm), len(intel), 0))
        universal = table + arm + intel
        identities = verifier.binary_identities(universal)
        self.assertEqual(identities[(0x0100000C, 0)], verifier.macho_identity(arm))
        self.assertEqual(len(identities), 2)
        with self.assertRaises(ValueError):
            verifier.binary_identities(universal[:-20])

    def test_resigning_preserves_code_identity(self):
        self.assertEqual(verifier.macho_identity(binary()),
                         verifier.macho_identity(binary(signature=b"new device signature")))

    def test_changed_code_fails_identity(self):
        self.assertNotEqual(verifier.macho_identity(binary()),
                            verifier.macho_identity(binary(code=b"different code")))

    def test_truncated_or_non_macho_fails_closed(self):
        for data in [b"not a framework", binary()[:60]]:
            with self.assertRaises(ValueError):
                verifier.macho_identity(data)

    def test_modified_sdk_or_stale_patch_manifest_fails(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            sdk = root / "sdk"
            sdk.mkdir()
            (sdk / "binary").write_bytes(binary())
            pins = root / "remote/WebRTC"
            (pins / "patches").mkdir(parents=True)
            (pins / "webrtc.version").write_text("source1\n")
            (pins / "webrtc-build.version").write_text("recipe1\n")
            patch = pins / "patches/pool.patch"
            patch.write_text("the answer pool fix")
            manifest = root / "manifest.json"
            content = {"source": "source1", "recipe": "recipe1",
                       "productPatches": {patch.name: verifier.sha256(patch)},
                       "files": {"binary": verifier.sha256(sdk / "binary")}}
            manifest.write_text(json.dumps(content))
            verifier.verify_sdk(root, sdk, manifest)
            patch.write_text("new patch revision")
            with self.assertRaisesRegex(ValueError, "patch"):
                verifier.verify_sdk(root, sdk, manifest)
            patch.write_text("the answer pool fix")
            (sdk / "binary").write_bytes(binary(code=b"wrong SDK"))
            with self.assertRaisesRegex(ValueError, "hash"):
                verifier.verify_sdk(root, sdk, manifest)
            content["files"] = {"../outside": "bad"}
            manifest.write_text(json.dumps(content))
            with self.assertRaises(ValueError):
                verifier.verify_sdk(root, sdk, manifest)


if __name__ == "__main__":
    unittest.main()
