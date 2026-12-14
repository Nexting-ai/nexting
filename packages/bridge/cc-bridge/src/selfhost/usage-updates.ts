import { watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setupRequired, type SchedulerEngineId, type Tide } from "../scheduler/index.js";

// A board renews this interest while visible. A status line and a session
// listing never opt in. Nothing here can start the scheduler or run a model.
const lifetime = 15 * 60_000;
const interval = 30_000;

export function followUsage(
  tide: Tide,
  enabled: (engine: SchedulerEngineId) => boolean,
  now: () => number,
  notify: () => void,
  home: string | null = homedir(),
) {
  const leases = new Map<SchedulerEngineId, number>();
  let timer: NodeJS.Timeout | undefined, coalesce: NodeJS.Timeout | undefined;
  let closed = false;
  const watchers: FSWatcher[] = [];
  const valid = (id: SchedulerEngineId) => !closed && enabled(id) && (leases.get(id) ?? 0) > now();
  const publish = () => { if (!closed) notify(); };
  function clearWatches() {
    for (const watcher of watchers.splice(0)) watcher.close();
    clearTimeout(coalesce);
    coalesce = undefined;
  }

  function subscribe() {
    clearWatches();
    if (!home || !valid("codex")) return;
    const root = path.join(home, ".codex");
    const attach = (dir: string, accept: RegExp, login = false) => {
      try {
        const subscription = watch(dir, { persistent: false }, (_, file) => {
          if (!valid("codex") || !file || !accept.test(String(file))) return;
          if (login) {
            tide.invalidateAccount("codex");
            publish();
            void tide.recheckAccount("codex").then(publish, publish);
          } else if (!coalesce) {
            coalesce = setTimeout(() => {
              coalesce = undefined;
              if (valid("codex")) void tide.refreshAfterResult("codex", () => valid("codex")).then(publish, publish);
            }, 1200);
            coalesce.unref();
          }
        });
        subscription.on("error", () => subscription.close());
        watchers.push(subscription);
      } catch { /* A missing journal will be retried on renewal. */ }
    };
    attach(root, /^auth\.json$/, true);
    const local = new Date(now());
    const days = new Set([local.toISOString().slice(0, 10),
      new Date(local.getTime() - local.getTimezoneOffset() * 60000).toISOString().slice(0, 10)]);
    for (const day of days) attach(path.join(root, "sessions", ...day.split("-")), /^rollout-.+\.jsonl$/);
  }

  function check(initial?: ReadonlySet<SchedulerEngineId>) {
    const stamp = now();
    for (const [id, until] of leases) {
      if (until <= stamp || until > stamp + lifetime || !enabled(id)) leases.delete(id);
    }
    if (!leases.has("codex")) clearWatches();
    if (leases.size === 0) {
      clearInterval(timer);
      timer = undefined;
      return;
    }
    for (const row of tide.view()) {
      if (!valid(row.engine) || (initial && !initial.has(row.engine)) ||
          row.freshness === "fresh" || (row.retryAt ?? 0) > stamp || setupRequired(row.error)) continue;
      // Leave sign-in and routing decisions to the user. Opening the board again can resample them.
      if (!initial && row.error && ["token_expired", "login_expired", "egress_unresolved", "no_credentials"].includes(row.error)) continue;
      void tide.refresh(row.engine).then(publish, publish);
    }
  }
  return {
    add(ids: readonly SchedulerEngineId[], start = false) {
      if (closed) return;
      for (const id of ids) if (enabled(id)) leases.set(id, now() + lifetime);
      if (ids.includes("codex")) subscribe();
      if (!timer && leases.size) {
        timer = setInterval(check, interval);
        timer.unref();
      }
      if (start) check(new Set(ids));
    },
    stop() {
      closed = true;
      clearInterval(timer);
      clearWatches();
      leases.clear();
    },
  };
}

// Keep only engine names. Counts may overlap with work started here. The
// allocator reserves a short-window margin once per busy engine, never per job.
export function localReserve(
  sample: () => Promise<SchedulerEngineId[]>,
  now: () => number,
) {
  let pending: Promise<void> | undefined;
  let busy: SchedulerEngineId[] = [];
  let at = -Infinity;
  const age = () => now() - at;
  function update(): Promise<void> {
    if (pending) return pending;
    if (age() >= 0 && age() < 15_000) return Promise.resolve();
    const started = now();
    pending = Promise.resolve().then(sample).then(current => {
      busy = [...new Set(current)];
      at = started;
    }, () => {
      // A bad sample must not turn a previous observation into a new one.
    }).finally(() => { pending = undefined; });
    return pending;
  }
  return {
    async prepare() {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([update(), new Promise<void>(resolve => { timer = setTimeout(resolve, 1_500); })]);
      } finally { clearTimeout(timer); }
    },
    current() {
      void update();
      return age() >= 0 && age() < 60_000 ? [...busy] : [];
    },
  };
}
