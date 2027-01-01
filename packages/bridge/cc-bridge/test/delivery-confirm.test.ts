// Delivery confirmation: after the pty accepts phone-injected input
// (send_receipt ok), the session jsonl must gain a matching user_text entry
// within the window — otherwise the phone is lying when it shows "delivered".

import { describe, it, expect, vi, afterEach } from "vitest";
import fsp from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDeliveryConfirm } from "../src/delivery-confirm.js";

let tmpDirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const d of tmpDirs) await fsp.rm(d, { recursive: true, force: true });
  tmpDirs = [];
});

function tmpTranscript(lines: string[] = []): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-confirm-"));
  tmpDirs.push(dir);
  const file = path.join(dir, "s1.jsonl");
  fs.writeFileSync(file, lines.length ? lines.join("\n") + "\n" : "");
  return file;
}

const userLine = (text: string, ts?: string) =>
  JSON.stringify({
    type: "user",
    timestamp: ts ?? new Date().toISOString(),
    message: { content: text },
  });

const oldTs = () => new Date(Date.now() - 60_000).toISOString();

function setup(opts: { file?: string | null; running?: boolean } = {}) {
  const frames: Record<string, unknown>[] = [];
  const dc = createDeliveryConfirm({
    isRunning: () => opts.running ?? false,
    findFile: async () => opts.file ?? null,
    emit: (f) => frames.push(f),
    timeoutMs: 300,
    pollMs: 20,
  });
  return { dc, frames };
}

const outcome = (frames: Record<string, unknown>[]) =>
  frames.find((f) => f.kind === "delivery_outcome") as
    { payload: { requestId: string; status: string } } | undefined;

