import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { codexAppAccountScope } from "../engine/codex-app-account-scope.js";
import { keychainSubprocessDisabledForTests } from "../keychain-test-seam.js";
import { cursorAuthAccessToken } from "../cursor/cursor-official-usage.js";
import { quotaAccountScope, readQuotaDatabase } from "./quota-accounts.js";
import { membership, record, type Membership } from "./quota-membership.js";

type Login = { token?: string; info?: Membership; error?: string };
type LoginDeps = {
  home?: string;
  platform?: NodeJS.Platform;
  readKeychain?: (service: string) => Promise<string | null>;
  claudeToken?: () => Promise<string | null>;
  cursorToken?: () => Promise<string | null>;
};

const security = promisify(execFile);
async function keychain(deps: LoginDeps, service: string): Promise<string | null> {
  if (deps.readKeychain) return deps.readKeychain(service);
  if (deps.home || (deps.platform ?? process.platform) !== "darwin" || keychainSubprocessDisabledForTests()) return null;
  try {
    const { stdout } = await security("/usr/bin/security", ["find-generic-password", "-s", service, "-w"],
      { timeout: 5000, maxBuffer: 512 * 1024, encoding: "utf8" });
    return stdout.trim();
  } catch (error) {
    // 44 means the item does not exist. Access denied is not evidence that a
    // possibly stale file on disk belongs to the current login.
    if ((error as { code?: number }).code === 44) return null;
    throw new Error("keychain_unavailable");
  }
}

async function localText(file: string): Promise<string | undefined> {
  const info = await lstat(file).catch(err => {
    if (err.code !== "ENOENT") throw err;
  });
  if (!info) return;
  if (!info.isFile() || info.size > 512 * 1024) throw new Error("quota_config_unreadable");
  return readFile(file, "utf8");
}

function tokenString(value: unknown): string | undefined {
  return typeof value === "string" && /^[!-~]{1,32768}$/.test(value.trim()) ? value.trim() : undefined;
}

export async function claudeLogin(deps: LoginDeps, home: string, env: NodeJS.ProcessEnv, now: number): Promise<Login> {
  if (deps.claudeToken) return { token: tokenString(await deps.claudeToken()) };
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return { token: tokenString(env.CLAUDE_CODE_OAUTH_TOKEN) };
  const root = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  if (!path.isAbsolute(root)) return { error: "quota_config_unreadable" };
  const stored = path.resolve(root) === path.join(home, ".claude") ? await keychain(deps, "Claude Code-credentials") : null;
  const raw = stored ?? await localText(path.join(root, ".credentials.json"));
  if (!raw) return {};
  const oauth = record(JSON.parse(raw)?.claudeAiOauth);
  const token = tokenString(oauth.accessToken);
  if (!token) return { error: "no_credentials" };
  if (typeof oauth.expiresAt === "number" && oauth.expiresAt <= now) return { error: "token_expired" };
  return { token, info: membership(oauth, "cache") };
}

async function cursorDesktop(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv) {
  const root = platform === "darwin" ? path.join(home, "Library", "Application Support")
    : platform === "win32" ? env.APPDATA || path.join(home, "AppData", "Roaming")
    : env.XDG_CONFIG_HOME || path.join(home, ".config");
  if (!path.isAbsolute(root)) return;
  const file = path.join(root, "Cursor", "User", "globalStorage", "state.vscdb");
  return readQuotaDatabase(file, db => {
    if (!db.prepare("SELECT 1 FROM pragma_table_list WHERE schema='main' AND type='table' AND name='ItemTable'").get()) {
      throw new Error("quota_config_unreadable");
    }
    const rows = db.prepare(`SELECT key, CAST(substr(value, 1, 32769) AS TEXT) AS value FROM ItemTable
      WHERE key IN ('cursorAuth/accessToken', 'cursorAuth/stripeMembershipType', 'cursorAuth/stripeSubscriptionStatus', 'cursorAuth/stripeMembershipAuthId')
      AND (length(value) <= 32768 OR key='cursorAuth/stripeMembershipAuthId') LIMIT 5`).all();
    const data = new Map(rows.map(row => [row.key, row.value]));
    if (data.size !== rows.length) throw new Error("account_ambiguous");
    return {
      token: tokenString(data.get("cursorAuth/accessToken")),
      // A present but unreadable owner must never enable the legacy fallback.
      owner: data.has("cursorAuth/stripeMembershipAuthId") ? data.get("cursorAuth/stripeMembershipAuthId") ?? null : undefined,
      info: membership({ membershipType: data.get("cursorAuth/stripeMembershipType"),
        stripeSubscriptionStatus: data.get("cursorAuth/stripeSubscriptionStatus") }, "cache"),
    };
  });
}

