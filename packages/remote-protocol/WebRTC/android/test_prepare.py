"""Run the shared patched-archive checks and the public download cases."""
import shutil
import unittest

if __package__:
    from .prepare_cases import PatchedArtifactCases
else:
    from prepare_cases import PatchedArtifactCases


class PreparationTest(PatchedArtifactCases, unittest.TestCase):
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
