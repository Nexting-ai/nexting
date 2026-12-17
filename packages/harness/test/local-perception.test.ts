import { expect, test } from "vitest";
import { localPerceptionFrame, type LocalPerceptionHost, type LocalPerceptionReport } from "../src/local-perception.js";
import { createPerceptionObserver, type PerceptionScope } from "../src/portable/agent-perception.js";
import { SCHEDULER_ENGINES } from "../src/portable/engines.js";

const now = 3_000_000;
const binding = { computerId: "laptop", engine: "codex", engineAccount: "profile", connectionEpoch: "connection" } as const;
const grant = { accountScope: "owner", projectKey: "work", authorizationRevision: 4 };
const scope: PerceptionScope = { ...grant, bindings: [binding] };
const host: LocalPerceptionHost = {
  ...grant, ...binding, workspaceDir: "/workspace", sessionRefs: new Map([["native", "ref-a"]]),
  maxSessionAgeMs: 60_000, observedAt: now - 10, expiresAt: now + 20_000, revision: 7,
  connection: "online", channelReady: true, supportsReview: true,
};
const session = {
  sessionId: "native", workspaceDir: host.workspaceDir, lastActivityAt: now - 1_000, state: "idle", evidence: "turn",
} as const;
const engine = { engine: binding.engine, sessions: [session] };
const report: LocalPerceptionReport = { observedAt: now, activeEvidenceMs: 900_000, engines: [engine] };

type Sample = LocalPerceptionReport["engines"][number];
function project(sample: Partial<Sample> = {}, change: Partial<LocalPerceptionHost> = {}) {
  return localPerceptionFrame(scope, { ...host, ...change }, { ...report, engines: [{ ...engine, ...sample }] }, now);
}

test("projects only the requested engine and opaque session reference, with independent evidence times", () => {
  const raw = { ...session, parentSessionId: "parent", model: "model-name", text: "message" };
  const quota = {
    engineAccount: "profile", source: "cli", remainingPercent: 0, displayOnly: true,
    observedAt: now - 500, expiresAt: now + 30_000, detail: "extra",
  } as const;
  for (const target of SCHEDULER_ENGINES) {
    const source = { ...binding, engine: target };
    const another = { ...engine, engine: target === "codex" ? "cc" : "codex" } as const;
    const result = localPerceptionFrame({ ...scope, bindings: [source] }, { ...host, ...source, quota },
      { ...report, engines: [another, { engine: target, sessions: [raw] }] }, now);
    expect(result).toEqual({
      ...grant, ...source, kind: "snapshot", revision: 7, observedAt: now, expiresAt: host.expiresAt,
      connection: "online", channelReady: true, supportsReview: true, coverage: "complete",
      sessions: [{ sessionId: "ref-a", state: "idle", evidence: "turn", observedAt: now - 1_000, expiresAt: host.expiresAt }],
      quota: { engineAccount: "profile", source: "cli", remainingPercent: 0, displayOnly: true,
        observedAt: now - 500, expiresAt: now + 30_000 },
    });
  }
  expect(project({}, { quota: { ...quota, engineAccount: "different" } })?.quota).toBeUndefined();
});

test("rejects a missing or changed host binding without attributing the same local ID to another source", () => {
  for (const change of [
    { accountScope: "other" }, { authorizationRevision: 3 }, { projectKey: "other" },
    { computerId: "other" }, { engineAccount: null }, { engineAccount: "other" }, { connectionEpoch: "old" },
    { workspaceDir: "relative" }, { expiresAt: now }, { maxSessionAgeMs: 0 },
  ]) expect(project({}, change)).toBeNull();
  expect(project({ engine: "cc" })).toBeNull();
  expect(localPerceptionFrame({ ...scope, bindings: [] }, host, report, now)).toBeNull();
  expect(localPerceptionFrame(scope, host, { ...report, engines: [engine, engine] }, now)).toBeNull();
  for (const observedAt of [host.observedAt - 1, now + 1, NaN]) {
    expect(localPerceptionFrame(scope, host, { ...report, observedAt }, now)).toBeNull();
  }
});

