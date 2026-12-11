import { expect, test } from "vitest";
import { buildSnapshot, createSnapshotChurnLimiter, createTrailingFlush, snapshotComparisonKey, snapshotStructureKey } from "../src/bridge.js";
import type { SessionInfo } from "../src/types.js";

function row(sessionId: string, patch: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId, projectPath: "-synthetic", cwd: "/synthetic", status: "idle", source: "claude_code",
    title: "synthetic", summary: null, lastActiveAt: "2026-11-30T00:00:00.000Z", firstMessageAt: null,
    lastAgentMessageAt: null, recentMessages: [], totalMessages: 0, ...patch,
  };
}

test("a running conversation that only wrote more text is churn, not a list change", () => {
  const before = buildSnapshot([row("a", { status: "running" }), row("b")]);
  const wrote = buildSnapshot([
    row("b"),
    row("a", { status: "running", lastActiveAt: "2026-11-30T00:00:15.000Z", lastAgentMessageAt: "2026-11-30T00:00:15.000Z",
      recentMessages: [{ role: "assistant", text: "more", timestamp: "2026-11-30T00:00:15.000Z" }] as SessionInfo["recentMessages"],
      totalMessages: 4, summary: "progress" }),
  ]);
  // The full key still sees the change, so it is eventually sent ...
  expect(snapshotComparisonKey(wrote)).not.toBe(snapshotComparisonKey(before));
  // ... but its structure (rows, states, titles, keys) is identical.
  expect(snapshotStructureKey(wrote)).toBe(snapshotStructureKey(before));
});

test("new, removed, finished, renamed, rekeyed or control-changed sessions are structural", () => {
  const base = snapshotStructureKey(buildSnapshot([row("a", { status: "running" })]));
  for (const changed of [
    [row("a", { status: "running" }), row("new")],
    [],
    [row("a", { status: "idle" })],
    [row("a", { status: "running", title: "renamed" })],
    [row("a", { status: "running", e2eKeyRevision: 2 })],
    [row("a", { status: "running", controllable: true })],
  ]) expect(snapshotStructureKey(buildSnapshot(changed))).not.toBe(base);
});

test("churn-only snapshots on one socket go out at most once per gap and coalesce", () => {
  let now = 0;
  const limiter = createSnapshotChurnLimiter(60_000, () => now);
  const socket = {};
  expect(limiter.decide(socket, "s1", false)).toEqual({ send: true });
  limiter.sent(socket, "s1");
  now = 15_000;
  expect(limiter.decide(socket, "s1", false)).toEqual({ send: false, retryInMs: 45_000 });
  now = 45_000;
  expect(limiter.decide(socket, "s1", false)).toEqual({ send: false, retryInMs: 15_000 });
  now = 60_000;
  expect(limiter.decide(socket, "s1", false)).toEqual({ send: true });
});

test("structural, urgent and new-socket snapshots are never delayed", () => {
  let now = 0;
  const limiter = createSnapshotChurnLimiter(60_000, () => now);
  const socket = {};
  limiter.sent(socket, "s1");
  now = 1_000;
  expect(limiter.decide(socket, "s2", false)).toEqual({ send: true });
  expect(limiter.decide(socket, "s1", true)).toEqual({ send: true });
  expect(limiter.decide({}, "s1", false)).toEqual({ send: true });
  expect(createSnapshotChurnLimiter(0, () => now).decide(socket, "s1", false)).toEqual({ send: true });
});

test("a failed coalesced publication is logged and retried, never dropped; stopping cancels it", async () => {
  const timers: Array<{ callback: () => void; ms: number }> = [];
  const logs: string[] = [];
  let attempts = 0, active = true;
  const flush = createTrailingFlush({
    run: async () => { if (++attempts === 1) throw new Error("transport_busy"); },
    log: line => logs.push(line), isActive: () => active, retryMs: 5_000,
    setTimer: (callback, ms) => { timers.push({ callback, ms }); return timers.length; }, clearTimer: () => { timers.length = 0; },
  });
  flush.schedule(45_000);
  flush.schedule(10_000); // coalesced into the pending one
  expect(timers.map(timer => timer.ms)).toEqual([45_000]);
  timers.shift()!.callback();
  await new Promise(resolve => setImmediate(resolve));
  expect(logs).toEqual(["coalesced snapshot failed: transport_busy; retrying in 5000ms"]);
  expect(timers.map(timer => timer.ms)).toEqual([5_000]);
  timers.shift()!.callback();
  await new Promise(resolve => setImmediate(resolve));
  expect(attempts).toBe(2);
  expect(flush.pending()).toBe(false);
  flush.schedule(1_000);
  flush.cancel();
  expect(flush.pending()).toBe(false);
  active = false;
  flush.schedule(1_000);
  expect(flush.pending()).toBe(false);
});
