import { describe, it, expect, vi } from "vitest";
import { createMirror, type PtyLike } from "../src/pty-mirror.js";

function fakePty() {
  let dataCb: (s: string) => void = () => {};
  let exitCb: () => void = () => {};
  const writes: string[] = [];
  const resizes: Array<[number, number]> = [];
  let killed = false;
  const pty: PtyLike = {
    onData: (cb) => {
      dataCb = cb;
    },
    onExit: (cb) => {
      exitCb = cb;
    },
    write: (d) => writes.push(d),
    resize: (c, r) => resizes.push([c, r]),
    kill: () => {
      killed = true;
    },
  };
  return {
    pty,
    writes,
    resizes,
    emit: (s: string) => dataCb(s),
    exit: () => exitCb(),
    wasKilled: () => killed,
  };
}

describe("createMirror", () => {
  it("fans pty output to the local sink and the remote sender", () => {
    const f = fakePty();
    const local: string[] = [];
    const remote: string[] = [];
    createMirror({
      spawnPty: () => f.pty,
      command: "claude",
      args: [],
      cwd: "/x",
      cols: 80,
      rows: 24,
      onLocal: (d) => local.push(d),
      onOutput: (d) => remote.push(d),
    });
    f.emit("hello");
    expect(local).toEqual(["hello"]);
    expect(remote).toEqual(["hello"]);
  });

  it("passes the full byte stream through to BOTH local and phone (transparent shim)", () => {
    const f = fakePty();
    const local: string[] = [];
    const remote: string[] = [];
    createMirror({
      spawnPty: () => f.pty,
      command: "claude",
      args: [],
      cwd: "/x",
      cols: 80,
      rows: 24,
      onLocal: (d) => local.push(d),
      onOutput: (d) => remote.push(d),
    });

    // Mouse-tracking enables (e.g. ?1003h) MUST reach the local terminal too, so
    // `claude` behaves like a native run (claude handles scroll itself instead of
    // the terminal downgrading the wheel to arrow keys). Nothing is stripped from
    // either stream — the shim is byte-transparent.
    const full = "before\x1b[?1003h\x1b[?1006h\x1b[?1004hafter";
    f.emit(full);

    expect(local.join("")).toBe(full);
    expect(remote.join("")).toBe(full);
  });

  it("writeInput forwards to pty.write; resize forwards to pty.resize", () => {
    const f = fakePty();
    const m = createMirror({
      spawnPty: () => f.pty,
      command: "claude",
      args: [],
      cwd: "/x",
      cols: 80,
      rows: 24,
      onLocal: () => {},
      onOutput: () => {},
    });
    expect(m.writeInput("ls\r")).toBe(true);
    m.resize(100, 30);
    expect(f.writes).toContain("ls\r");
    expect(f.resizes).toContainEqual([100, 30]);
    m.stop();
    expect(m.writeInput("after exit")).toBe(false);
  });

  it("keeps a rolling buffer capped at maxBuffer; replayBuffer returns the tail", () => {
    const f = fakePty();
    const m = createMirror({
      spawnPty: () => f.pty,
      command: "c",
      args: [],
      cwd: "/x",
      cols: 80,
      rows: 24,
      onLocal: () => {},
      onOutput: () => {},
      maxBuffer: 10,
    });
    f.emit("abcde");
    f.emit("fghij");
    f.emit("KLMNO"); // 15 chars total → keep last 10
    expect(m.replayBuffer().length).toBe(10);
    expect(m.replayBuffer()).toBe("fghijKLMNO");
  });

  it("onExit fires the exit callback", () => {
    const f = fakePty();
    const onExit = vi.fn();
    createMirror({
      spawnPty: () => f.pty,
      command: "c",
      args: [],
      cwd: "/x",
      cols: 80,
      rows: 24,
      onLocal: () => {},
      onOutput: () => {},
      onExit,
    });
    f.exit();
    expect(onExit).toHaveBeenCalledOnce();
    expect(onExit).toHaveBeenCalledWith(true);
  });

  it("still forwards buffered output that arrives after exit", () => {
    const f = fakePty();
    const local: string[] = [];
    const remote: string[] = [];
    createMirror({
      spawnPty: () => f.pty,
      command: "c",
      args: [],
      cwd: "/x",
      cols: 80,
      rows: 24,
      onLocal: (d) => local.push(d),
      onOutput: (d) => remote.push(d),
    });
    f.exit();
    f.emit("2.1.170 (Claude Code)\n");
    expect(local).toEqual(["2.1.170 (Claude Code)\n"]);
    expect(remote).toEqual(["2.1.170 (Claude Code)\n"]);
  });

  it("ignores resize after the pty exits", () => {
    let exited = false;
    const f = fakePty();
    const pty: PtyLike = {
      ...f.pty,
      resize: () => {
        if (exited) throw new Error("ioctl(2) failed, EBADF");
      },
    };
    const m = createMirror({
      spawnPty: () => pty,
      command: "c",
      args: [],
      cwd: "/x",
      cols: 80,
      rows: 24,
      onLocal: () => {},
      onOutput: () => {},
    });
    exited = true;
    f.exit();
    expect(() => m.resize(100, 30)).not.toThrow();
  });

  it("treats resize errors as a pty exit", () => {
    const f = fakePty();
    const onExit = vi.fn();
    const pty: PtyLike = {
      ...f.pty,
      resize: () => {
        throw new Error("ioctl(2) failed, EBADF");
      },
    };
    const m = createMirror({
      spawnPty: () => pty,
      command: "c",
      args: [],
      cwd: "/x",
      cols: 80,
      rows: 24,
      onLocal: () => {},
      onOutput: () => {},
      onExit,
    });
    expect(() => m.resize(100, 30)).not.toThrow();
    m.resize(101, 31);
    expect(onExit).toHaveBeenCalledOnce();
    expect(onExit).toHaveBeenCalledWith(false);
  });

  it("stop kills the pty", () => {
    const f = fakePty();
    const m = createMirror({
      spawnPty: () => f.pty,
      command: "c",
      args: [],
      cwd: "/x",
      cols: 80,
      rows: 24,
      onLocal: () => {},
      onOutput: () => {},
    });
    m.stop();
    expect(f.wasKilled()).toBe(true);
  });
});

