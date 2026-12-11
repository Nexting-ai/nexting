import { bridgeStateDir } from "./bridge-profile.js";
/** Machine-local CLI selection. Never part of a bridge/cloud/account config. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { cursorWindowsInvocation } from "./cursor-windows-launcher.js";

export const CLI_ENGINES = ["claude", "codex", "cursor", "grok", "kimi", "dsh", "opencode", "pi", "hermes", "openclaw", "antigravity", "pi-acp"] as const;
export type CliEngine = typeof CLI_ENGINES[number];
export type CliSelection = { mode: "auto" } | { mode: "custom"; path: string; validation?: { fingerprint: string; version: string } };
export type CliConfig = { schemaVersion: 1; revision: string; engines: Partial<Record<CliEngine, CliSelection>> };
export type CliContext = { home?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; systemBinDirs?: readonly string[] };
export type CliResolution = { engine: CliEngine; selection: CliSelection; source: "custom" | "environment" | "automatic"; path: string };
export type CliStatus = {
  engine: CliEngine; selection: CliSelection; source?: CliResolution["source"];
  path?: string; version?: string; valid: boolean; error?: string;
};

export function cliEngine(value: unknown): CliEngine {
  if (typeof value !== "string" || !(CLI_ENGINES as readonly string[]).includes(value)) throw new Error("cli_engine_invalid");
  return value as CliEngine;
}
export function cliConfigPath(ctx: CliContext = {}): string {
  return path.join(bridgeStateDir(ctx.home ?? os.homedir(), ctx.env), "agent-cli-paths.json");
}
function parseSelection(raw: unknown, withValidation = false): CliSelection {
  if (!raw || typeof raw !== "object") throw new Error("cli_config_invalid");
  const row = raw as Record<string, unknown>;
  if (row.mode === "auto") return { mode: "auto" };
  if (row.mode === "custom" && typeof row.path === "string" && row.path.length > 0 && row.path.length <= 4096 && !/[\0\r\n]/.test(row.path)) {
    const proof = row.validation as Record<string, unknown> | undefined;
    const validation = withValidation && proof && typeof proof.fingerprint === "string" && typeof proof.version === "string"
      ? { fingerprint: proof.fingerprint, version: proof.version } : undefined;
    return { mode: "custom", path: row.path, ...(validation ? { validation } : {}) };
  }
  throw new Error("cli_config_invalid");
}
export function readCliConfig(ctx: CliContext = {}): CliConfig {
  let text: string;
  try {
    const file = cliConfigPath(ctx);
    if (fs.statSync(file).size > 64 * 1024) throw new Error("cli_config_invalid");
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { schemaVersion: 1, revision: "0", engines: {} };
    throw new Error("cli_config_unreadable");
  }
  try {
    const raw = JSON.parse(text);
    if (raw.schemaVersion !== 1 || typeof raw.revision !== "string" || !raw.engines || typeof raw.engines !== "object" || Array.isArray(raw.engines)) throw new Error();
    const engines: CliConfig["engines"] = {};
    for (const engine of CLI_ENGINES) if (raw.engines[engine] !== undefined) engines[engine] = parseSelection(raw.engines[engine], true);
    return { schemaVersion: 1, revision: raw.revision, engines };
  } catch { throw new Error("cli_config_invalid"); }
}
export function customCliPath(engine: CliEngine, ctx: CliContext = {}): string | undefined {
  const selection = readCliConfig(ctx).engines[engine];
  return selection?.mode === "custom" ? validateCliFile(selection.path, ctx) : undefined;
}

const ENV_KEYS: Record<CliEngine, string> = {
  claude: "NEXTING_CC_CLAUDE_BIN", codex: "NEXTING_CODEX_BIN", cursor: "NEXTING_CURSOR_AGENT_BIN", grok: "NEXTING_GROK_BIN", kimi: "NEXTING_KIMI_BIN", dsh: "NEXTING_DSH_BIN", opencode: "NEXTING_OPENCODE_BIN", pi: "NEXTING_PI_BIN",
  hermes: "NEXTING_HERMES_BIN", openclaw: "NEXTING_OPENCLAW_BIN", antigravity: "NEXTING_ANTIGRAVITY_BIN", "pi-acp": "NEXTING_PI_ACP_BIN",
};
const COMMANDS: Record<CliEngine, string> = { claude: "claude", codex: "codex", cursor: "cursor-agent", grok: "grok", kimi: "kimi", dsh: "dsh", opencode: "opencode", pi: "pi",
  hermes: "hermes", openclaw: "openclaw", antigravity: "agy", "pi-acp": "pi-acp" };
/** The environment variable that pins one engine's program (an absolute path). */
export function cliEnvironmentKey(engine: CliEngine): string { return ENV_KEYS[engine]; }
/** The command name automatic discovery looks for. */
export function cliCommandName(engine: CliEngine): string { return COMMANDS[engine]; }

