/** What the standalone computer can say about each Agent before it starts
 * one: is the program there, is it signed in, may it leave this computer.
 *
 * Every check is local and cheap. Nothing here starts an Agent, calls a
 * model, contacts a network or reads a credential's value: sign-in is judged
 * only by the existence of the Agent's own credential file, Keychain item or
 * environment variable. Where an Agent has no reliable local signal the
 * answer is "unknown", never a guess. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SELF_HOSTED_STATE_ENV } from "../bridge-profile.js";
import { resolveCli, cliEnvironmentKey, cliCommandName, type CliEngine, type CliResolution } from "../cli-paths.js";
import { egressFixCommands, egressUnknownReason, probeEngineEgress, type EgressEngine, type EngineEgress } from "../engine-egress.js";

export const COMPUTER_AGENTS = [
  { id: "cc", name: "Claude Code", cli: "claude", egress: "claude" },
  { id: "codex", name: "Codex", cli: "codex", egress: "codex" },
  { id: "cursor", name: "Cursor", cli: "cursor", egress: "cursor" },
  { id: "grok", name: "Grok Build", cli: "grok", egress: "grok" },
  { id: "opencode", name: "OpenCode", cli: "opencode" },
  { id: "kimi", name: "Kimi Code", cli: "kimi" },
  { id: "hermes", name: "Hermes", cli: "hermes" },
  { id: "openclaw", name: "OpenClaw", cli: "openclaw" },
  { id: "dsh", name: "DeepSeek Harness", cli: "dsh" },
  // Pi connects through its pi-acp adapter; Antigravity through `agy`.
  { id: "pi", name: "Pi", cli: "pi-acp" },
  { id: "antigravity", name: "Antigravity", cli: "antigravity" },
] as const satisfies readonly { id: string; name: string; cli: CliEngine; egress?: EgressEngine }[];
export type ComputerAgentId = typeof COMPUTER_AGENTS[number]["id"];
export type ComputerAgent = typeof COMPUTER_AGENTS[number];

export function computerAgent(id: string): ComputerAgent | undefined {
  return COMPUTER_AGENTS.find(agent => agent.id === id);
}

export type SignInState = "signed_in" | "login_required" | "unknown";
export type SignIn = { state: SignInState; signal?: string };

export type ReadinessContext = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Override fixed Unix system directories (e.g. Homebrew) for isolated tests. */
  systemBinDirs?: readonly string[];
  /** Existence only. Default: fs.statSync. */
  exists?: (file: string) => boolean;
  /** True/false when the login Keychain has a generic-password item with this
   * service name; null when it cannot be asked. Never reads the secret. */
  keychainHas?: (service: string) => boolean | null;
  /** Parsed top-level keys of a small JSON settings file, never values. */
  jsonKeys?: (file: string) => { keys: string[]; envKeys: string[] } | null;
  /** Small non-secret text file (a CLI's config.toml). */
  readText?: (file: string) => string | null;
};

function defaultExists(file: string): boolean {
  try { fs.statSync(file); return true; } catch { return false; }
}
/** `security find-generic-password -s <service>` without `-w` prints only the
 * item's attributes and never triggers a Keychain access prompt. */
function defaultKeychainHas(service: string): boolean | null {
  try {
    execFileSync("/usr/bin/security", ["find-generic-password", "-s", service], { stdio: "ignore", timeout: 3000 });
    return true;
  } catch (error) {
    // 44 = errSecItemNotFound. Anything else means the question failed.
    return (error as { status?: number }).status === 44 ? false : null;
  }
}
function defaultJsonKeys(file: string): { keys: string[]; envKeys: string[] } | null {
  try {
    if (fs.statSync(file).size > 1024 * 1024) return null;
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const env = (value as Record<string, unknown>).env;
    return {
      keys: Object.keys(value),
      envKeys: env && typeof env === "object" && !Array.isArray(env) ? Object.keys(env) : [],
    };
  } catch { return null; }
}
function defaultReadText(file: string): string | null {
  try { return fs.statSync(file).size > 256 * 1024 ? null : fs.readFileSync(file, "utf8"); } catch { return null; }
}

