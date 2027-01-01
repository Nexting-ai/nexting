import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { codexNotificationTerminals } from "../src/engine/codex-notification-terminal.js";
import { createTranscriptFollower } from "../src/transcript-watcher.js";

const terminal = (turn: string, error?: object) => JSON.stringify({
  timestamp: "2026-10-08T14:02:44.231Z", type: "event_msg",
  payload: { type: "task_complete", turn_id: turn, last_agent_message: null, ...(error ? { error } : {}) },
});
describe("Codex native terminal fallback", () => {
  it("keeps native identity/time and failure separate from success without leaking errors", () => {
    const frames = codexNotificationTerminals([terminal("native", { message: "workspace routing discovery unauthorized (401)" })]);
    expect(frames).toEqual([{ type: "cc_event", kind: "term_turn", payload: {
      running: false, turnId: "native", outcome: "failed", occurredAt: Date.parse("2026-10-08T14:02:44.231Z"),
    } }]);
    expect(codexNotificationTerminals([terminal("ok")])[0]).toMatchObject({ payload: { outcome: "completed" } });
    expect(codexNotificationTerminals(['null', '{}', 'bad', JSON.stringify({ type: "response_item", payload: { text: "task complete" } })])).toEqual([]);
  });
  it("never emits history, handles split writes, and retries a dropped terminal", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-apns-"));
    const file = path.join(dir, "rollout.jsonl");
    await fs.writeFile(file, terminal("history") + "\n");
    const delivered: Record<string, unknown>[] = [];
    let connected = false;
    const follower = createTranscriptFollower({ sessionId: "isolated", file, parse: () => [], nativeFrames: codexNotificationTerminals,
      emit: frame => { if (!connected) return false; delivered.push(frame); return true; } });
    try {
      await follower.start(); await follower.poke();
      expect(delivered).toEqual([]);
      const line = terminal("fresh", { message: "401" });
      await fs.appendFile(file, line.slice(0, 50)); await follower.poke();
      await fs.appendFile(file, line.slice(50) + "\n"); await follower.poke();
      expect(delivered).toEqual([]);
      connected = true; await follower.poke(); await follower.poke();
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ sessionId: "isolated", payload: { turnId: "fresh", outcome: "failed" } });
      await fs.writeFile(file, terminal("rewritten") + "\n"); await follower.poke();
      expect(delivered.filter(frame => frame.kind === "term_turn")).toHaveLength(1);
    } finally { follower.stop(); await fs.rm(dir, { recursive: true, force: true }); }
  });
});


it("uses the native UserMessage client ID as receipt evidence without message content", () => {
  const row = JSON.stringify({ timestamp: "2026-10-08T14:58:29.091Z", type: "event_msg", payload: {
    type: "item_completed", turn_id: "native-turn", item: { type: "UserMessage", client_id: "phone-request", content: ["private text"] },
  } });
  const frames = codexNotificationTerminals([row]);
  expect(frames).toEqual([
    { type: "cc_event", kind: "send_receipt", payload: { requestId: "phone-request", ok: true, turnId: "native-turn" } },
    { type: "cc_event", kind: "term_turn", payload: { requestId: "phone-request", running: true, turnId: "native-turn", occurredAt: Date.parse("2026-10-08T14:58:29.091Z") } },
  ]);
  expect(JSON.stringify(frames)).not.toContain("private text");
  expect(codexNotificationTerminals([row.replace('"client_id":"phone-request",', '')])).toEqual([]);
});


it("watermark reconciliation does not skip a terminal blocked by reconnect", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-apns-watermark-"));
  const file = path.join(dir, "rollout.jsonl");
  await fs.writeFile(file, "");
  let connected = false;
  const delivered: Record<string, unknown>[] = [];
  const follower = createTranscriptFollower({ sessionId: "isolated", file, parse: () => [], nativeFrames: codexNotificationTerminals,
    countEntries: async () => ({ entryCount: 0, size: (await fs.stat(file)).size }),
    emit: frame => { if (!connected) return false; delivered.push(frame); return true; } });
  try {
    await follower.start();
    await fs.appendFile(file, terminal("fresh") + "\n");
    await follower.reconcileWatermark();
    connected = true;
    await follower.poke();
    expect(delivered.filter(frame => frame.kind === "term_turn")).toHaveLength(1);
  } finally { follower.stop(); await fs.rm(dir, { recursive: true, force: true }); }
});


it("watermark reads cannot consume newly appended or partial native evidence", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-apns-race-"));
  const file = path.join(dir, "rollout.jsonl");
  await fs.writeFile(file, "");
  const delivered: Record<string, unknown>[] = [];
  let appendOnCount = false;
  const follower = createTranscriptFollower({ sessionId: "isolated", file, parse: () => [], nativeFrames: codexNotificationTerminals,
    countEntries: async () => {
      if (appendOnCount) { appendOnCount = false; await fs.appendFile(file, terminal("during-count") + "\n"); }
      return { entryCount: 0, size: (await fs.stat(file)).size };
    },
    emit: frame => { delivered.push(frame); return true; } });
  try {
    await follower.start();
    appendOnCount = true;
    await follower.reconcileWatermark(); await follower.poke();
    const line = terminal("partial");
    await fs.appendFile(file, line.slice(0, 30)); await follower.reconcileWatermark();
    await fs.appendFile(file, line.slice(30) + "\n"); await follower.poke();
    expect(delivered.map(frame => (frame.payload as { turnId: string }).turnId)).toEqual(["during-count", "partial"]);
  } finally { follower.stop(); await fs.rm(dir, { recursive: true, force: true }); }
});
