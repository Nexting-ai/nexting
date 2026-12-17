// Operational replay of dispatch decisions from the local ledger.
// IMPORTANT: Operational `outcome === "kept"` only means the run finished without an override or rework.
// Silence is NEVER endorsement for learning or evaluation: `learningSignal` strictly isolates
// silent completions as `"unlabeled_silence"` unless the user gave an explicit rating or override.

import { ENGINE_NAME, isSchedulerEngine as isEngine, type SchedulerEngineId as EngineId } from "./engines.js";
import type { LedgerEvent } from "./events.js";

export type Outcome = "kept" | "changed" | "sent_back" | "cancelled" | "failed" | "open";

export type DecisionLearningSignal =
  | "unlabeled_silence"
  | "explicit_positive"
  | "explicit_correction"
  | "explicit_rework"
  | "harness_moved"
  | "cancelled_or_failed";

export type DecisionRecord = {
  workId: string;
  at: number;
  text: string;
  engine: EngineId;
  model?: string;
  /** Who decided: an agent's id, "rule", "table", or "you" when the submitter named the owner. */
  by: string;
  why: string;
  /** The snapshot the decision was made on, verbatim. */
  facts?: string;
  /** Operational completion status (kept = finished without override/rework; NOT a positive learning label). */
  outcome: Outcome;
  /** Isolated learning signal: defaults to "unlabeled_silence" when no explicit user rating/override exists. */
  learningSignal: DecisionLearningSignal;
  /** For "changed": who the user handed it to instead, and when (before it started, while it ran, after it finished). */
  to?: { engine: EngineId; model?: string };
  changedWhen?: "before" | "during" | "after";
  /** The user tapped "go" on the plan as it was shown (only where they confirm each piece of work first). */
  confirmed?: boolean;
  /** Thumbs up or down on who it was given to, and with a thumbs down, who they would rather have had. */
  rating?: "up" | "down";
  want?: EngineId;
  /** Everything else the user did to the plan: agreed to a bigger budget, widened the scope, changed something through the harness. */
  edits: string[];
  /** How many times the user came back on it after it finished, and whether the reviewer read any of those as rework (not done right) rather than a new request. */
  followups: number;
  rework?: boolean;
  /** The harness itself moved the work to another agent (the one decided on could not start, or ran out): the first decision was never really tried to the end. */
  moved?: EngineId;
};

/**
 * Derives the strict learning signal from an operational DecisionRecord.
 * Enforces "silence is not endorsement": `outcome === "kept"` without an explicit thumbs-up rating
 * ALWAYS yields `"unlabeled_silence"`, never `"explicit_positive"`.
 */
export function extractDecisionLearningSignal(
  r: Pick<DecisionRecord, "outcome" | "rating" | "moved" | "rework">,
): DecisionLearningSignal {
  if (r.outcome === "changed" || r.rating === "down") return "explicit_correction";
  if (r.moved) return "harness_moved";
  if (r.outcome === "sent_back" || r.rework) return "explicit_rework";
  if (r.outcome === "cancelled" || r.outcome === "failed") return "cancelled_or_failed";
  if (r.rating === "up" && r.outcome === "kept") return "explicit_positive";
  return "unlabeled_silence";
}

export function isSilenceUnlabeled(r: Pick<DecisionRecord, "outcome" | "rating" | "moved" | "rework">): boolean {
  return extractDecisionLearningSignal(r) === "unlabeled_silence";
}

export function filterExplicitLearningDecisions(records: readonly DecisionRecord[]): DecisionRecord[] {
  return records.filter(r => r.by !== "you" && !isSilenceUnlabeled(r) && r.learningSignal !== "cancelled_or_failed");
}

