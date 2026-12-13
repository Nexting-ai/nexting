import type { Ledger } from "./ledger.js";
import type { QuotaBalance, QuotaSnapshot, QuotaSource, QuotaSourceMode, QuotaWindow, SchedulerEngineId, StepSize } from "./types.js";

export const STEP_POINTS: Record<StepSize, { five: number; week: number }> = {
  S: { five: 2, week: 0.4 },
  M: { five: 5, week: 1 },
  L: { five: 12, week: 2.5 },
};
const ENGINE_MIN_POLL_MS: Partial<Record<SchedulerEngineId, number>> = { cc: 60_000, codex: 10_000 };
const DEFAULT_POLL_MS = 20_000;
const ERROR_RETRY_MS = 60_000;
const MAX_NODE_DELAY_MS = 2 ** 31 - 1;
export const FRESH_MS = 10 * 60_000;

export type Hold = {
  id: string;
  engine: SchedulerEngineId;
  stepId: string;
  size: StepSize;
  createdAt: number;
  endedAt: number | null;
};
export type WindowView = QuotaWindow & {
  remaining: number | null;
  held: number;
  effective: number | null;
  resetsInMs: number | null;
  refilled: boolean;
};
export type EngineTide = {
  engine: SchedulerEngineId;
  provider?: string;
  balances?: QuotaBalance[];
  plan?: string;
  sourceMode?: QuotaSourceMode;
  freshness: "fresh" | "stale" | "unknown";
  observedAt: number | null;
  sourceAt: number | null;
  error?: string;
  retryAt: number | null;
  windows: WindowView[];
  exhaustedUntil: number | null;
  holds: Hold[];
};

const isShortWindow = (win: QuotaWindow): boolean => win.lengthMinutes <= 360;

export function validAccountScope(scope: unknown): scope is string | null {
  return scope === null || (typeof scope === "string" && /^[a-f0-9]{64}$/.test(scope));
}

export function validBalances(balances: unknown): QuotaBalance[] {
  if (!Array.isArray(balances)) return [];
  return balances.filter((entry): entry is QuotaBalance =>
    typeof entry?.currency === "string" && /^[A-Z]{3}$/.test(entry.currency) &&
    typeof entry.amount === "string" && entry.amount.length <= 64 && /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(entry.amount) &&
    Number.isFinite(Number(entry.amount))).slice(0, 16).map(({ currency, amount }) => ({ currency, amount }));
}

function isValidQuotaWindow(candidate: unknown): candidate is QuotaWindow {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
  const row = candidate as QuotaWindow;
  const validPct = row.usedPercent === null || (typeof row.usedPercent === "number" && Number.isFinite(row.usedPercent));
  const validReset = row.resetsAt === null || (typeof row.resetsAt === "number" && Number.isFinite(row.resetsAt));
  return (
    typeof row.id === "string" &&
    typeof row.label === "string" &&
    validPct &&
    validReset &&
    typeof row.lengthMinutes === "number" &&
    Number.isFinite(row.lengthMinutes) &&
    row.lengthMinutes > 0
  );
}

type ResultRefresh = {
  controller: AbortController;
  started: boolean;
  isCurrent: () => boolean;
  done: Promise<void>;
};

function waitForRefresh(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, Math.min(MAX_NODE_DELAY_MS, ms));
    timer.unref?.();
    signal.addEventListener("abort", finish, { once: true });
  });
}

