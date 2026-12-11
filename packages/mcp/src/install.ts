import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MCP_FILES = [
  "nexting-mcp.mjs",
  "nexting-scheduler-host.mjs",
  "nexting-scheduler-core.mjs",
];

export interface InstallOptions {
  mode: "install" | "uninstall";
  dryRun: boolean;
  env?: NodeJS.ProcessEnv;
  bundleDir?: string;
  skillSourceDir?: string;
  stdout?: (line: string) => void;
}

function commandExists(name: string, env: NodeJS.ProcessEnv): boolean {
  try {
    execFileSync("sh", ["-c", `command -v "${name}" >/dev/null 2>&1`], { env, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function resolveDefaultBundleDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

function resolveSkillSourceDir(bundleDir: string): string | undefined {
  const candidates = [
    path.join(bundleDir, "skill"),
    path.resolve(bundleDir, "..", "..", "..", "skills", "nexting"),
    path.resolve(bundleDir, "..", "..", "skills", "nexting"),
  ];
  return candidates.find(dir => existsSync(path.join(dir, "SKILL.md")));
}

export function runInstallCommand(options: InstallOptions): { registered: string[]; serverPath: string; skillPath: string } {
  const env = options.env ?? process.env;
  const say = options.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const home = env.HOME || os.homedir();
  const installHome = env.NEXTING_INSTALL_HOME || path.join(home, ".nexting");
  const mcpHome = path.join(installHome, "mcp");
  const skillHome = path.join(home, ".agents", "skills", "nexting");
  const claudeSkillsDir = path.join(home, ".claude", "skills");
  const claudeSkillLink = path.join(claudeSkillsDir, "nexting");
  const serverPath = path.join(mcpHome, "nexting-mcp.mjs");
  const skipRegister = env.NEXTING_SKIP_CLI_REGISTER === "1";

  const runCmd = (cmd: string, args: string[], ignoreFailure = false) => {
    if (options.dryRun) {
      say(`would run: ${cmd} ${args.join(" ")}`);
      return;
    }
    try {
      execFileSync(cmd, args, { env, stdio: "ignore" });
    } catch (error) {
      if (!ignoreFailure) throw error;
    }
  };

  if (options.mode === "uninstall") {
    if (!skipRegister && commandExists("claude", env)) {
      runCmd("claude", ["mcp", "remove", "--scope", "user", "nexting"], true);
    }
    if (!skipRegister && commandExists("codex", env)) {
      runCmd("codex", ["mcp", "remove", "nexting"], true);
    }
    if (options.dryRun) {
      say(`would remove: ${claudeSkillLink} (if symlink)`);
      say(`would remove: ${skillHome}`);
      say(`would remove: ${mcpHome}`);
    } else {
      try {
        if (lstatSync(claudeSkillLink).isSymbolicLink()) rmSync(claudeSkillLink, { force: true });
      } catch {
        // Not present.
      }
      rmSync(skillHome, { recursive: true, force: true });
      rmSync(mcpHome, { recursive: true, force: true });
    }
    say("Removed Nexting MCP and skill. Local scheduler history in ~/.nexting-harness was kept.");
    return { registered: [], serverPath, skillPath: skillHome };
  }

  const bundleDir = options.bundleDir ?? resolveDefaultBundleDir();
  for (const file of MCP_FILES) {
    const full = path.join(bundleDir, file);
    if (!existsSync(full)) {
      throw new Error(`Missing built MCP artifact: ${full}. Run "npm --prefix packages/mcp run build" first.`);
    }
  }
  const skillSource = options.skillSourceDir ?? resolveSkillSourceDir(bundleDir);
  if (!skillSource) {
    throw new Error("Could not locate skills/nexting (SKILL.md) beside this MCP package.");
  }

  if (options.dryRun) {
    say(`would copy MCP bundle from ${bundleDir} to ${mcpHome}`);
    say(`would copy skill from ${skillSource} to ${skillHome}`);
  } else {
    mkdirSync(mcpHome, { recursive: true });
    mkdirSync(skillHome, { recursive: true });
    for (const file of MCP_FILES) {
      cpSync(path.join(bundleDir, file), path.join(mcpHome, file));
    }
    cpSync(path.join(skillSource, "SKILL.md"), path.join(skillHome, "SKILL.md"));
    const scenesDir = path.join(skillSource, "scenes");
    if (existsSync(scenesDir)) {
      cpSync(scenesDir, path.join(skillHome, "scenes"), { recursive: true });
    }
  }

  const registered: string[] = [];
  if (!skipRegister && commandExists("claude", env)) {
    if (options.dryRun) {
      say(`would symlink ${claudeSkillLink} -> ${skillHome}`);
    } else {
      mkdirSync(claudeSkillsDir, { recursive: true });
      rmSync(claudeSkillLink, { recursive: true, force: true });
      symlinkSync(skillHome, claudeSkillLink);
    }
    runCmd("claude", ["mcp", "remove", "--scope", "user", "nexting"], true);
    runCmd("claude", ["mcp", "add", "--scope", "user", "nexting", "--", "node", serverPath]);
    registered.push("Claude Code");
  }
  if (!skipRegister && commandExists("codex", env)) {
    runCmd("codex", ["mcp", "remove", "nexting"], true);
    runCmd("codex", ["mcp", "add", "nexting", "--", "node", serverPath]);
    registered.push("Codex");
  }

  say(`Installed: ${serverPath}`);
  say(`Skill:     ${skillHome}`);
  if (registered.length > 0) {
    say(`Registered with: ${registered.join(", ")}. Start a new conversation to use Nexting.`);
  } else {
    say("No Claude Code or Codex CLI detected. Add this stdio MCP server to your client:");
    say(`  node ${serverPath}`);
  }
  return { registered, serverPath, skillPath: skillHome };
}
