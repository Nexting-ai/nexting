import { expect, test } from "vitest";
import { createPerceptionObserver, diffPerception, type PerceptionQuery, type PerceptionRef } from "../src/portable/agent-perception.js";
import { SessionSnapshotStore } from "../src/snapshot.js";
import { runPerceptionPairs, withCatalogDefault } from "./fixtures/perception-pairs.js";

const pairs = runPerceptionPairs(createPerceptionObserver, diffPerception);
test("the public replay has one entry per planned pair", () => {
  expect(pairs.map(p => p.id)).toEqual(Array.from({ length: 24 }, (_, i) => String(i + 1).padStart(2, "0")));
});

for (const pair of pairs) {
  test(`${pair.id} ${pair.name}`, () => {
    expect(pair.actual).toEqual(pair.expected);
    expect(pair.passed).toBe(true);
  });
}

test("switching engine and reversing input order preserves the decisions", () => {
  const reversed: typeof createPerceptionObserver = scope => {
    const observer = createPerceptionObserver({ ...scope, bindings: [...scope.bindings].reverse() });
    return {
      replaceScope: next => observer.replaceScope({ ...next, bindings: [...next.bindings].reverse() }),
      apply: (frame, now) => observer.apply({ ...frame, sessions: [...frame.sessions].reverse() }, now),
      read: observer.read,
    };
  };
  expect(runPerceptionPairs(reversed, diffPerception, "cc")).toEqual(pairs);
});

test.each(["foreground", "online", "unknown"])("a %s-only candidate rule cannot pass the suite", rule => {
  const shortcut: typeof createPerceptionObserver = scope => {
    const observer = createPerceptionObserver(scope);
    return {
      ...observer,
      read(query: PerceptionQuery & { foreground?: PerceptionRef }) {
        const snapshot = observer.read(query);
        const candidates = snapshot.sessions.filter(({ ref }) => {
          if (rule === "foreground") return ref.sessionId === query.foreground?.sessionId;
          return rule === "online" && snapshot.sources.some(s => s.computerId === ref.computerId && s.connection === "online");
        }).map(s => s.ref);
        return { ...snapshot, candidates };
      },
    };
  };
  expect(runPerceptionPairs(shortcut, diffPerception).filter(p => p.passed).length).toBeLessThan(23);
});

test.each(["cc", "codex"] as const)("an unverified %s registration cannot stand in for native turn evidence", engine => {
  const legacy = withCatalogDefault(createPerceptionObserver, (engine, computerId, sessionId) => {
    const store = new SessionSnapshotStore({ now: () => 1_780_000_000_000 });
    return store.register({ engine, computerId, sessionId, workspaceDir: "/checkout" })?.lifecycle === "idle_open";
  });
  const baseline = runPerceptionPairs(legacy, diffPerception, engine);
  expect(baseline.filter(p => !p.passed).map(p => p.id)).toEqual(["04", "24"]);
  expect(baseline.find(p => p.id === "04")?.actual[0].candidates).toEqual(["A"]);
  expect(baseline.find(p => p.id === "24")?.actual[0].candidates).toEqual(["B", "D"]);
});