export class Tide {
  private readonly latestSnap = new Map<SchedulerEngineId, QuotaSnapshot>();
  private readonly accountScopes = new Map<SchedulerEngineId, string | null>();
  private readonly accountsToConfirm = new Set<SchedulerEngineId>();
  private readonly accountChecks = new Map<SchedulerEngineId, object>();
  private readonly errorByEngine = new Map<SchedulerEngineId, string>();
  private readonly pendingPolls = new Map<SchedulerEngineId, Promise<void>>();
  private readonly resultRefreshes = new Map<SchedulerEngineId, ResultRefresh>();
  private readonly pollCooldownUntil = new Map<SchedulerEngineId, number>();
  private readonly errorBackoffUntil = new Map<SchedulerEngineId, number>();
  private readonly staleEngines = new Set<SchedulerEngineId>();
  private readonly exhaustedUntilByEngine = new Map<SchedulerEngineId, number>();
  private activeHolds: Hold[] = [];
  private riseTimer: NodeJS.Timeout | null = null;
  private wakeCallback: (() => void) | null = null;
  private unsubLedger: (() => void) | null = null;
  private isStopped = false;

  constructor(
    private readonly ledger: Ledger,
    private readonly sources: Partial<Record<SchedulerEngineId, QuotaSource>>,
    private readonly clock: () => number = Date.now,
  ) {
    for (const entry of ledger.all()) {
      this.replayEntry(entry as Record<string, unknown>);
    }
    for (const engine of this.ids()) {
      if (this.sources[engine]?.identifyAccount &&
          (this.accountScopes.has(engine) || this.latestSnap.has(engine) || this.exhaustedUntilByEngine.has(engine))) {
        this.accountsToConfirm.add(engine);
      }
    }
    this.unsubLedger = ledger.subscribe(entry => this.replayEntry(entry as Record<string, unknown>));
  }

  accountScope(engine: SchedulerEngineId): string | null | undefined {
    return this.accountScopes.get(engine);
  }

  /** Source provenance stays in the local ledger, never in the public snapshot.
   * A legacy unmarked key-based reading might belong to a managed account. */
  hasNativeAccount(engine: SchedulerEngineId): boolean {
    const snap = this.latestSnap.get(engine);
    if (this.accountsToConfirm.has(engine) || snap?.nativeAccount !== true) return false;
    // An API key configured without a quota endpoint can only attest to its presence.
    if (snap.accountScope === null) return !snap.windows.length && !snap.balances?.length && !snap.plan && !snap.provider;
    return typeof snap.accountScope === "string" && this.accountScopes.get(engine) === snap.accountScope;
  }

  private acceptAccount(engine: SchedulerEngineId, scope: unknown): boolean {
    if (!validAccountScope(scope)) return false;
    this.accountsToConfirm.delete(engine);
    if (this.accountScopes.get(engine) === scope) return false;
    if (this.accountScopes.has(engine)) this.cancelResultRefresh(engine);
    this.accountScopes.set(engine, scope);
    this.latestSnap.delete(engine);
    this.errorByEngine.delete(engine);
    this.pollCooldownUntil.delete(engine);
    this.errorBackoffUntil.delete(engine);
    this.exhaustedUntilByEngine.delete(engine);
    this.activeHolds = this.activeHolds.filter(hold => hold.engine !== engine);
    return true;
  }

