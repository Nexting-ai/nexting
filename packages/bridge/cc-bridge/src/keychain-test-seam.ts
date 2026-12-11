// Keychain test seam. Production ALWAYS returns false and reads no environment:
// an env switch here could be flipped by any same-user process (`launchctl
// setenv`) to move the E2E identity out of the Keychain into a readable file.
// The cc-bridge vitest config aliases this module to
// test/helpers/keychain-test-seam.test-impl.ts so tests never spawn
// /usr/bin/security (under the test temp HOME it pops a system dialog).
export function keychainSubprocessDisabledForTests(): boolean {
  return false;
}
