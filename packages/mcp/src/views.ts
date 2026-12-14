import { candidateStatus, type CandidateInput } from "../../harness/dist/scheduler/eligibility.js";
import { accountEvidence, accountView, ACCOUNT_STATES, SUBSCRIPTION_STATES } from "../../harness/dist/scheduler/evidence.js";
// What an agent gets back: the scheduler's own snapshot, cut down to what a
// decision needs. Text the scheduler wrote stays as it is.

import { activeLocalSession, type observeSessions } from "../../harness/dist/observe/index.js";
import { activity } from "./observations.js";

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
    step_id: step.id,
    asks: clip(step.act, 400),
    reason: step.reason,
    details: clip(step.brief ?? step.detail ?? step.error, 6_000),
    outside_agreed_files: step.outside,
    // Sent back unchanged with nexting_approve, so an answer can only apply to the request that was shown.
    gate: toolRequest
      ? { scope: order.scope ?? [], toolBrief: step.brief }
      : compact({ budget: step.budgetProposal, reason: step.reason, outside: step.outside, scope: order.scope ?? [] }),
  });
}

export function workSummary(work: Json, now: number): Json {
  const steps = list(work.steps);
  const running = steps.find(step => step.status === "run");
  const waiting = steps.filter(step => step.status === "you");
  return compact({
    work_id: work.id,
    title: work.title || clip(work.text, 80),
    status: work.status,
    started: work.go === true,
    owner: work.owner,
    dispatch: work.dispatch,
    strict_owner: work.strictOwner,
    direct: work.direct,
    folder: work.cwd || undefined,
    now_doing: running ? clip(running.live ?? running.act, 200) : undefined,
    waiting_for_you: waiting.length ? waiting.map(step => gateView(work, step)) : undefined,
    pledge: pledgeView(work.pledge as Json | undefined, now),
    error: clip(work.error, 400),
  });
}

export function workDetail(work: Json, now: number): Json {
  const card = (work.card ?? {}) as Json;
  const steps = list(work.steps);
  // The scheduler's own summary when it made one; otherwise what the owner handed back last.
  const lastOwnerStep = [...steps].reverse().find(step => step.status === "done" && step.kind !== "review" && typeof step.out === "string");
  const result = (card.result as Json | undefined)
    ?? (work.status === "done" && lastOwnerStep
      ? { text: lastOwnerStep.out, changed: [...new Set(steps.flatMap(step => (Array.isArray(step.changed) ? step.changed as string[] : [])))] }
      : undefined);
  const order = work.order as Json | undefined;
  return compact({
    ...workSummary(work, now),
    request: clip(work.text, 2_000),
    owner_why: clip(work.ownerWhy, 400),
    decided_by: work.decidedBy ?? (work.decided ? "scheduler" : undefined),
    cannot_take_it: work.cant,
    agreed: order ? compact({ goal: order.goal, deliverable: order.deliverable, done_when: order.done, may_touch: order.scope, ask_when: order.askWhen }) : undefined,
    tokens: compact({
      used: work.used, budget: work.budget,
      ...(work.usageBreakdown ? {
        accounting: "weighted_budget_units", cache_read_weight: 0.1,
        breakdown: work.usageBreakdown,
      } : {}),
    }),
    steps: steps.map(step => compact({
      step_id: step.id,
      does: clip(step.act, 200),
      kind: step.kind,
      status: step.status,
      by: step.engine,
      proposed: step.proposed,
      handed_back: clip(step.out, 4_000),
      review: step.check ? compact({ passed: (step.check as Json).pass, problems: (step.check as Json).problems }) : undefined,
      checked_facts: (step.verify as Json | undefined)?.facts,
      changed_files: step.changed,
      error: clip(step.error, 600),
    })),
    result: result ? compact({ text: clip(result.text, 8_000), changed_files: result.changed }) : undefined,
    history: list(work.changes).slice(-12).map(change => clip(change.text, 300)),
    follow_ups: list(work.followups).map(item => clip(item.text, 300)),
  });
}

