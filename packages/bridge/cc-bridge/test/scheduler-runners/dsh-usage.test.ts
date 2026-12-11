import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as zlib from "node:zlib";
import { expect, test } from "vitest";
import { readDshSessionUsage } from "../../src/scheduler-runners/dsh-usage.js";

const receipt = { inputTokens: 100, cacheReadTokens: 10, cacheWriteTokens: 0, outputTokens: 10, totalTokens: 120 };
const known = { input: 100, cacheRead: 10, cacheWrite: 0, output: 10 };
const step = { turn: 1, step: 1 };
const message = { type: "assistant/message", data: { ...step, usage: receipt } };
const turnEnd = { type: "turn/end", data: { turn: 1 } };

async function journal(home: string, id: string, events: object[], version = 4, compressed = false, tail = "") {
  const root = path.join(home, "sessions", "test-workspace", id);
  await mkdir(root, { recursive: true });
  const header = JSON.stringify({ type: "session", id }) + "\n";
  const rows = events.map((event, seq) => JSON.stringify({ seq, ...event })).join("\n") + "\n" + tail;
  const buffer = compressed ? Buffer.concat([zlib.zstdCompressSync(header), zlib.zstdCompressSync(rows)]) : header + rows;
  await writeFile(path.join(root, `session.v${version}.jsonl${compressed ? ".zstd" : ""}`), buffer);
}

test.skipIf(typeof zlib.zstdCompressSync !== "function")("reads DSH compressed generations and counts each request once", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "nac-dsh-usage-"));
  try {
    const smallUsage = { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5 };
    const attempt = { type: "assistant/attempt", data: { ...step, stream: [{ type: "chunk", chunk: { type: "usage", usage: smallUsage } }] } };
    const child = { type: "subagent/catalog", data: { childId: "child" } };
    await journal(home, "current", [message, turnEnd], 3);
    await journal(home, "child", [message, turnEnd]);
    await journal(home, "other", [message, turnEnd]);
    await journal(home, "current", [
      attempt, { ...attempt, seq: 0 },
      { type: "assistant/message", data: step, seq: 1 }, { ...message, seq: 2 },
      { ...child, seq: 3 }, { ...child, seq: 4 }, { ...turnEnd, seq: 5 },
    ], 4, true);
    await expect(readDshSessionUsage(home, "current")).resolves.toEqual({
      usage: { input: 205, cacheRead: 20, cacheWrite: 0, output: 25 }, incomplete: false,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("keeps known DSH usage when a title or final step has no receipt or the log tail is torn", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "nac-dsh-partial-"));
  try {
    await journal(home, "current", [
      message,
      { type: "step/start", data: { turn: 1, step: 2 } },
      { type: "session/title-llm-request", data: {} },
    ], 4, false, '{"type":');
    await expect(readDshSessionUsage(home, "current")).resolves.toEqual({ usage: known, incomplete: true });
    await expect(readDshSessionUsage(home, "missing")).resolves.toEqual({ usage: null, incomplete: true });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
