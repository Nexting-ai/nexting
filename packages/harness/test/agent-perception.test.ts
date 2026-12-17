import { expect, test } from "vitest";
import {
  createPerceptionObserver, diffPerception, PERCEPTION_CAPABILITIES,
  type PerceptionFrame, type SessionObservation,
} from "../src/portable/agent-perception.js";
import { SCHEDULER_ENGINES } from "../src/portable/engines.js";

const identity = { accountScope: "user", projectKey: "project", authorizationRevision: 1 };
const binding = { computerId: "pc", engine: "codex", engineAccount: "login", connectionEpoch: "e1" } as const;
const scope = { ...identity, bindings: [binding] };
const pinned = { ...identity, computerId: "pc", engine: "codex", engineAccount: "login", sessionId: "a" } as const;
const idle: SessionObservation = { sessionId: "a", state: "idle", evidence: "turn", observedAt: 10, expiresAt: 80 };
const frame: PerceptionFrame = {
  ...identity, ...binding, kind: "snapshot", revision: 1, coverage: "complete",
  observedAt: 10, expiresAt: 100, connection: "online", channelReady: true, supportsReview: true, sessions: [idle],
};
const reading = { engineAccount: "login", observedAt: 10, expiresAt: 30, source: "official", remainingPercent: 12 } as const;
const delta: PerceptionFrame = { ...frame, kind: "delta", revision: 2, observedAt: 20, sessions: [] };

test("site support is an upper bound on automatic vs pinned review", () => {
  expect(PERCEPTION_CAPABILITIES.map(c => c.engine)).toEqual(SCHEDULER_ENGINES);
  for (const engine of SCHEDULER_ENGINES) {
    const observer = createPerceptionObserver({ ...scope, bindings: [{ ...binding, engine }] });
    observer.apply({ ...frame, engine }, 10);
    const pin = { ...pinned, engine };
    expect(observer.read({ now: 10 }).candidates).toEqual(["cc", "codex"].includes(engine) ? [pin] : []);
    expect(observer.read({ now: 10, pinned: pin }).candidates)
      .toEqual(["cc", "codex", "cursor", "grok"].includes(engine) ? [pin] : []);
  }
});

test("unchanged renewal is silent, native evidence expires independently and a clock reversal cannot revive it", () => {
  const o = createPerceptionObserver(scope);
  o.apply(frame, 10);
  const initial = o.read({ now: 10 });
  expect(diffPerception(undefined, initial)).toMatchObject({ reset: true, upserted: initial.sessions });
  o.apply({ ...delta, expiresAt: 200 }, 20);
  expect(diffPerception(initial, o.read({ now: 20 }))).toEqual({ asOf: 20, reset: false, sources: [], upserted: [], removed: [] });
  const expired = o.read({ now: 80 });
  expect(expired.sessions[0].reason).toBe("expired");
  expect(diffPerception(initial, expired).upserted).toHaveLength(1);
  expect(o.read({ now: 12 }).candidates).toEqual([]);
  expect(o.read({ now: 200 }).sources[0].connection).toBe("unknown");
});

test("a delta removes only explicit IDs and retains siblings, partial and failed reads do not delete them", () => {
  const o = createPerceptionObserver(scope);
  o.apply({ ...frame, sessions: [idle, { ...idle, sessionId: "b" }] }, 10);
  const before = o.read({ now: 10 });
  o.apply({ ...delta, removed: ["a"] }, 20);
  const after = o.read({ now: 20 });
  expect(diffPerception(before, after)).toMatchObject({ removed: [pinned], upserted: [] });
  expect(after.candidates.map(c => c.sessionId)).toEqual(["b"]);
  o.apply({ ...frame, revision: 3, observedAt: 21, sessions: [], coverage: "partial" }, 21);
  expect(o.read({ now: 21 }).sessions).toMatchObject([{ state: "unknown", ref: { sessionId: "b" } }]);
  o.apply({ ...frame, revision: 4, observedAt: 22, sessions: [], coverage: "unreadable" }, 22);
  expect(o.read({ now: 22 }).sessions).toMatchObject([{ state: "unknown" }]);
  o.apply({ ...frame, revision: 5, observedAt: 23, sessions: [] }, 23);
  expect(o.read({ now: 23 }).sessions).toEqual([]);
});

