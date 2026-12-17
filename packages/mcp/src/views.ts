// What an agent gets back: the scheduler's own snapshot, cut down to what a
// decision needs. Text the scheduler wrote stays as it is.

type Json = Record<string, unknown>;
const list = (value: unknown): Json[] => (Array.isArray(value) ? value as Json[] : []);
const clip = (value: unknown, max: number): string | undefined => {
  if (typeof value !== "string" || !value) return undefined;
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
};
const minutesFrom = (ms: unknown, now: number): number | undefined =>
  typeof ms === "number" ? Math.round((ms - now) / 60_000) : undefined;
const compact = <T extends Json>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && !(Array.isArray(item) && item.length === 0))) as T;

const ACTIVE = new Set(["planning", "planned", "running", "queued", "waiting_you"]);
export const SETTLED = new Set(["done", "failed", "cancelled"]);

export function pledgeView(pledge: Json | undefined, now: number): Json | undefined {
  if (!pledge) return undefined;
  return compact({
    id: pledge.id,
    who: pledge.who,
    make: pledge.make,
    status: pledge.status,
    due_in_minutes: pledge.status === "live" ? minutesFrom(pledge.by, now) : undefined,
    promised_minutes: pledge.minutes,
    touches: pledge.touch,
    depends_on: pledge.given,
    folder: pledge.cwd || undefined,
    work_id: pledge.workId,
    breaches: list(pledge.breaches).map(breach => `${breach.kind}: ${breach.text}`),
    revisions: list(pledge.revisions).map(revision => `${revision.by}: ${revision.why}`),
  });
}

/** A step waiting for a person: what is asked, and the exact gate to repeat when answering. */
function gateView(work: Json, step: Json): Json {
  const order = (work.order ?? {}) as Json;
  // A tool asking permission is shown as a step whose id starts with "tool-"; every other waiting step is a gate the scheduler raised.
  const toolRequest = typeof step.id === "string" && step.id.startsWith("tool-");
  return compact({
    step_id: step.id, fullLength: step.fullLength, truncated: step.truncated,
    asks: clip(step.act, 400),
    reason: step.reason,
    details: step.reason === "accept" ? step.brief : clip(step.brief ?? step.detail ?? step.error, 6_000),
    outside_agreed_files: step.outside,
    // Sent back unchanged with nexting_approve, so an answer can only apply to the request that was shown.
    gate: toolRequest
      ? compact({ acceptanceDigest: step.acceptanceDigest, matterRevision: step.matterRevision, scope: order.scope ?? [], toolBrief: step.brief })
      : compact({ acceptanceDigest: step.acceptanceDigest, matterRevision: step.matterRevision, reason: step.reason, outside: step.outside, scope: order.scope ?? [] }),
  });
}

export function workSummary(work: Json, now: number): Json {
  const steps = list(work.steps);
  const running = steps.find(step => step.status === "run");
  const waiting = steps.filter(step => step.status === "you");
  return compact({
    work_id: work.id, pendingOperations: work.pendingOperations, pendingReportId: work.pendingReportId, pendingBudgetRequest: work.pendingBudgetRequest, budgetGeneration: work.budgetGeneration,
    matter_id: work.matterId, matter_revision: work.matterRevision, clarification_questions: work.clarificationQuestions,
    title: work.title || clip(work.text, 80),
    status: work.status,
    reportId: (work.report as Json | undefined)?.reportId, reportDigest: work.reportDigest,
    reportTruncated: work.reportTruncated, reportLength: work.reportLength,
    started: work.go === true,
    owner: work.owner,
    folder: work.cwd || undefined,
    now_doing: running ? clip(running.live ?? running.act, 200) : undefined,
    waiting_for_you: waiting.length ? waiting.map(step => gateView(work, step)) : undefined,
    pledge: pledgeView(work.pledge as Json | undefined, now),
    error: clip(work.error, 400),
  });
}

function reviewView(check: Json | undefined): Json | undefined {
  if (!check) return undefined;
  const passed = check.pass;
  const items = Array.isArray(check.problems) ? check.problems : undefined;
  if (passed === true) {
    return compact({ passed: true, notes: items });
  }
  return compact({ passed, problems: items });
}

