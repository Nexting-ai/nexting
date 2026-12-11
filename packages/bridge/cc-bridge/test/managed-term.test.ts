import { describe, expect, it, vi } from "vitest";
import { createHub } from "../src/hub.js";
import { startManagedTerm } from "../src/managed-term.js";
import type { PtyLike } from "../src/pty-mirror.js";

function fakePty() {
  let dataCb: (s: string) => void = () => {};
  let exitCb: () => void = () => {};
  const writes: string[] = [];
  const state = { killed: false };
  const pty: PtyLike = {
    onData: (cb) => {
      dataCb = cb;
    },
    onExit: (cb) => {
      exitCb = cb;
    },
    write: (d) => writes.push(d),
    resize: () => {},
    kill: () => {
      state.killed = true;
      exitCb();
    },
  };
  return {
    pty,
    writes,
    state,
    emit: (s: string) => dataCb(s),
  };
}

describe("startManagedTerm", () => {
  it("interrupts only an idle input writer whose exact native target is still current", async () => {
    vi.useFakeTimers();
    const hub = createHub({ onCloudSend: () => {} }), pty = fakePty();
    let current = true;
    const term = startManagedTerm({ hub, spawnPty: () => pty.pty, termId: "t", sessionId: "s",
      command: "claude", args: [], cwd: "/repo", cols: 80, rows: 24, isCurrentTarget: () => current });
    try {
      expect(await term.interrupt(() => true)).toBe(false); // not ready
      pty.emit("ready"); await vi.advanceTimersByTimeAsync(800);
      expect(await term.interrupt(() => false)).toBe(false);
      expect(pty.writes).toEqual([]);
      expect(await term.interrupt(() => true)).toBe(true);
      expect(pty.writes).toEqual(["\x1b"]);
      current = false;
      expect(await term.interrupt(() => true)).toBe(false);
      expect(pty.writes).toEqual(["\x1b"]);
    } finally { term.stop(); vi.useRealTimers(); }
  });

  it("never queues an old Stop behind new input or writes after the captured process closes", async () => {
    vi.useFakeTimers();
    const hub = createHub({ onCloudSend: () => {} }), pty = fakePty();
    const term = startManagedTerm({ hub, spawnPty: () => pty.pty, termId: "t", sessionId: "s",
      command: "claude", args: [], cwd: "/repo", cols: 80, rows: 24 });
    try {
      pty.emit("ready"); await vi.advanceTimersByTimeAsync(800);
      hub.handleCloud({ type: "cc_term_input", termId: "t", sessionId: "s", data: "next\r" });
      expect(await term.interrupt(() => true)).toBe(false);
      await vi.advanceTimersByTimeAsync(150);
      let resolve!: (allowed: boolean) => void;
      const stop = term.interrupt(() => new Promise<boolean>(done => { resolve = done; }));
      await vi.advanceTimersByTimeAsync(0);
      hub.handleCloud({ type: "cc_term_input", termId: "t", sessionId: "s", data: "later\r" });
      resolve(true); expect(await stop).toBe(false);
      await vi.advanceTimersByTimeAsync(150);
      expect(pty.writes).toEqual(["next", "\r", "later", "\r"]);
      term.stop();
      expect(await term.interrupt(() => true)).toBe(false);
      expect(pty.writes).not.toContain("\x1b");
    } finally { term.stop(); vi.useRealTimers(); }
  });

  it("admits only one concurrent Stop and rechecks the request synchronously at the actual Esc write", async () => {
    vi.useFakeTimers();
    const hub = createHub({ onCloudSend: () => {} }), pty = fakePty();
    const term = startManagedTerm({ hub, spawnPty: () => pty.pty, termId: "t", sessionId: "s",
      command: "claude", args: [], cwd: "/repo", cols: 80, rows: 24 });
    try {
      pty.emit("ready"); await vi.advanceTimersByTimeAsync(800);
      let resolve!: (allowed: boolean) => void;
      const first = term.interrupt(() => new Promise<boolean>(done => { resolve = done; }));
      const second = term.interrupt(() => true);
      resolve(true);
      expect(await Promise.all([first, second])).toEqual([true, false]);
      expect(pty.writes).toEqual(["\x1b"]);
      let currentRequest = true;
      const stale = term.interrupt(() => true, () => currentRequest);
      queueMicrotask(() => { currentRequest = false; });
      expect(await stale).toBe(false);
      expect(pty.writes).toEqual(["\x1b"]);
    } finally { term.stop(); vi.useRealTimers(); }
  });

  it("registers a Mac-side PTY with the hub and routes cloud input into it", () => {
    const cloud: any[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const pty = fakePty();
    const spawnPty = vi.fn(() => pty.pty);

    startManagedTerm({
      hub,
      spawnPty,
      termId: "phone-term-1",
      sessionId: "session-1",
      command: "claude",
      args: ["--session-id", "session-1"],
      cwd: "/repo",
      cols: 100,
      rows: 30,
    });

    expect(cloud).toContainEqual(
      expect.objectContaining({
        type: "cc_term_hello",
        termId: "phone-term-1",
        sessionId: "session-1",
        cwd: "/repo",
      }),
    );

    pty.emit("screen");
    expect(cloud).toContainEqual(
      expect.objectContaining({
        type: "cc_term_output",
        termId: "phone-term-1",
        data: Buffer.from("screen", "utf8").toString("base64"),
      }),
    );
  });

  it("buffers the first input until the pty is ready, then flushes it (anti-swallow)", async () => {
    vi.useFakeTimers();
    try {
      const cloud: any[] = [];
      const hub = createHub({ onCloudSend: (message) => cloud.push(message) });
      const pty = fakePty();
      startManagedTerm({
        hub,
        spawnPty: vi.fn(() => pty.pty),
        termId: "t",
        sessionId: "s",
        command: "claude",
        args: ["--session-id", "s"],
        cwd: "/repo",
        cols: 100,
        rows: 30,
      });

      // Input arriving before the TUI has painted must NOT be written yet — a
      // raw `claude` would flush it on the way into raw mode (the swallow bug).
      hub.handleCloud({
        type: "cc_term_input",
        termId: "t",
        data: "hello\r",
        requestId: "req-buffered",
        sessionId: "s",
      });
      expect(pty.writes).toEqual([]);
      expect(cloud.some((message) => message.kind === "send_receipt")).toBe(
        false,
      );

      // First pty output starts the settle timer; still buffered until it fires.
      pty.emit("\x1b[2J"); // TUI first paint
      expect(pty.writes).toEqual([]);
      await vi.advanceTimersByTimeAsync(799);
      expect(pty.writes).toEqual([]);

      // After the settle window the buffered input flushes. The submit guard
      // splits "hello\r": text first, then the Enter as its own keystroke.
      await vi.advanceTimersByTimeAsync(1);
      expect(pty.writes).toEqual(["hello"]);
      await vi.advanceTimersByTimeAsync(150);
      expect(pty.writes).toEqual(["hello", "\r"]);
      expect(cloud).toContainEqual(
        expect.objectContaining({
          kind: "send_receipt",
          sessionId: "s",
          payload: { requestId: "req-buffered", ok: true },
        }),
      );

      // Once ready, subsequent input passes straight through (still split).
      hub.handleCloud({ type: "cc_term_input", termId: "t", data: "again\r" });
      await vi.advanceTimersByTimeAsync(0);
      expect(pty.writes).toEqual(["hello", "\r", "again"]);
      await vi.advanceTimersByTimeAsync(150);
      expect(pty.writes).toEqual(["hello", "\r", "again", "\r"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes buffered input via the hard cap if the pty never emits output", async () => {
    vi.useFakeTimers();
    try {
      const hub = createHub({ onCloudSend: () => {} });
      const pty = fakePty();
      startManagedTerm({
        hub,
        spawnPty: vi.fn(() => pty.pty),
        termId: "t",
        sessionId: "s",
        command: "claude",
        args: [],
        cwd: "/repo",
        cols: 100,
        rows: 30,
      });

      hub.handleCloud({ type: "cc_term_input", termId: "t", data: "x\r" });
      expect(pty.writes).toEqual([]);
      // Hard cap fires at READY_MAX_WAIT_MS (3500), then the submit guard
      // emits "x" and, 150ms later, its Enter as a separate keystroke.
      await vi.advanceTimersByTimeAsync(3500);
      expect(pty.writes).toEqual(["x"]);
      await vi.advanceTimersByTimeAsync(150);
      expect(pty.writes).toEqual(["x", "\r"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("kills the pty on a cc_term_stop (abandoned eager session)", () => {
    const cloud: any[] = [];
    const hub = createHub({ onCloudSend: (m) => cloud.push(m) });
    const pty = fakePty();
    startManagedTerm({
      hub,
      spawnPty: vi.fn(() => pty.pty),
      termId: "t",
      sessionId: "s",
      command: "claude",
      args: [],
      cwd: "/repo",
      cols: 100,
      rows: 30,
    });

    hub.handleCloud({ type: "cc_term_stop", termId: "t" });
    expect(pty.state.killed).toBe(true);
    // onExit → bye → hub removeTerm keeps the cloud/list consistent.
    expect(cloud).toContainEqual(
      expect.objectContaining({ type: "cc_term_bye", termId: "t" }),
    );
  });

  it("reports aliveMs + output tail on exit (instant-exit engines stay visible)", () => {
    const hub = createHub({ onCloudSend: () => {} });
    const pty = fakePty();
    const onExit = vi.fn();
    startManagedTerm({
      hub,
      spawnPty: vi.fn(() => pty.pty),
      termId: "t",
      sessionId: "s",
      command: "claude",
      args: [],
      cwd: "/repo",
      cols: 100,
      rows: 30,
      onExit,
    });

    // Engine refuses the resume and dies — its only words are the error line.
    pty.emit("Error: Session ID s is already in use.\r\n");
    hub.handleCloud({ type: "cc_term_stop", termId: "t" });

    expect(onExit).toHaveBeenCalledTimes(1);
    const info = onExit.mock.calls[0][0];
    expect(info.aliveMs).toBeGreaterThanOrEqual(0);
    expect(info.tail).toContain("already in use");
  });

  it("idle-reaper kills an abandoned eager term but a first input cancels it", () => {
    vi.useFakeTimers();
    try {
      const hub = createHub({ onCloudSend: () => {} });
      // Abandoned: no input ever → reaped at idleReapMs.
      const a = fakePty();
      startManagedTerm({
        hub,
        spawnPty: vi.fn(() => a.pty),
        termId: "a",
        sessionId: "sa",
        command: "claude",
        args: [],
        cwd: "/repo",
        cols: 100,
        rows: 30,
        idleReapMs: 1000,
      });
      vi.advanceTimersByTime(999);
      expect(a.state.killed).toBe(false);
      vi.advanceTimersByTime(1);
      expect(a.state.killed).toBe(true);

      // Used: a first input cancels the reaper, so it survives past the window.
      const b = fakePty();
      startManagedTerm({
        hub,
        spawnPty: vi.fn(() => b.pty),
        termId: "b",
        sessionId: "sb",
        command: "claude",
        args: [],
        cwd: "/repo",
        cols: 100,
        rows: 30,
        idleReapMs: 1000,
      });
      b.emit("\x1b[2J"); // ready
      vi.advanceTimersByTime(800);
      hub.handleCloud({ type: "cc_term_input", termId: "b", data: "hi\r" });
      vi.advanceTimersByTime(5000);
      expect(b.state.killed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("first-frame stall watchdog", () => {
  const spawnSilent = (stalls: Array<{ aliveMs: number }>) => {
    const hub = createHub({ onCloudSend: () => {} });
    const pty = fakePty();
    startManagedTerm({
      hub,
      spawnPty: vi.fn(() => pty.pty),
      termId: "t",
      sessionId: "s",
      command: "claude",
      args: [],
      cwd: "/repo",
      cols: 100,
      rows: 30,
      onStall: (info) => stalls.push(info),
    });
    return pty;
  };

  it("reports a pty that prints nothing past the first-frame window", () => {
    vi.useFakeTimers();
    try {
      const stalls: Array<{ aliveMs: number }> = [];
      spawnSilent(stalls);
      vi.advanceTimersByTime(14_999);
      expect(stalls).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(stalls).toHaveLength(1);
      // Advisory, not fatal: the pty is left running for the idle reaper / user.
      vi.advanceTimersByTime(60_000);
      expect(stalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays quiet once the pty paints", () => {
    vi.useFakeTimers();
    try {
      const stalls: Array<{ aliveMs: number }> = [];
      const pty = spawnSilent(stalls);
      pty.emit("\x1b[2J");
      vi.advanceTimersByTime(60_000);
      expect(stalls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays quiet when the pty exits before the window", () => {
    vi.useFakeTimers();
    try {
      const stalls: Array<{ aliveMs: number }> = [];
      const pty = spawnSilent(stalls);
      pty.pty.kill(); // triggers onExit → finishTerm → watchdog cancelled
      vi.advanceTimersByTime(60_000);
      expect(stalls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays quiet on shutdown stop() (no spurious stall for a healthy teardown)", () => {
    vi.useFakeTimers();
    try {
      const stalls: Array<{ aliveMs: number }> = [];
      const hub = createHub({ onCloudSend: () => {} });
      const pty = fakePty();
      const term = startManagedTerm({
        hub,
        spawnPty: vi.fn(() => pty.pty),
        termId: "t",
        sessionId: "s",
        command: "claude",
        args: [],
        cwd: "/repo",
        cols: 100,
        rows: 30,
        onStall: (info) => stalls.push(info),
      });
      // Bridge shutdown calls stop(): mirror pre-sets exited, so finishTerm
      // never runs — the watchdog must be cancelled on this path too.
      term.stop();
      vi.advanceTimersByTime(60_000);
      expect(stalls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
