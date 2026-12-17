import type {
  createPerceptionObserver, diffPerception, FrameOutcome, PerceptionChange, PerceptionFrame, PerceptionQuery,
  PerceptionRef, PerceptionScope, PerceptionSnapshot, SessionObservation,
} from "../../src/portable/agent-perception.js";

type Side = {
  history?: readonly Partial<PerceptionFrame>[];
  scope?: PerceptionScope;
  input?: Partial<PerceptionFrame>;
  either?: boolean;
  foreground?: "A" | "B";
  attempt?: NonNullable<PerceptionQuery["attempt"]>["status"];
  minimumRemainingPercent?: number;
};

type Verdict = {
  candidates: string[];
  sessions: string[];
  source: string;
  followUp: PerceptionSnapshot["followUp"];
  remaining: number | null;
  outcome: FrameOutcome;
  unexpectedUpdate: boolean;
};

function expected(candidates: string[], sessions: string[], overrides: Partial<Verdict> = {}): Verdict {
  return {
    candidates, sessions, source: "complete/online", followUp: null,
    remaining: null, outcome: "accepted", unexpectedUpdate: false, ...overrides,
  };
}

function changed(d: PerceptionChange) {
  return d.reset || d.sources.length > 0 || d.upserted.length > 0 || d.removed.length > 0 || d.followUp !== undefined;
}

