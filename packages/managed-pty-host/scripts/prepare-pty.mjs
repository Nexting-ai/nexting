// node-pty 1.1.0 tarball's Darwin spawn-helper can lack the executable bit.
// Fix only the exact pinned package asset.
import { createRequire } from "node:module";
import { chmodSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

if (process.platform === "darwin") {
  const pkg = require("node-pty/package.json");
  if (pkg.version !== "1.1.0") {
    throw new Error(`Unexpected node-pty version: ${pkg.version}`);
  }
  const helper = join(
    dirname(require.resolve("node-pty/package.json")),
    "prebuilds",
    `darwin-${process.arch}`,
    "spawn-helper",
  );
  const st = lstatSync(helper);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`Unexpected spawn-helper file type: ${helper}`);
  }
  chmodSync(helper, 0o755);
}
