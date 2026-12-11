// Packs the skill and the built MCP files into one archive that installs
// without building: unpack it anywhere and run nexting/install.sh.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const built = ["nexting-mcp.mjs", "nexting-scheduler-host.mjs", "nexting-scheduler-core.mjs"];
for (const name of built) {
  if (!existsSync(path.join(here, "dist", name))) throw new Error(`run the build first: dist/${name} is missing`);
}
const skill = [path.join(here, "..", "skills", "nexting"), path.join(here, "..", "..", "skills", "nexting")].find(existsSync);
if (!skill) throw new Error("skills/nexting was not found next to the MCP package");

const staging = mkdtempSync(path.join(os.tmpdir(), "nexting-skill-"));
const root = path.join(staging, "nexting");
cpSync(skill, root, { recursive: true });
mkdirSync(path.join(root, "mcp"));
for (const name of built) cpSync(path.join(here, "dist", name), path.join(root, "mcp", name));
const archive = path.join(here, "dist", "nexting-skill.tar.gz");
execFileSync("tar", ["-czf", archive, "-C", staging, "nexting"]);
rmSync(staging, { recursive: true, force: true });
console.log(archive);