const BLOCK_MD_START_RE = /^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|```|>\s)/;
const REDO_ORIGINAL_ACT_RE = /^(?:原来这一步：|The original step:\s*)(.+)$/m;

const isDoneOwnerStep = (step: Json | undefined): step is Json =>
  Boolean(step && step.status === "done" && step.kind !== "review" && step.kind !== "gate" && step.superseded !== true);

function findReplacedStepIndex(steps: Json[], redoIndex: number, replaced: ReadonlySet<number>): number | undefined {
  let prevIdx = redoIndex - 1;
  while (prevIdx >= 0 && steps[prevIdx]?.kind === "gate") prevIdx -= 1;
  if (prevIdx >= 0) {
    const prev = steps[prevIdx]!;
    if (prev.kind === "review" && (prev.check as Json | undefined)?.pass === false && Array.isArray(prev.inputs)) {
      for (let i = prev.inputs.length - 1; i >= 0; i -= 1) {
        const dep = prev.inputs[i];
        if (typeof dep === "number" && dep >= 0 && dep < redoIndex && !replaced.has(dep) && isDoneOwnerStep(steps[dep])) {
          return dep;
        }
      }
    }
    if (!replaced.has(prevIdx) && isDoneOwnerStep(prev) && (prev.verify as Json | undefined)?.ok === false) {
      return prevIdx;
    }
  }
  const redoStep = steps[redoIndex]!;
  if (typeof redoStep.brief === "string") {
    const match = redoStep.brief.match(REDO_ORIGINAL_ACT_RE);
    const origAct = match?.[1]?.trim();
    if (origAct) {
      for (let idx = redoIndex - 1; idx >= 0; idx -= 1) {
        if (!replaced.has(idx) && isDoneOwnerStep(steps[idx]) && String(steps[idx]!.act ?? "").trim() === origAct) {
          return idx;
        }
      }
    }
  }
  for (let idx = redoIndex - 1; idx >= 0; idx -= 1) {
    if (!replaced.has(idx) && isDoneOwnerStep(steps[idx]) && steps[idx]!.kind === redoStep.kind) {
      return idx;
    }
  }
  for (let idx = redoIndex - 1; idx >= 0; idx -= 1) {
    if (!replaced.has(idx) && isDoneOwnerStep(steps[idx])) {
      return idx;
    }
  }
  return undefined;
}

function summarizeOwnerSteps(steps: Json[]): { text: string; lastOut: string } | undefined {
  const replaced = new Set<number>();
  for (let idx = 0; idx < steps.length; idx += 1) {
    const step = steps[idx]!;
    if (step.origin === "redo" && isDoneOwnerStep(step)) {
      const targetIdx = findReplacedStepIndex(steps, idx, replaced);
      if (targetIdx !== undefined) replaced.add(targetIdx);
    }
  }
  const ownerSteps = steps.filter(
    (step, idx) => !replaced.has(idx) && isDoneOwnerStep(step) && typeof step.out === "string" && step.out.trim().length > 0,
  );
  if (ownerSteps.length === 0) return undefined;
  const lastOut = (ownerSteps.at(-1)!.out as string).trim();
  const distinct: Array<{ act: string; out: string }> = [];
  const seenOut = new Set<string>();
  for (const step of ownerSteps) {
    const out = (step.out as string).trim();
    if (seenOut.has(out)) continue;
    seenOut.add(out);
    const act = typeof step.act === "string" ? step.act.trim() : "";
    distinct.push({ act, out });
  }
  if (distinct.length <= 1) {
    return { text: distinct[0]!.out, lastOut };
  }
  const perStepMax = Math.max(400, Math.floor(7_500 / distinct.length));
  const lines = distinct.map(({ act, out }) => {
    const body = clip(out, perStepMax) ?? out;
    if (!act || body.startsWith(act)) return body;
    const sep = body.includes("\n") || BLOCK_MD_START_RE.test(body) ? "\n" : " ";
    return `${clip(act, 80)}:${sep}${body}`;
  });
  return { text: lines.join("\n"), lastOut };
}

export function workDetail(work: Json, now: number): Json {
  const card = (work.card ?? {}) as Json;
  const steps = list(work.steps);
  const cardResult = card.result as Json | undefined;
  const ownerSummary = work.status === "done" ? summarizeOwnerSteps(steps) : undefined;
  const allChanged = [...new Set(steps.flatMap(step => (Array.isArray(step.changed) ? step.changed as string[] : [])))];
  // Use a custom scheduler summary when it differs from the bare last-step hand-back;
  // otherwise preserve distinct summaries across all completed owner steps.
  const cardText = typeof cardResult?.text === "string" ? cardResult.text.trim() : "";
  const hasCustomCardText = Boolean(cardText) && (!ownerSummary || cardText !== ownerSummary.lastOut);
  const result = cardResult || ownerSummary
    ? {
        text: (work.report as Json | undefined)?.text ?? (hasCustomCardText ? cardResult!.text : (ownerSummary?.text ?? cardResult?.text)),
        changed: Array.isArray(cardResult?.changed) && (cardResult.changed as unknown[]).length > 0 ? cardResult.changed : allChanged,
      }
    : undefined;
  const order = work.order as Json | undefined;
  return compact({
    ...workSummary(work, now),
    request: clip(work.text, 2_000),
    model: clip(work.model, 192),
    review_model: clip(work.reviewModel, 192),
    owner_why: clip(work.ownerWhy, 400),
    decided_by: work.decidedBy ?? (work.decided ? "scheduler" : undefined),
    cannot_take_it: work.cant,
    agreed: order ? compact({ goal: order.goal, deliverable: order.deliverable, done_when: order.done, may_touch: order.scope, ask_when: order.askWhen }) : undefined,
    tokens: { used: work.used, budget: work.budget, usageIncomplete: work.usageIncomplete, knownUsedTokens: work.knownUsedTokens,
      budgetGeneration: work.budgetGeneration },
    steps: steps.map(step => compact({
      step_id: step.id, fullLength: step.fullLength, truncated: step.truncated,
      does: clip(step.act, 200),
      kind: step.kind,
      status: step.status,
      by: step.engine ?? step.proposed,
      model: clip(step.model, 192),
      handed_back: clip(step.out, 65536),
      review: reviewView(step.check as Json | undefined),
      checked_facts: (step.verify as Json | undefined)?.facts,
      changed_files: step.changed,
      error: clip(step.error, 600),
    })),
    result: result ? compact({ text: clip((work.report as Json | undefined)?.text ?? result.text, 65536), changed_files: result.changed }) : undefined,
    history: list(work.changes).slice(-12).map(change => clip(change.text, 300)),
    follow_ups: list(work.followups).map(item => clip(item.text, 300)),
  });
}

export function boardView(snapshot: Json, agents: Json[], self: string | undefined, connectedTo: string | null): Json {
  const now = typeof snapshot.now === "number" ? snapshot.now : Date.now();
  const tide = new Map(list(snapshot.tide).map(row => [row.engine as string, row]));
  const down = (snapshot.down ?? {}) as Record<string, Json>;
  const keep = (snapshot.keep ?? {}) as Record<string, Json>;
  const agentFacts = (snapshot.agentFacts ?? {}) as Record<string, Json>;
  const off = new Set(((snapshot.prefs ?? {}) as { off?: string[] }).off ?? []);
  const works = list(snapshot.works);
  return compact({
    connected_to: connectedTo === "bridge" ? "paired computer bridge (the phone shows this board too)" : "local scheduler on this computer",
    mode: snapshot.mode,
    agents: agents.map(agent => {
      const id = agent.id as string;
      const quota = tide.get(id);
      const record = keep[id];
      const facts = agentFacts[id];
      const byKindRaw = (facts?.byKind ?? {}) as Record<string, Json>;
      const byKindEntries = Object.entries(byKindRaw).map(([kind, cell]) => [
        kind,
        compact({
          total: cell.total,
          done: cell.done,
          first_pass: cell.firstPass,
          first_pass_rate: cell.firstPassRate,
        }),
      ]);
      const e2e = facts?.endToEnd as Json | undefined;
      const performance = facts
        ? compact({
            by_kind: byKindEntries.length ? Object.fromEntries(byKindEntries) : undefined,
            end_to_end: e2e && typeof e2e.completedWorks === "number" && e2e.completedWorks > 0
              ? compact({
                  completed_works: e2e.completedWorks,
                  reworked_works: e2e.reworkedWorks,
                  avg_minutes: typeof e2e.avgDurationMs === "number" ? Math.round((e2e.avgDurationMs / 60_000) * 10) / 10 : undefined,
                  avg_total_tokens: e2e.avgTotalTokens,
                  avg_work_only_tokens: e2e.avgWorkOnlyTokens,
                  avg_steps: e2e.avgSteps,
                })
              : undefined,
          })
        : undefined;
      return compact({
        id,
        name: agent.name,
        installed: agent.installed,
        scheduler_activity: works.some(work => ACTIVE.has(work.status as string) &&
          (work.owner === id || list(work.steps).some(step => step.status === "run" && step.engine === id)))
          ? "assigned" : snapshot.omittedWorks ? "unknown" : "no assigned work",
        is_you: id === self ? true : undefined,
        turned_off: off.has(id) ? true : undefined,
        unavailable_minutes: down[id] ? minutesFrom(down[id]!.until, now) : undefined,
        unavailable_why: down[id]?.why,
        plan: quota?.plan,
        quota: quota ? list(quota.windows).map(window => compact({
          window: window.label,
          used_percent: window.usedPercent,
          resets_in_minutes: typeof window.resetsInMs === "number" ? Math.round(window.resetsInMs / 60_000) : undefined,
        })) : undefined,
        quota_reading: quota ? (quota.error ? `${quota.freshness}: ${quota.error}` : quota.freshness) : undefined,
        exhausted_minutes: quota?.exhaustedUntil ? minutesFrom(quota.exhaustedUntil, now) : undefined,
        pledges_kept: record && typeof record.total === "number" && record.total > 0
          ? { total: record.total, clean: record.clean, late: record.late } : undefined,
        performance: performance && Object.keys(performance).length ? performance : undefined,
      });
    }),
    in_hand: works.filter(work => ACTIVE.has(work.status as string)).map(work => workSummary(work, now)),
    recently_finished: works.filter(work => SETTLED.has(work.status as string)).slice(0, 5)
      .map(work => compact({ work_id: work.id, title: work.title || clip(work.text, 80), status: work.status, owner: work.owner })),
    live_pledges: list(snapshot.pledges).filter(pledge => pledge.status === "live").map(pledge => pledgeView(pledge, now)),
    works_not_shown: snapshot.omittedWorks,
  });
}
