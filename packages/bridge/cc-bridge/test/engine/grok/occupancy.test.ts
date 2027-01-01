import { describe, expect, it } from "vitest";
import {
  GROK_CLOUD_SNAPSHOT_MAX,
  grokCloudSnapshot,
  capGrokCloudSnapshot,
  slimGrokCloudSnapshotRow,
  grokSessionAction,
  projectGrokSessions,
  uniqueGrokIds,
  withGrokSourceDevice,
} from "../../../src/engine/grok/occupancy.js";

const disk = [
  { sessionId: "s-live", title: "live", cwd: "/repo" },
  { sessionId: "s-busy", title: "busy", cwd: "/repo" },
  { sessionId: "s-idle", title: "idle", cwd: "/repo" },
];

describe("grok occupancy", () => {
  it("treats an official TUI pid as live and sendable, never occupied", () => {
    const rows = projectGrokSessions({
      disk,
      leaderSessionIds: ["s-live"],
      foreignPagerSessionIds: ["s-busy"],
    });
    expect(rows.find((r) => r.sessionId === "s-live")?.presence).toBe("live");
    expect(rows.find((r) => r.sessionId === "s-busy")?.presence).toBe("live");
    expect(rows.find((r) => r.sessionId === "s-idle")?.presence).toBe("idle");
    expect(rows.map((r) => r.presence)).not.toContain("occupied");
    expect(grokSessionAction("s-busy", rows)).toEqual({
      load: true,
      send: true,
    });
    expect(grokSessionAction("s-live", rows)).toEqual({
      load: true,
      send: true,
    });
    expect(grokSessionAction("s-idle", rows)).toEqual({
      load: true,
      send: true,
    });
  });

  it("leader wins over a stale foreign mark for the same id", () => {
    const rows = projectGrokSessions({
      disk: [{ sessionId: "s1", title: "t", cwd: "/r" }],
      leaderSessionIds: ["s1"],
      foreignPagerSessionIds: ["s1"],
    });
    expect(rows[0].presence).toBe("live");
    expect(grokSessionAction("s1", rows).send).toBe(true);
  });

  it("marks working only on live sessions so a closed TUI cannot stay 进行中", () => {
    const rows = projectGrokSessions({
      disk,
      leaderSessionIds: ["s-live"],
      foreignPagerSessionIds: ["s-busy"],
      workingSessionIds: ["s-live", "s-idle"],
      workPhases: { "s-live": "thinking" },
      tuiPhases: { "s-live": "streaming_reasoning" },
      phaseStartedAt: { "s-live": "2026-08-17T06:00:01.000Z" },
    });
    expect(rows.find((r) => r.sessionId === "s-live")).toMatchObject({
      presence: "live",
      activity: "working",
      workPhase: "thinking",
      tuiPhase: "streaming_reasoning",
      phaseStartedAt: "2026-08-17T06:00:01.000Z",
      tuiLabel: "Thinking",
    });
    expect(rows.find((r) => r.sessionId === "s-idle")).toMatchObject({
      presence: "idle",
      activity: "idle",
    });
    expect(rows.find((r) => r.sessionId === "s-busy")?.activity).toBe("idle");
  });

  it("approval outranks unread, and unread only survives after work ends", () => {
    const rows = projectGrokSessions({
      disk,
      leaderSessionIds: ["s-live"],
      foreignPagerSessionIds: [],
      workingSessionIds: ["s-live"],
      pendingControls: { "s-busy": { promptId: "p1", title: "Run tests" } },
      unreadSessionIds: ["s-live", "s-busy", "s-idle"],
    });
    expect(rows.find((r) => r.sessionId === "s-busy")).toMatchObject({
      pendingPromptId: "p1",
      activeFlags: ["waitingOnApproval"],
      hasUnreadTurn: false,
    });
    expect(rows.find((r) => r.sessionId === "s-live")?.hasUnreadTurn).toBe(
      false,
    );
    expect(rows.find((r) => r.sessionId === "s-idle")?.hasUnreadTurn).toBe(
      true,
    );
  });

  it("does not paint ACP-loaded idle sessions as already open on Mac", () => {
    const rows = projectGrokSessions({
      disk,
      leaderSessionIds: uniqueGrokIds(["s-live"], ["s-idle"]),
      tuiLiveSessionIds: ["s-live"],
      acpLoadedSessionIds: ["s-idle"],
      foreignPagerSessionIds: [],
      workingSessionIds: ["s-live"],
    });
    expect(rows.find((r) => r.sessionId === "s-live")).toMatchObject({
      presence: "live",
      activity: "working",
    });
    expect(rows.find((r) => r.sessionId === "s-idle")).toMatchObject({
      presence: "idle",
      activity: "idle",
    });
  });

  it("keeps a phone ACP turn working without a TUI pid", () => {
    const rows = projectGrokSessions({
      disk,
      leaderSessionIds: ["s-idle"],
      tuiLiveSessionIds: [],
      acpLoadedSessionIds: ["s-idle"],
      foreignPagerSessionIds: [],
      workingSessionIds: ["s-idle"],
    });
    expect(rows.find((r) => r.sessionId === "s-idle")).toMatchObject({
      presence: "idle",
      activity: "working",
    });
  });

  it("unknown ids are not found", () => {
    expect(grokSessionAction("missing", [])).toEqual({
      load: false,
      send: false,
      reason: "not_found",
    });
  });

  it("caps a fat Cloud snapshot so the open burst cannot 1006 the WSS", () => {
    const live = {
      sessionId: "live-old",
      presence: "live" as const,
      activity: "idle" as const,
      lastActiveAt: "2024-01-01T00:00:00.000Z",
    };
    const working = {
      sessionId: "working-old",
      presence: "live" as const,
      activity: "working" as const,
      lastActiveAt: "2024-01-01T00:00:00.000Z",
    };
    const unread = {
      sessionId: "unread-old",
      presence: "idle" as const,
      activity: "idle" as const,
      hasUnreadTurn: true,
      lastActiveAt: "2024-01-01T00:00:00.000Z",
    };
    const idle = Array.from({ length: 300 }, (_, i) => ({
      sessionId: `idle-${String(i).padStart(3, "0")}`,
      presence: "idle" as const,
      activity: "idle" as const,
      lastActiveAt: `2026-09-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
      updatedAt: `2026-09-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
    }));
    const capped = capGrokCloudSnapshot([live, working, unread, ...idle]);
    expect(capped.length).toBeLessThanOrEqual(GROK_CLOUD_SNAPSHOT_MAX);
    expect(capped.map((row) => row.sessionId)).toEqual(
      expect.arrayContaining(["live-old", "working-old", "unread-old"]),
    );
    expect(capped.some((row) => row.sessionId === "idle-000")).toBe(false);
  });

  it("keeps project cwd and the live permission while stripping transcript and model config", () => {
    const slim = slimGrokCloudSnapshotRow({
      sessionId: "s1",
      title: "t",
      cwd: "/huge/path",
      presence: "idle" as const,
      activity: "idle" as const,
      lastTurnSummary: "x".repeat(4000),
      model: "grok-4",
      effort: "high",
      permissionMode: "auto",
      lastActiveAt: "2026-09-01T00:00:00.000Z",
    });
    expect(slim).toEqual({
      sessionId: "s1",
      title: "t",
      cwd: "/huge/path",
      presence: "idle",
      activity: "idle",
      lastActiveAt: "2026-09-01T00:00:00.000Z",
      permissionMode: "auto",
    });
    expect(slim.cwd).toBe("/huge/path");
    expect(slim).not.toHaveProperty("lastTurnSummary");
  });

  it("preserves existing-session project paths through the exact runtime projection", () => {
    const rows = projectGrokSessions({ disk: [
      ...disk,
      { sessionId: "another", title: "another", cwd: "/another/repo" },
    ], leaderSessionIds: [], foreignPagerSessionIds: [] });
    const wire = grokCloudSnapshot(rows, "mac-42", (id) => `sealed:${id}`);
    expect(new Set(wire.map((row) => row.cwd))).toEqual(new Set(["/repo", "/another/repo"]));
    expect(wire.every((row) => row.sourceDeviceId === "mac-42")).toBe(true);
    expect(wire.every((row) => row.title === `sealed:${row.sessionId}`)).toBe(true);
    expect(wire.every((row) => !("lastTurnSummary" in row))).toBe(true);
  });

  it("writes sourceDeviceId on every snapshot row", () => {
    const rows = projectGrokSessions({
      disk,
      leaderSessionIds: ["s-live"],
      foreignPagerSessionIds: ["s-busy"],
    });
    const stamped = withGrokSourceDevice(rows, "mac-42");
    expect(stamped.every((row) => row.sourceDeviceId === "mac-42")).toBe(true);
    expect(stamped.map((row) => row.sessionId)).toEqual(
      rows.map((row) => row.sessionId),
    );
  });
});