test("a missing revision requires a full resync, even when the source replays the current revision", () => {
  const o = createPerceptionObserver(scope);
  o.apply(frame, 10);
  expect(o.apply({ ...delta, revision: 3 }, 20)).toBe("gap");
  expect(o.read({ now: 20 })).toMatchObject({ candidates: [], sources: [{ coverage: "gap" }] });
  expect(o.apply(delta, 20)).toBe("outdated");
  expect(o.apply({ ...frame, revision: 3, observedAt: 20, sessions: [{ ...idle, observedAt: 20 }] }, 20)).toBe("accepted");
  expect(o.read({ now: 20 }).candidates).toEqual([pinned]);
});

test("a partial view does not become complete on a single updated row", () => {
  const o = createPerceptionObserver(scope);
  o.apply({ ...frame, coverage: "partial" }, 10);
  o.apply({ ...delta, sessions: [{ ...idle, observedAt: 20 }] }, 20);
  expect(o.read({ now: 20 }).candidates).toEqual([]);
  expect(o.read({ now: 20, pinned }).candidates).toEqual([pinned]);
});

test("older, conflicting, duplicate and expired evidence cannot overwrite a busy turn as idle", () => {
  const o = createPerceptionObserver(scope);
  o.apply({ ...frame, sessions: [{ ...idle, state: "working" }] }, 10);
  o.apply({ ...delta, sessions: [{ ...idle, observedAt: 9 }] }, 20);
  expect(o.read({ now: 20 }).sessions[0].state).toBe("working");
  o.apply({ ...delta, revision: 3, sessions: [idle] }, 20);
  expect(o.read({ now: 20 }).candidates).toEqual([]);
  expect(o.apply({ ...delta, revision: 4, sessions: [idle, idle] }, 20)).toBe("gap");
  expect(o.read({ now: 20 }).candidates).toEqual([]);
});

test("invalid account, project, epoch and device are isolated, no previous IDs leak through a reset", () => {
  const o = createPerceptionObserver(scope);
  o.apply({ ...frame, quota: reading }, 10);
  const previous = o.read({ now: 10 });
  for (const field of ["accountScope", "computerId", "projectKey", "connectionEpoch", "engineAccount"]) {
    expect(o.apply({ ...delta, [field]: "wrong" }, 20)).toBe("rejected");
  }
  const next = { ...binding, engineAccount: "other" };
  o.replaceScope({ ...scope, bindings: [next] });
  expect(o.apply({ ...frame, ...next }, 20)).toBe("accepted");
  const after = o.read({ now: 20, pinned });
  expect(after).toMatchObject({ followUp: "target_unavailable", candidates: [], sources: [{ quota: null }] });
  const change = diffPerception(previous, after);
  expect(change).toMatchObject({ reset: true, removed: [] });
  expect(JSON.stringify(change)).not.toContain('"login"');
  o.replaceScope({ ...scope, authorizationRevision: 2, bindings: [] });
  o.replaceScope(scope);
  expect(o.apply(frame, 21)).toBe("rejected");
  expect(o.read({ now: 21 }).sources).toEqual([]);
});

test("only an account-matched, usable reading satisfies a hard floor", () => {
  const o = createPerceptionObserver(scope);
  o.apply({ ...frame, quota: reading }, 10);
  const floor = { minimumRemainingPercent: 12 };
  expect(o.read({ now: 10, ...floor }).candidates).toEqual([pinned]);
  expect(o.read({ now: 10, minimumRemainingPercent: 13 }).sessions[0].reason).toBe("quota_below_minimum");
  expect(o.read({ now: 30, ...floor }).sessions[0].reason).toBe("quota_unconfirmed");
  expect(o.read({ now: 30 }).sources[0].quota).toMatchObject({ remainingPercent: 12, displayOnly: true });
  for (const value of [{ engineAccount: "other" }, { displayOnly: true }, { remainingPercent: Number.NaN }]) {
    const check = createPerceptionObserver(scope);
    check.apply({ ...frame, quota: { ...reading, ...value } }, 10);
    expect(check.read({ now: 10, ...floor }).candidates).toEqual([]);
  }
});

