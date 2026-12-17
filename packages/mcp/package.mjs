// Packs the skill and the built MCP files into one archive that installs
// without building: unpack it anywhere and run nexting/install.sh.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const built = ["nexting-mcp.mjs", "nexting-scheduler-host.mjs", "nexting-scheduler-core.mjs", "nexting-pi-mcp.mjs"];
for (const name of built) {
  if (!existsSync(path.join(here, "dist", name))) throw new Error(`run the build first: dist/${name} is missing`);
}
const skill = [path.join(here, "..", "skills", "nexting"), path.join(here, "..", "..", "skills", "nexting")].find(existsSync);
if (!skill) throw new Error("skills/nexting was not found next to the MCP package");

const staging = mkdtempSync(path.join(os.tmpdir(), "nexting-skill-"));
const root = path.join(staging, "nexting");
const sha256 = file => createHash("sha256").update(readFileSync(file)).digest("hex");
try {
  mkdirSync(path.join(root, "mcp"), { recursive: true });
  mkdirSync(path.join(root, "scenes"));
  // Never ship unrelated local files from the checkout or build directory.
  const templates = ["ask", "hand-over", "review-changes", "review-plan", "second-plan"];
  const manifest = {};
  function include(source, name) {
    if (!lstatSync(source).isFile()) throw new Error("Expected a regular file: " + name);
    const target = path.join(root, name);
    copyFileSync(source, target);
    manifest[name] = sha256(target);
  }
  for (const name of ["install.sh", "SKILL.md", ...templates.map(t => "scenes/" + t + ".md")]) {
    include(path.join(skill, name), name);
  }
  for (const name of built) include(path.join(here, "dist", name), "mcp/" + name);
  writeFileSync(path.join(root, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  copyFileSync(path.join(here, "INSTALL.md"), path.join(root, "INSTALL.md"));
  copyFileSync(path.resolve(here, "../../LICENSE"), path.join(root, "LICENSE"));
  const options = { cwd: staging, env: { ...process.env, COPYFILE_DISABLE: "1" } };
  const outputs = ["nexting-skill.tar.gz"];
  execFileSync("tar", ["-czf", outputs[0], "nexting"], options);
  if (process.argv.includes("--zip")) {
    outputs.push("nexting-skill.zip");
    execFileSync("zip", ["-Xqr", outputs[1], "nexting"], options);
  }
  for (const name of outputs) {
    const archive = path.join(here, "dist", name);
    copyFileSync(path.join(staging, name), archive);
    writeFileSync(archive + ".sha256", sha256(archive) + "  " + name + "\n");
    console.log(archive);
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}
