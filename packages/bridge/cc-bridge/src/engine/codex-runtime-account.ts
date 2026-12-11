import { randomUUID } from "node:crypto";
import { CodexAccountFollower, type CodexAccountFailure, type CodexAccountSnapshot } from "./codex-account-follow.js";

/** One isolated app-server, one verified identity per explicit execution. The official
 * login owns refresh tokens. Managed workers receive only short-lived access
 * credentials through the versioned external-token protocol, never argv/env. */
export class CodexRuntimeAccount {
  private scope: string | null = null;
  private loaded: CodexAccountSnapshot | null = null;
  private pending: { id: string; phase: "login" | "verify"; snapshot: CodexAccountSnapshot; timer: ReturnType<typeof setTimeout> } | null = null;
  private failed: CodexAccountFailure | null = null;
  private unsubscribe?: () => void;
  private resumeId?: string;
  private initialized = false;
  private rejectedCredential: string | null = null;
  constructor(readonly follower: CodexAccountFollower, private readonly ports: {
    write: (message: unknown) => void;
    busy: () => boolean;
    ready: () => void;
    changed: () => void;
    failure: (code: CodexAccountFailure) => void;
  }) {}

  capture(resumeId?: string): void {
    this.resumeId = resumeId;
    // Local thread IDs are not permanently owned by a billing/login account.
    // Admission proves the selected account, then resumes the exact local ID.
    this.scope = this.follower.current().account?.scope ?? null;
  }
  /** Only a fresh explicit send may adopt a different selected account, and
   * only after the previous execution is known idle. Watchers, queues and
   * refresh callbacks never call this. Old requests retain their epoch. */
  prepareExplicitSend(): boolean {
    const read = this.follower.current();
    if (read.error || !read.account || read.account.scope === this.scope || this.ports.busy()) return false;
    if (this.pending) { clearTimeout(this.pending.timer); this.pending = null; }
    this.scope = read.account.scope;
    this.loaded = null;
    this.failed = null;
    this.rejectedCredential = null;
    return true;
  }

  start(): void {
    this.initialized = true;
    this.unsubscribe = this.follower.subscribe(() => {
      this.ports.changed();
      this.ensure();
    });
    this.ensure();
  }

  epoch(): string { return this.follower.current().epoch; }
  check(expectedEpoch?: string): CodexAccountFailure | null {
    const current = this.follower.current();
    if (expectedEpoch && expectedEpoch !== current.epoch) return "codex_account_changed";
    if (current.error) return current.error;
    if (!this.initialized) return "codex_account_syncing";
    if (!this.scope) return "codex_account_unverified";
    if (current.account?.scope !== this.scope) return "codex_account_changed";
    if (!this.loaded || this.pending) return this.failed ?? "codex_account_syncing";
    // While a turn runs, the server requests replacement tokens on its own.
    // An idle worker must load the new access token before the next turn.
    if (!this.ports.busy() && current.account.credential !== this.loaded.credential) return "codex_account_syncing";
    return this.failed;
  }

  ensure(): void {
    if (!this.initialized || this.pending) return;
    const read = this.follower.current();
    if (!this.scope && !this.resumeId && read.account) this.scope = read.account.scope;
    const error = read.error ?? (!this.scope ? "codex_account_unverified" : read.account?.scope !== this.scope ? "codex_account_changed" : null);
    if (error || !read.account) { this.fail(error ?? "codex_account_unverified"); return; }
    if (this.rejectedCredential === read.account.credential) return;
    if (this.loaded?.credential === read.account.credential && !this.failed) return;
    if (this.ports.busy()) return;
    this.failed = null;
    this.request("login", read.account);
  }

  bind(threadId: string): boolean { return Boolean(this.scope && this.loaded && !this.check() && this.follower.bind(threadId, this.scope)); }

  handle(message: Record<string, unknown>): boolean {
    if (message.method === "account/chatgptAuthTokens/refresh" && message.id !== undefined) {
      const read = this.follower.current();
      const params = message.params as { previousAccountId?: unknown } | undefined;
      const next = read.account;
      const error = read.error ?? (!next || next.scope !== this.scope || next.epoch !== this.loaded?.epoch ? "codex_account_changed" : params?.previousAccountId && params.previousAccountId !== next.accountId ? "codex_account_unverified" : next.credential === this.loaded?.credential ? "codex_login_required" : null);
      if (error || !next) {
        this.ports.write({ id: message.id, error: { code: -32000, message: error ?? "codex_account_unverified" } });
        this.fail(error ?? "codex_account_unverified");
      } else {
        this.ports.write({ id: message.id, result: this.tokens(next) });
        this.loaded = next;
        this.failed = null;
      }
      return true;
    }
    const pending = this.pending;
    if (!pending || message.id !== pending.id || message.method) return false;
    clearTimeout(pending.timer);
    this.pending = null;
    const current = this.follower.current();
    if (current.error || current.epoch !== pending.snapshot.epoch || current.account?.scope !== pending.snapshot.scope) {
      this.fail(current.error ?? "codex_account_changed");
      return true;
    }
    if (message.error) { this.rejectedCredential = pending.snapshot.credential; this.fail("codex_account_unverified"); return true; }
    if (current.account.credential !== pending.snapshot.credential) { this.ensure(); return true; }
    if (pending.phase === "login") {
      if ((message.result as { type?: unknown } | undefined)?.type !== "chatgptAuthTokens") { this.fail("codex_account_unverified"); return true; }
      this.request("verify", pending.snapshot); return true;
    }
    // This private process has exactly one auth writer. Its matching external
    // login ACK binds the supplied identity; account/read confirms the applied
    // mode and, where available, the backend workspace. Email is never identity.
    const result = message.result as { account?: { type?: unknown }; workspaceRouting?: { chatgptAccountId?: unknown } } | undefined;
    if (result?.account?.type !== "chatgpt" || (result.workspaceRouting && result.workspaceRouting.chatgptAccountId !== pending.snapshot.accountId)) {
      this.fail("codex_account_unverified");
      return true;
    }
    this.loaded = pending.snapshot;
    this.rejectedCredential = null;
    this.failed = null;
    this.ports.ready();
    return true;
  }

  private tokens(snapshot: CodexAccountSnapshot) {
    return { accessToken: snapshot.accessToken, chatgptAccountId: snapshot.accountId, ...(snapshot.planType ? { chatgptPlanType: snapshot.planType } : {}) };
  }
  private request(phase: "login" | "verify", snapshot: CodexAccountSnapshot): void {
    const id = `nexting-account:${randomUUID()}`;
    const timer = setTimeout(() => { if (this.pending?.id !== id) return; this.pending = null; this.fail("codex_account_unverified"); }, 8000);
    timer.unref?.();
    this.pending = { id, phase, snapshot, timer };
    this.ports.write(phase === "login"
      ? { id, method: "account/login/start", params: { type: "chatgptAuthTokens", ...this.tokens(snapshot) } }
      : { id, method: "account/read", params: { refreshToken: false } });
  }
  private fail(code: CodexAccountFailure) {
    const changed = this.failed !== code;
    this.failed = code;
    if (changed) this.ports.failure(code);
  }
  authenticationFailed(): void {
    this.rejectedCredential = this.loaded?.credential ?? null;
    this.fail("codex_login_required");
  }
  dispose(): void { this.initialized = false; this.unsubscribe?.(); if (this.pending) clearTimeout(this.pending.timer); this.pending = null; this.loaded = null; }
}