const QUOTA_HINTS: Record<string, string> = {
  account_unconfirmed: "The current login could not be verified. Prior account information is hidden.",
  account_ambiguous: "Several accounts or fallback providers are possible. Choose a single payer.",
  proxy_error: "The proxy could not complete the usage request.",
  network_error: "The provider connection failed.",
  tls_error: "A secure connection could not be established.",
  fetch_timeout: "The usage check timed out.",
  token_expired: "Open the native client to renew the login.",
  login_expired: "Sign in again through the native client.",
  cli_unavailable: "The native usage command did not start.",
  free_tier_no_quota: "The selected free model has no allowance to read.",
  local_model_no_quota: "The selected model is local.",
  main_quota_unavailable: "Only supplemental credit was returned. The main allowance remains unknown.",
  no_credentials: "Sign in to the native CLI.",
  http_401: "The provider rejected the login. Verify the account in the native CLI.",
  http_403: "Check the account's permission to read usage.",
  http_429: "Provider rate limit. Wait before retrying.",
  egress_unresolved: "No confirmed network route. Check the engine's proxy settings.",
  account_changed: "Account changed during refresh. Read again under the current account.",
  no_active_provider: "Select a model provider in the native CLI.",
  provider_quota_unknown: "No supported quota API for the selected provider.",
  quota_unsupported: "No native quota reader for this engine.",
  vendor_reports_no_quota: "The provider does not report a quota.",
  empty_payload: "The provider returned no usable quota data.",
  byok_no_usage: "A local API key configuration alone does not report usage.",
};

function quotaView(row: Json): Json {
  const balances = list(row.balances).map(b => ({ currency: b.currency, amount: b.amount }));
  const hasReading = balances.length || list(row.windows).some(w => !w.refilled && typeof w.usedPercent === "number");
  const info = accountEvidence(row);
  const error = typeof row.error === "string" ? (/^[a-z0-9_]{1,64}$/.test(row.error) ? row.error : "read_failed")
    : !hasReading && row.sourceMode === "byok" ? "byok_no_usage" : undefined;
  const freshness = hasReading ? row.freshness : "unknown";
  // Older hosts may send membership without an explicit identity state.
  const fallback = accountView(info, !!(row.lastAttemptAt || row.observedAt || hasReading || info.plan),
    error, row.sourceMode === "byok", !!balances.length);
  const account = ACCOUNT_STATES.find(state => state === row.accountState) ?? fallback.accountState;
  const subscription = SUBSCRIPTION_STATES.find(state => state === row.subscriptionState) ?? fallback.subscriptionState;
  const ref = typeof row.accountRef === "string" && /^acct-[0-9a-f]{8}$/.test(row.accountRef) ? row.accountRef : undefined;
  const identified = account === "identified" && !!info.identitySource && !!ref;
  return compact({
    quota_reading: error ? `${freshness}: ${error}` : freshness,
    quota_error: error,
    quota_freshness: freshness,
    quota_last_attempt_at: row.lastAttemptAt,
    quota_display_only: row.displayOnly,
    usage_source: row.usageSource,
    account_state: account === "identified" && !identified ? "unverified" : account,
    account_source: identified ? info.identitySource : undefined,
    account_ref: identified ? ref : undefined,
    subscription_state: subscription,
    subscription_issue: info.subscriptionIssue,
    billing_model: info.billingModel,
    plan_tier: info.planTier,
    plan: info.plan,
    plan_source: info.planSource,
    subscription_status: info.subscriptionStatus,
    purchase_channel: info.purchaseChannel,
    auto_renew: info.autoRenew,
    renews_at: info.renewsAt,
    quota_hint: error && Object.hasOwn(QUOTA_HINTS, error) ? QUOTA_HINTS[error] : undefined,
    quota_source: row.sourceMode, quota_provider: typeof row.provider === "string" ? row.provider.split(" · ")[0] : undefined, balances,
    quota_observed_at: row.observedAt, quota_source_at: row.sourceAt, quota_retry_at: row.retryAt,
  });
}

