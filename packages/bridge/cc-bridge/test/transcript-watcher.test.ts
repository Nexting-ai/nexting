import { describe, it, expect, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  consumeChunk,
  createTranscriptFileWatcher,
  freshTailState,
  createTranscriptFollower,
} from "../src/transcript-watcher.js";
import { parseTranscript } from "../src/transcript.js";
import chokidar from "chokidar";

const userLine = (text: string) =>
  JSON.stringify({ type: "user", message: { role: "user", content: text } });

/** Wait until a condition holds. Direct `await f.poke()` is NOT deterministic
 * across platforms: on Linux inotify is near-instant, so chokidar's 'change'
 * poke can win the race and hold the busy flag — the test's own poke then
 * no-ops and the emission lands a tick later. Poll for the emission instead
 * of assuming the caller's poke did the work (macOS/Windows event latency
 * hides the race). */
async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for emission");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("consumeChunk", () => {
  it("parses complete lines into entries with running startIndex", () => {
    const st = freshTailState();
    const r1 = consumeChunk(st, Buffer.from(userLine("hi") + "\n"));
    expect(r1.startIndex).toBe(0);
    expect(r1.entries).toHaveLength(1);
    expect(r1.entries[0].kind).toBe("user_text");
    const r2 = consumeChunk(st, Buffer.from(userLine("again") + "\n"));
    expect(r2.startIndex).toBe(1);
    expect(st.entryIndex).toBe(2);
  });

  it("buffers a partial line until its newline arrives", () => {
    const st = freshTailState();
    const line = userLine("hello");
    expect(
      consumeChunk(st, Buffer.from(line.slice(0, 10))).entries,
    ).toHaveLength(0);
    const r = consumeChunk(st, Buffer.from(line.slice(10) + "\n"));
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].text).toBe("hello");
  });

  it("survives a UTF-8 char split across chunks", () => {
    const st = freshTailState();
    const buf = Buffer.from(userLine("你好") + "\n");
    const mid = buf.length - 6; // inside the multi-byte tail
    consumeChunk(st, buf.subarray(0, mid));
    const r = consumeChunk(st, buf.subarray(mid));
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].text).toBe("你好");
  });

  it("handles multiple lines in one chunk", () => {
    const st = freshTailState();
    const r = consumeChunk(
      st,
      Buffer.from(userLine("a") + "\n" + userLine("b") + "\n"),
    );
    expect(r.entries).toHaveLength(2);
    expect(r.startIndex).toBe(0);
  });
});