  private replayEntry(entry: Record<string, unknown>): void {
    const kind = entry.type;
    if (kind === "tide.observed" && typeof entry.engine === "string" && entry.snapshot && typeof entry.snapshot === "object") {
      const engine = entry.engine as SchedulerEngineId;
      const snap = entry.snapshot as QuotaSnapshot;
      if (!Array.isArray(snap.windows)) return;
      this.acceptAccount(engine, snap.accountScope);
      const validWins = snap.windows.filter(isValidQuotaWindow);
      const balances = validBalances(snap.balances);
      if (!snap.error && (validWins.length > 0 || balances.length > 0 || snap.sourceMode === "byok")) {
        this.latestSnap.set(engine, { ...snap, windows: validWins, balances });
        this.errorByEngine.delete(engine);
      }
      return;
    }
    if (kind === "tide.read_failed" && typeof entry.engine === "string") {
      const engine = entry.engine as SchedulerEngineId;
      this.acceptAccount(engine, entry.accountScope);
      this.errorByEngine.set(engine, typeof entry.error === "string" ? entry.error : "unknown");
      return;
    }
    if ((kind === "tide.hold" || kind === "step.started") && entry.hold && typeof entry.hold === "object") {
      const h = entry.hold as Hold;
      if (typeof h.id === "string" && STEP_POINTS[h.size] && !this.activeHolds.some(item => item.id === h.id)) {
        this.activeHolds.push({ ...h });
      }
      return;
    }
    if (
      (kind === "tide.hold_end" ||
        kind === "step.done" ||
        kind === "step.failed" ||
        kind === "step.timeout" ||
        kind === "step.flaky" ||
        kind === "step.avoid" ||
        kind === "step.retry") &&
      typeof entry.holdId === "string"
    ) {
      const match = this.activeHolds.find(item => item.id === entry.holdId);
      if (match && kind === "step.failed" && entry.dropHold === true) {
        this.activeHolds = this.activeHolds.filter(item => item !== match);
      } else if (match && match.endedAt === null && typeof entry.at === "number" && Number.isFinite(entry.at)) {
        match.endedAt = entry.at;
        this.markDirty(match.engine);
      }
      return;
    }
    if (kind === "work.cancelled" && Array.isArray(entry.holdIds)) {
      for (const hid of entry.holdIds) {
        if (typeof hid !== "string") continue;
        const match = this.activeHolds.find(item => item.id === hid);
        if (match && match.endedAt === null && typeof entry.at === "number" && Number.isFinite(entry.at)) {
          match.endedAt = entry.at;
          this.markDirty(match.engine);
        }
      }
      return;
    }
    if (kind === "tide.hold_settled" && typeof entry.holdId === "string") {
      this.activeHolds = this.activeHolds.filter(item => item.id !== entry.holdId);
      return;
    }
    if (kind === "tide.exhausted" && typeof entry.engine === "string" && typeof entry.until === "number" && Number.isFinite(entry.until)) {
      this.exhaustedUntilByEngine.set(entry.engine as SchedulerEngineId, entry.until);
    }
  }

  clearBackoff(targets: readonly SchedulerEngineId[] = this.ids()): void {
    for (const engine of targets) {
      this.errorBackoffUntil.delete(engine);
      this.pollCooldownUntil.delete(engine);
      this.markDirty(engine);
    }
  }

  ids(): SchedulerEngineId[] {
    const combined = new Set<string>([
      ...Object.keys(this.sources),
      ...this.latestSnap.keys(),
      ...this.exhaustedUntilByEngine.keys(),
    ]);
    return [...combined] as SchedulerEngineId[];
  }

  setWake(cb: () => void): void {
    if (this.isStopped) return;
    this.wakeCallback = cb;
    this.armRiseTimer();
  }

  stop(): void {
    this.isStopped = true;
    this.unsubLedger?.();
    this.unsubLedger = null;
    for (const engine of this.resultRefreshes.keys()) this.cancelResultRefresh(engine);
    if (this.riseTimer) {
      clearTimeout(this.riseTimer);
      this.riseTimer = null;
    }
    this.wakeCallback = null;
  }

  markDirty(engine: SchedulerEngineId): void {
    this.staleEngines.add(engine);
  }

  async ensure(engine: SchedulerEngineId, maxAgeMs: number): Promise<void> {
    if (this.isStopped) return;
    const cached = this.latestSnap.get(engine);
    const age = cached ? this.clock() - (cached.sourceAt ?? cached.observedAt) : Infinity;
    if (this.accountsToConfirm.has(engine) || this.staleEngines.has(engine) || age > maxAgeMs) {
      await this.refresh(engine, this.accountsToConfirm.has(engine));
    }
  }

  invalidateAccount(engine: SchedulerEngineId): void {
    this.cancelResultRefresh(engine);
    if (this.sources[engine]?.identifyAccount) this.accountsToConfirm.add(engine);
  }

