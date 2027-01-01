"""Offline boundary tests; tiny fake binaries stay inside the temporary fixture."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile


class PreparationTest(unittest.TestCase):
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

    def test_download_needs_no_login_and_keeps_the_pinned_checksum(self):
        good = self.run_prepare('--download', '--url', self.archive.as_uri())
        self.assertEqual(good.returncode, 0, good.stderr)
        shutil.rmtree(self.root / 'android')
        with self.archive.open('ab') as file: file.write(b'changed')
        bad = self.run_prepare('--download', '--url', self.archive.as_uri())
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn('distribution checksum mismatch', bad.stderr)
        missing = self.run_prepare('--download', '--url', (self.root / 'none.zip').as_uri())
        self.assertNotEqual(missing.returncode, 0)
        self.assertIn('Download failed', missing.stderr)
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

    def test_public_build_has_its_own_pin_and_cannot_pass_for_the_patched_sdk(self):
        aar = self.artifact / 'nexting-webrtc.aar'
        self.lock['upstream'] = dict(version='test', aarBytes=aar.stat().st_size, aarSha256=self.digest(aar))
        self.write_lock()
        vendor = self.root / 'android/remote-webrtc/vendor'
        result = self.run_prepare('--upstream-file', aar)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.run_prepare('--verify-upstream', vendor).returncode, 0)
        self.assertNotEqual(self.run_prepare('--vendor', vendor, '--verify-only').returncode, 0)
        self.assertNotEqual(self.run_prepare('--upstream-file', aar).returncode, 0)
        target = vendor / 'android-test.aar'
        target.write_bytes(b'x' * target.stat().st_size)
        self.assertNotEqual(self.run_prepare('--verify-upstream', vendor).returncode, 0)
        self.assertNotEqual(self.run_prepare('--upstream-file', target, '--verify-only').returncode, 0)


if __name__ == '__main__':
    unittest.main()