describe("createTranscriptFileWatcher", () => {
  const fakeWatch = () => {
    let changeListener: (() => void) | null = null;
    let errorListener: ((error: Error) => void) | null = null;
    let closeCount = 0;
    const watcher = {
      on(event: "change" | "error", listener: (() => void) | ((error: Error) => void)) {
        if (event === "change") changeListener = listener as () => void;
        if (event === "error") errorListener = listener as (error: Error) => void;
        return watcher;
      },
      off(event: "change" | "error", listener: (() => void) | ((error: Error) => void)) {
        if (event === "change" && changeListener === listener) changeListener = null;
        if (event === "error" && errorListener === listener) errorListener = null;
        return watcher;
      },
      async close() {
        closeCount += 1;
      },
    };
    return {
      createWatcher: () => watcher,
      fireChange: () => changeListener?.(),
      fireError: (error: Error) => errorListener?.(error),
      listenerCount: () => Number(!!changeListener) + Number(!!errorListener),
      closeCount: () => closeCount,
    };
  };

  it("reports change-triggered failures without an unhandled rejection and keeps direct poke rejecting", async () => {
    const fake = fakeWatch();
    const errors: Error[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const watcher = createTranscriptFileWatcher({
      file: "/safe/fake.jsonl",
      poke: async () => {
        throw new Error("change reconcile failed");
      },
      onError: (error) => errors.push(error),
      createWatcher: fake.createWatcher,
      backstopMs: 60_000,
    });
    try {
      await watcher.start();
      fake.fireChange();
      await waitFor(() => errors.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(errors[0]).toBeInstanceOf(Error);
      expect(errors[0]?.message).toBe("change reconcile failed");
      expect(unhandled).toEqual([]);
      await expect(watcher.poke()).rejects.toThrow("change reconcile failed");
      expect(errors).toHaveLength(1);

      watcher.stop();
      expect(fake.listenerCount()).toBe(0);
      expect(fake.closeCount()).toBe(1);
      fake.fireChange();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(errors).toHaveLength(1);
    } finally {
      watcher.stop();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("reports watcher error events once without an EventEmitter throw and detaches on stop", async () => {
    const fake = fakeWatch();
    const errors: Error[] = [];
    const watcher = createTranscriptFileWatcher({
      file: "/safe/fake.jsonl",
      poke: async () => {},
      onError: (error) => errors.push(error),
      createWatcher: fake.createWatcher,
      backstopMs: 60_000,
    });

    await watcher.start();
    expect(fake.listenerCount()).toBe(2);
    expect(() => fake.fireError(new Error("chokidar failed"))).not.toThrow();
    expect(errors.map((error) => error.message)).toEqual(["chokidar failed"]);

    watcher.stop();
    expect(fake.listenerCount()).toBe(0);
    expect(fake.closeCount()).toBe(1);
    expect(() => fake.fireError(new Error("after stop"))).not.toThrow();
    expect(errors).toHaveLength(1);
  });

  it("detaches and closes a created watcher when startup listener registration fails", async () => {
    let errorListener: ((error: Error) => void) | null = null;
    let closeCount = 0;
    const rawWatcher = {
      on(event: "change" | "error", listener: (() => void) | ((error: Error) => void)) {
        if (event === "error") {
          errorListener = listener as (error: Error) => void;
          return rawWatcher;
        }
        throw new Error("listener registration failed");
      },
      off(event: "change" | "error", listener: (() => void) | ((error: Error) => void)) {
        if (event === "error" && errorListener === listener) errorListener = null;
        return rawWatcher;
      },
      close() {
        closeCount += 1;
      },
    };
    const watcher = createTranscriptFileWatcher({
      file: "/safe/fake.jsonl",
      poke: async () => {},
      createWatcher: () => rawWatcher,
    });

    await expect(watcher.start()).rejects.toThrow("listener registration failed");
    expect(errorListener).toBeNull();
    expect(closeCount).toBe(1);
  });

  it("resolves start() only after chokidar is armed, then reconciles the gap once", async () => {
    // Bytes written between the caller's snapshot and chokidar arming raise
    // no change event; they used to wait for the 3s backstop.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tw-ready-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("seed") + "\n");
    let pokeCount = 0;
    const watcher = createTranscriptFileWatcher({
      file,
      poke: async () => {
        pokeCount += 1;
      },
      backstopMs: 60_000,
    });
    await watcher.start();
    await waitFor(() => pokeCount >= 1, 1_000);
    // Armed: a later append arrives through a change event, not the backstop.
    await fs.appendFile(file, userLine("after") + "\n");
    await waitFor(() => pokeCount >= 2, 2_000);
    watcher.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("watches an exact transcript path containing literal glob characters without waiting for the backstop", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "tw-literal-"));
    const directory = path.join(root, "project[1]");
    const decoyDirectory = path.join(root, "project1");
    await fs.mkdir(directory);
    await fs.mkdir(decoyDirectory);
    const file = path.join(directory, "session.jsonl");
    await fs.writeFile(file, "before");
    await fs.writeFile(path.join(decoyDirectory, "session.jsonl"), "unrelated");
    const realWatch = chokidar.watch.bind(chokidar);
    let nativeWatcher: ReturnType<typeof chokidar.watch> | undefined;
    const watchSpy = vi.spyOn(chokidar, "watch").mockImplementation((...args) => {
      nativeWatcher = realWatch(...args);
      return nativeWatcher;
    });
    const snapshots: string[] = [];
    const watcher = createTranscriptFileWatcher({
      file,
      poke: async () => { snapshots.push(await fs.readFile(file, "utf8")); },
      // Neither the periodic reconciliation nor a manual poke can conceal a
      // glob mistakenly treating this literal directory as a pattern.
      backstopMs: 60_000,
    });
    try {
      await watcher.start();
      await waitFor(() => snapshots.includes("before"));
      // Inspect the actual native watch registrations, not an option spy:
      // the neighboring path is a glob match but is never this transcript.
      expect(Object.keys(nativeWatcher!.getWatched()).some(directory => path.basename(directory) === "project1")).toBe(false);
      await fs.appendFile(file, " after");
      await waitFor(() => snapshots.includes("before after"), 2_000);
    } finally {
      watcher.stop();
      await nativeWatcher?.close();
      watchSpy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("follower start() delivers bytes appended while its watcher was arming", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tw-gap-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("seed") + "\n");
    const emitted: any[] = [];
    const f = createTranscriptFollower({ sessionId: "s", file, emit: (m) => emitted.push(m), indexPersistDir: dir });
    const started = f.start();
    // Lands after the baseline snapshot, before chokidar is armed.
    setTimeout(() => { void fs.appendFile(file, userLine("gap") + "\n"); }, 0);
    await started;
    await waitFor(() => JSON.stringify(emitted).includes("gap"), 1_000);
    f.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("follower start() that fails its first reconcile closes chokidar and the timer, then rejects", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tw-fail-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("seed") + "\n");
    const closes: number[] = [];
    const watchSpy = vi.spyOn(chokidar, "watch").mockImplementation(((...args: Parameters<typeof chokidar.watch>) => {
      watchSpy.mockRestore();
      const real = chokidar.watch(...args);
      const close = real.close.bind(real);
      real.close = () => { closes.push(1); return close(); };
      return real;
    }) as typeof chokidar.watch);
    let emits = 0;
    const f = createTranscriptFollower({
      sessionId: "s",
      file,
      indexPersistDir: dir,
      // The open window is refused (socket mid-reconnect), so start()'s
      // reconcile re-emits it — and that emit fails.
      emit: () => {
        emits += 1;
        if (emits === 1) return false;
        throw new Error("emit failed");
      },
    });
    await expect(f.start()).rejects.toThrow("emit failed");
    expect(closes).toEqual([1]);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("a stop → start during the arm wait leaves the new start's wait intact", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tw-restart-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("seed") + "\n");
    let pokeCount = 0;
    const watcher = createTranscriptFileWatcher({
      file,
      poke: async () => {
        pokeCount += 1;
      },
      backstopMs: 60_000,
    });
    const first = watcher.start();
    watcher.stop();
    const second = watcher.start();
    await first;
    await second;
    // Only the live (second) start reconciles; the superseded one does not.
    await waitFor(() => pokeCount >= 1, 1_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pokeCount).toBe(1);
    watcher.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("does not poke when stopped while waiting for chokidar to arm", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tw-stop-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("seed") + "\n");
    let pokeCount = 0;
    const watcher = createTranscriptFileWatcher({
      file,
      poke: async () => {
        pokeCount += 1;
      },
      backstopMs: 60_000,
    });
    const started = watcher.start();
    watcher.stop();
    await started;
    expect(pokeCount).toBe(0);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("coalesces simultaneous change signals and cancels queued work on stop", async () => {
    const fake = fakeWatch();
    let pokeCount = 0;
    const watcher = createTranscriptFileWatcher({
      file: "/safe/fake.jsonl",
      poke: async () => {
        pokeCount += 1;
      },
      createWatcher: fake.createWatcher,
      backstopMs: 60_000,
    });

    await watcher.start();
    fake.fireChange();
    fake.fireChange();
    fake.fireChange();
    await waitFor(() => pokeCount > 0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pokeCount).toBe(1);

    fake.fireChange();
    watcher.stop();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pokeCount).toBe(1);
    expect(fake.listenerCount()).toBe(0);
    expect(fake.closeCount()).toBe(1);
  });

  it("reports backstop failures without unhandled rejections and stops the timer", async () => {
    const fake = fakeWatch();
    const errors: Error[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    let pokeCount = 0;
    const watcher = createTranscriptFileWatcher({
      file: "/safe/fake.jsonl",
      poke: async () => {
        pokeCount += 1;
        throw new Error("backstop reconcile failed");
      },
      onError: (error) => errors.push(error),
      createWatcher: fake.createWatcher,
      backstopMs: 5,
    });
    try {
      await watcher.start();
      await waitFor(() => errors.length > 0);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(errors[0]).toBeInstanceOf(Error);
      expect(errors[0]?.message).toBe("backstop reconcile failed");
      expect(unhandled).toEqual([]);

      watcher.stop();
      const stoppedAt = pokeCount;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(pokeCount).toBe(stoppedAt);
      expect(fake.listenerCount()).toBe(0);
      expect(fake.closeCount()).toBe(1);
    } finally {
      watcher.stop();
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("createTranscriptFollower", () => {
  it("does not rescan a default Claude transcript for heartbeat reconciliation", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccw-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("one") + "\n" + userLine("two") + "\n");
    let parseCalls = 0;
    const follower = createTranscriptFollower({
      sessionId: "s",
      file,
      emit: () => true,
      parse: (lines) => {
        parseCalls += 1;
        return parseTranscript(lines);
      },
    });
    try {
      await follower.start();
      const callsAfterStart = parseCalls;
      await expect(follower.reconcileWatermark()).resolves.toBe(2);
      expect(parseCalls).toBe(callsAfterStart);
    } finally {
      follower.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("tails from EOF when the index lies about a zero-size file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccw-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("old") + "\n");
    const emitted: any[] = [];
    const follower = createTranscriptFollower({
      sessionId: "s",
      file,
      emit: (frame) => {
        emitted.push(frame);
        return true;
      },
      countEntries: async () => ({ size: 0, entryCount: 0 }),
    });
    try {
      await follower.start();
      expect(follower.entryCount()).toBe(0);
      await fs.appendFile(file, userLine("new") + "\n");
      await follower.poke();
      await waitFor(() =>
        emitted.some((f) => f.kind === "transcript_append"),
      );
      const texts = emitted
        .filter((f) => f.kind === "transcript_append")
        .flatMap((f: any) => (f.payload?.entries ?? []).map((e: any) => e.text));
      expect(texts).toContain("new");
      expect(texts).not.toContain("old");
    } finally {
      follower.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("repairs a stale zero baseline before reporting its watermark", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccw-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("one") + "\n" + userLine("two") + "\n");
    const size = (await fs.stat(file)).size;
    let snapshotCount = 0;
    const follower = createTranscriptFollower({
      sessionId: "s",
      file,
      emit: () => true,
      countEntries: async () => ({ size, entryCount: snapshotCount }),
    });
    try {
      await follower.start();
      expect(follower.entryCount()).toBe(0);
      snapshotCount = 2;
      await expect(follower.reconcileWatermark()).resolves.toBe(2);
      expect(follower.entryCount()).toBe(2);
      snapshotCount = 1;
      await expect(follower.reconcileWatermark()).resolves.toBe(2);
      expect(follower.entryCount()).toBe(2);
    } finally {
      follower.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("serializes a file poke with watermark reconciliation without duplicate appends", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccw-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("old") + "\n");
    const emitted: any[] = [];
    let releaseTransform: (() => void) | undefined;
    const transformGate = new Promise<void>((resolve) => {
      releaseTransform = resolve;
    });
    let transformStarted: (() => void) | undefined;
    const transformDidStart = new Promise<void>((resolve) => {
      transformStarted = resolve;
    });
    const follower = createTranscriptFollower({
      sessionId: "s",
      file,
      emit: (message) => (emitted.push(message), true),
      transform: async (entries) => {
        if (entries.some((entry) => entry.text === "new")) {
          transformStarted?.();
          await transformGate;
        }
        return entries;
      },
    });
    try {
      await follower.start();
      await fs.appendFile(file, userLine("new") + "\n");
      const poke = follower.poke();
      await transformDidStart;
      const reconcile = follower.reconcileWatermark();
      releaseTransform?.();
      await Promise.all([poke, reconcile]);

      const newAppends = emitted.filter(
        (message) => message.kind === "transcript_append" &&
          message.payload.entries.some((entry: any) => entry.text === "new"),
      );
      expect(newAppends).toHaveLength(1);
      expect(newAppends[0].payload.startIndex).toBe(1);
      expect(await follower.reconcileWatermark()).toBe(2);
    } finally {
      follower.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("emits the open window on start so a cold phone can paint without HTTP", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccw-"));
    const file = path.join(dir, "s.jsonl");
    const lines = Array.from({ length: 80 }, (_, i) => userLine(`row-${i}`));
    await fs.writeFile(file, lines.join("\n") + "\n");
    const emitted: any[] = [];
    const f = createTranscriptFollower({
      sessionId: "s",
      file,
      emit: (m) => emitted.push(m),
    });
    try {
      await f.start();
      expect(f.entryCount()).toBe(80);
      expect(emitted).toHaveLength(1);
      expect(emitted[0].kind).toBe("transcript_append");
      expect(emitted[0].payload.total).toBe(80);
      expect(emitted[0].payload.startIndex).toBe(40);
      expect(emitted[0].payload.entries).toHaveLength(40);
      expect(emitted[0].payload.entries[0].text).toBe("row-40");
    } finally {
      f.stop();
    }
  });

  it("baselines a large jsonl without readFile of the whole file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccw-"));
    const file = path.join(dir, "s.jsonl");
    const lines = Array.from({ length: 80 }, (_, i) => userLine(`row-${i}`));
    await fs.writeFile(file, lines.join("\n") + "\n");
    const readFileSpy = vi.spyOn(fs, "readFile");
    const emitted: any[] = [];
    const f = createTranscriptFollower({
      sessionId: "s",
      file,
      emit: (m) => emitted.push(m),
    });
    try {
      await f.start();
      expect(f.entryCount()).toBe(80);
      expect(emitted).toHaveLength(1);
      const wholeFileReads = readFileSpy.mock.calls.filter((call) => {
        const target = String(call[0] ?? "");
        return target === file;
      });
      expect(wholeFileReads).toHaveLength(0);
    } finally {
      readFileSpy.mockRestore();
      f.stop();
    }
  });

  it("baselines silently, then emits appended entries; detects truncation", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccw-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("old") + "\n");
    const emitted: any[] = [];
    const f = createTranscriptFollower({
      sessionId: "s",
      file,
      emit: (m) => emitted.push(m),
    });
    try {
      await f.start();
      expect(f.entryCount()).toBe(1);
      expect(emitted).toHaveLength(1);
      expect(emitted[0].payload.entries[0].text).toBe("old");

      await fs.appendFile(file, userLine("new") + "\n");
      await f.poke();
      await waitFor(() => emitted.length === 2);
      expect(emitted[1].type).toBe("cc_event");
      expect(emitted[1].sessionId).toBe("s");
      expect(emitted[1].kind).toBe("transcript_append");
      expect(emitted[1].payload.startIndex).toBe(1);
      expect(emitted[1].payload.entries[0].text).toBe("new");
      expect(f.entryCount()).toBe(2);

      await fs.writeFile(file, userLine("rewritten") + "\n"); // shrink → reset
      await f.poke();
      await waitFor(() => emitted.at(-1)?.kind === "transcript_reset");
      expect(f.entryCount()).toBe(1);
    } finally {
      f.stop();
    }
  });

  it("does not emit when nothing changed", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccw-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("x") + "\n");
    const emitted: any[] = [];
    const f = createTranscriptFollower({
      sessionId: "s",
      file,
      emit: (m) => emitted.push(m),
    });
    try {
      await f.start();
      const afterStart = emitted.length;
      await f.poke();
      expect(emitted).toHaveLength(afterStart);
    } finally {
      f.stop();
    }
  });

  it("transforms appended entries before emitting them", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccw-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("old") + "\n");
    const emitted: any[] = [];
    const starts: number[] = [];
    const f = createTranscriptFollower({
      sessionId: "s",
      file,
      emit: (m) => emitted.push(m),
      // Deferred media wakes its absolute row, so every transform knows it.
      transform: async (entries, _sessionId, startIndex) => {
        starts.push(startIndex);
        return entries.map((entry) => ({ ...entry, text: `${entry.text}-hydrated` }));
      },
    });
    try {
      await f.start();
      await waitFor(() => emitted.length >= 1);
      expect(emitted[0].payload.entries[0].text).toBe("old-hydrated");
      await fs.appendFile(file, userLine("new") + "\n");
      await f.poke();
      await waitFor(() => emitted.length === 2);
      expect(emitted[1].payload.entries[0].text).toBe("new-hydrated");
      expect(starts).toEqual([0, 1]);
    } finally {
      f.stop();
    }
  });

  it("carries the authoritative entry count as payload.total", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccw-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("a") + "\n");
    const emitted: any[] = [];
    const f = createTranscriptFollower({
      sessionId: "s",
      file,
      emit: (m) => (emitted.push(m), true),
    });
    try {
      await f.start();
      await waitFor(() => emitted.length >= 1);
      await fs.appendFile(file, userLine("b") + "\n" + userLine("c") + "\n");
      await f.poke();
      await waitFor(() => emitted.length === 2);
      expect(emitted[1].payload.startIndex).toBe(1);
      expect(emitted[1].payload.total).toBe(3); // a + b + c
      expect(f.entryCount()).toBe(3);
    } finally {
      f.stop();
    }
  });

  it("re-emits a dropped append (emit→false) on the next poke", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccw-"));
    const file = path.join(dir, "s.jsonl");
    await fs.writeFile(file, userLine("old") + "\n");
    const emitted: any[] = [];
    let open = false; // socket starts "closed" → first emit is dropped
    const f = createTranscriptFollower({
      sessionId: "s",
      file,
      emit: (m) => {
        if (!open) return false; // dropped (mid-reconnect)
        emitted.push(m);
        return true;
      },
    });
    try {
      await f.start();
      await fs.appendFile(file, userLine("new") + "\n");
      await f.poke(); // emit dropped → nothing delivered, offset NOT advanced
      expect(emitted).toHaveLength(0);

      open = true; // socket back
      await f.poke(); // must re-read the same bytes and re-emit
      await waitFor(() => emitted.length === 2);
      expect(emitted[0].payload.entries[0].text).toBe("old");
      expect(emitted[1].kind).toBe("transcript_append");
      expect(emitted[1].payload.startIndex).toBe(1);
      expect(emitted[1].payload.entries[0].text).toBe("new");
      expect(emitted[1].payload.total).toBe(2);
    } finally {
      f.stop();
    }
  });
});
