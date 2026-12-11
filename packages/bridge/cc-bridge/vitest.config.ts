import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Every test runs on a temp HOME, and any fs write that still targets the real
// `~/.nexting` or `~/.codex`, or any spawn of `security`, is blocked and fails
// the run (see test/helpers/real-home-guard*.ts). Bridges/runtimes started by
// tests must never scrub or rewrite the developer's live bridge configs or
// touch the login Keychain.
const keychainTestSeam = fileURLToPath(
  new URL("./test/helpers/keychain-test-seam.test-impl.ts", import.meta.url),
);

export default defineConfig({
  resolve: {
    // Test-build-only Keychain seam: production src/keychain-test-seam.ts is a
    // constant false. Only the `.js` specifiers used by src are swapped, so a
    // test can still import the production module as `…/keychain-test-seam.ts`.
    alias: [{ find: /^(?:\.\.?\/)+keychain-test-seam\.js$/, replacement: keychainTestSeam }],
  },
  test: {
    globalSetup: ["./test/helpers/real-home-guard-global.ts"],
    setupFiles: ["./test/helpers/real-home-guard-setup.ts"],
  },
});