  async confirmCachedAccounts(): Promise<void> {
    await Promise.all([...this.accountsToConfirm].map(engine => this.recheckAccount(engine, false)));
  }

  refreshAfterResult(engine: SchedulerEngineId, isCurrent: () => boolean = () => true): Promise<void> {
    if (this.isStopped || !this.sources[engine] || !isCurrent()) return Promise.resolve();

    const waiting = this.resultRefreshes.get(engine);
    if (waiting && !waiting.started) {
      waiting.isCurrent = isCurrent;
      return waiting.done;
    }

    const refresh: ResultRefresh = {
      controller: new AbortController(),
      started: false,
      isCurrent,
      done: Promise.resolve().then(() => this.readAfterResult(engine, refresh)).finally(() => {
        if (this.resultRefreshes.get(engine) === refresh) this.resultRefreshes.delete(engine);
        if (!this.isStopped) this.wakeCallback?.();
      }),
    };
    this.resultRefreshes.set(engine, refresh);
    return refresh.done;
  }

  private async readAfterResult(engine: SchedulerEngineId, refresh: ResultRefresh): Promise<void> {
    const signal = refresh.controller.signal;
    while (!signal.aborted && !this.isStopped && refresh.isCurrent()) {
      const pending = this.pendingPolls.get(engine);
      if (pending) {
        await pending;
        continue;
      }

      const confirmAccount = this.accountsToConfirm.has(engine);
      const earliest = Math.max(
        this.errorBackoffUntil.get(engine) ?? 0,
        confirmAccount ? 0 : this.pollCooldownUntil.get(engine) ?? 0,
      );
      const waitMs = earliest - this.clock();
      if (waitMs > 0) {
        await waitForRefresh(waitMs, signal);
        continue;
      }

      // Results that arrive during the read need a subsequent reading.
      refresh.started = true;
      await this.refresh(engine, confirmAccount);
      return;
    }
  }

  private cancelResultRefresh(engine: SchedulerEngineId): void {
    this.resultRefreshes.get(engine)?.controller.abort();
    this.resultRefreshes.delete(engine);
  }

  async recheckAccount(engine: SchedulerEngineId, refreshOnChange = true): Promise<void> {
    const identify = this.sources[engine]?.identifyAccount;
    if (!identify || this.isStopped) return;
    const check = {};
    this.accountChecks.set(engine, check);
    this.accountsToConfirm.add(engine);
    await this.pendingPolls.get(engine);
    const scope = await identify().catch(() => undefined);
    if (this.isStopped || this.accountChecks.get(engine) !== check) return;
    const accountAlreadyConfirmed = scope === this.accountScopes.get(engine) && this.errorByEngine.get(engine) !== "account_changed";
    if (validAccountScope(scope) && scope !== null && (accountAlreadyConfirmed || !refreshOnChange)) {
      this.acceptAccount(engine, scope);
    } else if (refreshOnChange) {
      this.errorBackoffUntil.delete(engine);
      await this.refresh(engine, true);
    }
    if (!this.isStopped) {
      this.armRiseTimer();
      this.wakeCallback?.();
    }
  }

  async refresh(engine: SchedulerEngineId, force = false): Promise<void> {
    if (this.isStopped) return;
    const existing = this.pendingPolls.get(engine);
    if (existing) return existing;
    const nowTs = this.clock();
    const reader = this.sources[engine];
    if (!reader) return;
    const backedOff = nowTs < (this.errorBackoffUntil.get(engine) ?? 0);
    if (backedOff && !(force && reader.identifyAccount)) return;
    if (!force && nowTs < (this.pollCooldownUntil.get(engine) ?? 0)) return;

    const task = this.pollEngineSource(engine, reader, backedOff).finally(() => {
      this.pendingPolls.delete(engine);
    });
    this.pendingPolls.set(engine, task);
    return task;
  }

