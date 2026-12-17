// Two self-contained files: the MCP server an agent starts, and the scheduler
// host it starts on demand. Each runs with nothing but Node beside it.
import { build } from "esbuild";
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "none",
  // Optional native terminal support of the bridge; the scheduler host never loads it.
  external: ["node-pty"],
};
// Bundled CommonJS dependencies call require(); give the ES module one.
const requireShim = [
  "import { createRequire as __nextingCreateRequire } from 'node:module';",
  "const require = __nextingCreateRequire(import.meta.url);",
].join("\n");

await build({ ...common, entryPoints: ["src/cli.ts"], outfile: "dist/nexting-mcp.mjs", banner: { js: `#!/usr/bin/env node\n${requireShim}` } });
// The host is built as a library plus a three-line launcher: modules inside it
// that run a command line when they are the program's entry file must not see
// the bundle as that entry.
await build({
  ...common, entryPoints: ["../bridge/cc-bridge/src/scheduler-host-cli.ts"], outfile: "dist/nexting-scheduler-core.mjs",
  mainFields: ["module", "main"], banner: { js: requireShim },
});
writeFileSync("dist/nexting-scheduler-host.mjs", [
  "#!/usr/bin/env node",
  'import { schedulerHostMain } from "./nexting-scheduler-core.mjs";',
  "schedulerHostMain().catch(error => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\\n`); process.exitCode = 1; });",
  "",
].join("\n"));
writeFileSync("dist/nexting-pi-mcp.mjs", [
  "// Ephemeral Pi extension: load Nexting MCP for a single Pi session without editing ~/.pi/agent/mcp.json.",
  "// Usage: pi -e ~/.nexting/mcp/nexting-pi-mcp.mjs --skill ~/.agents/skills/nexting/SKILL.md",
  'import path from "node:path";',
  'import { fileURLToPath } from "node:url";',
  "",
  'const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "nexting-mcp.mjs");',
  "",
  "export default function (pi) {",
  '  if (typeof pi?.registerMcpServer !== "function") return;',
  '  pi.registerMcpServer("nexting", {',
  '    command: "node",',
  "    args: [serverPath],",
  '    exposure: "direct",',
  '    description: "Nexting local coding-agent scheduler (ephemeral session registration)",',
  "  });",
  "}",
  "",
].join("\n"));
chmodSync("dist/nexting-mcp.mjs", 0o755);
chmodSync("dist/nexting-scheduler-host.mjs", 0o755);

// Bundle the Nexting skill alongside dist/ so `nexting-mcp install` works standalone
// (including when distributed as a single npm package via npx).
const skillSource = [path.resolve("..", "skills", "nexting"), path.resolve("..", "..", "skills", "nexting")].find(dir =>
  existsSync(path.join(dir, "SKILL.md")),
);
if (skillSource) {
  const skillDest = path.resolve("dist", "skill");
  rmSync(skillDest, { recursive: true, force: true });
  mkdirSync(skillDest, { recursive: true });
  cpSync(path.join(skillSource, "SKILL.md"), path.join(skillDest, "SKILL.md"));
  if (existsSync(path.join(skillSource, "scenes"))) {
    cpSync(path.join(skillSource, "scenes"), path.join(skillDest, "scenes"), { recursive: true });
  }
}
