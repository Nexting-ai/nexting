import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, expect, it } from "vitest";
import { readCursorNativeHistory } from "../src/cursor/cursor-native-history.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const id = "11111111-2222-4333-8444-555555555555";
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));
function fixture(count = 3) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-native-history-")); roots.push(root);
  const file = path.join(root, "state.vscdb"); const db = new DatabaseSync(file);
  db.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB)");
  const put = (key: string, value: unknown) => db.prepare("INSERT OR REPLACE INTO cursorDiskKV VALUES (?, ?)").run(key, JSON.stringify(value));
  const headers = Array.from({ length: count }, (_, i) => ({ bubbleId: `bubble-${i}`, type: i % 2 ? 2 : 1 }));
  put(`composerData:${id}`, { composerId: id, fullConversationHeadersOnly: headers });
  headers.forEach((h, i) => put(`bubbleId:${id}:${h.bubbleId}`, { ...h, text: `text-${i}` }));
  db.close(); return { file, headers, put: (key: string, value: unknown) => { const conn = new DatabaseSync(file); conn.prepare("INSERT OR REPLACE INTO cursorDiskKV VALUES (?, ?)").run(key, JSON.stringify(value)); conn.close(); } };
}
it("reads the exact official conversation without a JSONL, in native header order", async () => {
  const { file } = fixture(); const result = await readCursorNativeHistory(id, { file });
  expect(result.events.map(e => e.kind === "content" ? (e.block as {content: {text: string}}).content.text : null)).toEqual(["text-0", "text-1", "text-2"]);
  expect(result.before).toBeNull(); expect(result.total).toBe(3);
  await expect(readCursorNativeHistory("aaaaaaaa-2222-4333-8444-555555555555", { file })).rejects.toThrow("cursor_desktop_history_missing");
});
it("retries a transient keyed read of this conversation and does not retry a missing index row", async () => {
  const { withCursorDesktopHistoryRetry, cursorDesktopHistoryErrorKind } = await import("../src/cursor/cursor-native-history.js");
  expect(cursorDesktopHistoryErrorKind("cursor_desktop_history_missing")).toBe("missing");
  expect(cursorDesktopHistoryErrorKind("cursor_desktop_history_unavailable")).toBe("transient");
  expect(cursorDesktopHistoryErrorKind("SQLITE_BUSY")).toBe("transient");
  let attempts = 0;
  const recovered = await withCursorDesktopHistoryRetry(async () => {
    attempts += 1;
    if (attempts < 3) throw new Error("cursor_desktop_history_unavailable");
    return "this-session";
  }, async () => undefined);
  expect(recovered).toBe("this-session");
  expect(attempts).toBe(3);
  attempts = 0;
  await expect(withCursorDesktopHistoryRetry(async () => {
    attempts += 1;
    throw new Error("cursor_desktop_history_missing");
  }, async () => undefined)).rejects.toThrow("cursor_desktop_history_missing");
  expect(attempts).toBe(1);
});
it("bounds initial history and pages older rows without mixing another conversation", async () => {
  const { file } = fixture(600); const tail = await readCursorNativeHistory(id, { file });
  expect(tail.events.length).toBeLessThanOrEqual(240); expect(tail.start).toBeGreaterThan(0);
  const older = await readCursorNativeHistory(id, { file, before: tail.before! });
  expect(older.end).toBe(tail.start); expect(older.end - older.start).toBeLessThanOrEqual(40);
});
it("a missing referenced bubble is a failed read, never a successful empty page", async () => {
  const f = fixture(); const db = new DatabaseSync(f.file); db.prepare("DELETE FROM cursorDiskKV WHERE key=?").run(`bubbleId:${id}:bubble-1`); db.close();
  await expect(readCursorNativeHistory(id, { file: f.file })).rejects.toThrow("cursor_desktop_history_incomplete");
});
it("keeps stable row identity when text grows and hides injected user context", async () => {
  const f = fixture(); const first = await readCursorNativeHistory(id, { file: f.file });
  f.put(`bubbleId:${id}:bubble-1`, { bubbleId: "bubble-1", type: 2, text: "updated answer" });
  f.put(`bubbleId:${id}:bubble-2`, { bubbleId: "bubble-2", type: 1, text: "hidden", isSimulatedMsg: true });
  const next = await readCursorNativeHistory(id, { file: f.file });
  expect(next.events).toHaveLength(2);
  expect((next.events[1] as {block: {id: string}}).block.id).toBe((first.events[1] as {block: {id: string}}).block.id);
  expect(JSON.stringify(next.events)).not.toContain("hidden");
});
it("accepts a proven empty native conversation but rejects an unrecognized store and symlinks", async () => {
  const f = fixture(0); expect((await readCursorNativeHistory(id, { file: f.file })).events).toEqual([]);
  f.put(`composerData:${id}`, { composerId: id });
  await expect(readCursorNativeHistory(id, { file: f.file })).rejects.toThrow("cursor_desktop_history_incomplete");
  const link = path.join(path.dirname(f.file), "link"); fs.symlinkSync(f.file, link);
  await expect(readCursorNativeHistory(id, { file: link })).rejects.toThrow("cursor_desktop_history_unsafe");
});