describe("delivery-confirm", () => {
  it("emits landed when the user entry appears in the jsonl", async () => {
    const file = tmpTranscript();
    const { dc, frames } = setup({ file });
    dc.arm({
      termId: "t1",
      sessionId: "s1",
      requestId: "r1",
      data: "hello claude\r",
    });
    await new Promise((r) => setTimeout(r, 30));
    fs.appendFileSync(file, userLine("hello claude") + "\n");
    await vi.waitFor(() => {
      expect(outcome(frames)?.payload).toEqual({
        requestId: "r1",
        status: "landed",
      });
    });
    dc.stop();
  });

  it("emits landed when the entry arrived BEFORE the first stat (arm race)", async () => {
    const file = tmpTranscript([userLine("already here")]);
    const { dc, frames } = setup({ file });
    dc.arm({
      termId: "t1",
      sessionId: "s1",
      requestId: "r1",
      data: "already here\r",
    });
    await vi.waitFor(() => {
      expect(outcome(frames)?.payload.status).toBe("landed");
    });
    dc.stop();
  });

  it("finds the first user line before a large startup attachment", async () => {
    const file = tmpTranscript([
      userLine("first phone command"),
      JSON.stringify({ type: "attachment", attachment: { content: "x".repeat(140_000) } }),
    ]);
    const { dc, frames } = setup({ file });
    dc.arm({ termId: "t1", sessionId: "s1", requestId: "r1", data: "first phone command\r" });
    try {
      await vi.waitFor(() => expect(outcome(frames)?.payload.status).toBe("landed"));
    } finally {
      dc.stop();
    }
  });

  it("keeps new-file reads bounded while advancing to a later user line", async () => {
    const file = tmpTranscript([
      JSON.stringify({ type: "attachment", attachment: { content: "x".repeat(300_000) } }),
      userLine("after startup context"),
      JSON.stringify({ type: "attachment", attachment: { content: "x".repeat(140_000) } }),
    ]);
    const { dc, frames } = setup({ file });
    dc.arm({ termId: "t1", sessionId: "s1", requestId: "r1", data: "after startup context\r" });
    try {
      await vi.waitFor(() => expect(outcome(frames)?.payload.status).toBe("landed"));
    } finally {
      dc.stop();
    }
  });

  it("does not confirm an old user line in a newly copied large transcript", async () => {
    const file = tmpTranscript([
      userLine("repeat prompt", oldTs()),
      JSON.stringify({ type: "attachment", attachment: { content: "x".repeat(140_000) } }),
    ]);
    const { dc, frames } = setup({ file });
    dc.arm({ termId: "t1", sessionId: "s1", requestId: "r1", data: "repeat prompt\r" });
    try {
      await vi.waitFor(() => expect(outcome(frames)?.payload.status).toBe("stalled"));
    } finally {
      dc.stop();
    }
  });

  it("emits stalled after the timeout when nothing lands", async () => {
    const file = tmpTranscript();
    const { dc, frames } = setup({ file });
    dc.arm({
      termId: "t1",
      sessionId: "s1",
      requestId: "r1",
      data: "never lands\r",
    });
    await vi.waitFor(
      () => {
        expect(outcome(frames)?.payload).toEqual({
          requestId: "r1",
          status: "stalled",
        });
      },
      { timeout: 2000 },
    );
    dc.stop();
  });

  it("does not arm while the term is mid-turn (queued input lands later)", async () => {
    const file = tmpTranscript();
    const { dc, frames } = setup({ file, running: true });
    dc.arm({
      termId: "t1",
      sessionId: "s1",
      requestId: "r1",
      data: "queued\r",
    });
    await new Promise((r) => setTimeout(r, 500));
    expect(frames).toHaveLength(0);
    dc.stop();
  });

  it("does not arm slash commands (local commands never land as user entries)", async () => {
    const { dc, frames } = setup({ file: tmpTranscript() });
    dc.arm({
      termId: "t1",
      sessionId: "s1",
      requestId: "r1",
      data: "/model opus\r",
    });
    await new Promise((r) => setTimeout(r, 500));
    expect(frames).toHaveLength(0);
    dc.stop();
  });

  it("noteTermBye cancels pending confirmations without emitting", async () => {
    const { dc, frames } = setup({ file: tmpTranscript() });
    dc.arm({
      termId: "t1",
      sessionId: "s1",
      requestId: "r1",
      data: "bye coming\r",
    });
    dc.noteTermBye("t1");
    await new Promise((r) => setTimeout(r, 500));
    expect(frames).toHaveLength(0);
    dc.stop();
  });

  it("matches whitespace-insensitively and waits for the file to appear", async () => {
    // findFile returns null first (jsonl not created yet), then the file.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-confirm-"));
    tmpDirs.push(dir);
    const file = path.join(dir, "s1.jsonl");
    let visible = false;
    const frames: Record<string, unknown>[] = [];
    const dc = createDeliveryConfirm({
      isRunning: () => false,
      findFile: async () => (visible ? file : null),
      emit: (f) => frames.push(f),
      timeoutMs: 1500,
      pollMs: 20,
    });
    dc.arm({
      termId: "t1",
      sessionId: "s1",
      requestId: "r1",
      data: "multi\nline message\r",
    });
    await new Promise((r) => setTimeout(r, 60));
    fs.writeFileSync(file, userLine("multi\nline message") + "\n");
    visible = true;
    await vi.waitFor(() => {
      expect(outcome(frames)?.payload.status).toBe("landed");
    });
    dc.stop();
  });

  it("does NOT forge landed from a historical identical entry (repeat send)", async () => {
    // The first "继续" landed a minute ago and still sits in the baseline
    // window; the SECOND send is eaten. History must not answer for it.
    const file = tmpTranscript([userLine("继续", oldTs())]);
    const { dc, frames } = setup({ file });
    dc.arm({
      termId: "t1",
      sessionId: "s1",
      requestId: "r1",
      data: "继续\r",
    });
    await vi.waitFor(
      () => {
        expect(outcome(frames)?.payload).toEqual({
          requestId: "r1",
          status: "stalled",
        });
      },
      { timeout: 2000 },
    );
    dc.stop();
  });

  it("does NOT forge landed from a short needle inside unrelated history", async () => {
    const file = tmpTranscript([
      userLine("bookmark this, looks fine", oldTs()),
    ]);
    const { dc, frames } = setup({ file });
    dc.arm({ termId: "t1", sessionId: "s1", requestId: "r1", data: "ok\r" });
    await vi.waitFor(
      () => {
        expect(outcome(frames)?.payload.status).toBe("stalled");
      },
      { timeout: 2000 },
    );
    dc.stop();
  });

  it("still lands a repeat send once its FRESH copy arrives", async () => {
    const file = tmpTranscript([userLine("继续", oldTs())]);
    const { dc, frames } = setup({ file });
    dc.arm({
      termId: "t1",
      sessionId: "s1",
      requestId: "r1",
      data: "继续\r",
    });
    await new Promise((r) => setTimeout(r, 30));
    fs.appendFileSync(file, userLine("继续") + "\n"); // fresh timestamp
    await vi.waitFor(() => {
      expect(outcome(frames)?.payload.status).toBe("landed");
    });
    dc.stop();
  });

  it("recovers when the jsonl is truncated/rotated mid-watch", async () => {
    // Long filler so the post-rotation file is SMALLER than our remembered
    // offset — that is what triggers the truncation reset branch.
    const file = tmpTranscript([userLine("filler ".repeat(60))]);
    const { dc, frames } = setup({ file });
    dc.arm({
      termId: "t1",
      sessionId: "s1",
      requestId: "r1",
      data: "after truncation\r",
    });
    await new Promise((r) => setTimeout(r, 50)); // baseline offset established
    // Rotation: the file is REPLACED smaller than our remembered offset.
    fs.writeFileSync(file, userLine("after truncation") + "\n");
    await vi.waitFor(() => {
      expect(outcome(frames)?.payload.status).toBe("landed");
    });
    dc.stop();
  });
  it("confirms a phone image send by its words, not the link the transcript drops", async () => {
    // The jsonl line as Claude writes it; the transcript parser projects the
    // bridge-owned image link out of the text, so a needle that reaches into
    // the link can never match.
    const mediaDir = path.join(os.homedir(), ".nexting", "cc-media", "s", "cc-test");
    const text =
      `Describe this synthetic image.\n\n![sample.jpg](${mediaDir}/cc-media-2.jpg)` +
      "\n\n<!-- nexting-send:11111111-2222-4333-8444-555555555555 -->";
    const file = tmpTranscript();
    const { dc, frames } = setup({ file });
    dc.arm({ termId: "t1", sessionId: "s1", requestId: "r1", data: text + "\r" });
    await new Promise((r) => setTimeout(r, 30));
    fs.appendFileSync(file, userLine(text) + "\n");
    await vi.waitFor(() => {
      expect(outcome(frames)?.payload).toEqual({ requestId: "r1", status: "landed" });
    });
    dc.stop();
  });

  it("confirms an image-only phone send", async () => {
    const mediaDir = path.join(os.homedir(), ".nexting", "cc-media", "s", "cc-test");
    const text =
      `![photo_1.jpg](${mediaDir}/cc-media-1.jpg)\n\n<!-- nexting-send:AAAA1111-2222-4333-8444-555566667777 -->`;
    const file = tmpTranscript();
    const { dc, frames } = setup({ file });
    dc.arm({ termId: "t1", sessionId: "s1", requestId: "r1", data: text + "\r" });
    await new Promise((r) => setTimeout(r, 30));
    fs.appendFileSync(file, userLine(text) + "\n");
    await vi.waitFor(() => {
      expect(outcome(frames)?.payload.status).toBe("landed");
    });
    dc.stop();
  });
});
