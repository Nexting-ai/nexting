import { afterEach, expect, test, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CursorOperationStore } from "../src/cursor/cursor-operation-store.js";
import { readIndexedTranscriptWindow } from "../src/transcript-window-core.js";
import { readGrokHistoryWindow, resetGrokHistoryWindowForTests } from "../src/engine/grok/history.js";
import { handleGrokHistoryRequest } from "../src/engine/grok/history-rpc.js";
import { makeBridgeHandler } from "../src/bridge.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const clean of cleanup.splice(0).reverse()) clean(); });
function directory() { const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-pagination-")); cleanup.push(() => fs.rmSync(root, { recursive: true, force: true })); return root; }
function journal() {
  const file = path.join(directory(), "journal.sqlite");
  const store = new CursorOperationStore(file, "synthetic-pagination-key", true); cleanup.push(() => store.close());
  const append = (intent: string, count: number) => {
    store.prepare(intent, "draft", { content: "synthetic" });
    store.bind(intent, { sessionId: "native", originSessionId: null, cwd: "/synthetic", capabilityRevision: "r1" });
    store.transition(intent, "queued"); store.beginPromptDispatch(intent);
    for (let i = 0; i < count; i++) {
      const frame = store.stampEvent({ type: "cursor_event", sessionId: "native", kind: "content", payload: {
        v: 1, kind: "content", sessionId: "native", intentId: intent,
        block: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${intent}:${i}` } },
      } });
      store.enqueueEvent(frame, frame); store.acknowledge(String(frame.eventId), "native");
    }
    const end = store.stampEvent({ type: "cursor_event", sessionId: "native", kind: "delivery", payload: { intentId: intent, state: "completed" } });
    store.enqueueEvent(end, end, { intentId: intent, phase: "completed" }); store.acknowledge(String(end.eventId), "native");
  };
  return { store, append };
}
test("Cursor pages keep an authenticated boundary across append, preserve order and reject foreign cursors", () => {
  const { store, append } = journal(); append("first", 205);
  const latest = store.nativeHistoryPage("native");
  expect(latest.events).toHaveLength(200); expect(latest.before).not.toBeNull();
  append("later", 3);
  const older = store.nativeHistoryPage("native", latest.before!);
  expect(older.events).toHaveLength(5); expect(older.before).toBeNull();
  expect((older.events[0].block as any).content.text).toBe("first:0");
  expect(() => store.nativeHistoryPage("native", { ...latest.before!, eventId: "foreign" })).toThrow("cursor_selfhost_history_cursor_stale");
  expect(() => store.nativeHistoryPage("foreign", latest.before!)).toThrow("unavailable");
});
test("Cursor pagination is byte bounded without losing a larger complete history", () => {
  const { store, append } = journal(); append("entry".repeat(200), 205);
  const latest = store.nativeHistoryPage("native", undefined, 5000);
  expect(latest.events.length).toBeGreaterThan(0); expect(latest.events.length).toBeLessThan(200);
  expect(Buffer.byteLength(JSON.stringify(latest.events))).toBeLessThanOrEqual(5000);
  expect(latest.before).not.toBeNull();
});
test("CC/Codex opt-in source generations survive append and reject rewritten history; default DTO unchanged", async () => {
  const root = directory(); const file = path.join(root, "synthetic.jsonl"); const cache = new Map();
  const parse = (lines: string[]) => lines.filter(Boolean).map(line => JSON.parse(line));
  fs.writeFileSync(file, Array.from({ length: 12 }, (_, i) => JSON.stringify({ kind: "user_text", text: `${i}` }) + "\n").join(""));
  const latest = await readIndexedTranscriptWindow(file, { tail: 5, historyFormat: 1 }, cache, parse);
  expect(latest.startIndex).toBe(7); expect(latest.sourceEpoch).toMatch(/^[a-f0-9]{32}$/);
  fs.appendFileSync(file, JSON.stringify({ kind: "user_text", text: "live" }) + "\n");
  const older = await readIndexedTranscriptWindow(file, { fromIndex: 0, limit: 7, historyFormat: 1, expectedSourceEpoch: latest.sourceEpoch }, cache, parse);
  expect(older.sourceEpoch).toBe(latest.sourceEpoch); expect(older.entries).toHaveLength(7);
  expect(await readIndexedTranscriptWindow(file, { tail: 1 }, cache, parse)).not.toHaveProperty("sourceEpoch");
  fs.writeFileSync(file, JSON.stringify({ kind: "user_text", text: "replacement" }) + "\n");
  await expect(readIndexedTranscriptWindow(file, { fromIndex: 0, limit: 7, historyFormat: 1, expectedSourceEpoch: latest.sourceEpoch }, cache, parse)).rejects.toThrow("history_source_changed");
});
test.each([true, false])("Grok selfHosted=%s only strict history stays at the requested boundary", async selfHosted => {
  let fills = 0;
  const result = await handleGrokHistoryRequest({ sessionId: "synthetic", requestId: "older", beforeIndex: 10, tail: 5, historyFormat: 1 }, {
    selfHosted,
    resolvePath: () => "/synthetic/unused", readWindow: async () => ({ turns: [{ id: "epoch:0:0", kind: "text", text: "older" }], startIndex: 5, total: 20, source: { kind: "updates", epoch: "epoch", revision: 30, path: "/synthetic/unused" } }),
    watch: { cursor: { epoch: "epoch", revision: 40 }, fillGap: async () => { fills++; return { turns: [{ id: "epoch:35:0", kind: "text", text: "latest" }], source: { kind: "updates", epoch: "epoch", revision: 40 } }; } },
  });
  expect(fills).toBe(selfHosted ? 0 : 1); expect(result.turns.map(turn => turn.text)).toEqual(selfHosted ? ["older"] : ["older", "latest"]);
});
test("opt-in transcript cursor rejects a same-size middle rewrite followed by append, including after cache restart", async () => {
  const root = directory(); const file = path.join(root, "history.jsonl"); const persist = path.join(root, "index");
  const source = Array.from({ length: 40 }, (_, i) => JSON.stringify({ kind: "user_text", text: `row-${String(i).padStart(2, "0")}-${"x".repeat(80)}` }) + "\n");
  fs.writeFileSync(file, source.join(""));
  const parse = (lines: string[]) => lines.filter(Boolean).map(line => JSON.parse(line));
  const latest = await readIndexedTranscriptWindow(file, { tail: 10, historyFormat: 1 }, new Map(), parse, undefined, persist);
  source[20] = source[20].replace("row-20", "NEW-20"); fs.writeFileSync(file, source.join("") + JSON.stringify({ kind: "user_text", text: "append" }) + "\n");
  await expect(readIndexedTranscriptWindow(file, { fromIndex: 15, limit: 10, historyFormat: 1, expectedSourceEpoch: latest.sourceEpoch }, new Map(), parse, undefined, persist)).rejects.toThrow("history_source_changed");
  const refreshed = await readIndexedTranscriptWindow(file, { tail: 30, historyFormat: 1 }, new Map(), parse, undefined, persist);
  expect(refreshed.sourceEpoch).not.toBe(latest.sourceEpoch); expect(JSON.stringify(refreshed.entries)).toContain("NEW-20");
});
test.each([true, false])("oversized indivisible transcript entry opt-in=%s returns an explicit read error without truncation", async optIn => {
  const entries = [{ kind: "assistant_text" as const, text: "x".repeat(2 * 1024 * 1024) }]; const send = vi.fn();
  const handle = makeBridgeHandler({ send, readTranscript: async () => entries,
    readTranscriptWindow: async () => ({ entries, startIndex: 12, total: 13, notFound: false }), listDir: vi.fn(), listSkills: vi.fn() });
  await handle({ type: "cc_get_transcript", sessionId: "synthetic", requestId: "large", tail: 200, maxBytes: 768 * 1024, ...(optIn ? { historyFormat: 1 } : {}) });
  const result = send.mock.calls.map(([frame]) => frame).find(frame => frame.type === "cc_transcript_result");
  if (optIn) { expect(result.error).toBe("history_record_too_large"); expect(result.entries).toEqual([]); expect(result.requestId).toBe("large"); }
  else expect(result.entries).toEqual(entries);
});

test("first opt-in read rebuilds an unanchored legacy index after an interior record-count rewrite", async () => {
  const root = directory(); const file = path.join(root, "legacy.jsonl"); const cache = new Map();
  const source = Array.from({ length: 40 }, (_, i) => JSON.stringify({ kind: "user_text", text: `row-${i}-${"x".repeat(100)}` }) + "\n");
  fs.writeFileSync(file, source.join(""));
  const parse = (lines: string[]) => lines.filter(Boolean).map(line => JSON.parse(line));
  await readIndexedTranscriptWindow(file, { tail: 10 }, cache, parse);
  const a = JSON.stringify({ kind: "user_text", text: "split-a" }) + "\n";
  const b = JSON.stringify({ kind: "user_text", text: "split-b" });
  source[20] = a + b + " ".repeat(Buffer.byteLength(source[20]) - Buffer.byteLength(a + b) - 1) + "\n";
  fs.writeFileSync(file, source.join("") + JSON.stringify({ kind: "user_text", text: "appended" }) + "\n");
  const result = await readIndexedTranscriptWindow(file, { tail: 100, historyFormat: 1 }, cache, parse);
  expect(result.total).toBe(42); expect(result.entries).toHaveLength(42);
  expect((result.entries.at(-1) as any).text).toBe("appended");
});

test("opt-in bootstrap rejects a source rewrite during its exact index rebuild", async () => {
  const root = directory(); const file = path.join(root, "racy.jsonl");
  const source = Array.from({ length: 40 }, (_, i) => JSON.stringify({ kind: "user_text", text: `row-${String(i).padStart(2, "0")}` }) + "\n").join("");
  fs.writeFileSync(file, source); let calls = 0;
  const parse = (lines: string[]) => lines.filter(Boolean).map(line => JSON.parse(line));
  await expect(readIndexedTranscriptWindow(file, { tail: 100, historyFormat: 1 }, new Map(), parse, line => {
    if (++calls === 50) fs.writeFileSync(file, source.replace('row-20', 'NEW-20'));
    return parse([line.toString()]);
  })).rejects.toThrow("history_source_changed");
});

test("Grok strict opt-in keeps append stable but rejects an interior rewrite plus append", async () => {
  resetGrokHistoryWindowForTests(); const root = directory(); const file = path.join(root, "chat_history.jsonl");
  const source = Array.from({ length: 40 }, (_, i) => JSON.stringify({ type: "assistant", content: `row-${String(i).padStart(2, "0")}-${"x".repeat(80)}` }) + "\n");
  fs.writeFileSync(file, source.join(""));
  const latest = await readGrokHistoryWindow(file, { tail: 10, historyFormat: 1 }, root);
  fs.appendFileSync(file, JSON.stringify({ type: "assistant", content: "append" }) + "\n");
  const older = await readGrokHistoryWindow(file, { beforeIndex: latest.startIndex, tail: 10, expectedSourceEpoch: latest.source!.epoch, historyFormat: 1 }, root);
  expect(older.failure).toBeUndefined(); expect(older.source?.epoch).toBe(latest.source?.epoch);
  source[20] = source[20].replace("row-20", "NEW-20");
  fs.writeFileSync(file, source.join("") + JSON.stringify({ type: "assistant", content: "append" }) + "\n" + JSON.stringify({ type: "assistant", content: "append2" }) + "\n");
  const changed = await readGrokHistoryWindow(file, { beforeIndex: latest.startIndex, tail: 10, expectedSourceEpoch: latest.source!.epoch, historyFormat: 1 }, root);
  expect(changed.failure?.code).toBe("source_changed"); expect(changed.turns).toEqual([]);
});
test("Grok RPC strict history is explicit self-hosted opt-in and does not change official v2/default reads", async () => {
  for (const selfHosted of [true, false]) for (const historyFormat of [undefined, 1, 2]) {
    const readWindow = vi.fn(async (_file: string, _opts: { historyFormat?: 1 }) => ({ turns: [], startIndex: 0, total: 0 }));
    const result = await handleGrokHistoryRequest({ sessionId: "synthetic", requestId: "read", historyFormat }, { selfHosted, resolvePath: () => "/synthetic/unused", readWindow });
    expect(readWindow.mock.calls[0]?.[1]?.historyFormat).toBe(selfHosted && historyFormat === 1 ? 1 : undefined);
    expect(result.sourceValidation).toBe(selfHosted && historyFormat === 1 ? "exact-prefix-v1" : undefined);
  }
});

test("Grok first strict read rebuilds a legacy index and default read keeps its original shape", async () => {
  resetGrokHistoryWindowForTests(); const root = directory(); const file = path.join(root, "chat_history.jsonl");
  const source = Array.from({ length: 40 }, (_, i) => JSON.stringify({ type: "assistant", content: `row-${i}-${"x".repeat(100)}` }) + "\n");
  fs.writeFileSync(file, source.join(""));
  const initial = await readGrokHistoryWindow(file, { tail: 10 }, root);
  expect(Object.keys(initial).sort()).toEqual(["source", "startIndex", "total", "turns"]);
  const a = JSON.stringify({ type: "assistant", content: "split-a" }) + "\n";
  const b = JSON.stringify({ type: "assistant", content: "split-b" });
  source[20] = a + b + " ".repeat(Buffer.byteLength(source[20]) - Buffer.byteLength(a + b) - 1) + "\n";
  fs.writeFileSync(file, source.join("") + JSON.stringify({ type: "assistant", content: "appended" }) + "\n");
  const result = await readGrokHistoryWindow(file, { tail: 100, historyFormat: 1 }, root);
  expect(result.total).toBe(42); expect(result.turns).toHaveLength(42); expect(result.turns.at(-1)?.text).toBe("appended");
  resetGrokHistoryWindowForTests();
  const restarted = await readGrokHistoryWindow(file, { beforeIndex: 20, tail: 10, expectedSourceEpoch: result.source!.epoch, historyFormat: 1 }, root);
  expect(restarted.failure).toBeUndefined(); expect(restarted.source?.epoch).toBe(result.source?.epoch);
});

test("Grok exact cursor rejects changes in ignored bytes even when parsed record digest is unchanged", async () => {
  resetGrokHistoryWindowForTests(); const root = directory(); const file = path.join(root, "chat_history.jsonl");
  const body = Array.from({ length: 40 }, (_, i) => JSON.stringify({ type: "assistant", content: `row-${i}-${"x".repeat(80)}` }) + "\n");
  body.splice(20, 0, '                  \n'); fs.writeFileSync(file, body.join(""));
  const latest = await readGrokHistoryWindow(file, { tail: 10, historyFormat: 1 }, root);
  body[20] = ' \t                \n'; fs.writeFileSync(file, body.join(""));
  const result = await readGrokHistoryWindow(file, { beforeIndex: latest.startIndex, tail: 10, expectedSourceEpoch: latest.source!.epoch, historyFormat: 1 }, root);
  expect(result.failure?.code).toBe("source_changed");
  const fresh = await readGrokHistoryWindow(file, { tail: 10, historyFormat: 1 }, root);
  expect(fresh.source?.epoch).not.toBe(latest.source?.epoch);
  const staleAfterRefresh = await readGrokHistoryWindow(file, { beforeIndex: latest.startIndex, tail: 10, expectedSourceEpoch: latest.source!.epoch, historyFormat: 1 }, root);
  expect(staleAfterRefresh.failure?.code).toBe("source_changed");
});
