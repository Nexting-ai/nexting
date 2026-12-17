// Offline diagnostic, intentionally outside the scheduler and the default tests.
// From packages/harness: node --import tsx test/bench/perception-profile.ts [idleSeconds]
import { createPerceptionObserver, diffPerception, type PerceptionFrame } from "../../src/portable/agent-perception.js";

const seconds = Number(process.argv[2] ?? 0);
if (!Number.isInteger(seconds) || seconds < 0 || seconds > 3600) throw new RangeError("invalid idle duration");
const identity = { accountScope: "example", projectKey: "demo", authorizationRevision: 1 };
const binding = { computerId: "device", engine: "codex", engineAccount: "login", connectionEpoch: "first" } as const;
const scope = { ...identity, bindings: [binding] };
const frame: PerceptionFrame = {
  ...identity, ...binding, revision: 1, kind: "snapshot", coverage: "complete",
  observedAt: 1, expiresAt: 30_001, connection: "online", channelReady: true, supportsReview: true,
  sessions: Array.from({ length: 50 }, (_, i) => ({
    sessionId: String(i), observedAt: 1, expiresAt: 30_001, state: "idle", evidence: "turn",
  })),
};

function measure(mode: "initial" | "delta" | "reconnect") {
  const observer = createPerceptionObserver(scope);
  observer.apply(frame, 1);
  let before = observer.read({ now: 1 });
  const timings: number[] = [];
  for (let revision = 2; revision < 2202; revision++) {
    const epoch = String(revision);
    const event: PerceptionFrame = mode === "delta" ? {
      ...frame, revision, kind: "delta", observedAt: revision, sessions: [{
        ...frame.sessions[0], state: revision % 2 ? "idle" : "working", observedAt: revision,
      }],
    } : { ...frame, connectionEpoch: epoch };
    const fresh = { ...identity, bindings: [{ ...binding, connectionEpoch: epoch }] };
    const start = performance.now();
    const current = mode === "initial" ? createPerceptionObserver(fresh) : observer;
    if (mode === "reconnect") current.replaceScope(fresh);
    if (current.apply(event, revision) !== "accepted") throw new Error("rejected sample");
    const after = current.read({ now: revision });
    const change = diffPerception(mode === "initial" ? undefined : before, after);
    if (change.upserted.length !== (mode === "delta" ? 1 : frame.sessions.length)) throw new Error("lost update");
    const elapsed = performance.now() - start;
    if (revision >= 202) timings.push(elapsed);
    before = after;
  }
  timings.sort((a, b) => a - b);
  return { mode, samples: timings.length, p50Ms: timings[999], p95Ms: timings[1899], maxMs: timings.at(-1) };
}

async function idle(enabled: boolean) {
  const observer = enabled ? createPerceptionObserver(scope) : undefined;
  observer?.apply(frame, 1);
  const rss = process.memoryUsage.rss();
  let peak = rss;
  const start = performance.now();
  const cpu = process.cpuUsage();
  for (let i = 0; i < seconds; i++) {
    await new Promise<void>(resolve => setTimeout(resolve, 1000));
    peak = Math.max(peak, process.memoryUsage.rss());
  }
  const { user, system } = process.cpuUsage(cpu);
  const elapsedMs = performance.now() - start;
  // Retain the observer for the full interval without asking it to refresh.
  if (observer && observer.read({ now: 1 + Math.floor(elapsedMs) }).sessions.length !== 50) {
    throw new Error("missing idle snapshot");
  }
  return { enabled, elapsedMs, cpuMs: (user + system) / 1000, initialRss: rss, sampledPeakRss: peak };
}

for (let round = 0; round < 3; round++) {
  if (seconds) for (const enabled of round % 2 ? [true, false] : [false, true]) {
    console.log(JSON.stringify({ round, ...await idle(enabled) }));
  }
}
for (const mode of ["initial", "delta", "reconnect"] as const) console.log(JSON.stringify(measure(mode)));