test("same short ID cannot replace a different computer or authorization, even for receipts", () => {
  const observer = createPerceptionObserver(scope);
  observer.apply(frame, 10);
  for (const other of [{ computerId: "mac" }, { authorizationRevision: 0 }, { projectKey: "elsewhere" }]) {
    const target = { ...pinned, ...other };
    const attempt = { target, workId: "one", status: "accepted" as const };
    expect(observer.read({ now: 10, attempt })).toMatchObject({ followUp: "target_unavailable", candidates: [] });
  }
});

test("invalid, display-only, tied or missing quota cannot erase an authoritative zero", () => {
  const exhausted = { ...reading, remainingPercent: 0 };
  for (const override of [
    {}, { engineAccount: "other" }, { remainingPercent: 111, observedAt: 11 },
    { displayOnly: true, observedAt: 11 }, { remainingPercent: null, observedAt: 11 },
    { expiresAt: 11 }, { observedAt: 12, expiresAt: 15 },
  ]) {
    const o = createPerceptionObserver(scope);
    o.apply({ ...frame, quota: exhausted }, 10);
    o.apply({ ...delta, quota: { ...reading, ...override } }, 20);
    expect(o.read({ now: 20 }).sessions[0].reason).toBe("quota_exhausted");
    o.apply({ ...delta, revision: 3, quota: { ...reading, observedAt: 20 } }, 20);
    expect(o.read({ now: 20 }).candidates).toEqual([pinned]);
  }
  const check = createPerceptionObserver(scope);
  check.apply({ ...frame, quota: reading }, 10);
  check.apply({ ...delta, quota: { ...exhausted, expiresAt: 100 } }, 20);
  expect(check.read({ now: 20 }).sessions[0].reason).toBe("quota_exhausted");
  expect(check.read({ now: 30 }).sources[0].quota?.displayOnly).toBe(true);
});

test("a gap invalidates idle evidence but not the independent quota lease", () => {
  const o = createPerceptionObserver(scope);
  o.apply({ ...frame, quota: { ...reading, remainingPercent: 0 } }, 10);
  expect(o.apply({ ...delta, revision: 3, observedAt: 11 }, 11)).toBe("gap");
  expect(o.apply({ ...frame, revision: 4, observedAt: 12,
    sessions: [{ ...idle, observedAt: 9, state: "working" }] }, 12)).toBe("accepted");
  expect(o.read({ now: 12 })).toMatchObject({
    sessions: [{ state: "unknown" }], candidates: [], sources: [{ quota: { remainingPercent: 0 } }],
  });
  o.apply({ ...frame, revision: 5, observedAt: 13, sessions: [{ ...idle, observedAt: 13 }] }, 13);
  expect(o.read({ now: 13 }).sessions[0].reason).toBe("quota_exhausted");
});

test("late authoritative quota supersedes a newer display-only or missing sample", () => {
  for (const quota of [{ ...reading, displayOnly: true }, { ...reading, remainingPercent: null }]) {
    const o = createPerceptionObserver(scope);
    o.apply({ ...frame, quota }, 10);
    o.apply({ ...delta, quota: { ...reading, observedAt: 9, remainingPercent: 0 } }, 20);
    expect(o.read({ now: 20 }).sessions[0].reason).toBe("quota_exhausted");
  }
});

test("a removed session needs evidence newer than removal, including after a new baseline", () => {
  for (const removal of [{ ...delta, removed: ["a"] }, { ...delta, kind: "snapshot" as const }]) {
    const o = createPerceptionObserver(scope);
    o.apply(frame, 10);
    o.apply(removal, 20);
    expect(o.read({ now: 20 }).sessions).toEqual([]);
    o.apply({ ...frame, revision: 3, observedAt: 21 }, 21);
    expect(o.read({ now: 21 }).candidates).toEqual([]);
    o.apply({ ...delta, revision: 4, observedAt: 22, sessions: [{ ...idle, observedAt: 20 }] }, 22);
    expect(o.read({ now: 22 }).candidates).toEqual([]);
    o.apply({ ...frame, revision: 5, observedAt: 23, sessions: [{ ...idle, observedAt: 23 }] }, 23);
    expect(o.read({ now: 23 }).candidates).toEqual([pinned]);
  }
});