function signIn(state: SignInState, signal?: string): SignIn { return signal ? { state, signal } : { state }; }

/** Local evidence that the Agent's own login exists. */
export function checkSignIn(id: ComputerAgentId, ctx: ReadinessContext = {}): SignIn {
  const home = ctx.home ?? os.homedir(), env = ctx.env ?? process.env, platform = ctx.platform ?? process.platform;
  const exists = ctx.exists ?? defaultExists;
  const keychainHas = ctx.keychainHas ?? (platform === "darwin" ? defaultKeychainHas : () => null);
  const jsonKeys = ctx.jsonKeys ?? defaultJsonKeys;
  const readText = ctx.readText ?? defaultReadText;
  const set = (...names: string[]) => names.find(name => typeof env[name] === "string" && env[name]!.trim() !== "");
  const dir = (variable: string, fallback: string) => {
    const value = env[variable];
    return value && path.isAbsolute(value) ? value : fallback;
  };
  switch (id) {
    case "cc": {
      const variable = set("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN");
      if (variable) return signIn("signed_in", `environment ${variable}`);
      const config = dir("CLAUDE_CONFIG_DIR", path.join(home, ".claude"));
      if (exists(path.join(config, ".credentials.json"))) return signIn("signed_in", "credentials file");
      // A locked Keychain, a privacy refusal or a missing `security` tool
      // answers null: that proves nothing either way.
      let keychainInconclusive = false;
      for (const service of ["Claude Code-credentials", "Claude Code"]) {
        const found = keychainHas(service);
        if (found === true) return signIn("signed_in", "Keychain item");
        if (found === null) keychainInconclusive = true;
      }
      // A provider key or key helper in Claude's own settings also signs in.
      for (const name of ["settings.json", "settings.local.json"]) {
        const settings = jsonKeys(path.join(config, name));
        if (settings && (settings.keys.includes("apiKeyHelper") ||
            settings.envKeys.some(key => key === "ANTHROPIC_API_KEY" || key === "ANTHROPIC_AUTH_TOKEN"))) {
          return signIn("signed_in", "settings");
        }
      }
      if (platform === "darwin") return keychainInconclusive ? signIn("unknown") : signIn("login_required");
      return platform === "linux" ? signIn("login_required") : signIn("unknown");
    }
    case "codex": {
      const codexHome = dir("CODEX_HOME", path.join(home, ".codex"));
      if (exists(path.join(codexHome, "auth.json"))) return signIn("signed_in", "auth file");
      // Keyring storage keeps no file; an API key in the environment may work.
      const config = readText(path.join(codexHome, "config.toml")) ?? "";
      if (/^\s*cli_auth_credentials_store\s*=\s*"(?:keyring|auto)"/m.test(config) || set("OPENAI_API_KEY", "CODEX_API_KEY")) return signIn("unknown");
      return signIn("login_required");
    }
    case "cursor": {
      const variable = set("CURSOR_API_KEY");
      if (variable) return signIn("signed_in", `environment ${variable}`);
      const keychain = platform === "darwin" ? keychainHas("cursor-access-token") : null;
      if (keychain === true) return signIn("signed_in", "Keychain item");
      return keychain === false ? signIn("login_required") : signIn("unknown");
    }
    case "grok": {
      const variable = set("XAI_API_KEY", "GROK_API_KEY");
      if (variable) return signIn("signed_in", `environment ${variable}`);
      const grokHome = dir("GROK_HOME", path.join(home, ".grok"));
      return exists(path.join(grokHome, "auth.json")) ? signIn("signed_in", "auth file") : signIn("login_required");
    }
    case "opencode": {
      const data = dir("XDG_DATA_HOME", path.join(home, ".local", "share"));
      // Providers can also come from environment keys or opencode.json.
      return exists(path.join(data, "opencode", "auth.json")) ? signIn("signed_in", "auth file") : signIn("unknown");
    }
    case "kimi": {
      const variable = set("KIMI_API_KEY", "MOONSHOT_API_KEY");
      if (variable) return signIn("signed_in", `environment ${variable}`);
      for (const base of [".kimi-code", ".kimi"]) {
        if (exists(path.join(home, base, "credentials", "kimi-code.json"))) return signIn("signed_in", "credentials file");
      }
      return signIn("unknown");
    }
    case "hermes": {
      const hermesHome = dir("HERMES_HOME", path.join(home, ".hermes"));
      if (exists(path.join(hermesHome, "auth.json"))) return signIn("signed_in", "auth file");
      if (exists(path.join(hermesHome, ".env"))) return signIn("signed_in", "provider keys file");
      return signIn("unknown");
    }
    case "pi": {
      const agentDir = dir("PI_CODING_AGENT_DIR", path.join(home, ".pi", "agent"));
      return exists(path.join(agentDir, "auth.json")) ? signIn("signed_in", "auth file") : signIn("unknown");
    }
    case "dsh": {
      const variable = set("DEEPSEEK_API_KEY");
      return variable ? signIn("signed_in", `environment ${variable}`) : signIn("unknown");
    }
    case "antigravity": {
      if (exists(path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"))) return signIn("signed_in", "auth file");
      if (exists(path.join(home, ".paradev", "auth-token.enc"))) return signIn("signed_in", "auth file");
      const variable = set("GEMINI_API_KEY", "GOOGLE_API_KEY");
      return variable ? signIn("signed_in", `environment ${variable}`) : signIn("unknown");
    }
    case "openclaw":
      // OpenClaw keeps provider profiles in its own database: no file signal.
      return signIn("unknown");
  }
}

export type AgentState = "ready" | "not_installed" | "login_required" | "blocked";
export type AgentReadiness = {
  engine: ComputerAgentId;
  name: string;
  state: AgentState;
  signIn: SignInState;
  /** Program that will run; absent when not installed. */
  program?: string;
  programSource?: CliResolution["source"];
  /** Machine-readable cause: `cli_not_found`, `login_required`,
   * `egress_<evidence>_<reason>`, `cli_*` validation codes. */
  reason?: string;
  /** One plain-English sentence for the computer screen. */
  detail?: string;
  /** Commands or steps that resolve it. */
  fix?: string[];
};

export type ReadinessOptions = ReadinessContext & {
  /** Resolve the network exit for an egress-guarded engine. */
  egress?: (engine: EgressEngine) => EngineEgress;
};

function programHint(agent: ComputerAgent): string {
  return `Install ${agent.name}, or set ${cliEnvironmentKey(agent.cli)} to the full path of \`${cliCommandName(agent.cli)}\`.`;
}

/** The whole answer for one Agent, strongest blocker first: not installed,
 * network exit unknown (fail closed), then not signed in. */
export function agentReadiness(id: ComputerAgentId, options: ReadinessOptions = {}): AgentReadiness {
  const agent = computerAgent(id)!;
  const base = { engine: agent.id, name: agent.name };
  let resolved: CliResolution;
  try {
    resolved = resolveCli(agent.cli, { home: options.home, env: options.env, platform: options.platform, systemBinDirs: options.systemBinDirs });
  } catch (error) {
    const code = error instanceof Error && /^cli_[a-z_]+$/.test(error.message) ? error.message : "cli_not_found";
    return { ...base, state: "not_installed", signIn: "unknown", reason: code,
      detail: code === "cli_not_found" ? `\`${cliCommandName(agent.cli)}\` was not found on this computer.`
        : `The program chosen for ${agent.name} cannot be used (${code}).`,
      fix: [programHint(agent)] };
  }
  const found = { program: resolved.path, programSource: resolved.source };
  const login = checkSignIn(agent.id, options);
  if ("egress" in agent && options.egress) {
    const egress = options.egress(agent.egress);
    if (!egress.ok) {
      const fix = egressFixCommands(agent.egress);
      return { ...base, ...found, state: "blocked", signIn: login.state,
        reason: `egress_${egress.evidence}_${egress.reason}`.replace(/-/g, "_"),
        detail: `Network exit unknown: ${egressUnknownReason(agent.egress, egress.evidence, egress.reason)}.`,
        fix: [egress.evidence === "live-agent" ? `Keep only the ${agent.name} you normally use running.` : `Open ${agent.name} once the way you usually do, then start this again.`,
          `Or name its proxy: ${fix.proxy}`, `Or, if it really uses no proxy: ${fix.direct}`] };
    }
  }
  if (login.state === "login_required") {
    return { ...base, ...found, state: "login_required", signIn: "login_required", reason: "login_required",
      detail: `Sign in once in ${agent.name} on this computer.`, fix: [`Open ${agent.name} and sign in, then start this again.`] };
  }
  return { ...base, ...found, state: "ready", signIn: login.state };
}

/** Egress probe for one engine as its self-hosted bridge would see it: the
 * engine's explicit policy file comes from its own bridge state directory,
 * never from the managed product's `~/.nexting`. */
export function probeSelfHostedEgress(engine: EgressEngine, stateDirectory: string,
  probe: (engine: EgressEngine) => EngineEgress = defaultProbe): EngineEgress {
  if (!path.isAbsolute(stateDirectory)) throw new Error("selfhost_state_directory_must_be_absolute");
  const previous = process.env[SELF_HOSTED_STATE_ENV];
  process.env[SELF_HOSTED_STATE_ENV] = stateDirectory;
  try { return probe(engine); }
  finally {
    if (previous === undefined) delete process.env[SELF_HOSTED_STATE_ENV];
    else process.env[SELF_HOSTED_STATE_ENV] = previous;
  }
}
let codexResolver: ((options: { policy: object }) => EngineEgress) | undefined;
/** Codex mirrors a running Codex desktop app-server first, like its bridge. */
export async function loadCodexEgressResolver(): Promise<void> {
  codexResolver ??= (await import("../codex-daemon-transport.js")).resolveCodexEngineEgress;
}
function defaultProbe(engine: EgressEngine): EngineEgress {
  if (engine === "codex" && codexResolver) return codexResolver({ policy: {} });
  return probeEngineEgress(engine, {});
}

/** Policy file each guarded engine reads its explicit exit from. */
export const EGRESS_POLICY_FILE: Record<"claude" | "codex" | "cursor" | "grok", string> = {
  claude: "cc-bridge.json", codex: "codex-bridge.json", cursor: "cursor-bridge.json", grok: "grok-bridge.json",
};

/** Explicit network exit for one engine of the standalone computer. */
export type EgressChoice = { direct: true } | { proxy: string } | { clear: true };
export function egressPolicyFor(choice: EgressChoice): { engineEnv?: Record<string, string>; engineEgress?: "direct" } {
  if ("clear" in choice) return {};
  if ("direct" in choice) return { engineEgress: "direct" };
  let url: URL;
  try { url = new URL(choice.proxy); } catch { throw new Error("egress_proxy_url_invalid"); }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol) || !url.hostname) throw new Error("egress_proxy_protocol_unsupported");
  const proxy = choice.proxy.trim();
  return { engineEnv: { https_proxy: proxy, http_proxy: proxy, all_proxy: proxy } };
}

/** Merge an explicit choice into the engine's policy file (owner-only,
 * atomic). Other keys in the file are kept. */
export function writeEgressChoice(stateDirectory: string, engine: keyof typeof EGRESS_POLICY_FILE, choice: EgressChoice): string {
  const file = path.join(stateDirectory, EGRESS_POLICY_FILE[engine]);
  let current: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("egress_policy_unreadable");
  }
  delete current.engineEnv; delete current.engineEgress;
  const next = { ...current, ...egressPolicyFor(choice) };
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { try { fs.unlinkSync(temp); } catch { /* renamed */ } }
  return file;
}

/** Fields sent to the paired phone: codes only, no paths or account data. */
export type PhoneReadiness = { state: AgentState; signIn: SignInState; reason?: string };
export function phoneReadiness(readiness: AgentReadiness): PhoneReadiness {
  return { state: readiness.state, signIn: readiness.signIn, ...(readiness.reason ? { reason: readiness.reason } : {}) };
}