/** Fixed fnm current/default aliases only: no shell initialization or version-tree scan.
 * fnm src/config.rs, src/directories.rs and commands/env.rs define this layout.
 */
export function windowsFnmCliCandidates(engine: "claude" | "codex" | "kimi" | "pi", ctx: CliContext = {}): string[] {
  const p = path.win32, home = ctx.home ?? os.homedir(), env = ctx.env ?? process.env;
  const value = (key: string) => Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1];
  const local = (file: string | undefined): file is string => Boolean(file && file.length <= 1024 &&
    p.isAbsolute(file) && !/^[\\/]{2}/.test(file) && !/[\0\r\n]/.test(file));
  const directory = (file: string) => { try { return fs.statSync(file).isDirectory(); } catch { return false; } };
  const modern = p.join(local(value("APPDATA")) ? value("APPDATA")! : p.join(home, "AppData", "Roaming"), "fnm");
  const legacy = p.join(home, ".fnm");
  const configured = value("FNM_DIR");
  const scoopEnv = value("SCOOP");
  const scoop = scoopEnv ? (local(scoopEnv) ? scoopEnv : undefined) : p.join(home, "scoop");
  // Scoop's official fnm manifest sets FNM_DIR=$dir and persists aliases.
  // A GUI/service may predate that environment update, so inspect its fixed current alias too.
  const roots = configured ? (local(configured) ? [configured] : [])
    : [directory(modern) ? modern : directory(legacy) ? legacy : undefined,
       scoop ? p.join(scoop, "apps", "fnm", "current") : undefined];
  const current = value("FNM_MULTISHELL_PATH");
  const bases = [local(current) ? current : undefined, ...roots.filter(local).map(root => p.join(root, "aliases", "default"))];
  return [...new Set(bases.filter(local))].flatMap(base => [p.join(base, `${engine}.exe`), p.join(base, `${engine}.cmd`)]);
}

export function windowsKimiFnmCandidates(ctx: CliContext = {}): string[] {
  return windowsFnmCliCandidates("kimi", ctx);
}
export function windowsPiFnmCandidates(ctx: CliContext = {}): string[] {
  return windowsFnmCliCandidates("pi", ctx);
}