  private async pollEngineSource(engine: SchedulerEngineId, reader: QuotaSource, backedOff: boolean): Promise<void> {
    if (backedOff) {
      const scope = await reader.identifyAccount?.().catch(() => undefined);
      if (!validAccountScope(scope) || scope === this.accountScopes.get(engine) || this.isStopped) return;
    }
    const rawResult = await reader().catch((err): QuotaSnapshot => ({
      engine,
      windows: [],
      sourceAt: null,
      observedAt: this.clock(),
      error: String(err?.message ?? err),
    }));
    if (this.isStopped) return;
    const balances = validBalances(rawResult.balances);
    const sanitized: QuotaSnapshot = {
      ...rawResult,
      windows: Array.isArray(rawResult.windows) ? rawResult.windows.filter(isValidQuotaWindow) : [],
      balances,
      accountScope: validAccountScope(rawResult.accountScope) ? rawResult.accountScope : undefined,
    };
    const changedAccount = this.acceptAccount(engine, sanitized.accountScope);
    const stampNow = this.clock();
    if (!sanitized.error && (sanitized.windows.length > 0 || balances.length > 0 || sanitized.sourceMode === "byok")) {
      this.pollCooldownUntil.set(engine, stampNow + (ENGINE_MIN_POLL_MS[engine] ?? DEFAULT_POLL_MS));
      this.latestSnap.set(engine, sanitized);
      this.errorByEngine.delete(engine);
      this.staleEngines.delete(engine);
      this.ledger.append("tide.observed", { engine, snapshot: sanitized }, stampNow);
      const cutoff = sanitized.sourceAt ?? sanitized.observedAt;
      const remainingHolds: Hold[] = [];
      for (const holdItem of this.activeHolds) {
        if (holdItem.engine === engine && holdItem.endedAt !== null && holdItem.endedAt <= cutoff) {
          this.ledger.append("tide.hold_settled", { holdId: holdItem.id }, stampNow);
        } else {
          remainingHolds.push(holdItem);
        }
      }
      this.activeHolds = remainingHolds;
      if (this.exhaustedUntilByEngine.has(engine) && sanitized.windows.length > 0 && sanitized.windows.every(w => (w.usedPercent ?? 0) < 100)) {
        this.exhaustedUntilByEngine.delete(engine);
      }
    } else {
      const backoffDuration = Math.max(sanitized.retryAfterMs ?? 0, ERROR_RETRY_MS);
      this.errorBackoffUntil.set(engine, stampNow + backoffDuration);
      const errMsg = sanitized.error ?? "unknown";
      if (changedAccount || this.errorByEngine.get(engine) !== errMsg) {
        this.ledger.append("tide.read_failed", {
          engine, error: errMsg, ...(sanitized.accountScope !== undefined ? { accountScope: sanitized.accountScope } : {}),
        }, stampNow);
      }
      this.errorByEngine.set(engine, errMsg);
    }
    this.armRiseTimer();
  }

  async refreshAll(force = false): Promise<void> {
    await Promise.all(this.ids().map(eng => this.refresh(eng, force)));
  }