describe("answerTerminalQueries", () => {
  const mirrorWith = (f: ReturnType<typeof fakePty>, answer?: boolean) =>
    createMirror({
      spawnPty: () => f.pty,
      command: "claude",
      args: [],
      cwd: "/x",
      cols: 80,
      rows: 24,
      onLocal: () => {},
      onOutput: () => {},
      ...(answer === undefined ? {} : { answerTerminalQueries: answer }),
    });

  it("answers Primary DA / XTVERSION / DECRQM / CPR like a real terminal", () => {
    const f = fakePty();
    mirrorWith(f, true);
    f.emit("\x1b[>0q");
    f.emit("\x1b[c");
    f.emit("\x1b[?2026$p");
    f.emit("\x1b[6n");
    expect(f.writes).toEqual([
      "\x1bP>|nexting-pty\x1b\\",
      "\x1b[?1;2c",
      "\x1b[?2026;4$y",
      "\x1b[1;1R",
    ]);
  });

  it("completes a query split across chunks", () => {
    const f = fakePty();
    mirrorWith(f, true);
    f.emit("banner text \x1b[");
    expect(f.writes).toEqual([]);
    f.emit("c");
    expect(f.writes).toEqual(["\x1b[?1;2c"]);
  });

  it("answers the EARLIEST query first when one chunk carries several", () => {
    const f = fakePty();
    mirrorWith(f, true);
    f.emit("\x1b[>0q\x1b[c");
    expect(f.writes).toEqual(["\x1bP>|nexting-pty\x1b\\", "\x1b[?1;2c"]);
  });

  it("stays silent by default (local-attach mirrors keep a real terminal's answers)", () => {
    const f = fakePty();
    mirrorWith(f);
    f.emit("\x1b[>0q\x1b[c");
    expect(f.writes).toEqual([]);
  });

  it("keeps the byte stream transparent while answering", () => {
    const f = fakePty();
    const remote: string[] = [];
    createMirror({
      spawnPty: () => f.pty,
      command: "claude",
      args: [],
      cwd: "/x",
      cols: 80,
      rows: 24,
      onLocal: () => {},
      onOutput: (d) => remote.push(d),
      answerTerminalQueries: true,
    });
    f.emit("prompt\x1b[c");
    expect(remote).toEqual(["prompt\x1b[c"]);
  });

  it("stops answering after exit", () => {
    const f = fakePty();
    mirrorWith(f, true);
    f.exit();
    f.emit("\x1b[c");
    expect(f.writes).toEqual([]);
  });
});