export function cliCandidates(engine: CliEngine, ctx: CliContext = {}): string[] {
  const home = ctx.home ?? os.homedir(), env = ctx.env ?? process.env, platform = ctx.platform ?? process.platform;
  const p = platform === "win32" ? path.win32 : path.posix;
  const name = COMMANDS[engine];
  let legacyCursor: string[] = [];
  if (engine === "cursor") {
    // Older installers recorded a verified private Cursor Agent path. Read
    // only that path; never copy pairing credentials into the selection store.
    try {
      const config = p.join(bridgeStateDir(home, env), "cursor-bridge.json");
      if (fs.statSync(config).size <= 64 * 1024) {
        const candidate: unknown = JSON.parse(fs.readFileSync(config, "utf8")).cursorAgentCommand;
        if (typeof candidate === "string" && p.isAbsolute(candidate)) legacyCursor = [candidate];
      }
    } catch { /* No legacy configured command. */ }
  }
  if (platform === "win32") {
    const bases = [
      ...(engine === "codex" ? [p.join(home, ".codex", "bin")] : []),
      ...(engine === "grok" ? [p.join(home, ".grok", "bin")] : []),
      ...(engine === "kimi" ? [p.join(home, ".kimi-code", "bin")] : []),
      ...(engine === "opencode" ? [p.join(home, ".opencode", "bin")] : []),
      ...(engine === "pi" ? [p.join(home, ".pi", "agent", "bin")] : []),
      ...(engine === "cursor" ? [p.join(env.LOCALAPPDATA || p.join(home, "AppData", "Local"), "cursor-agent")] : []),
      p.join(home, ".local", "bin"),
      p.join(env.APPDATA || p.join(home, "AppData", "Roaming"), "npm"),
      ...(env.PATH ?? env.Path ?? "").split(";"),
    ].filter(Boolean);
    // WindowsApps GUI aliases are not runnable Agent CLIs.
    return [...legacyCursor,
      ...(engine === "opencode" ? [p.join(env.APPDATA || p.join(home, "AppData", "Roaming"), "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe")] : []),
      ...bases.filter(base => !/\\Microsoft\\WindowsApps(?:\\|$)/i.test(base))
      .flatMap(base => [p.join(base, `${name}.exe`), p.join(base, `${name}.cmd`)]),
      ...(engine === "claude" || engine === "codex" || engine === "kimi" || engine === "pi" ? windowsFnmCliCandidates(engine, ctx) : []),
      ...(engine === "pi" ? [p.join(bridgeStateDir(home, env), "pi-cli", "1.5.1", "pi.cmd")] : [])];
  }
  let versions: string[] = [];
  if (engine === "claude") {
    const dir = p.join(home, ".local/share/claude/versions");
    try { versions = fs.readdirSync(dir).sort().reverse().map(name => p.join(dir, name)); } catch { /* optional */ }
  }
  const bundled = engine === "codex" && platform === "darwin" ? [
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    "/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
  ] : [];
  return [
    ...legacyCursor,
    ...bundled,
    ...(engine === "grok" ? [p.join(home, ".grok/bin/grok")] : []),
    ...(engine === "kimi" ? [p.join(home, ".kimi-code/bin/kimi")] : []),
    ...(engine === "opencode" ? [p.join(home, ".opencode/bin/opencode")] : []),
    ...(engine === "hermes" ? [p.join(home, ".hermes/bin/hermes")] : []),
    ...(engine === "openclaw" ? [p.join(home, ".openclaw/bin/openclaw")] : []),
    // Google Antigravity's installer places `agy` in its own home.
    ...(engine === "antigravity" ? [p.join(home, ".paradev/bin/agy")] : []),
    ...(engine === "pi" ? [
      p.join(home, ".pi/agent/bin/pi"),
      ...[env.FNM_DIR, p.join(home, ".local/share/fnm"), p.join(home, "Library/Application Support/fnm"), p.join(home, ".fnm")]
        .filter((root): root is string => typeof root === "string" && p.isAbsolute(root) && root.length <= 1024 && !/[\0\r\n]/.test(root))
        .map(root => p.join(root, "aliases/default/bin/pi")),
      ...(env.FNM_MULTISHELL_PATH && p.isAbsolute(env.FNM_MULTISHELL_PATH) ? [p.join(env.FNM_MULTISHELL_PATH, "bin/pi")] : []),
    ] : []),
    p.join(home, "Library/pnpm", name), p.join(home, ".local/bin", name),
    ...(engine === "cursor" && platform === "darwin" ? [p.join(home, "Library/Application Support/Nexting/CursorAgent/home/.local/bin/cursor-agent")] : []),
    p.join(home, ".npm-global/bin", name), p.join(home, ".volta/bin", name),
    p.join(home, ".bun/bin", name), p.join(home, ".cargo/bin", name),
    ...(ctx.systemBinDirs ?? ["/opt/homebrew/bin", "/usr/local/bin"]).map(dir => p.join(dir, name)), ...versions,
    ...(env.PATH ?? "").split(":").filter(Boolean).map(base => p.join(base, name)),
    ...(engine === "pi" ? [p.join(home, ".nexting/pi-cli/1.5.1/pi")] : []),
  ];
}