export function boardView(
  snapshot: Json, agents: Json[], self: string | undefined, connectedTo: string | null,
  report?: Awaited<ReturnType<typeof observeSessions>>,
): Json {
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
    sessions_observed_at: report?.observedAt,
    agents: agents.map(agent => {
      const id = agent.id as string;
      const quota = tide.get(id);
      const observed = report?.engines.find(row => row.engine === id);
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
      const scheduling = candidateStatus({
        engine: id as CandidateInput["engine"], now, installed: agent.installed === true,
        disabled: off.has(id), dryRun: snapshot.mode === "dryrun", routeReady: agent.routeReady as boolean | undefined,
        downUntil: down[id]?.until as number | undefined, quota,
        busy: activeLocalSession(observed),
      });
      // The normal network gate remains in force for ACP. Only a host
      // confirming Pi's isolated profile can advertise an alternative.
      // "installed" describes pi-acp. The independently checked native CLI
      // needs neither that adapter nor its outbound network configuration.
      const localPi = id === "pi" && agent.directRoute === "pi_loopback";
      const directBlockers = scheduling.blockers.filter(reason => reason !== "network_exit_required" && reason !== "not_installed");
      return compact({
        id,
        name: agent.name,
        installed: agent.installed,
        local_sessions: observed ? activity(observed) : undefined,
        scheduler_activity: works.some(work => ACTIVE.has(work.status as string) &&
          (work.owner === id || list(work.steps).some(step => step.status === "run" && step.engine === id)))
          ? "assigned" : snapshot.omittedWorks ? "unknown" : "no assigned work",
        is_you: id === self ? true : undefined,
        turned_off: off.has(id) ? true : undefined,
        unavailable_minutes: down[id] ? minutesFrom(down[id]!.until, now) : undefined,
        unavailable_why: down[id]?.why,
        scheduling,
        direct: localPi ? {
          route: "pi_loopback", status: directBlockers.length ? "blocked" : "needs_check",
          blockers: directBlockers, checks: ["local_service_unverified"],
        } : undefined,
        quota: quota ? list(quota.windows).map(window => compact({
          window: window.label,
          used_percent: window.refilled ? undefined : window.usedPercent,
          remaining_percent: window.refilled ? undefined : window.remaining,
          reset_pending: window.refilled || undefined,
          resets_at: window.refilled ? undefined : window.resetsAt,
          display_only: window.displayOnly || quota.displayOnly || undefined,
          effective_percent: window.refilled || window.displayOnly || quota.displayOnly ? undefined : window.effective,
          reserved_percent: window.refilled || window.displayOnly || quota.displayOnly ? undefined : window.held,
          resets_in_minutes: !window.refilled && typeof window.resetsInMs === "number" ? Math.round(window.resetsInMs / 60_000) : undefined,
        })) : undefined,
        ...(quota ? quotaView(quota) : { account_state: "not_checked", subscription_state: "not_checked" }),
        exhausted_minutes: quota?.exhaustedUntil ? minutesFrom(quota.exhaustedUntil, now) : undefined,
        pledges_kept: record && typeof record.total === "number" && record.total > 0
          ? { total: record.total, clean: record.clean, late: record.late } : undefined,
        performance: performance && Object.keys(performance).length ? performance : undefined,
      });
    }),
    in_hand: works.filter(work => ACTIVE.has(work.status as string)).map(work => workSummary(work, now)),
    recently_finished: works.filter(work => SETTLED.has(work.status as string)).slice(0, 5)
      .map(work => compact({ work_id: work.id, title: work.title || clip(work.text, 80), status: work.status, owner: work.owner, dispatch: work.dispatch })),
    live_pledges: list(snapshot.pledges).filter(pledge => pledge.status === "live").map(pledge => pledgeView(pledge, now)),
    works_not_shown: snapshot.omittedWorks,
  });
}