test("a resync cannot authorize an idle sample taken before the missing revision", () => {
  const o = createPerceptionObserver(scope);
  o.apply(frame, 10);
  o.apply({ ...delta, revision: 3 }, 20);
  o.apply({ ...frame, revision: 3, observedAt: 21, sessions: [{ ...idle, observedAt: 15 }] }, 21);
  expect(o.read({ now: 21 }).candidates).toEqual([]);
  o.apply({ ...delta, revision: 4, observedAt: 22, sessions: [{ ...idle, observedAt: 19 }] }, 22);
  expect(o.read({ now: 22 }).candidates).toEqual([]);
  o.apply({ ...delta, revision: 5, observedAt: 23, sessions: [{ ...idle, observedAt: 23 }] }, 23);
  expect(o.read({ now: 23 }).candidates).toEqual([pinned]);
});

test("an older busy event cannot restore idle evidence across an expired connection lease", () => {
  const o = createPerceptionObserver(scope);
  const sample = { ...idle, expiresAt: 40 };
  o.apply({ ...frame, expiresAt: 15, sessions: [sample] }, 10);
  expect(o.read({ now: 10 }).candidates).toEqual([pinned]);
  expect(o.read({ now: 15 }).candidates).toEqual([]);
  o.apply({ ...frame, revision: 2, observedAt: 20, sessions: [{ ...sample, state: "working", observedAt: 9 }] }, 20);
  expect(o.read({ now: 20 }).candidates).toEqual([]);
  expect(o.read({ now: 20, pinned }).candidates).toEqual([]);
  o.apply({ ...frame, revision: 3, observedAt: 21, sessions: [{ ...sample, observedAt: 21 }] }, 21);
  expect(o.read({ now: 21 }).candidates).toEqual([pinned]);
});

test.each([
  ["partial", { coverage: "partial" }],
  ["offline", { connection: "offline" }],
  ["expired", { expiresAt: 21 }],
] as const)("%s snapshots cannot repair a missing revision even for an explicit pin", (_, incomplete) => {
  const o = createPerceptionObserver(scope);
  o.apply(frame, 10);
  expect(o.apply({ ...delta, revision: 3 }, 20)).toBe("gap");
  o.apply({ ...frame, revision: 4, observedAt: 21, sessions: [{ ...idle, observedAt: 21 }], ...incomplete }, 21);
  expect(o.read({ now: 21, pinned }).candidates).toEqual([]);

  const current = { ...frame, revision: 5, observedAt: 22, sessions: [{ ...idle, observedAt: 22 }] };
  o.apply({ ...current, coverage: "partial" }, 22);
  expect(o.read({ now: 22, pinned }).candidates).toEqual([]);
  expect(o.apply(current, 22)).toBe("accepted");
  expect(o.read({ now: 22, pinned }).candidates).toEqual([pinned]);
});

test.each([
  [60, 0, "quota_exhausted"],
  [60, 10, "quota_below_minimum"],
  [0, 60, "quota_exhausted"],
  [10, 60, "quota_below_minimum"],
] as const)("a gap may tighten but never relax a quota limit (%i to %i)", (before, during, reason) => {
  const o = createPerceptionObserver(scope);
  o.apply({ ...frame, quota: { ...reading, remainingPercent: before } }, 10);
  const quota = { ...reading, observedAt: 11, expiresAt: 40, remainingPercent: during };
  expect(o.apply({ ...delta, revision: 3, observedAt: 11, quota }, 11)).toBe("gap");
  o.apply({ ...frame, revision: 4, observedAt: 12, sessions: [{ ...idle, observedAt: 12 }] }, 12);
  const view = o.read({ now: 12, minimumRemainingPercent: 20 });
  expect(view.sessions[0].reason).toBe(reason);
  expect(view.candidates).toEqual([]);
  expect(view.sources[0].quota?.remainingPercent).toBe(Math.min(before, during));
  if (before && during) expect(o.read({ now: 30, minimumRemainingPercent: 5 }).candidates).toEqual([]);
  o.apply({ ...delta, revision: 5, observedAt: 31, quota: { ...quota, observedAt: 31, remainingPercent: 60 } }, 31);
  expect(o.read({ now: 31, minimumRemainingPercent: 20 }).candidates).toEqual([pinned]);
});

