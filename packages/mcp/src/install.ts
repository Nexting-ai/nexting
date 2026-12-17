import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const MCP_FILES = ["nexting-mcp.mjs", "nexting-scheduler-host.mjs", "nexting-scheduler-core.mjs"];
const OPTIONAL_MCP_FILES = ["nexting-pi-mcp.mjs"];
const ALL_MCP_FILES = [...MCP_FILES, ...OPTIONAL_MCP_FILES];
const clients = ["claude", "codex"] as const;
type Client = typeof clients[number];

const receiptSchema = z.strictObject({
  version: z.literal(1),
  incomplete: z.literal(true).optional(),
  home: z.string(),
  files: z.record(z.string(), z.string()),
  clients: z.partialRecord(z.enum(clients), z.strictObject({ profile: z.string(), fingerprint: z.string() })),
  link: z.boolean(),
});

export interface InstallOptions {
  mode: "install" | "uninstall" | "doctor";
  dryRun: boolean;
  env?: NodeJS.ProcessEnv;
  bundleDir?: string;
  /** A desktop app's Codex executable when the shell has no codex command. */
  codexFallback?: string;
  skillSourceDir?: string;
  stdout?: (line: string) => void;
}

function digest(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function stat(file: string) {
  return lstatSync(file, { throwIfNoEntry: false });
}

function writeAtomic(file: string, bytes: Buffer | string, mode: number) {
  const temp = file + "." + randomUUID();
  writeFileSync(temp, bytes, { flag: "wx", mode });
  try { renameSync(temp, file); } finally { if (stat(temp)) unlinkSync(temp); }
}

// Never run a pre-existing Claude server just to inspect its registration.
// 'claude mcp get' health-checks the command. Read only the user-scope entry.
function registration(client: Client, program: string, env: NodeJS.ProcessEnv, profile: string, server: string) {
  let value: unknown;
  if (client === "claude") {
    if (!existsSync(profile)) return undefined;
    value = JSON.parse(readFileSync(profile, "utf8")).mcpServers?.nexting;
    if (value === undefined) return undefined;
  } else {
    const result = spawnSync(program, ["mcp", "get", "nexting", "--json"], { env, encoding: "utf8", timeout: 15_000 });
    if (result.status === 1 && /No MCP server named ['"]nexting['"] found/.test(result.stderr)) return undefined;
    if (result.status !== 0) throw new Error("Cannot inspect Codex MCP settings. Check codex mcp get nexting --json.");
    value = JSON.parse(result.stdout);
  }
  const entry = client === "codex" ? z.object({ transport: z.unknown() }).parse(value).transport : value;
  const stdio = z.object({ command: z.literal("node"), args: z.tuple([z.literal(server)]) }).safeParse(entry);
  return { matches: stdio.success, fingerprint: digest(JSON.stringify(value)) };
}

export function runInstallCommand(options: InstallOptions): { registered: string[]; serverPath: string; skillPath: string } {
  const env = options.env ?? process.env;
  const say = options.stdout ?? ((line: string) => process.stdout.write(line + "\n"));
  if (options.mode === "install") say("Single conversation: pass NEXTING_ORIGIN_SESSION_KEY, CLAUDE_SESSION_ID or CODEX_THREAD_ID. Shared host: bind a dedicated server with a trusted originSessionKey per transport.");
  const home = path.resolve(env.HOME || os.homedir());
  const installHome = path.resolve(env.NEXTING_INSTALL_HOME || path.join(home, ".nexting"));
  const receiptPath = path.join(installHome, "mcp-install.json");
  const mcpHome = path.join(installHome, "mcp");
  const skillPath = path.join(home, ".agents", "skills", "nexting");
  const scenes = path.join(skillPath, "scenes");
  const link = path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "skills", "nexting");
  const serverPath = path.join(mcpHome, MCP_FILES[0]);
  const registered: string[] = [];
  const result = { registered, serverPath, skillPath };
  const installing = options.mode === "install";
  const checking = options.mode === "doctor";
  const bundle = options.bundleDir ?? path.dirname(fileURLToPath(import.meta.url));

  for (const dir of [mcpHome, skillPath, scenes]) {
    if (stat(dir) && !stat(dir)?.isDirectory()) throw new Error("Directory conflict at " + dir);
  }
  if (stat(receiptPath) && !stat(receiptPath)?.isFile()) throw new Error("Receipt conflict at " + receiptPath);
  const existing = existsSync(receiptPath);
  const receipt = receiptSchema.parse(existing ? JSON.parse(readFileSync(receiptPath, "utf8"))
    : { version: 1, home, files: {}, clients: {}, link: false });
  if (receipt.home !== home) throw new Error("Install receipt belongs to another home directory.");
  if (checking && receipt.incomplete) throw new Error("Installation is incomplete. Rerun the installer with the same profile, then run doctor again.");
  if (!installing && !existing) {
    if (checking) throw new Error("No managed installation found. Run the installer first or check the manual MCP registration in your client.");
    if (stat(skillPath) || stat(mcpHome) || stat(link)) {
      throw new Error("No install receipt. Files left untouched. Run the new installer first to migrate a previous installation.");
    }
    say("No managed installation found.");
    return result;
  }

  const profiles = {
    claude: path.join(env.CLAUDE_CONFIG_DIR || home, ".claude.json"),
    codex: path.join(env.CODEX_HOME || path.join(home, ".codex"), "config.toml"),
  };
  const found = new Map<Client, ReturnType<typeof registration>>();
  const programs = new Map<Client, string>();
  for (const client of clients) {
    const saved = receipt.clients[client];
    if (!installing && !saved) continue;
    const inPath = spawnSync("sh", ["-c", "command -v " + client], { env, stdio: "ignore" }).status === 0;
    const program = env.NEXTING_SKIP_CLI_REGISTER === "1" ? undefined
      : inPath ? client : client === "codex" ? options.codexFallback : undefined;
    if (saved && (!program || saved.profile !== profiles[client])) {
      throw new Error("Restore the original " + client + " CLI and profile before continuing. MCP files were kept.");
    }
    if (!program) continue;
    programs.set(client, program);
    const current = registration(client, program, env, profiles[client], serverPath);
    if (checking && !current) throw new Error(client + " no longer has the nexting MCP registration. Run the installer again.");
    if (current && (!current.matches || (saved && saved.fingerprint !== current.fingerprint))) {
      throw new Error(client + " MCP conflict. The existing nexting entry was preserved. Move or rename it first.");
    }
    found.set(client, current);
  }

  const linkStat = stat(link);
  const sameLink = linkStat?.isSymbolicLink() && readlinkSync(link) === skillPath;
  if (checking) {
    if (receipt.link && !sameLink) throw new Error("Claude skill link is missing or changed: " + link);
    const files = [
      ...MCP_FILES.map(name => path.join(mcpHome, name)), path.join(skillPath, "SKILL.md"),
      ...OPTIONAL_MCP_FILES.map(name => path.join(mcpHome, name)).filter(file => Object.hasOwn(receipt.files, file)),
      ...Object.keys(receipt.files).filter(file => path.dirname(file) === scenes && file.endsWith(".md")),
    ];
    for (const file of files) {
      if (!stat(file)?.isFile() || digest(readFileSync(file)) !== receipt.files[file]) {
        throw new Error("Missing or modified: " + file + ". Back up any edits before reinstalling.");
      }
    }
    say("Verified " + files.length + " installed files.");
    for (const client of found.keys()) registered.push(client === "claude" ? "Claude Code" : "Codex");
    say(found.size ? "Verified MCP registrations: " + [...found.keys()].join(", ") + "."
      : "No managed client registrations. Check your manual MCP configuration.");
    return result;
  }
  if (installing && found.has("claude") && linkStat && !sameLink) throw new Error("Claude skill conflict at " + link);

  function change(client: Client, action: "add" | "remove") {
    const args = ["mcp", action, ...(client === "claude" ? ["--scope", "user"] : []), "nexting"];
    if (action === "add") args.push("--", "node", serverPath);
    const program = programs.get(client)!;
    const command = spawnSync(program, args, { env, stdio: "ignore", timeout: 30_000 });
    if (command.status !== 0) throw new Error(client + " mcp " + action + " failed. Files were kept. Check the CLI and retry.");
    const after = registration(client, program, env, profiles[client], serverPath);
    if (action === "add" ? !after?.matches : after !== undefined) {
      throw new Error("Could not verify " + client + " mcp " + action + ". Files were kept.");
    }
    return after;
  }

  if (!installing) {
    if (options.dryRun) {
      say("Would remove verified registrations and unchanged files listed in " + receiptPath);
      return result;
    }
    for (const [client, current] of found) if (current) change(client, "remove");
    if (receipt.link && sameLink) unlinkSync(link);
    // Only consider known destinations. Never follow an arbitrary path from a receipt.
    for (const file of Object.keys(receipt.files)) {
      const dir = path.dirname(file);
      if (!(dir === mcpHome && ALL_MCP_FILES.includes(path.basename(file))) &&
          file !== path.join(skillPath, "SKILL.md") && !(dir === scenes && file.endsWith(".md"))) continue;
      if (!stat(file)) continue;
      if (stat(file)?.isFile() && digest(readFileSync(file)) === receipt.files[file]) unlinkSync(file);
      else say("Kept modified file: " + file);
    }
    for (const dir of [scenes, skillPath, mcpHome]) {
      if (stat(dir)?.isDirectory() && !readdirSync(dir).length) rmdirSync(dir);
    }
    unlinkSync(receiptPath);
    say("Removed managed files and registrations. Scheduler history in ~/.nexting-harness was kept.");
    return result;
  }

  const skill = options.skillSourceDir ?? [
    path.join(bundle, "skill"), path.dirname(bundle), path.resolve(bundle, "../../../skills/nexting"),
  ].find(dir => existsSync(path.join(dir, "SKILL.md")));
  if (!skill) throw new Error("Could not locate the Nexting skill beside the MCP package.");
  const sources = new Map(MCP_FILES.map(name => [path.join(mcpHome, name), path.join(bundle, name)]));
  for (const name of OPTIONAL_MCP_FILES) {
    const candidate = path.join(bundle, name);
    if (stat(candidate)?.isFile()) sources.set(path.join(mcpHome, name), candidate);
  }
  sources.set(path.join(skillPath, "SKILL.md"), path.join(skill, "SKILL.md"));
  const sourceScenes = path.join(skill, "scenes");
  if (existsSync(sourceScenes)) {
    for (const name of readdirSync(sourceScenes).filter(name => name.endsWith(".md"))) {
      sources.set(path.join(scenes, name), path.join(sourceScenes, name));
    }
  }

  // Older installers left no receipt. Only migrate a complete bundle registered at this exact path.
  const legacy = !existing && [...found.values()].some(entry => entry?.matches) &&
    MCP_FILES.every(name => stat(path.join(mcpHome, name))?.isFile());
  if (!legacy && [...found].some(([client, current]) => current && !receipt.clients[client])) {
    throw new Error("MCP conflict. A pre-existing nexting registration was preserved.");
  }
  const backups: string[] = [];
  for (const [file, source] of sources) {
    if (!stat(source)?.isFile()) throw new Error("Missing built artifact: " + source);
    if (!stat(file)) continue;
    if (legacy && stat(file)?.isFile()) { backups.push(file); continue; }
    if (!stat(file)?.isFile() || digest(readFileSync(file)) !== receipt.files[file]) {
      throw new Error("File conflict at " + file + ". Move your copy aside before reinstalling.");
    }
  }
  if (options.dryRun) {
    say("would copy MCP bundle from " + bundle + " to " + mcpHome);
    say("would copy skill from " + skill + " to " + skillPath);
    for (const client of found.keys()) say("would register with " + client);
    return result;
  }

  for (const dir of [mcpHome, scenes]) mkdirSync(dir, { recursive: true });
  if (backups.length) {
    const backup = mkdtempSync(path.join(installHome, "before-upgrade-"));
    for (const file of backups) copyFileSync(file, path.join(backup, path.basename(file)));
    receipt.link = Boolean(sameLink && found.get("claude")?.matches);
    say("Previous installation backed up in " + backup);
  }
  const save = () => writeAtomic(receiptPath, JSON.stringify(receipt, null, 2) + "\n", 0o600);
  // Ensure the receipt can be saved before copying anything. Retain progress
  // after each file so a failed later write does not block a clean retry.
  receipt.incomplete = true;
  save();
  for (const [file, source] of sources) {
    const bytes = readFileSync(source);
    writeAtomic(file, bytes, stat(source)!.mode & 0o755);
    receipt.files[file] = digest(bytes);
    save();
  }
  for (const [client, current] of found) {
    const entry = current ?? change(client, "add");
    if (!entry) throw new Error("Missing registration for " + client);
    receipt.clients[client] = { profile: profiles[client], fingerprint: entry.fingerprint };
    save();
    if (client === "claude" && !linkStat) {
      mkdirSync(path.dirname(link), { recursive: true });
      symlinkSync(skillPath, link);
      receipt.link = true;
      save();
    }
    registered.push(client === "claude" ? "Claude Code" : "Codex");
  }
  delete receipt.incomplete;
  save();
  say("Installed: " + serverPath + "\nSkill: " + skillPath);
  if (registered.length) say("Registered with: " + registered.join(", ") + ". Start a new conversation to use Nexting.");
  else say("Add this stdio MCP server to your client manually: node " + serverPath);
  say("Check this installation without starting a model: node '" + serverPath.replaceAll("'", "'\\''") + "' doctor");
  const piExtensionPath = path.join(mcpHome, "nexting-pi-mcp.mjs");
  if (sources.has(piExtensionPath)) {
    say(`Pi (ephemeral, without editing ~/.pi/agent/mcp.json): pi -e '${piExtensionPath.replaceAll("'", "'\\''")}' --skill '${path.join(skillPath, "SKILL.md").replaceAll("'", "'\\''")}'`);
  }
  return result;
}
