import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { codexAppAccountScope } from "./codex-app-account-scope.js";

export type CodexAccountFailure = "codex_account_changed" | "codex_account_unverified" | "codex_login_required" | "codex_account_syncing";
export const CODEX_ACCOUNT_FAILURES: readonly string[] = ["codex_account_changed", "codex_account_unverified", "codex_login_required", "codex_account_syncing"];
export function codexAccountMessage(code: CodexAccountFailure, english = false): string {
  const messages = {
    codex_account_changed: ["准备发送时 Codex 账号发生了切换，原文已保留。请重试，用当前所选账号继续这场任务。", "Codex account changed while preparing this message. Your text was kept. Retry to continue this task with the currently selected account."],
    codex_account_unverified: ["暂时无法核实当前 Codex 登录。请检查这台电脑的官方 App 登录状态，再重试这条消息；原文已保留。", "The current Codex login could not be verified. Check the login in the official app on this computer, then retry this message. Your text was kept."],
    codex_login_required: ["Codex 登录需要更新。请在这台电脑的官方 Codex 中完成登录，Nexting 会自动跟随；不会自动重发原任务。", "Update your login in the official Codex app on this computer. Nexting will follow automatically; the original task will not be resent."],
    codex_account_syncing: ["正在同步 Codex 登录。原文已保留，请稍后重试。", "Codex login is synchronizing. Your message was kept; retry shortly."],
  };
  return messages[code][english ? 1 : 0];
}

/** Credentials never leave the local bridge/runtime connection. In particular,
 * no refresh token is exposed to a managed worker or written to its home. */
export type CodexAccountSnapshot = {
  scope: string;
  epoch: string;
  credential: string;
  accessToken: string;
  accountId: string;
  desktopReadIdentity: string;
  planType?: string;
};
export type AccountRead = { account: CodexAccountSnapshot | null; error: CodexAccountFailure | null; epoch: string };
export type SavedCodexQueueItem = { writePending?: true; id: string; text: string; clientUserMessageId?: string; createdAt: string; accountEpoch?: string; blockedReason?: CodexAccountFailure };
export class CodexAccountRefusal extends Error {
  constructor(readonly code: CodexAccountFailure) { super(code); }
}
type Ledger = { version: 1; threads: Record<string, string>; queues: Record<string, SavedCodexQueueItem[]> };

export class CodexAccountFollower {
  private epoch = randomUUID();
  private identity: string | null | undefined;
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private watcher: fs.FSWatcher | undefined;
  private lastSignal = "";
  private ledger: Ledger;
  private ledgerReadable = true;
  private readonly authFile: string;
  constructor(private readonly opts: {
    home?: string;
    ledgerFile?: string;
    readAuth?: () => string;
    readConfig?: () => string;
    now?: () => number;
    pollMs?: number;
  } = {}) {
    this.authFile = path.join(opts.home ?? os.homedir(), ".codex", "auth.json");
    this.ledger = { version: 1, threads: Object.create(null), queues: Object.create(null) };
    if (opts.ledgerFile) {
      try {
        const value = JSON.parse(fs.readFileSync(opts.ledgerFile, "utf8"));
        if (value.version !== 1 || !value.threads || !value.queues || Array.isArray(value.threads) || Array.isArray(value.queues)) throw new Error("invalid ledger");
        if (typeof value.threads !== "object" || typeof value.queues !== "object"
          || Object.entries(value.threads).some(([key, scope]) => !key || typeof scope !== "string" || !scope)
          || Object.values(value.queues).some(rows => !Array.isArray(rows) || rows.some(row => !row || typeof row.id !== "string" || typeof row.text !== "string" || typeof row.createdAt !== "string"))) throw new Error("invalid ledger");
        this.ledger = { version: 1, threads: Object.assign(Object.create(null), value.threads), queues: Object.assign(Object.create(null), value.queues) };
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.ledgerReadable = false; }
    }
  }