function sameCursorOwner(token: string, owner: unknown): boolean {
  if (typeof owner !== "string" || !/^[A-Za-z0-9_-]{1,200}(?:[|][A-Za-z0-9_-]{1,200})?$/.test(owner)) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) return false;
  try {
    // The token is still validated at the usage endpoint. Its subject is
    // used only to correlate the provider's local membership cache.
    const { sub } = record(JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")));
    return sub === owner;
  } catch { return false; }
}

export async function cursorLogin(deps: LoginDeps, home: string, env: NodeJS.ProcessEnv): Promise<Login> {
  const selected = deps.cursorToken ? await deps.cursorToken() : await keychain(deps, "cursor-access-token");
  let token = tokenString(selected);
  let info: Membership | undefined;
  if ((deps.cursorToken || selected != null) && !token) return {};
  if (!token) {
    for (const dir of [".cursor", ".cursor-agent"]) {
      const raw = await localText(path.join(home, dir, "auth.json"));
      if (raw === undefined) continue;
      token = tokenString(cursorAuthAccessToken(raw));
      if (!token) return { error: "no_credentials" };
      info = membership(JSON.parse(raw), "cache");
      break;
    }
  }
  // Never use a different desktop login when the CLI selects a token, even
  // if the selected token subsequently gets a 401 from the usage endpoint.
  let desktop;
  try { desktop = await cursorDesktop(home, deps.platform ?? process.platform, env); }
  catch (err) { if (!token) throw err; }
  token ??= desktop?.token;
  if (!token) return {};
  const matches = desktop && (desktop.owner !== undefined
    ? sameCursorOwner(token, desktop.owner) : desktop.token === token);
  return { token, info: matches && desktop ? { ...desktop.info, ...info } : info };
}

export async function grokLogin(root: string): Promise<Login> {
  if (!path.isAbsolute(root)) return { error: "quota_config_unreadable" };
  const raw = await localText(path.join(root, "auth.json"));
  if (!raw) return {};
  const entries = Object.values(record(JSON.parse(raw))).map(record).filter(row => tokenString(row.key));
  if (entries.length > 1) return { error: "account_ambiguous" };
  return { token: tokenString(entries[0]?.key) };
}

type CodexLogin = Login & { scope?: string | null; account?: string; user?: string; since?: number };
function codexClaims(token: string) {
  const parts = token.split(".");
  if (parts.length !== 3) return {};
  return record(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")));
}

export async function codexLogin(root: string, desktop: boolean, now: number): Promise<CodexLogin> {
  const config = parseToml(await localText(path.join(root, "config.toml")) ?? "");
  if (config.cli_auth_credentials_store != null && config.cli_auth_credentials_store !== "file") {
    return { error: "codex_account_unverified" };
  }
  const file = path.join(root, "auth.json");
  const meta = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!meta) return {};
  const auth = record(JSON.parse(await localText(file) ?? "{}"));
  const after = await lstat(file);
  if (meta.ino !== after.ino || meta.dev !== after.dev || meta.ctimeMs !== after.ctimeMs || meta.mtimeMs !== after.mtimeMs) {
    return { error: "account_changed" };
  }
  if (auth.OPENAI_API_KEY || auth.auth_mode === "apikey") return {};
  if (auth.auth_mode != null && auth.auth_mode !== "chatgpt") return { error: "codex_account_unverified" };
  const tokens = record(auth.tokens);
  const token = tokenString(tokens.access_token);
  if (!token) return {};
  const claims = codexClaims(token);
  const identity = record(claims["https://api.openai.com/auth"]);
  const account = tokenString(identity.chatgpt_account_id ?? identity.account_id ?? tokens.account_id);
  const user = tokenString(identity.user_id ?? identity.chatgpt_user_id);
  if ((tokens.account_id != null && account !== tokens.account_id) ||
      (identity.account_id != null && account !== identity.account_id) ||
      (identity.chatgpt_user_id != null && user !== identity.chatgpt_user_id)) return { error: "account_changed" };
  const scope = codexAppAccountScope({ authMethod: "chatgpt", authToken: token });
  // Desktop logins must carry both the workspace and paying user. Do not let
  // two users of a team workspace share a cached balance or plan.
  if (desktop && (!scope || !account || !user || typeof claims.exp !== "number")) return { error: "codex_account_unverified" };
  if (typeof claims.exp === "number" && claims.exp * 1000 <= now + 1000) return { error: "token_expired" };
  return { token, account, user, since: meta.mtimeMs, scope: scope ?? quotaAccountScope("Codex", token),
    info: membership({ plan_type: identity.chatgpt_plan_type }, "cache") };
}

export function matchesCodexLogin(login: CodexLogin, payload: unknown): boolean {
  const data = record(payload);
  return (!login.account || [data.account_id, data.chatgpt_account_id].every(id => id == null || id === login.account)) &&
    (!login.user || [data.user_id, data.chatgpt_user_id].every(id => id == null || id === login.user));
}
