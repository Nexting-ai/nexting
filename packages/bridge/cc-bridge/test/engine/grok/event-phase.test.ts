import { describe, expect, it } from "vitest";
import {
  grokEventActivity,
  grokEventActivityFromDisk,
  grokTuiStatusLabel,
  grokTuiStatusLine,
} from "../../../src/engine/grok/event-phase.js";

function ev(type: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ts: extra.ts ?? "2026-08-17T06:00:00.000Z", type, ...extra });
}

describe("grokEventActivity", () => {
  it("is working with Waiting for response after waiting_for_model", () => {
    const text = [
      ev("turn_started", { ts: "2026-08-17T06:00:00.000Z" }),
      ev("phase_changed", { phase: "waiting_for_model", ts: "2026-08-17T06:00:01.000Z" }),
    ].join("\n");
    expect(grokEventActivity(text)).toMatchObject({
      activity: "working",
      workPhase: "responding",
      tuiPhase: "waiting_for_model",
      tuiLabel: "Waiting for response",
      phaseStartedAt: "2026-08-17T06:00:01.000Z",
    });
    expect(grokTuiStatusLabel("responding")).toBe("Waiting for response");
    expect(grokTuiStatusLine("waiting_for_model")).toBe("Waiting for response");
    expect(grokTuiStatusLine("streaming_text")).toBe("Responding");
    expect(grokTuiStatusLine("tool_execution", "read_file")).toBe("Running: read_file");
    expect(grokTuiStatusLine("permission_prompt")).toBe("Action Required");
  });

  it("maps streaming_reasoning to Thinking and does not reset elapsed on token repeats", () => {
    const text = [
      ev("turn_started", { ts: "2026-08-17T06:00:00.000Z" }),
      ev("phase_changed", { phase: "streaming_reasoning", ts: "2026-08-17T06:00:05.000Z" }),
      ev("phase_changed", { phase: "streaming_reasoning", ts: "2026-08-17T06:00:08.000Z" }),
    ].join("\n");
    expect(grokEventActivity(text)).toMatchObject({
      activity: "working",
      workPhase: "thinking",
      tuiPhase: "streaming_reasoning",
      tuiLabel: "Thinking",
      phaseStartedAt: "2026-08-17T06:00:05.000Z",
    });
    expect(grokTuiStatusLabel("thinking")).toBe("Thinking");
  });

  it("uses the official Running: tool copy during tool_execution", () => {
    const text = [
      ev("turn_started"),
      ev("phase_changed", { phase: "tool_execution", ts: "2026-08-17T06:00:10.000Z" }),
      ev("tool_started", { tool_name: "read_file" }),
    ].join("\n");
    expect(grokEventActivity(text)).toMatchObject({
      activity: "working",
      tuiPhase: "tool_execution",
      tuiLabel: "Running: read_file",
    });
  });

  it("is idle after turn_ended even if the last phase was streaming", () => {
    const text = [
      ev("turn_started"),
      ev("phase_changed", { phase: "streaming_text" }),
      ev("turn_ended", { ts: "2026-08-17T06:10:00.000Z" }),
    ].join("\n");
    expect(grokEventActivity(text)).toEqual({ activity: "idle", turnEndedAt: "2026-08-17T06:10:00.000Z" });
  });

  it("keeps the latest always-approve bit from turn_started and yolo_toggled", () => {
    const text = [
      ev("turn_started", { ts: "2026-11-20T06:00:00.000Z", yolo_mode: true }),
      ev("turn_ended", { ts: "2026-11-20T06:01:00.000Z" }),
      ev("yolo_toggled", { ts: "2026-11-20T06:02:00.000Z", enabled: false }),
    ].join("\n");
    expect(grokEventActivity(text).yolo).toEqual({
      enabled: false,
      atMs: Date.parse("2026-11-20T06:02:00.000Z"),
    });
    expect(grokEventActivity(ev("turn_ended")).yolo).toBeUndefined();
  });
});

describe("grokEventActivityFromDisk", () => {
  it("preserves an official terminal instead of dropping its idle evidence", () => {
    const rows = grokEventActivityFromDisk({
      disk: [{ sessionId: "s-done", title: "done", cwd: "/repo" }],
      sessionRoot: "/sessions",
      onlySessionIds: ["s-done"],
      readTail: () => ev("turn_ended"),
    });
    expect(rows["s-done"]).toEqual({ activity: "idle", turnEndedAt: "2026-08-17T06:00:00.000Z" });
  });

  it("reads official events.jsonl for live sessions", () => {
    const rows = grokEventActivityFromDisk({
      disk: [
        { sessionId: "s-open", title: "open", cwd: "/repo" },
        { sessionId: "s-closed", title: "closed", cwd: "/repo" },
      ],
      sessionRoot: "/sessions",
      onlySessionIds: ["s-open"],
      readTail: (filePath) => {
        if (!filePath.endsWith("/s-open/events.jsonl")) {
          throw new Error(`unexpected ${filePath}`);
        }
        return ev("turn_started") + "\n" + ev("phase_changed", { phase: "tool_execution" });
      },
    });
    expect(rows["s-open"]).toMatchObject({
      activity: "working",
      workPhase: "working",
    });
    expect(rows["s-closed"]).toBeUndefined();
  });
});