  current(): AccountRead {
    let account: CodexAccountSnapshot | null = null;
    let error: CodexAccountFailure | null = null;
    try {
      let config = "";
      try { config = this.opts.readConfig ? this.opts.readConfig() : fs.readFileSync(path.join(path.dirname(this.authFile), "config.toml"), "utf8"); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      // auto/keyring/ephemeral cannot be proven by a stale file left on disk.
      if (/^\s*cli_auth_credentials_store\s*=\s*["'](?:auto|keyring|ephemeral)["']/m.test(config)) throw new Error("unverified store");
      const raw = this.opts.readAuth ? this.opts.readAuth() : fs.readFileSync(this.authFile, "utf8");
      const auth = JSON.parse(raw);
      if ((auth.auth_mode != null && auth.auth_mode !== "chatgpt") || auth.OPENAI_API_KEY) throw new Error("unverified auth mode");
      const accessToken = auth?.tokens?.access_token;
      const scope = codexAppAccountScope({ authMethod: "chatgpt", authToken: accessToken });
      if (!scope || typeof accessToken !== "string") throw new Error("unverified identity");
      const claims = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString("utf8"));
      const identity = claims["https://api.openai.com/auth"];
      const accountId = identity.chatgpt_account_id ?? identity.account_id;
      if (auth.tokens.account_id && auth.tokens.account_id !== accountId) throw new Error("inconsistent identity");
      if (typeof claims.exp !== "number" || claims.exp * 1000 <= (this.opts.now ?? Date.now)() + 1000) error = "codex_login_required";
      const desktopReadIdentity = createHash("sha256").update(JSON.stringify([
        "chatgpt", accountId, identity.user_id ?? identity.chatgpt_user_id,
      ])).digest("hex");
      account = { scope, epoch: this.epoch, accessToken, accountId, desktopReadIdentity,
        credential: createHash("sha256").update(accessToken).digest("hex"),
        ...(typeof identity.chatgpt_plan_type === "string" ? { planType: identity.chatgpt_plan_type } : {}) };
    } catch (e) { error = (e as NodeJS.ErrnoException).code === "ENOENT" ? "codex_login_required" : "codex_account_unverified"; }
    const identity = account?.scope ?? null;
    if (identity !== this.identity) { this.identity = identity; this.epoch = randomUUID(); }
    if (account) account.epoch = this.epoch;
    return { account, error, epoch: this.epoch };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    if (!this.timer) {
      const check = () => {
        const read = this.current();
        const signal = `${read.epoch}:${read.account?.credential ?? ""}:${read.error ?? ""}`;
        if (signal === this.lastSignal) return;
        this.lastSignal = signal;
        for (const fn of this.listeners) fn();
      };
      this.timer = setInterval(check, this.opts.pollMs ?? 2000);
      this.timer.unref?.();
      // Watch the directory: official login can replace auth.json by rename.
      if (!this.opts.readAuth) try { this.watcher = fs.watch(path.dirname(this.authFile), { persistent: false }, (_event, file) => { if (!file || file === "auth.json") check(); }); this.watcher.on("error", () => {}); } catch { /* polling also covers a missing directory */ }
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) { clearInterval(this.timer); this.timer = undefined; this.watcher?.close(); this.watcher = undefined; }
    };
  }

  // Desktop owns its thread and credentials. A local historical binding is
  // diagnostic, not permission to continue it. Fence this operation, not the
  // lifetime of a local transcript.
  guard(_thread: string, expectedEpoch = this.current().epoch): () => void {
    const check = () => {
      const read = this.current();
      const error = read.epoch !== expectedEpoch ? "codex_account_changed" : read.error;
      if (error) throw new CodexAccountRefusal(error);
    };
    check();
    return check;
  }

  binding(thread: string): string | null { return this.ledgerReadable && Object.hasOwn(this.ledger.threads, thread) ? this.ledger.threads[thread] : null; }
  bind(thread: string, scope: string): boolean {
    const current = this.current();
    if (!this.ledgerReadable || current.error || current.account?.scope !== scope) return false;
    const previous = this.ledger.threads[thread];
    this.ledger.threads[thread] = scope;
    if (this.save()) return true;
    if (previous) this.ledger.threads[thread] = previous; else delete this.ledger.threads[thread];
    return false;
  }
  queue(thread: string): SavedCodexQueueItem[] {
    const rows = this.ledger.queues[thread];
    if (!this.ledgerReadable || !Array.isArray(rows)) return [];
    // Restart restores the text, never the permission to execute an old queue.
    return rows.filter(row => typeof row?.text === "string" && typeof row.id === "string").map(row => ({ ...row, blockedReason: "codex_account_changed" }));
  }
  saveQueue(thread: string, items: SavedCodexQueueItem[]): boolean {
    if (!this.ledgerReadable) return false;
    const previous = this.ledger.queues[thread];
    this.ledger.queues[thread] = items.map(row => ({ ...row }));
    if (!items.length) delete this.ledger.queues[thread];
    if (this.save()) return true;
    if (previous) this.ledger.queues[thread] = previous; else delete this.ledger.queues[thread];
    return false;
  }
  private save(): boolean {
    if (!this.opts.ledgerFile) return true;
    const file = this.opts.ledgerFile;
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, JSON.stringify(this.ledger), { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, file);
      return true;
    } catch { try { fs.unlinkSync(temporary); } catch {} return false; }
  }
}
