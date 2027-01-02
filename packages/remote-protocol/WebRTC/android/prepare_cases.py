"""Offline boundary tests; tiny fake binaries stay inside the temporary fixture."""
import hashlib
import json
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
import zipfile


class PatchedArtifactCases:
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.product = self.root / 'remote/WebRTC'
        (self.product / 'android').mkdir(parents=True)
        (self.product / 'patches').mkdir()
        (self.root / 'scripts').mkdir()
        self.script = self.root / 'scripts/prepare-webrtc-android.py'
        source = next(p for p in Path(__file__).resolve().parents if (p / 'scripts/prepare-webrtc-android.py').is_file())
        shutil.copy2(source / 'scripts/prepare-webrtc-android.py', self.script)
        shutil.copy2(source / 'scripts/webrtc_artifact.py', self.script.parent)
        self.artifact = self.root / 'artifact'
        (self.artifact / 'licenses').mkdir(parents=True)
        for name in ('LICENSE', 'PATENTS', 'THIRD_PARTY_LICENSES.md'):
            (self.artifact / 'licenses' / name).write_text('test notice')
        patch = self.product / 'patches/fix.patch'
        patch.write_text('test patch')
        self.manifest = dict(sourceCommit='source-pin', recipeCommit='recipe-pin', depotToolsCommit='tools-pin',
                             patches={'fix.patch': self.digest(patch)}, architectures=['arm64-v8a', 'armeabi-v7a', 'x86_64'])
        for name, key in [('webrtc.version', 'sourceCommit'), ('webrtc-build.version', 'recipeCommit'),
                          ('android/depot-tools.version', 'depotToolsCommit')]:
            (self.product / name).write_text(self.manifest[key])
        aar = self.artifact / 'nexting-webrtc.aar'
        with zipfile.ZipFile(aar, 'w') as archive:
            archive.writestr('classes.jar', b'test Java API')
            for abi in self.manifest['architectures']:
                archive.writestr(f'jni/{abi}/libjingle_peerconnection_so.so', b'test native payload')
        self.manifest['aarSha256'] = self.digest(aar)
        (self.artifact / 'provenance.json').write_text(json.dumps(self.manifest))
        self.archive = self.root / 'distribution.zip'
        with zipfile.ZipFile(self.archive, 'w') as archive:
            for file in sorted(self.artifact.rglob('*')):
                if file.is_file(): archive.write(file, file.relative_to(self.artifact))
        self.lock = dict(version='144.7559.11-nexting1', asset='distribution.zip', aarSha256=self.digest(aar),
                         archiveBytes=self.archive.stat().st_size, archiveSha256=self.digest(self.archive))
        self.write_lock()

    @staticmethod
    def digest(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()

    def write_lock(self):
        (self.product / 'android/artifact.json').write_text(json.dumps(self.lock))

    def run_prepare(self, *args):
        return subprocess.run([sys.executable, str(self.script), *map(str, args)], capture_output=True, text=True)

    def test_prepare_reverify_and_refuse_overwrite(self):
        first = self.run_prepare('--archive', self.archive)
        self.assertEqual(first.returncode, 0, first.stderr)
        vendor = self.root / 'android/remote-webrtc/vendor'
        self.assertEqual(self.run_prepare('--vendor', vendor, '--verify-only').returncode, 0)
        again = self.run_prepare('--archive', self.archive)
        self.assertNotEqual(again.returncode, 0)
        self.assertIn('Refusing to overwrite', again.stderr)

    def test_tampered_distribution_is_rejected_before_unpack(self):
        with self.archive.open('ab') as file: file.write(b'changed')
        result = self.run_prepare('--archive', self.archive)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('distribution checksum mismatch', result.stderr)
        self.assertFalse((self.root / 'android').exists())

    def test_even_pinned_archive_cannot_add_path_traversal(self):
        with zipfile.ZipFile(self.archive, 'a') as archive: archive.writestr('../escape', b'bad')
        self.lock.update(archiveBytes=self.archive.stat().st_size, archiveSha256=self.digest(self.archive))
        self.write_lock()
        result = self.run_prepare('--archive', self.archive)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unexpected native distribution entries', result.stderr)

    def test_manifest_cannot_self_authorize_a_different_binary(self):
        aar = self.artifact / 'nexting-webrtc.aar'
        with aar.open('ab') as file: file.write(b'changed')
        self.manifest['aarSha256'] = self.digest(aar)
        (self.artifact / 'provenance.json').write_text(json.dumps(self.manifest))
        result = self.run_prepare('--artifacts', self.artifact, '--verify-only')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('AAR checksum mismatch', result.stderr)

    def test_bad_patch_or_missing_license_never_stages_a_vendor(self):
        vendor = self.root / 'android/remote-webrtc/vendor'
        patch = next((self.product / 'patches').glob('*.patch'))
        original = patch.read_bytes()
        patch.write_bytes(b'unreviewed patch')
        bad = self.run_prepare('--artifacts', self.artifact)
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn('patch hashes', bad.stderr)
        self.assertFalse(vendor.exists())
        patch.write_bytes(original)
        (self.artifact / 'licenses/LICENSE').unlink()
        bad = self.run_prepare('--artifacts', self.artifact)
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn('notice missing', bad.stderr)
        self.assertFalse(vendor.exists())

    def test_direct_helper_rejects_ambiguous_or_writable_installed_sources(self):
        prepare = runpy.run_path(str(self.script.with_name('webrtc_artifact.py')))['prepare_patched']
        vendor = self.root / 'android/remote-webrtc/vendor'
        for fields in ({}, {'archive': self.archive, 'artifacts': self.artifact},
                       {'fetch': self.fail, 'archive': self.archive}, {'vendor': vendor}):
            with self.subTest(fields=sorted(fields)), self.assertRaises(ValueError):
                prepare(self.product, self.lock, destination=vendor, **fields)
        self.assertFalse(vendor.exists())

    def test_verify_only_checks_pinned_archive_without_writing(self):
        result = self.run_prepare('--archive', self.archive, '--verify-only')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Verified patched native AAR', result.stdout)
        self.assertFalse((self.root / 'android').exists())