// Both sides start from the same clock and authorization. Only the stated input changes.
// No reader, clock, provider, dispatch implementation or test runner is required here.
export function runPerceptionPairs(
  create: typeof createPerceptionObserver,
  diff: typeof diffPerception,
  engine: "codex" | "cc" = "codex",
) {
  const t = 1_780_000_000_000;
  const now = t + 1_000;
  const span = { observedAt: t, expiresAt: t + 30_000 };
  const identity = { accountScope: "owner", projectKey: "checkout", authorizationRevision: 1 };
  const mac = { computerId: "mac", engine, engineAccount: "local-m", connectionEpoch: "first" };
  const win = { computerId: "win", engine, engineAccount: "local-w", connectionEpoch: "first" };
  const original = { ...identity, bindings: [mac, win] };
  const renewed = { ...mac, connectionEpoch: "second" };
  const idle: SessionObservation = { ...span, sessionId: "A", state: "idle", evidence: "turn" };
  const busy: SessionObservation = { ...idle, state: "working" };
  const waiting: SessionObservation = { ...idle, state: "waiting_user" };
  const closed: SessionObservation = { ...idle, state: "closed" };
  const record: SessionObservation = { ...idle, evidence: "record" };
  const base: PerceptionFrame = {
    ...identity, ...mac, ...span, kind: "snapshot", revision: 1, coverage: "complete",
    channelReady: true, supportsReview: true, connection: "online", sessions: [idle],
  };

  function replay(side: Side): Verdict {
    const observer = create(original);
    for (const [i, event] of (side.history ?? []).entries()) {
      observer.apply({ ...base, revision: i + 1, ...event }, t);
    }
    const scope = side.scope ?? original;
    if (side.scope) observer.replaceScope(scope);
    const { authorizationRevision } = scope;
    observer.apply({ ...base, ...win, authorizationRevision, sessions: [{ ...idle, sessionId: "B" }] }, now);
    const ref = (sessionId: string): PerceptionRef => {
      const { computerId, engineAccount } = sessionId === "B" ? win : mac;
      return { ...identity, authorizationRevision, sessionId, computerId, engineAccount, engine };
    };
    // A device, account, engine or grant mismatch must fail even when the short ID matches.
    const label = (c: PerceptionRef) => {
      const target = ref(c.sessionId);
      return c.accountScope === target.accountScope && c.projectKey === target.projectKey &&
        c.authorizationRevision === target.authorizationRevision && c.computerId === target.computerId &&
        c.engineAccount === target.engineAccount && c.engine === engine ? c.sessionId : "wrong-target";
    };
    const query = {
      now, pinned: side.either ? undefined : ref("A"), foreground: ref(side.foreground ?? "A"),
      minimumRemainingPercent: side.minimumRemainingPercent,
      attempt: side.attempt && { workId: "review", target: ref("A"), status: side.attempt },
    };
    const frame = { ...base, authorizationRevision, ...side.input };
    const before = observer.read(query);
    const outcome = observer.apply(frame, now);
    const after = observer.read(query);
    const source = after.sources.find(s => s.computerId === mac.computerId);
    const repeated = observer.apply(frame, now);
    return {
      candidates: after.candidates.map(label).sort(),
      sessions: after.sessions.map(s => [label(s.ref), s.state, s.reason].join("/")).sort(),
      source: source ? [source.coverage, source.connection].join("/") : "revoked",
      followUp: after.followUp,
      remaining: source?.quota?.remainingPercent ?? null,
      outcome,
      unexpectedUpdate: repeated === "accepted" || changed(diff(after, observer.read(query))) ||
        (outcome !== "accepted" && changed(diff(before, after))),
    };
  }

  const results: { id: string; name: string; passed: boolean; actual: Verdict[]; expected: Verdict[] }[] = [];
  function pair(id: string, name: string, side: (right: boolean) => Side, left: Verdict, right: Verdict) {
    const actual = [replay(side(false)), replay(side(true))];
    const expected = [left, right];
    results.push({ id, name, actual, expected, passed: JSON.stringify(actual) === JSON.stringify(expected) });
  }

  // Session summaries use identity, observed state, then the reason for this request.
  const a = "A/idle/eligible", b = "B/idle/eligible", excluded = "B/idle/not_pinned";
  const running = "A/working/working", approval = "A/waiting_user/waiting_user", shut = "A/closed/closed";
  const available = expected(["A"], [a, excluded]);
  const wait = expected([], [approval, excluded]);
  const busyOnly = expected([], [running, excluded]);
  const useB = expected(["B"], [running, b]);
  const absent = (source: string, outcome: FrameOutcome = "rejected") =>
    expected([], [excluded], { source, outcome, followUp: "target_unavailable" });

  pair("01", "foreground turn finishes", r => ({ either: true, input: { sessions: [r ? idle : busy] } }),
    useB, expected(["A", "B"], [a, b]));
  pair("02", "focus alone does not change availability", r =>
    ({ either: true, foreground: r ? "B" : "A", input: { sessions: [busy] } }), useB, useB);
  pair("03", "a pin forbids fallback", r => ({ either: !r, input: { sessions: [busy] } }), useB, busyOnly);

  pair("04", "directory entry versus turn evidence", r => ({ input: { sessions: [r ? idle : record] } }),
    expected([], ["A/unknown/unobserved", excluded]), available);
  pair("05", "empty versus failed discovery", r => ({ input: { sessions: [], coverage: r ? "unreadable" : "complete" } }),
    absent("complete/online", "accepted"), absent("unreadable/online", "accepted"));
  pair("06", "turn starts before handoff", r => ({
    history: [{}], input: { kind: "delta", revision: 2, observedAt: now, sessions: [{ ...(r ? busy : idle), observedAt: now }] },
  }), available, busyOnly);

  pair("07", "approval resumes the original turn", r => ({ input: { sessions: [r ? busy : waiting] } }), wait, busyOnly);
  pair("08", "approval versus completed turn", r => ({ input: { sessions: [r ? idle : waiting] } }), wait, available);
  pair("09", "waiting evidence expires", r => ({ input: { sessions: [{ ...waiting, expiresAt: r ? now : now + 1 }] } }),
    wait, expected([], ["A/unknown/expired", excluded]));

  pair("10", "lost lease versus confirmed disconnect", r => ({
    history: [{ expiresAt: now }], input: r ? { revision: 2, observedAt: now, connection: "offline" } : { expiresAt: now },
  }), expected([], ["A/unknown/connection_unknown", excluded], { source: "complete/unknown", outcome: "duplicate" }),
    expected([], ["A/unknown/offline", excluded], { source: "complete/offline" }));
  pair("11", "old versus current connection", r => ({
    history: [{}], scope: { ...identity, bindings: [renewed, win] }, input: r ? renewed : mac,
  }), absent("missing/unknown"), available);
  pair("12", "duplicate versus older busy event", r => ({
    history: [{ sessions: [busy] }, { sessions: [busy] }], input: { sessions: [busy], revision: r ? 1 : 2 },
  }), { ...busyOnly, outcome: "duplicate" }, { ...busyOnly, outcome: "outdated" });

  pair("13", "review capability needs confirmation", r => ({ input: { supportsReview: r ? true : null } }),
    expected([], ["A/idle/capability_unknown", excluded]), available);
  const quota = { ...span, source: "official" as const, engineAccount: mac.engineAccount, remainingPercent: null };
  pair("14", "unknown quota versus exhausted quota", r => ({
    input: { quota: { ...quota, remainingPercent: r ? 0 : null } },
  }), available, expected([], ["A/idle/quota_exhausted", excluded], { remaining: 0 }));
  pair("15", "an explicit reserve requires evidence", r => ({
    input: { quota }, minimumRemainingPercent: r ? 10 : undefined,
  }), available, expected([], ["A/idle/quota_unconfirmed", excluded]));

  const reading = { ...quota, remainingPercent: 35 };
  pair("16", "same ID from another account", r => ({
    input: { accountScope: r ? "foreign" : identity.accountScope, quota: reading },
  }), { ...available, remaining: 35 }, absent("missing/unknown"));
  pair("17", "revoked computer", r => ({
    history: [{ quota: reading }], scope: { ...identity, authorizationRevision: 2, bindings: r ? [win] : [mac, win] },
  }), available, absent("revoked"));
  pair("18", "stale authorization after a new grant", r => ({
    history: [{}], scope: { ...original, authorizationRevision: 2 }, input: { authorizationRevision: r ? 1 : 2, quota: reading },
  }), { ...available, remaining: 35 }, absent("missing/unknown"));

  const attempted = (followUp: PerceptionSnapshot["followUp"]) =>
    expected([], ["A/idle/already_attempted", "B/idle/already_attempted"], { followUp });
  pair("19", "transport write versus native receipt", r => ({ attempt: r ? "accepted" : "unconfirmed" }),
    attempted("check_receipt"), attempted("track"));
  pair("20", "reconnect with no receipt", r => ({
    history: [{ connection: "offline" }], attempt: "unconfirmed",
    input: { revision: 2, observedAt: now, connection: r ? "online" : "offline" },
  }), expected([], ["B/idle/already_attempted"], { source: "complete/offline", followUp: "wait_for_connection" }),
    attempted("check_receipt"));
  pair("21", "verified output versus confirmed return", r => ({ attempt: r ? "returned" : "verified" }),
    attempted("check_return"), attempted("returned"));

  pair("22", "closed session requires recovery", r => ({ input: { sessions: [r ? closed : idle] } }),
    available, expected([], [shut, excluded]));
  pair("23", "same name does not restore the pinned identity", r => {
    const old = { ...closed, title: "Checkout" };
    const replacement = { ...idle, sessionId: r ? "D" : "A", observedAt: now, title: old.title };
    return { history: [{ sessions: [old] }], input: { revision: 2, observedAt: now, sessions: [replacement] } };
  }, available, expected([], [excluded, "D/idle/not_pinned"], { followUp: "target_unavailable" }));
  pair("24", "new session needs independent turn evidence", r => ({
    either: true, input: { sessions: [closed, { ...(r ? idle : record), sessionId: "D" }] },
  }), expected(["B"], [shut, b, "D/unknown/unobserved"]), expected(["B", "D"], [shut, b, "D/idle/eligible"]));

  return results;
}

// Controlled ablation, not a simulation of a historic dispatch. Keep the
// scope, inputs and every other rule fixed. Only substitute the catalog's
// treatment of a bare entry, when it would assign an idle lifecycle.
export function withCatalogDefault(
  create: typeof createPerceptionObserver,
  defaultsToIdle: (engine: "cc" | "codex", computerId: string, sessionId: string) => boolean,
): typeof createPerceptionObserver {
  return scope => {
    const observer = create(scope);
    return {
      ...observer,
      apply(frame, now) {
        const { engine, computerId } = frame;
        const sessions = frame.sessions.map(s =>
          s.evidence === "record" && (engine === "cc" || engine === "codex") && defaultsToIdle(engine, computerId, s.sessionId)
            ? { ...s, state: "idle" as const, evidence: "runtime" as const } : s);
        return observer.apply({ ...frame, sessions }, now);
      },
    };
  };
}