export function decisionRecords(events: readonly LedgerEvent[]): DecisionRecord[] {
  const out = new Map<string, DecisionRecord>();
  const text = new Map<string, string>();
  for (const e of events) {
    const id = String(e.id ?? e.workId ?? "");
    const r = out.get(id);
    switch (e.type) {
      case "work.created": text.set(id, String(e.text ?? "")); break;
      // The first decision on a piece of work is the one judged; a later change of owner by the harness (it could not start, ran out) is not a new decision.
      case "work.decided": if (!r && typeof e.engine === "string" && isEngine(e.engine)) out.set(id, { workId: id, at: e.at, text: text.get(id) ?? "", engine: e.engine, ...(typeof e.model === "string" ? { model: e.model } : {}), by: String(e.by ?? "rule"), why: String(e.why ?? ""), ...(typeof e.facts === "string" ? { facts: e.facts } : {}), outcome: "open", learningSignal: "unlabeled_silence", edits: [], followups: 0 }); break;
      case "work.override": if (r && typeof e.to === "string" && isEngine(e.to)) { r.outcome = "changed"; r.to = { engine: e.to, ...(typeof e.model === "string" ? { model: e.model } : {}) }; r.changedWhen = e.when === "before" || e.when === "after" ? e.when : "during"; } break;
      case "work.go": if (r && e.by !== "auto" && r.outcome === "open") r.confirmed = true; break;
      case "work.rated": if (r) { r.rating = e.rating === "up" || e.rating === "down" ? e.rating : undefined; r.want = r.rating === "down" && typeof e.want === "string" && isEngine(e.want) ? e.want : undefined; } break;
      case "work.change": if (r && e.by === "you" && e.kind !== "owner") r.edits.push(String(e.text ?? "")); break;
      // Both only happen on the user's say: they agreed to spend more, or let it touch more files.
      case "work.budget": if (r) r.edits.push("同意了加预算"); break;
      case "work.scope": if (r) r.edits.push("范围扩大了"); break;
      // The harness re-recorded the owner as someone else, and it was not the user's doing.
      case "work.owner": if (r && r.outcome !== "changed" && typeof e.engine === "string" && isEngine(e.engine) && e.engine !== r.engine) r.moved = e.engine; break;
      // The reviewer's reading of the user's follow-up: 返工 = what was asked was not done right; 新要求 = something new, not held against it.
      case "step.done": if (r && e.nature === "返工") r.rework = true; break;
      case "work.cancelled": if (r && r.outcome === "open") r.outcome = "cancelled"; break;
      case "work.done": if (r && r.outcome === "open") r.outcome = r.rework ? "sent_back" : "kept"; break;
      case "work.verdict": if (r && r.outcome !== "changed") r.outcome = e.verdict === "good" ? "kept" : "sent_back"; break;
      // The user came back on finished work: open again. Whether that counts against it is the reviewer's reading above (older ledgers, without `n`, counted every remark).
      case "work.reopened": if (r && r.outcome !== "changed") { r.followups += 1; r.outcome = e.n === undefined ? "sent_back" : "open"; } break;
      case "step.failed": if (r && r.outcome === "open") r.outcome = "failed"; break;
    }
  }
  for (const r of out.values()) {
    r.learningSignal = extractDecisionLearningSignal(r);
  }
  return [...out.values()];
}

const WHO = (by: string) => (by === "rule" ? "程序按规则" : by === "table" ? "程序按实测表" : by === "you" ? "你自己指定" : `${isEngine(by) ? ENGINE_NAME[by] : by} 决定`);
const SAYS: Record<Outcome, string> = { kept: "你没改，结果收下了", changed: "你换了人", sent_back: "做完后你让它返工", cancelled: "你取消了", failed: "没做成", open: "还在做" };
const day = (at: number) => { const d = new Date(at); return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

/** The record as text: the count first, then every decision the user did not simply keep, newest first. */
export function decisionsText(events: readonly LedgerEvent[], o: { all?: boolean } = {}): string {
  const rs = decisionRecords(events).filter((r) => r.by !== "you");
  const closed = rs.filter((r) => r.outcome !== "open");
  if (!rs.length) return "还没有派活的记录。";
  const n = (x: Outcome) => closed.filter((r) => r.outcome === x).length;
  // A thumbs down is the user saying it outright: such a decision is not counted among the ones they were content with, even if they kept the result.
  const content = closed.filter((r) => r.outcome === "kept" && r.rating !== "down" && !r.moved).length;
  const moved = closed.filter((r) => r.moved && r.outcome !== "changed").length;
  const head = `派活的决定：一共 ${rs.length} 次，有结果的 ${closed.length} 次。\n你没改、收下结果、也没点“派得不对”的 ${content} 次；你换了人的 ${n("changed")} 次；做完让它返工的 ${n("sent_back")} 次；你取消的 ${n("cancelled")} 次；没做成的 ${n("failed")} 次。`;
  const up = rs.filter((r) => r.rating === "up").length, dn = rs.filter((r) => r.rating === "down").length;
  const thumbs = up + dn ? `\n你点过评价的 ${up + dn} 次：派得对 ${up} 次，派得不对 ${dn} 次。` : "";
  const list = (o.all ? rs : rs.filter((r) => (r.outcome !== "kept" && r.outcome !== "open") || r.rating === "down" || (r.moved && r.outcome !== "open"))).sort((a, b) => b.at - a.at).slice(0, o.all ? 200 : 30).map((r) => `${day(r.at)}「${r.text.replace(/\s+/g, " ").slice(0, 40)}」${WHO(r.by)}：交给 ${ENGINE_NAME[r.engine]}${r.model ? `（${r.model}）` : ""}。${SAYS[r.outcome]}${r.to ? `，换成 ${ENGINE_NAME[r.to.engine]}${r.to.model ? `（${r.to.model}）` : ""}` : ""}${r.moved && r.outcome !== "changed" ? `；中途程序换给了 ${ENGINE_NAME[r.moved]}` : ""}${r.rating === "down" ? `；你点了“派得不对”${r.want ? `，更想交给 ${ENGINE_NAME[r.want]}` : ""}` : r.rating === "up" ? "；你点了“派得对”" : ""}。当时的理由：${r.why.slice(0, 120)}`);
  const movedLine = moved ? `\n另有 ${moved} 次是程序中途自己换了人（原来选的那个起不来或额度用完），不算在上面“没改”的里面。` : "";
  return [head + thumbs + movedLine, ...(list.length ? [o.all ? "【全部】" : "【你没有直接收下的】", ...list] : [])].join("\n");
}
