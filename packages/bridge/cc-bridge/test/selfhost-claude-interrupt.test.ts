import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createClaudeNotificationTracker } from "../src/claude-notification-tracker.js";

const sessionId = "10000000-0000-4000-8000-000000000001";
const turnId = "10000000-0000-4000-8000-000000000002";
const markerId = "10000000-0000-4000-8000-000000000003";
const nativeUser = (uuid = turnId, text = "synthetic task") => ({ type: "user", sessionId, uuid,
  timestamp: new Date().toISOString(), message: { role: "user", content: text } });
const assistant = { type: "assistant", sessionId, uuid: "10000000-0000-4000-8000-000000000004",
  message: { role: "assistant", id: "msg_current", content: [{ type: "text", text: "working" }], stop_reason: null } };
const marker = () => ({ type: "user", sessionId, uuid: markerId, timestamp: new Date().toISOString(),
  interruptedMessageId: "msg_current", interruptedByShutdown: false,
  message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });

async function fixture(enabled = true, userOverrides: Record<string, unknown> = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "selfhost-cc-interrupt-"));
  const file = path.join(root, "session.jsonl");
  await fs.writeFile(file, "");
  const frames: Array<Record<string, any>> = [];
  const tracker = createClaudeNotificationTracker({ findFile: async () => file,
    emit: frame => frames.push(frame), pollMs: 60_000, selfHostedInterruptProof: enabled });
  const append = (rows: unknown[]) => fs.appendFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  await tracker.prepare(sessionId, "send-request", "synthetic task");
  await append([{ ...nativeUser(), ...userOverrides }, assistant]);
  await tracker.refresh(sessionId);
  return { tracker, frames, append, file,
    close: async () => { tracker.stop(); await fs.rm(root, { recursive: true, force: true }); } };
}

it("confirms a requested exact native turn only from a new matching JSONL interruption", async () => {
  const f = await fixture(); let writes = 0;
  try {
    expect(await f.tracker.interrupt(sessionId, turnId, "stop-request", {
      isCurrent: () => true, dispatch: async current => { expect(await current()).toBe(true); writes++; return true; },
    })).toBe(true);
    expect(f.frames.some(frame => frame.payload.outcome === "interrupted")).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 2));
    await f.append([marker()]); await f.tracker.refresh(sessionId);
    expect(f.frames.at(-1)).toMatchObject({ type: "cc_event", kind: "term_turn", sessionId,
      payload: { running: false, outcome: "interrupted", requestId: "send-request", turnId,
        stopRequestId: "stop-request", eventId: markerId, interruptedMessageId: "msg_current" } });
    await f.tracker.refresh(sessionId);
    expect(f.frames.filter(frame => frame.payload.outcome === "interrupted")).toHaveLength(1);
    expect(writes).toBe(1);
  } finally { await f.close(); }
});

it.each(["foreign-session", "non-user-role"])("never establishes Stop ownership from a %s user record", async mode => {
  const f = await fixture(true, mode === "foreign-session" ? { sessionId: "foreign" }
    : { message: { role: "assistant", content: "synthetic task" } });
  let writes = 0;
  try {
    expect(await f.tracker.interrupt(sessionId, turnId, "stop-request", {
      isCurrent: () => true, dispatch: async () => { writes++; return true; },
    })).toBe(false);
    expect(writes).toBe(0);
  } finally { await f.close(); }
});

it("exposes a synchronous final-write fence that rejects a successor after the awaited observation", async () => {
  const f = await fixture(); let writes = 0;
  try {
    expect(await f.tracker.interrupt(sessionId, turnId, "stop-request", {
      isCurrent: () => true, dispatch: async (refresh, current) => {
        expect(await refresh()).toBe(true);
        await f.tracker.prepare(sessionId, "successor", "next task");
        if (!current()) return false;
        writes++; return true;
      },
    })).toBe(false);
    expect(writes).toBe(0);
  } finally { await f.close(); }
});

it.each(["shutdown", "send-now", "other-message", "missing-id", "other-session", "mixed-content", "other-role"])("does not turn %s into Stop proof", async kind => {
  const f = await fixture();
  try {
    expect(await f.tracker.interrupt(sessionId, turnId, "stop-request", { isCurrent: () => true, dispatch: async current => current() })).toBe(true);
    const row: Record<string, any> = marker();
    if (kind === "shutdown") row.interruptedByShutdown = true;
    if (kind === "send-now") row.interruptedBySendNow = true;
    if (kind === "other-message") row.interruptedMessageId = "msg_previous";
    if (kind === "missing-id") delete row.interruptedMessageId;
    if (kind === "other-session") row.sessionId = "foreign";
    if (kind === "mixed-content") row.message.content.push({ type: "text", text: "new instruction" });
    if (kind === "other-role") row.message.role = "assistant";
    await f.append([row]); await f.tracker.refresh(sessionId);
    expect(f.frames.some(frame => frame.payload.outcome === "interrupted")).toBe(false);
  } finally { await f.close(); }
});