/** No shell expansion, flags, app bundles or directories are accepted. */
export function validateCliFile(file: string, ctx: CliContext = {}): string {
  const platform = ctx.platform ?? process.platform;
  const p = platform === "win32" ? path.win32 : path.posix;
  if (!p.isAbsolute(file) || file.length > 4096 || /[\0\r\n]/.test(file)) throw new Error("cli_path_absolute_required");
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch (error) {
    throw new Error((error as NodeJS.ErrnoException).code === "EACCES" ? "cli_permission_denied" : "cli_path_missing");
  }
  if (!stat.isFile()) throw new Error("cli_not_file");
  if (/\.app\/Contents\/MacOS\//i.test(file) && !/CodexCLI\.app\/Contents\/MacOS\//i.test(file)) throw new Error("cli_file_type_invalid");
  if (platform === "win32" && /\\(?:Microsoft\\WindowsApps|Programs\\(?:Codex|Cursor)|AnthropicClaude)\\/i.test(file)) throw new Error("cli_file_type_invalid");
  if (platform === "win32" && !/\.(exe|cmd)$/i.test(file)) throw new Error("cli_file_type_invalid");
  try { fs.accessSync(file, platform === "win32" ? fs.constants.R_OK : fs.constants.X_OK); }
  catch { throw new Error("cli_not_executable"); }
  return file;
}

export function resolveCli(engine: CliEngine, ctx: CliContext = {}): CliResolution {
  const selection = readCliConfig(ctx).engines[engine] ?? { mode: "auto" as const };
  if (selection.mode === "custom") return { engine, selection, source: "custom", path: validateCliFile(selection.path, ctx) };
  const override = (ctx.env ?? process.env)[ENV_KEYS[engine]];
  if (override) return { engine, selection, source: "environment", path: validateCliFile(override, ctx) };
  for (const candidate of cliCandidates(engine, ctx)) {
    try {
      const file = validateCliFile(candidate, ctx);
      // Skip stale npm shims so discovery can continue to the next candidate.
      if (engine === "claude" || engine === "codex" || engine === "kimi" || engine === "pi" || engine === "pi-acp" || engine === "openclaw") cliInvocation(file, [], ctx);
      return { engine, selection, source: "automatic", path: file };
    }
    catch { /* Automatic discovery may skip missing/unusable installations. */ }
  }
  throw new Error("cli_not_found");
}

export type CliInvocation = { command: string; args: string[]; env?: NodeJS.ProcessEnv; identityFiles?: string[]; launcherEngine?: CliEngine };
/** npm's batch shim is data, never a shell program. Unknown wrappers fail closed. */
export function cliInvocation(file: string, args: string[], ctx: CliContext = {}): CliInvocation {
  if ((ctx.platform ?? process.platform) !== "win32") return { command: file, args };
  const basename = path.win32.basename(file).toLowerCase();
  if (basename === "agent.exe") {
    const env = ctx.env ?? process.env;
    const grokHome = env.GROK_HOME ?? path.win32.join(ctx.home ?? os.homedir(), ".grok");
    const bin = path.win32.join(grokHome, "bin");
    if (!path.win32.isAbsolute(bin) || path.win32.normalize(path.win32.dirname(file)).toLowerCase() !== bin.toLowerCase()) {
      throw new Error("cli_shim_unsupported");
    }
    const command = validateCliFile(path.win32.join(bin, "grok.exe"), ctx);
    return { command, args, identityFiles: [command], launcherEngine: "grok" };
  }
  if (!/\.cmd$/i.test(file)) return { command: file, args };
  let script: string;
  try {
    if (fs.statSync(file).size > 64 * 1024) throw new Error();
    const text = fs.readFileSync(file, "utf8");
    const cursor = cursorWindowsInvocation(file, text, args, ctx.env ?? process.env);
    if (cursor) return cursor;
    // Current Claude Code npm releases expose a native executable as the bin.
    // Read only the canonical target from the generated wrapper, never run CMD.
    if (path.win32.basename(file).toLowerCase() === "claude.cmd" &&
        /^"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude\.exe"[ \t]+%\*[ \t]*$/im.test(text)) {
      const command = path.win32.join(path.win32.dirname(file), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
      validateCliFile(command, ctx);
      return { command, args, identityFiles: [command], launcherEngine: "claude" };
    }
    if (basename === "agent.cmd") throw new Error();
    const match = text.match(/"%dp0%[\\/]([^"\r\n]+\.(?:c?js|mjs))"\s+%\*/i);
    if (!match || !/node_modules[\\/]/i.test(match[1]) || /[%!]/.test(match[1])) throw new Error();
    script = path.win32.resolve(path.win32.dirname(file), match[1]);
    if (!fs.statSync(script).isFile()) throw new Error();
  } catch { throw new Error("cli_shim_unsupported"); }
  const adjacentNode = path.win32.join(path.win32.dirname(file), "node.exe");
  const command = fs.existsSync(adjacentNode) ? adjacentNode : process.execPath;
  return { command, args: [script, ...args], env: { ...(ctx.env ?? process.env), ELECTRON_RUN_AS_NODE: "1" } };
}

function identifyCli(engine: CliEngine, output: string): boolean {
  const patterns: Record<CliEngine, RegExp> = {
    claude: /claude\s*(?:code)?/i, codex: /codex(?:-cli)?/i,
    cursor: /cursor(?:[- ]agent)?/i, grok: /grok/i, kimi: /kimi(?:[- ]code)?/i, dsh: /deepseek(?:[- ]harness)?|\bdsh\b/i, opencode: /opencode/i, pi: /^pi(?:\s+\d+\.\d+| - AI coding assistant)/im,
    hermes: /hermes/i, openclaw: /openclaw/i, antigravity: /antigravity|\bagy\b/i, "pi-acp": /pi-acp|\bacp\b/i,
  };
  return patterns[engine].test(output);
}
function probeError(error: unknown): Error {
  const err = error as NodeJS.ErrnoException & { killed?: boolean };
  return new Error(err.code === "ETIMEDOUT" || err.killed ? "cli_probe_timeout" : err.code === "EACCES" || err.code === "EPERM" ? "cli_not_executable" : "cli_probe_failed");
}
function cliErrorCode(error: unknown): string {
  if (error instanceof Error && /^cli_[a-z_]+$/.test(error.message)) return error.message;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return "cli_path_missing";
  if (code === "EACCES" || code === "EPERM") return "cli_permission_denied";
  return "cli_probe_failed";
}
async function output(file: string, args: string[], ctx: CliContext): Promise<string> {
  const invocation = cliInvocation(file, args, ctx);
  return new Promise((resolve, reject) => {
    try {
      execFile(invocation.command, invocation.args, {
        env: { ...(invocation.env ?? ctx.env ?? process.env), NO_COLOR: "1" },
        timeout: 4000, killSignal: "SIGKILL", maxBuffer: 128 * 1024, windowsHide: true,
      }, (error, stdout, stderr) => error ? reject(probeError(error)) : resolve(`${stdout}\n${stderr}`.trim()));
    } catch (error) {
      // Windows ACL denial can throw synchronously instead of invoking the
      // callback. Keep it on the same bounded, user-facing error path.
      reject(probeError(error));
    }
  });
}
const validated = new Map<string, string>();
function engineInvocation(engine: CliEngine, file: string, ctx: CliContext): CliInvocation {
  const invocation = cliInvocation(file, [], ctx);
  if (invocation.launcherEngine && invocation.launcherEngine !== engine) throw new Error("cli_engine_mismatch");
  return invocation;
}

function fingerprint(engine: CliEngine, file: string, ctx: CliContext): string {
  // Integer nanoseconds are shared with the native Darwin reader. Floating
  // millisecond formatting cannot serve as a cross-language identity contract.
  const stamp = (name: string) => { const stat = fs.statSync(name, { bigint: true }); return `${fs.realpathSync(name)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`; };
  const invocation = engineInvocation(engine, file, ctx);
  const extra = invocation.identityFiles ?? (invocation.command !== file ? [invocation.args[0]] : []);
  return `v1:${engine}:${stamp(file)}${extra.map(name => `:${stamp(name)}`).join("")}`;
}
function remember(key: string, version: string) {
  if (validated.size >= 64) validated.clear();
  validated.set(key, version);
}
async function fileDigest(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** Classifies the file a Windows shell found, without invoking either vendor. */
export async function inspectWindowsAgentEntrypoint(file: string, ctx: CliContext): Promise<"cursor" | "grok" | undefined> {
  const basename = path.win32.basename(file).toLowerCase();
  if (basename === "agent.ps1") {
    const cmd = path.win32.join(path.win32.dirname(file), "agent.cmd");
    return cliInvocation(validateCliFile(cmd, ctx), [], ctx).launcherEngine === "cursor" ? "cursor" : undefined;
  }
  if (basename !== "agent.cmd" && basename !== "agent.exe") return;
  const invocation = cliInvocation(validateCliFile(file, ctx), [], ctx);
  if (invocation.launcherEngine === "cursor") return "cursor";
  if (invocation.launcherEngine === "grok" && await fileDigest(file) === await fileDigest(invocation.command)) return "grok";
}

export async function probeCli(engine: CliEngine, file: string, ctx: CliContext = {}): Promise<string> {
  validateCliFile(file, ctx);
  const key = fingerprint(engine, file, ctx);
  const cached = validated.get(key);
  if (cached !== undefined) return cached;
  const invocation = engineInvocation(engine, file, ctx);
  const grokAlias = invocation.launcherEngine === "grok";
  if (grokAlias) {
    if (await fileDigest(file) !== await fileDigest(invocation.command)) throw new Error("cli_engine_mismatch");
    if (key !== fingerprint(engine, file, ctx)) throw new Error("cli_changed_during_check");
  }
  const version = await output(file, ["--version"], ctx);
  if (grokAlias ? !/^grok\s+\d+\.\d+\.\d+\b/i.test(version)
    : !identifyCli(engine, version) && !identifyCli(engine, await output(file, ["--help"], ctx))) throw new Error("cli_engine_mismatch");
  if (key !== fingerprint(engine, file, ctx)) throw new Error("cli_changed_during_check");
  const display = version.split(/\r?\n/)[0].replace(/[\x00-\x1f\x7f]/g, "").slice(0, 160);
  remember(key, display);
  return display;
}

/** Called immediately before a new CLI child. Existing children are untouched. */
export function resolveCliForLaunch(engine: CliEngine, ctx: CliContext = {}): string {
  const resolved = resolveCli(engine, ctx);
  if (resolved.selection.mode === "custom") {
    // A version subprocess must never block a live bridge's event loop. The
    // explicit settings save verified this exact file (and npm target). If it
    // changed, keep existing children alive and ask for Check and save again.
    if (resolved.selection.validation?.fingerprint !== fingerprint(engine, resolved.path, ctx)) throw new Error("cli_recheck_required");
  }
  // Validate shim support here too, before a caller can silently choose a fallback.
  engineInvocation(engine, resolved.path, ctx);
  return resolved.path;
}

export async function inspectCli(engine: CliEngine, ctx: CliContext = {}): Promise<CliStatus> {
  let selection: CliSelection = { mode: "auto" };
  let resolved: CliResolution | undefined;
  try {
    selection = readCliConfig(ctx).engines[engine] ?? selection;
    resolved = resolveCli(engine, ctx);
    if (selection.mode === "custom" && selection.validation?.fingerprint !== fingerprint(engine, resolved.path, ctx)) throw new Error("cli_recheck_required");
    const version = selection.mode === "custom" ? selection.validation!.version : await probeCli(engine, resolved.path, ctx);
    return { ...resolved, valid: true, version };
  } catch (error) {
    return { ...(resolved ?? (selection.mode === "custom" ? { path: selection.path, source: "custom" as const } : {})), engine, selection, valid: false, error: cliErrorCode(error) };
  }
}

export async function saveCliSelection(engine: CliEngine, selection: CliSelection, expectedRevision: string, ctx: CliContext = {}): Promise<CliConfig> {
  const selected = parseSelection(selection);
  if (selected.mode === "custom") {
    const version = await probeCli(engine, selected.path, ctx);
    const signature = fingerprint(engine, selected.path, ctx);
    if (!validated.has(signature)) throw new Error("cli_changed_during_check");
    selected.validation = { fingerprint: signature, version };
  }
  // No awaits from compare through rename: stale clients cannot overwrite a newer save.
  const current = readCliConfig(ctx);
  if (current.revision !== expectedRevision) throw new Error("cli_config_conflict");
  const next: CliConfig = { schemaVersion: 1, revision: randomUUID(), engines: { ...current.engines, [engine]: selected } };
  const destination = cliConfigPath(ctx);
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temp = `${destination}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, destination);
  } finally { try { fs.unlinkSync(temp); } catch { /* renamed or never created */ } }
  return next;
}
