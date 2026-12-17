import type { Ledger, LedgerEvent } from "../scheduler/ledger.js";
import type { SchedulerEngineId } from "../scheduler/types.js";
import type { TokenCategory } from "../budget.js";
import type { NativeUsageReport, NativeUsageSource } from "./types.js";

export const RECONCILE_TOLERANCE = 0.05;

/** Engines with a native usage reader in this package. Everything else reconciles as `unsupported`. */
export const NATIVE_USAGE_SOURCES: Partial<Record<SchedulerEngineId, NativeUsageSource>> = { cc: "claude_code_transcript", codex: "codex_rollout" };

/** Explicit marker for a native session whose vendor writes no usage this harness can read. */
export type UnsupportedUsage = { engine: SchedulerEngineId; sessionId: string; unsupported: true; reason: string };
export type VendorUsageInput = NativeUsageReport | UnsupportedUsage;

export function unsupportedUsage(engine: SchedulerEngineId, sessionId: string, reason = "vendor_reports_no_usage"): UnsupportedUsage {
  return { engine, sessionId, unsupported: true, reason };
}

export type SessionReconciliation = {
  engine: SchedulerEngineId; sessionId: string; receiptCount: number;
  ledgerTokens: number; vendorTokens: number; diffTokens: number; diffRatio: number; pass: boolean;
  categories: Record<TokenCategory, number>;
};

export type TaskReconciliation = {
  taskId: string;
  /** pass/fail compare ledger with vendor; unsupported = no comparable vendor data (never treated as 0). */
  status: "pass" | "fail" | "unsupported";
  coverage: "full" | "partial" | "none";
  tolerance: number;
  ledgerTokens: number; vendorTokens: number; diffTokens: number; diffRatio: number | null;
  sessions: SessionReconciliation[];
  unsupported: UnsupportedUsage[];
  /** Task receipts with no native session id, or whose session was not supplied; not compared. */
  unmatched: { receiptCount: number; tokens: number };
};

type Receipt = { receiptId: string; tokens: number | null; incomplete: boolean; category: TokenCategory; nativeSessionId: string | null };

function taskReceipts(events: readonly LedgerEvent[], taskId: string): Receipt[] {
  const seen = new Map<string, Receipt>();
  for (const e of events) {
    if (e.type !== "budget.receipt" || e.taskId !== taskId || typeof e.receiptId !== "string") continue;
    const tokens = typeof e.tokens === "number" && Number.isFinite(e.tokens) && e.tokens >= 0 ? e.tokens : null;
    const incomplete = tokens === null || e.usageIncomplete === true;
    const prior = seen.get(e.receiptId);
    if (prior) { prior.incomplete ||= incomplete; continue; }
    const category: TokenCategory = e.category === "scheduler" || e.category === "verification" ? e.category : "execution";
    seen.set(e.receiptId, { receiptId: e.receiptId, tokens, incomplete, category, nativeSessionId: typeof e.nativeSessionId === "string" ? e.nativeSessionId : null });
  }
  return [...seen.values()];
}

const ratio = (ledger: number, vendor: number): number => vendor > 0 ? Math.abs(ledger - vendor) / vendor : ledger === 0 ? 0 : 1;
const isUnsupported = (v: VendorUsageInput): v is UnsupportedUsage => "unsupported" in v && v.unsupported === true;

/**
 * Compares a task's ledger receipts with the usage the vendor itself wrote for the same native
 * sessions. Receipts are matched by `nativeSessionId`; both sides use the ledger weighting
 * (`tokens()`), so a ≤ tolerance difference means the budget saw what the vendor recorded.
 */
export function reconcileTaskUsage(input: {
  taskId: string; ledger: Ledger | readonly LedgerEvent[]; vendor: readonly VendorUsageInput[]; tolerance?: number;
}): TaskReconciliation {
  const tolerance = input.tolerance ?? RECONCILE_TOLERANCE;
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new RangeError("tolerance must be a finite non-negative number");
  const events = Array.isArray(input.ledger) ? input.ledger as readonly LedgerEvent[] : (input.ledger as Ledger).all();
  const receipts = taskReceipts(events, input.taskId);
  const unsupported: UnsupportedUsage[] = [], sessions: SessionReconciliation[] = [], matched = new Set<string>();
  for (const v of input.vendor) {
    if (isUnsupported(v)) { unsupported.push(v); matched.add(v.sessionId); continue; }
    if (!v.sessionId) throw new RangeError(`vendor usage for ${v.engine} has no session id`);
    matched.add(v.sessionId);
    const mine = receipts.filter(r => r.nativeSessionId === v.sessionId);
    if (v.usageIncomplete || mine.some(r => r.incomplete)) {
      unsupported.push(unsupportedUsage(v.engine, v.sessionId, "usage_incomplete"));
      continue;
    }
    const categories: Record<TokenCategory, number> = { execution: 0, scheduler: 0, verification: 0 };
    for (const r of mine) categories[r.category] += r.tokens!;
    const ledgerTokens = mine.reduce((s, r) => s + r.tokens!, 0), diffRatio = ratio(ledgerTokens, v.weightedTokens);
    sessions.push({
      engine: v.engine, sessionId: v.sessionId, receiptCount: mine.length, ledgerTokens, vendorTokens: v.weightedTokens,
      diffTokens: ledgerTokens - v.weightedTokens, diffRatio, pass: diffRatio <= tolerance, categories,
    });
  }
  const loose = receipts.filter(r => r.nativeSessionId === null || !matched.has(r.nativeSessionId));
  const unmatched = { receiptCount: loose.length, tokens: loose.reduce((s, r) => s + (r.tokens ?? 0), 0) };
  const ledgerTokens = sessions.reduce((s, x) => s + x.ledgerTokens, 0), vendorTokens = sessions.reduce((s, x) => s + x.vendorTokens, 0);
  if (sessions.length === 0) {
    return { taskId: input.taskId, status: "unsupported", coverage: "none", tolerance, ledgerTokens: 0, vendorTokens: 0, diffTokens: 0, diffRatio: null, sessions, unsupported, unmatched };
  }
  const diffRatio = ratio(ledgerTokens, vendorTokens);
  return {
    taskId: input.taskId, status: diffRatio <= tolerance ? "pass" : "fail",
    coverage: unsupported.length === 0 && unmatched.receiptCount === 0 ? "full" : "partial",
    tolerance, ledgerTokens, vendorTokens, diffTokens: ledgerTokens - vendorTokens, diffRatio, sessions, unsupported, unmatched,
  };
}
