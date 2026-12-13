import { FLOOR, FLOOR_IN_USE } from "./allocate.js";
import { READONLY_CONFINED_ENGINES } from "./kernel.js";
import type { SchedulerEngineId } from "./types.js";
import type { EngineTide } from "./tide.js";

export type CandidateInput = {
  engine: SchedulerEngineId;
  now: number;
  disabled: boolean;
  installed: boolean;
  dryRun: boolean;
  routeReady?: boolean;
  busy?: boolean;
  downUntil?: number;
  quota?: Partial<EngineTide>;
};

/** Facts available before a specific job exists. The allocator must still
 * price the step and the runner must still verify the requested permissions. */
export function candidateStatus(input: CandidateInput) {
  const { quota, now, engine } = input;
  const blockers: string[] = [];
  const checks: string[] = [];
  if (!input.installed) blockers.push("not_installed");
  if (input.disabled) blockers.push("disabled");
  if (input.dryRun) blockers.push("dry_run");
  if (input.routeReady === false) blockers.push("network_exit_required");
  if ((input.downUntil ?? 0) > now) blockers.push("temporarily_unavailable");
  if ((quota?.exhaustedUntil ?? 0) > now) blockers.push("quota_exhausted");
  const active = quota?.windows?.filter(w => !w.displayOnly && !w.refilled && w.remaining != null) ?? [];
  const fresh = quota?.freshness === "fresh" && !quota.error;
  const balance = quota?.balances ?? [];
  if (quota?.displayOnly) checks.push("display_only");
  if (!fresh) checks.push(quota?.error ?? "quota_unconfirmed");
  else if (!active.length && !balance.length) checks.push("no_main_reading");
  else if (!quota.displayOnly) {
    if (active.some(w => w.remaining === 0)) blockers.push("quota_exhausted");
    else if (active.some(w => (w.effective ?? w.remaining!) <= (input.busy && w.lengthMinutes <= 360 ? FLOOR_IN_USE : FLOOR))) checks.push("low_reserve");
    if (balance.length && balance.every(b => Number(b.amount) <= 0)) checks.push("balance_nonpositive");
  }
  return {
    status: blockers.length ? "blocked" : checks.length ? "needs_check" : "candidate",
    blockers: [...new Set(blockers)], checks,
    quota_confirmed: !!(fresh && (active.length || balance.length)),
    supports_confined_review: READONLY_CONFINED_ENGINES.includes(engine),
    network_exit_confirmed: input.routeReady,
    active_local_session: input.busy,
  };
}