test("requires an exact workspace and an authorized, unambiguous session mapping", () => {
  for (const workspaceDir of [undefined, "/workspace-other", "/workspace/subdir"]) {
    expect(project({ sessions: [{ ...session, workspaceDir }] })).toMatchObject({ coverage: "partial", sessions: [] });
  }
  expect(project({}, { sessionRefs: new Map() })).toMatchObject({ coverage: "partial", sessions: [] });
  for (const alias of [session.sessionId, "/not-a-ref"]) {
    expect(project({}, { sessionRefs: new Map([["native", alias]]) })).toMatchObject({ coverage: "unreadable", sessions: [] });
  }
  for (const sessionRefs of [
    new Map([["native", "ref-a"], ["absent", "ref-a"]]),
    new Map([["native", "absent"], ["absent", "ref-b"]]),
  ]) expect(project({ truncated: true }, { sessionRefs })).toMatchObject({ coverage: "unreadable", sessions: [] });
  expect(project({ sessions: [session, { ...session, state: "working" }] }))
    .toMatchObject({ coverage: "unreadable", sessions: [] });
  expect(project({ sessions: [session, { ...session, workspaceDir: "/other" }] }))
    .toMatchObject({ coverage: "unreadable", sessions: [] });
});

test("a partial scan, an active-only list and a failed scan never become complete empty snapshots", () => {
  expect(project({ sessions: [] })).toMatchObject({ coverage: "complete", sessions: [] });
  expect(project({ sessions: [], counts: { idle: 1, waiting_user: 0, working: 0, unknown: 0, closed: 0 } }))
    .toMatchObject({ coverage: "partial", sessions: [] });
  for (const issue of ["unreadable", "not_found", "unsupported"] as const) {
    expect(project({ issue })).toMatchObject({ coverage: issue === "unsupported" ? issue : "unreadable", sessions: [] });
  }
  for (const change of [{ truncated: true }, { issue: "partial" as const }]) {
    expect(project(change)).toMatchObject({ coverage: "partial", sessions: [{ sessionId: "ref-a", state: "idle" }] });
  }
  expect(project({ sessions: Array(51).fill(session) })).toMatchObject({ coverage: "unreadable", sessions: [] });
});

test("honors activity evidence and ages, not the time a directory or bridge was read", () => {
  for (const state of ["working", "waiting_user", "closed", "unknown"] as const) {
    expect(project({ sessions: [{ ...session, evidence: "runtime", state }] })?.sessions[0].state).toBe(state);
  }
  for (const change of [{ stale: true }, { evidence: "record" as const }, { lastActivityAt: now - 60_001 }]) {
    expect(project({ sessions: [{ ...session, ...change }] })?.sessions[0].state).toBe("unknown");
  }
  for (const state of ["working", "waiting_user"] as const) {
    const stale = { ...session, state, lastActivityAt: now - 900_100 };
    expect(project({ sessions: [stale] }, { maxSessionAgeMs: 2_000_000 })?.sessions[0])
      .toMatchObject({ state: "unknown", observedAt: stale.lastActivityAt, expiresAt: now - 100 });
  }
  expect(project({ sessions: [{ ...session, lastActivityAt: now + 1 }] }))
    .toMatchObject({ coverage: "partial", sessions: [] });
});

test("a partial native observation supports a verified pin only and cannot survive a failed read as idle", () => {
  const observer = createPerceptionObserver(scope);
  const result = project({ truncated: true });
  if (!result) throw new Error("expected an authorized local frame");
  expect(observer.apply(result, now)).toBe("accepted");
  const first = observer.read({ now });
  expect(first.candidates).toEqual([]);
  const pinned = first.sessions[0].ref;
  expect(observer.read({ now, pinned }).candidates).toEqual([pinned]);

  const failure = project({ issue: "unreadable", sessions: [] }, { revision: host.revision + 1 });
  if (!failure) throw new Error("expected a read failure for the same source");
  expect(observer.apply(failure, now)).toBe("accepted");
  expect(observer.read({ now, pinned })).toMatchObject({
    candidates: [], sessions: [{ state: "unknown", reason: "unobserved" }],
  });
});