it("rejects a pending successor before dispatch", async () => {
  const f = await fixture(); let writes = 0;
  try {
    await f.tracker.prepare(sessionId, "next-request", "next task");
    expect(await f.tracker.interrupt(sessionId, turnId, "stop-request", {
      isCurrent: () => true, dispatch: async () => { writes++; return true; },
    })).toBe(false);
    expect(writes).toBe(0);
  } finally { await f.close(); }
});

it("claims one Stop per native turn across concurrent requests and accepted-but-unconfirmed writes", async () => {
  const f = await fixture(); let writes = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const action = { isCurrent: () => true, dispatch: async (current: () => Promise<boolean>) => {
      await held; if (!await current()) return false; writes++; return true;
    } };
    const first = f.tracker.interrupt(sessionId, turnId, "stop-one", action);
    const second = f.tracker.interrupt(sessionId, turnId, "stop-two", action);
    release();
    expect(await Promise.all([first, second])).toEqual([true, false]);
    expect(await f.tracker.interrupt(sessionId, turnId, "stop-three", action)).toBe(false);
    expect(writes).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 2));
    const row = marker(); row.message.content[0].text = "[Request interrupted by user for tool use]";
    await f.append([row]); await f.tracker.refresh(sessionId);
    expect(f.frames.at(-1)?.payload.stopRequestId).toBe("stop-one");
  } finally { release(); await f.close(); }
});

it.each(["older-api", "api-changed-after-stop", "timestamp-before-write", "timestamp-equal-write", "timestamp-missing"])("keeps %s as unknown instead of confirming Stop", async mode => {
  const f = await fixture();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    if (mode === "older-api") { await f.append([{ ...assistant, message: { ...assistant.message, id: "msg_latest" } }]); await f.tracker.refresh(sessionId); }
    expect(await f.tracker.interrupt(sessionId, turnId, "stop-request", { isCurrent: () => true, dispatch: async current => current() })).toBe(true);
    if (mode === "api-changed-after-stop") await f.append([{ ...assistant, message: { ...assistant.message, id: "msg_latest" } }]);
    const row: Record<string, any> = marker();
    row.timestamp = new Date(now + 1).toISOString();
    if (mode === "timestamp-before-write") row.timestamp = new Date(now - 1).toISOString();
    if (mode === "timestamp-equal-write") row.timestamp = new Date(now).toISOString();
    if (mode === "timestamp-missing") delete row.timestamp;
    await f.append([row]); await f.tracker.refresh(sessionId);
    expect(f.frames.some(frame => frame.payload.outcome === "interrupted")).toBe(false);
  } finally { clock.mockRestore(); await f.close(); }
});

it("rejects another native cancellation appended after the final poll but before the actual write completes", async () => {
  const f = await fixture();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    expect(await f.tracker.interrupt(sessionId, turnId, "stop-request", {
      isCurrent: () => true,
      dispatch: async (refresh, current) => {
        expect(await refresh()).toBe(true);
        await f.append([{ ...marker(), timestamp: new Date(now).toISOString() }]);
        // The append was not read by this poll. Simulate a later successful
        // Esc; its completion must not adopt that earlier cancellation.
        clock.mockReturnValue(now + 1);
        return current();
      },
    })).toBe(true);
    await f.tracker.refresh(sessionId);
    expect(f.frames.some(frame => frame.payload.outcome === "interrupted")).toBe(false);
  } finally { clock.mockRestore(); await f.close(); }
});

it("does not claim a marker observed before the dispatch or after process ownership changes", async () => {
  for (const mode of ["before", "replaced"] as const) {
    const f = await fixture(); let current = true;
    try {
      await f.tracker.interrupt(sessionId, turnId, "stop-request", { isCurrent: () => current,
        dispatch: async check => {
          if (mode === "before") { await f.append([marker()]); await f.tracker.refresh(sessionId); }
          return check();
        } });
      if (mode === "replaced") { current = false; await f.append([marker()]); await f.tracker.refresh(sessionId); }
      expect(f.frames.some(frame => frame.payload.outcome === "interrupted")).toBe(false);
    } finally { await f.close(); }
  }
});

it("does not accept a replacement transcript file or enable this proof on the official default", async () => {
  for (const enabled of [true, false]) {
    const f = await fixture(enabled); let writes = 0;
    try {
      const accepted = await f.tracker.interrupt(sessionId, turnId, "stop-request", {
        isCurrent: () => true, dispatch: async check => { if (!await check()) return false; writes++; return true; },
      });
      expect(accepted).toBe(enabled);
      if (enabled) {
        const replacement = `${f.file}.new`;
        await fs.writeFile(replacement, [nativeUser(), assistant, marker()].map(row => JSON.stringify(row)).join("\n") + "\n");
        await fs.rename(replacement, f.file);
      } else await f.append([marker()]);
      await f.tracker.refresh(sessionId);
      expect(f.frames.some(frame => frame.payload.outcome === "interrupted")).toBe(false);
      expect(writes).toBe(enabled ? 1 : 0);
    } finally { await f.close(); }
  }
});
