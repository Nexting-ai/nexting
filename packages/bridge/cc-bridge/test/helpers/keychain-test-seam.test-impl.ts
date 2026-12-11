// Test build of src/keychain-test-seam.ts (swapped in by vitest.config.ts
// resolve.alias): code that would spawn /usr/bin/security uses file storage /
// "not found" instead.
export function keychainSubprocessDisabledForTests(): boolean {
  return true;
}