  observeFromEngine(
    engine: SchedulerEngineId,
    reported: { id: string; usedPercent: number | null; resetsAt: number | null; rejected: boolean }[],
  ): void {
    if (this.isStopped) return;
    const nowTs = this.clock();
    const prior = this.latestSnap.get(engine);
    const mergedWindows = [...(prior?.windows ?? []).filter(isValidQuotaWindow)];
    for (const item of reported) {
      if (!item || typeof item.id !== "string" || !item.id) continue;
      if (item.usedPercent !== null && (typeof item.usedPercent !== "number" || !Number.isFinite(item.usedPercent))) continue;
      if (item.resetsAt !== null && (typeof item.resetsAt !== "number" || !Number.isFinite(item.resetsAt))) continue;
      const fiveHour = item.id === "five_hour";
      const suffix = item.id.startsWith("seven_day_") ? item.id.slice(10) : "";
      const winLabel = fiveHour ? "5 小时" : suffix ? `本周 · ${suffix.charAt(0).toUpperCase()}${suffix.slice(1)}` : "本周";
      const nextWin: QuotaWindow = {
        id: item.id,
        label: winLabel,
        usedPercent: item.usedPercent,
        resetsAt: item.resetsAt,
        lengthMinutes: fiveHour ? 300 : 10080,
      };
      const existingIdx = mergedWindows.findIndex(w => w.id === item.id);
      if (existingIdx >= 0) {
        const prevPct = mergedWindows[existingIdx]!.usedPercent;
        mergedWindows[existingIdx] = { ...mergedWindows[existingIdx]!, ...nextWin, usedPercent: nextWin.usedPercent ?? prevPct };
      } else {
        mergedWindows.push(nextWin);
      }
      if (item.rejected) this.markExhausted(engine, item.resetsAt);
    }
    if (mergedWindows.length === 0 && (!prior || prior.sourceMode !== "byok")) return;
    const updatedSnap: QuotaSnapshot = {
      ...prior,
      engine,
      accountScope: this.accountScope(engine),
      windows: mergedWindows,
      sourceAt: nowTs,
      observedAt: nowTs,
    };
    this.latestSnap.set(engine, updatedSnap);
    this.staleEngines.delete(engine);
    this.errorByEngine.delete(engine);
    this.ledger.append("tide.observed", { engine, snapshot: updatedSnap, via: "engine" }, nowTs);
    this.armRiseTimer();
  }

  prepareHold(engine: SchedulerEngineId, stepId: string, size: StepSize): Hold {
    const nowTs = this.clock();
    return { id: `h_${stepId}_${nowTs}`, engine, stepId, size, createdAt: nowTs, endedAt: null };
  }

  activateHold(record: Hold): void {
    if (!this.isStopped && !this.activeHolds.some(item => item.id === record.id)) {
      this.activeHolds.push(record);
    }
  }

  hold(engine: SchedulerEngineId, stepId: string, size: StepSize): Hold {
    const record = this.prepareHold(engine, stepId, size);
    if (!this.isStopped) {
      this.ledger.append("tide.hold", { hold: { ...record } }, record.createdAt);
      this.activateHold(record);
    }
    return record;
  }

  endHold(holdId: string): void {
    const target = this.activeHolds.find(item => item.id === holdId);
    if (!target || target.endedAt !== null) return;
    const endedAt = this.clock();
    target.endedAt = endedAt;
    this.markDirty(target.engine);
    if (!this.isStopped) this.ledger.append("tide.hold_end", { holdId }, endedAt);
  }

  dropUnstartedHold(holdId: string): void {
    const idx = this.activeHolds.findIndex(item => item.id === holdId);
    if (idx >= 0) this.activeHolds.splice(idx, 1);
    if (!this.isStopped) {
      this.ledger.append("tide.hold_end", { holdId }, this.clock());
    }
  }

  markExhausted(engine: SchedulerEngineId, untilTs: number | null): void {
    if (this.isStopped) return;
    const nowTs = this.clock();
    const fiveReset = this.latestSnap.get(engine)?.windows.find(isShortWindow)?.resetsAt;
    const effectiveUntil = untilTs ?? (fiveReset && fiveReset > nowTs ? fiveReset : nowTs + 60 * 60_000);
    this.exhaustedUntilByEngine.set(engine, effectiveUntil);
    this.ledger.append("tide.exhausted", { engine, until: effectiveUntil }, nowTs);
    this.markDirty(engine);
    this.armRiseTimer();
  }