it("loads checkpoint-backed display bubbles by verified native identity, without exposing context", async () => {
  const { createHash } = await import("node:crypto");
  const f = fixture(3);
  const integer = (value: number): Buffer => {
    const result: number[] = []; let n = BigInt(value);
    do { const byte = Number(n & 127n); n >>= 7n; result.push(byte | (n ? 128 : 0)); } while (n);
    return Buffer.from(result);
  };
  const field = (number: number, value: Buffer | string | number): Buffer => typeof value === "number"
    ? Buffer.concat([integer(number * 8), integer(value)])
    : Buffer.concat([integer(number * 8 + 2), integer(Buffer.byteLength(value)), Buffer.from(value)]);
  const uuid = (name: string, namespace: string) => {
    const bytes = createHash("sha1").update(Buffer.from(namespace.replaceAll("-", ""), "hex")).update(name).digest().subarray(0,16);
    bytes[6] = bytes[6] & 15 | 80; bytes[8] = bytes[8] & 63 | 128;
    const h = bytes.toString("hex"); return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
  };
  const namespace = uuid("anysphere-populate-conversation-bubble:v2", "00000000-0000-0000-0000-000000000000");
  const conn = new DatabaseSync(f.file);
  const blob = (value: Buffer) => {
    const hash = createHash("sha256").update(value).digest();
    conn.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(`agentKv:blob:${hash.toString("hex")}`, value);
    return hash;
  };
  const answer = blob(field(1, Buffer.concat([field(1, "checkpoint answer"), field(2, 1234)])));
  const thought = blob(field(3, Buffer.concat([field(1, "checkpoint thought"), field(3, 1235)])));
  const turn = blob(field(1, Buffer.concat([field(2, answer), field(2, thought)])));
  const state = Buffer.concat([field(8, turn), field(1, "private root prompt: do not transmit")]);
  const headers = [f.headers[0], { bubbleId: "bubble-1", type: 2,
    serverBubbleId: uuid(`0:${answer.toString("hex")}:0`, namespace) },
    { bubbleId: "bubble-2", type: 2, startedAtMs: 1235, grouping: { hasThinking: true } }];
  conn.prepare("DELETE FROM cursorDiskKV WHERE key IN (?, ?)").run(`bubbleId:${id}:bubble-1`, `bubbleId:${id}:bubble-2`);
  conn.close();
  f.put(`composerData:${id}`, { composerId: id, fullConversationHeadersOnly: headers, conversationState: "~" + state.toString("base64") });
  const result = await readCursorNativeHistory(id, { file: f.file });
  expect(result.events).toHaveLength(3);
  expect(JSON.stringify(result.events)).toContain("checkpoint answer");
  expect(JSON.stringify(result.events)).toContain("checkpoint thought");
  expect(JSON.stringify(result.events)).not.toContain("private root");
  const { readCursorNativeContinuationContext } = await import("../src/cursor/cursor-native-continuation.js");
  const continuation = await readCursorNativeContinuationContext(id, f.file);
  expect(continuation.context).toContain("checkpoint answer");
  expect(continuation.context).not.toContain("checkpoint thought");
  expect(continuation.context).not.toContain("private root");
  const unmatched = headers.map((header, index) => index === 2 ? { ...header, serverBubbleId: "wrong-server-id" } : header);
  f.put(`composerData:${id}`, { composerId: id, fullConversationHeadersOnly: unmatched, conversationState: "~" + state.toString("base64") });
  await expect(readCursorNativeHistory(id, { file: f.file })).rejects.toThrow("cursor_desktop_history_incomplete");
  // Position alone is insufficient: a different uncommitted bubble must fail.
  headers[2] = { ...headers[2], startedAtMs: 9000 };
  f.put(`composerData:${id}`, { composerId: id, fullConversationHeadersOnly: headers, conversationState: "~" + state.toString("base64") });
  await expect(readCursorNativeHistory(id, { file: f.file })).rejects.toThrow("cursor_desktop_history_incomplete");
  const toolDb = new DatabaseSync(f.file);
  const args = field(1, "echo example");
  const toolBytes = field(2, field(1, field(1, args)));
  const toolHash = createHash("sha256").update(toolBytes).digest();
  const turnBytes = field(1, field(2, toolHash));
  const turnHash = createHash("sha256").update(turnBytes).digest();
  toolDb.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(`agentKv:blob:${toolHash.toString("hex")}`, toolBytes);
  toolDb.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(`agentKv:blob:${turnHash.toString("hex")}`, turnBytes);
  toolDb.close();
  f.put(`composerData:${id}`, { composerId: id, conversationState: "~" + field(8, turnHash).toString("base64"),
    fullConversationHeadersOnly: [f.headers[0], { bubbleId: "tool", type: 2, serverBubbleId: uuid(`0:${toolHash.toString("hex")}:0`, namespace) }] });
  expect((await readCursorNativeHistory(id, { file: f.file })).events).toHaveLength(2);
  await expect(readCursorNativeContinuationContext(id, f.file)).rejects.toThrow("cursor_context_unsupported");
});

it("an oversized window keeps its newest whole bubbles and pages older ones from that boundary", async () => {
  const f = fixture(6);
  f.headers.forEach((h, i) => f.put(`bubbleId:${id}:${h.bubbleId}`, { ...h, text: `big-${i}-${"x".repeat(1_000)}` }));
  const texts = (events: { kind: string; block?: unknown }[]) => events
    .map(e => (e.block as { content: { text: string } }).content.text.slice(0, 5));
  const tail = await readCursorNativeHistory(id, { file: f.file, windowBytes: 2_600 });
  expect(texts(tail.events)).toEqual(["big-4", "big-5"]);
  expect(tail.start).toBe(4);
  expect(tail.before?.offset).toBe(4);
  const older = await readCursorNativeHistory(id, { file: f.file, before: tail.before!, windowBytes: 2_600 });
  expect(older.end).toBe(4);
  expect(texts(older.events)).toEqual(["big-2", "big-3"]);
  await expect(readCursorNativeHistory(id, { file: f.file, windowBytes: 500 })).rejects.toThrow("cursor_desktop_history_too_large");
  const { cursorDesktopHistoryErrorKind } = await import("../src/cursor/cursor-native-history.js");
  expect(cursorDesktopHistoryErrorKind("cursor_desktop_history_too_large")).toBe("too_large");
});