test("a missing baseline cannot establish positive quota and only a valid zero can block", () => {
  for (const sample of [
    { remainingPercent: 60 }, { remainingPercent: 0, displayOnly: true },
    { remainingPercent: 0, engineAccount: "other" }, { remainingPercent: 0, expiresAt: 11 },
    { remainingPercent: 0 },
  ]) {
    const o = createPerceptionObserver(scope);
    const quota: NonNullable<PerceptionFrame["quota"]> = { ...reading, observedAt: 11, ...sample };
    expect(o.apply({ ...delta, observedAt: 11, quota }, 11)).toBe("gap");
    o.apply({ ...frame, revision: 3, observedAt: 12, sessions: [{ ...idle, observedAt: 12 }] }, 12);
    const blocked = !quota.displayOnly && quota.engineAccount === "login" && quota.expiresAt > 11 && quota.remainingPercent === 0;
    expect(o.read({ now: 12 }).candidates).toEqual(blocked ? [] : [pinned]);
    expect(o.read({ now: 12, minimumRemainingPercent: 5 }).candidates).toEqual([]);
  }
});

function overlappingZeros(firstExpiry: number, secondExpiry: number, displayOnly = false) {
  const o = createPerceptionObserver(scope);
  const zero = { ...reading, remainingPercent: 0 };
  o.apply({ ...frame, quota: { ...zero, observedAt: 9, expiresAt: firstExpiry, displayOnly } }, 10);
  const quota = { ...zero, source: "cli" as const, observedAt: 11, expiresAt: secondExpiry };
  expect(o.apply({ ...delta, revision: 3, observedAt: 11, quota }, 11)).toBe("gap");
  expect(o.apply({ ...frame, revision: 4, observedAt: 12, sessions: [{ ...idle, observedAt: 12 }] }, 12)).toBe("accepted");
  return o;
}

test.each([
  [30, 16, false, "quota_exhausted"],
  [16, 30, false, "quota_exhausted"],
  [30, 16, true, "eligible"],
] as const)("overlapping zeros expire at %i and %i (first display-only: %s)", (first, second, displayOnly, reason) => {
  const o = overlappingZeros(first, second, displayOnly);
  expect(o.read({ now: 12 }).sessions[0].reason).toBe("quota_exhausted");
  const expected = reason === "eligible" ? [pinned] : [];
  for (const view of [o.read({ now: 18 }), o.read({ now: 18, pinned })]) {
    expect(view.sessions[0].reason).toBe(reason);
    expect(view.candidates).toEqual(expected);
  }
  expect(o.read({ now: 30 }).candidates).toEqual([pinned]);
});

test("only a positive reading newer than both overlapping zeros can release the session early", () => {
  const o = overlappingZeros(30, 16);
  expect(o.apply({ ...delta, revision: 5, observedAt: 18, quota: reading }, 18)).toBe("accepted");
  const view = o.read({ now: 18, pinned });
  expect(view.sessions[0].reason).toBe("quota_exhausted");
  expect(view.sources[0].quota).toMatchObject({ source: "official", observedAt: 9, expiresAt: 30, displayOnly: false });
  o.apply({ ...delta, revision: 6, observedAt: 19, quota: { ...reading, observedAt: 19 } }, 19);
  expect(o.read({ now: 19 }).candidates).toEqual([pinned]);
});

test("a short zero on resync cannot release the longest block in either gap order", () => {
  for (const [first, second] of [[15, 40], [40, 15]]) {
    const o = createPerceptionObserver(scope);
    o.apply({ ...frame, quota: reading }, 10);
    const zero = (observedAt: number, expiresAt: number) => ({ ...reading, observedAt, expiresAt, remainingPercent: 0 });
    expect(o.apply({ ...delta, revision: 3, observedAt: 11, quota: zero(11, first) }, 11)).toBe("gap");
    expect(o.apply({ ...delta, revision: 4, observedAt: 12, quota: zero(12, second) }, 12)).toBe("gap");
    expect(o.apply({ ...frame, revision: 5, observedAt: 13, quota: zero(13, 16),
      sessions: [{ ...idle, observedAt: 13 }] }, 13)).toBe("accepted");
    expect(o.read({ now: 17 }).sessions[0].reason).toBe("quota_exhausted");
    expect(o.read({ now: 39, pinned }).candidates).toEqual([]);
    expect(o.read({ now: 40 }).candidates).toEqual([pinned]);
  }
});