  view(forDispatch = false): EngineTide[] {
    const nowTs = this.clock();
    const out: EngineTide[] = [];
    for (const engine of this.ids()) {
      const pending = this.accountsToConfirm.has(engine);
      const snap = pending || (forDispatch && this.sources[engine]?.displayOnly) ? undefined : this.latestSnap.get(engine);
      const engineHolds = pending ? [] : this.activeHolds.filter(h => h.engine === engine);
      const rawExhaust = pending ? 0 : this.exhaustedUntilByEngine.get(engine) ?? 0;
      const exhaustedUntil = rawExhaust > nowTs ? rawExhaust : null;
      const windowViews: WindowView[] = (snap?.windows ?? []).filter(isValidQuotaWindow).map(win => {
        const refilled = win.resetsAt !== null && win.resetsAt <= nowTs;
        const remaining = refilled || win.usedPercent === null ? null : Math.max(0, 100 - win.usedPercent);
        const shortWin = isShortWindow(win);
        let heldPoints = 0;
        for (const h of engineHolds) {
          if (!refilled || h.createdAt > (win.resetsAt ?? 0)) {
            heldPoints += shortWin ? STEP_POINTS[h.size].five : STEP_POINTS[h.size].week;
          }
        }
        const effective = exhaustedUntil && shortWin ? 0 : remaining === null ? null : Math.max(0, remaining - heldPoints);
        const resetsInMs = win.resetsAt === null ? null : Math.max(0, win.resetsAt - nowTs);
        return { ...win, remaining, held: heldPoints, effective, resetsInMs, refilled };
      });
      const sourceStamp = snap ? snap.sourceAt ?? snap.observedAt : null;
      const needsReading = this.resultRefreshes.has(engine) || windowViews.some(window => window.refilled) ||
        this.errorByEngine.has(engine) || nowTs - (sourceStamp ?? 0) > FRESH_MS;
      const freshness = !snap ? "unknown" : needsReading ? "stale" : "fresh";
      const backoffAt = this.errorBackoffUntil.get(engine) ?? 0;
      out.push({
        engine,
        ...(snap?.provider ? { provider: snap.provider } : {}),
        ...(snap?.balances?.length ? { balances: snap.balances.map(balance => ({ ...balance })) } : {}),
        ...(snap?.plan ? { plan: snap.plan } : {}),
        ...(snap?.sourceMode ? { sourceMode: snap.sourceMode } : {}),
        freshness,
        observedAt: snap?.observedAt ?? null,
        sourceAt: snap?.sourceAt ?? null,
        ...(this.errorByEngine.has(engine) ? { error: this.errorByEngine.get(engine) } : {}),
        retryAt: backoffAt > nowTs ? backoffAt : null,
        windows: windowViews,
        exhaustedUntil,
        holds: engineHolds.map(h => ({ ...h })),
      });
    }
    return out;
  }

  nextRise(): number | null {
    const nowTs = this.clock();
    let earliest: number | null = null;
    for (const snap of this.latestSnap.values()) {
      for (const win of (snap.windows ?? []).filter(isValidQuotaWindow)) {
        if (win.resetsAt !== null && win.resetsAt > nowTs && (earliest === null || win.resetsAt < earliest)) {
          earliest = win.resetsAt;
        }
      }
    }
    for (const untilTs of this.exhaustedUntilByEngine.values()) {
      if (untilTs > nowTs && (earliest === null || untilTs < earliest)) earliest = untilTs;
    }
    return earliest;
  }

  private armRiseTimer(): void {
    if (this.riseTimer) {
      clearTimeout(this.riseTimer);
      this.riseTimer = null;
    }
    const riseAt = this.nextRise();
    if (!riseAt || !this.wakeCallback || this.isStopped) return;
    const dueTs = riseAt + 20_000;
    const waitMs = Math.min(Math.max(1, dueTs - this.clock()), MAX_NODE_DELAY_MS);
    this.riseTimer = setTimeout(() => {
      this.riseTimer = null;
      if (this.isStopped) return;
      if (this.clock() + 1000 < dueTs) {
        this.armRiseTimer();
        return;
      }
      this.wakeCallback?.();
      this.armRiseTimer();
    }, waitMs);
    this.riseTimer.unref?.();
  }

}
