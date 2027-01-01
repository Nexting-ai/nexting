import { chmodSync, existsSync } from "node:fs";
import { resolve } from "node:path";

if (process.platform !== "win32") {
  for (const rel of ["dist/cli.js", "dist/agent-cli/bin.js"]) {
    const cli = resolve(rel);
    if (existsSync(cli)) {
      chmodSync(cli, 0o755);
    }
  }
}
