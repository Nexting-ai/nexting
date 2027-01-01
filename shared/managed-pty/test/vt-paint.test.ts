import assert from "node:assert/strict";
import test from "node:test";
import headless from "@xterm/headless";
import type { IBuffer, Terminal } from "@xterm/headless";
import {
  computeOsc7577Mac,
  generateOsc7577Token,
  OSC7501_CAPABILITY_REPLY,
  parseOsc7501Report,
  parseOsc7501Status,
  parseOsc7577Report,
  SyncOutputCoalescer,
  TerminalQueryStripper,
} from "../src/index.js";
import { HeadlessVtHost } from "../src/vt-host.js";

function writeAsync(term: Terminal, data: string | Uint8Array): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve));
}

function snapshotBufferLines(buf: IBuffer, cols: number, rows: number): string[] {
  const out: string[] = [];
  for (let r = 0; r < rows; r++) {
    const line = buf.getLine(buf.baseY + r);
    out.push(line ? line.translateToString(true, 0, cols) : "");
  }
  return out;
}

test("logical screen reads preserve typed spaces and drop clipped soft-wrap suffixes", async () => {
  const prefix = "  claude --resume ";
  const host = new HeadlessVtHost({
    cols: prefix.length,
    rows: 3,
    scrollback: 10,
    onQueryReply: () => {},
  });
  try {
    await host.ingest(Buffer.from(`${prefix}session-id\r\ndone`));
    assert.deepEqual(await host.readScreenText(3), [prefix, "session-id", "done"]);
    assert.deepEqual(await host.readScreenText(3, { unwrapWrapped: true }), [
      `${prefix}session-id`,
      "done",
    ]);
    assert.deepEqual(await host.readScreenText(2, { unwrapWrapped: true }), ["done"]);
  } finally {
    host.dispose();
  }
});

test("ANSI paint round-trips normal scrollback, 24-bit RGB, 256-color, attributes, and CJK wide chars", async () => {
  const replies: string[] = [];
  const host = new HeadlessVtHost({
    cols: 32,
    rows: 6,
    scrollback: 100,
    onQueryReply: (r) => replies.push(r),
  });

  // Push enough lines to populate scrollback AND test SGR + CJK + wrap
  let stream = "";
  for (let i = 1; i <= 12; i++) {
    stream += `line-${String(i).padStart(2, "0")} hello\r\n`;
  }
  stream += "\x1b[1;3;4;38;2;240;120;60;48;5;24m你好世界🚀RGB\x1b[0m\r\n";
  stream += "\x1b[7;31mINVERSE_RED\x1b[0m plain";

  await host.ingest(Buffer.from(stream, "utf8"));
  const paint = await host.capturePaint({ historyLines: 100 });

  const dest = new headless.Terminal({
    cols: 32,
    rows: 6,
    scrollback: 100,
    allowProposedApi: true,
    logLevel: "off",
  });
  await writeAsync(dest, paint.paintBytes);

  // Verify scrollback preserved
  assert.equal(dest.buffer.active.type, "normal");
  assert.ok(
    dest.buffer.normal.baseY >= 8,
    `expected scrollback >= 8, got ${dest.buffer.normal.baseY}`,
  );
  assert.equal(dest.buffer.normal.getLine(0)?.translateToString(true), "line-01 hello");

  // Verify visible viewport lines & CJK/SGR exact cells
  const destLines = snapshotBufferLines(dest.buffer.normal, 32, 6);
  const cjkRowIdx = destLines.findIndex((l) => l.includes("你好世界"));
  assert.ok(cjkRowIdx >= 0, `CJK line missing in viewport: ${JSON.stringify(destLines)}`);
  const cjkLine = dest.buffer.normal.getLine(dest.buffer.normal.baseY + cjkRowIdx)!;
  const firstCell = cjkLine.getCell(0)!;
  assert.equal(firstCell.getChars(), "你");
  assert.equal(firstCell.getWidth(), 2);
  assert.ok(firstCell.isBold() !== 0);
  assert.ok(firstCell.isItalic() !== 0);
  assert.ok(firstCell.isUnderline() !== 0);
  assert.equal(firstCell.isFgRGB(), true);
  assert.equal(firstCell.getFgColor(), (240 << 16) | (120 << 8) | 60);
  assert.equal(firstCell.isBgPalette(), true);
  assert.equal(firstCell.getBgColor(), 24);

  // Verify inverse red line
  const invRowIdx = destLines.findIndex((l) => l.includes("INVERSE_RED"));
  assert.ok(invRowIdx >= 0);
  const invLine = dest.buffer.normal.getLine(dest.buffer.normal.baseY + invRowIdx)!;
  const invCell = invLine.getCell(0)!;
  assert.equal(invCell.getChars(), "I");
  assert.ok(invCell.isInverse() !== 0);
  assert.equal(invCell.isFgPalette(), true);
  assert.equal(invCell.getFgColor(), 1);

  dest.dispose();
  host.dispose();
});

test("ANSI paint round-trips Alternate Screen TUI, modes, cursor, and preserves underlying normal buffer", async () => {
  const host = new HeadlessVtHost({
    cols: 50,
    rows: 10,
    onQueryReply: () => {},
  });

  // 1. Write normal shell content
  await host.ingest(Buffer.from("$ claude\r\nStarting session...\r\n", "utf8"));
  // 2. Enter Alternate Screen + draw full-screen TUI + set interactive modes
  const tuiFrame =
    "\x1b[?1049h\x1b[2J\x1b[H" +
    "\x1b[?25l\x1b[?1h\x1b[?2004h\x1b[?1003h\x1b[?1006h\x1b[?1004h\x1b[?9001h" +
    "\x1b]0;Claude Code - auth refactor\x07" +
    "\x1b]7501;state=blocked:kind=permission:app=claude-code\x1b\\" +
    "\x1b[1;1H\x1b[38;2;122;162;247m┌── Claude Code TUI ──────────────────────────┐\x1b[0m" +
    "\x1b[4;3HAllow running `npm test`? [Y/n]" +
    "\x1b[10;1H\x1b[7m STATUS: WAITING FOR APPROVAL \x1b[0m" +
    "\x1b[4;34H";
  await host.ingest(Buffer.from(tuiFrame, "utf8"));

  assert.equal(host.currentTitle, "Claude Code - auth refactor");
  assert.equal(host.currentOscStatus?.state, "blocked");
  assert.equal(host.currentOscStatus?.kind, "permission");
  assert.equal(host.currentOscStatus?.app, "claude-code");

  const paint = await host.capturePaint();
  assert.equal(paint.altScreen, true);

  // Replay into a brand-new terminal
  let destTitle = "";
  let destOsc7501 = "";
  const dest = new headless.Terminal({
    cols: 50,
    rows: 10,
    allowProposedApi: true,
    logLevel: "off",
  });
  dest.onTitleChange((t) => {
    destTitle = t;
  });
  dest.parser.registerOscHandler(7501, (d) => {
    destOsc7501 = d;
    return true;
  });

  await writeAsync(dest, paint.paintBytes);

  assert.equal(dest.buffer.active.type, "alternate");
  assert.equal(
    dest.buffer.alternate.getLine(0)?.translateToString(true),
    "┌── Claude Code TUI ──────────────────────────┐",
  );
  assert.equal(
    dest.buffer.alternate.getLine(3)?.translateToString(true),
    "  Allow running `npm test`? [Y/n]",
  );
  assert.equal(
    dest.buffer.alternate.getLine(9)?.translateToString(true),
    " STATUS: WAITING FOR APPROVAL ",
  );
  assert.equal(dest.buffer.alternate.cursorY, 3);
  assert.equal(dest.buffer.alternate.cursorX, 33);

  // Check restored modes
  assert.equal(dest.modes.applicationCursorKeysMode, true);
  assert.equal(dest.modes.bracketedPasteMode, true);
  assert.equal(dest.modes.mouseTrackingMode, "any");
  assert.equal(dest.modes.sendFocusMode, true);
  assert.equal(destTitle, "Claude Code - auth refactor");
  assert.equal(parseOsc7501Status(destOsc7501)?.state, "blocked");

  // Leaving alt-screen restores the exact normal shell history underneath!
  await writeAsync(dest, "\x1b[?1049l");
  assert.equal(dest.buffer.active.type, "normal");
  assert.equal(dest.buffer.normal.getLine(0)?.translateToString(true), "$ claude");
  assert.equal(dest.buffer.normal.getLine(1)?.translateToString(true), "Starting session...");

  dest.dispose();
  host.dispose();
});

test("Host VT answers DA1, XTVERSION, DECRQM, CPR (real cursor), and OSC 10/11 queries", async () => {
  const replies: string[] = [];
  const host = new HeadlessVtHost({
    cols: 80,
    rows: 24,
    onQueryReply: (r) => replies.push(r),
  });

  await host.ingest(
    Buffer.from(
      "\x1b[4;7H" + // move cursor to row 4 col 7
        "\x1b[6n" + // CPR
        "\x1b[c" + // Primary DA
        "\x1b[>0q" + // XTVERSION
        "\x1b[?2026$p" + // DECRQM 2026 (reset -> 2)
        "\x1b[?2004h\x1b[?2004$p" + // enable bracketed paste then query (set -> 1)
        "\x1b]10;?\x07" + // OSC 10 fg
        "\x1b]11;?\x1b\\", // OSC 11 bg
      "utf8",
    ),
  );

  const joined = replies.join("");
  assert.ok(joined.includes("\x1b[4;7R"), `Expected real CPR \\x1b[4;7R in ${JSON.stringify(replies)}`);
  assert.ok(joined.includes("\x1b[?1;2c") || joined.includes("\x1b[?"), `Expected DA1 reply in ${JSON.stringify(replies)}`);
  assert.ok(joined.includes("\x1bP>|nexting-pty\x1b\\"), `Expected XTVERSION reply in ${JSON.stringify(replies)}`);
  assert.ok(joined.includes("\x1b[?2026;2$y"), `Expected DECRQM 2026 reply in ${JSON.stringify(replies)}`);
  assert.ok(joined.includes("\x1b[?2004;1$y"), `Expected DECRQM 2004 set reply in ${JSON.stringify(replies)}`);
  assert.ok(joined.includes("\x1b]10;rgb:ecec/efef/f4f4\x1b\\"), `Expected OSC 10 reply in ${JSON.stringify(replies)}`);
  assert.ok(joined.includes("\x1b]11;rgb:1717/1818/1c1c\x1b\\"), `Expected OSC 11 reply in ${JSON.stringify(replies)}`);

  host.dispose();
});

test("reattach preserves Grok RGB cursor, OpenCode shape, blink, visibility and dynamic colours", async () => {
  const replies: string[] = [];
  const host = new HeadlessVtHost({ cols: 104, rows: 31, onQueryReply: r => replies.push(r) });
  await host.ingest(Buffer.from("\x1b[?1049h\x1b]12;rgb:c8/"));
  await host.ingest(Buffer.from("c8/c8\x07\x1b[?12l\x1b[1 q\x1b[?25l\x1b]11;#fafafa\x07\x1b]11;?\x07"));
  const paint = (await host.capturePaint()).paint;
  assert.ok(paint.includes("\x1b]12;#c8c8c8\x1b\\"));
  assert.ok(paint.includes("\x1b[?12l\x1b[1 q\x1b[?25l"));
  assert.ok(paint.includes("\x1b]11;#fafafa\x1b\\"));
  assert.deepEqual(replies, ["\x1b]11;rgb:fafa/fafa/fafa\x1b\\"]);
  await host.ingest(Buffer.from("\x1b]112\x07\x1b]111\x07\x1b]12;not-a-color\x07\x1b[6 q\x1b[?25h"));
  const reset = (await host.capturePaint()).paint;
  assert.ok(!reset.includes("\x1b]12;") && !reset.includes("\x1b]11;"));
  assert.ok(reset.includes("\x1b]112\x1b\\") && reset.includes("\x1b]111\x1b\\"));
  assert.ok(reset.includes("\x1b[6 q\x1b[?25h"));
  await host.ingest(Buffer.from("\x1b]12;#ffffff\x07\x1b[?25l\x1bc"));
  const fresh = (await host.capturePaint()).paint;
  assert.ok(!fresh.includes("\x1b]12;") && !fresh.includes("\x1b[6 q") && fresh.includes("\x1b[?25h"));
  assert.ok(fresh.includes("\x1b]112\x1b\\") && fresh.includes("\x1b[0 q"));
  host.dispose();
});

test("strip only host-answered ANSI probes, including Pi's split sequences", () => {
  const probes = "\x1b]4;0;?\x07\x1b]4;15;?\x1b\\";
  const passthrough = "\x1b]4;16;?\x07\x1b]4;2;#000000\x07\x1b]4;1;?;2;?\x07";
  const host = new TerminalQueryStripper(true);
  const legacy = new TerminalQueryStripper();
  const input = "a" + probes + "b" + passthrough;
  assert.equal([...input].map(c => host.push(c)).join("") + host.flush(), "ab" + passthrough);
  assert.equal(legacy.push(input) + legacy.flush(), input);
});

test("TerminalQueryStripper removes split queries without corrupting normal output", () => {
  const stripper = new TerminalQueryStripper();
  const out =
    stripper.push("hello \x1b[") +
    stripper.push("?2026$p") +
    stripper.push(" world \x1b]10;") +
    stripper.push("?\x07!\x1b[31mred\x1b[0m\x1b[6") +
    stripper.push("n done") +
    stripper.flush();

  assert.equal(out, "hello  world !\x1b[31mred\x1b[0m done");
});

test("SyncOutputCoalescer batches DEC Mode 2026 atomically and enforces deadline on unclosed sync", async () => {
  const batches: string[] = [];
  const coalescer = new SyncOutputCoalescer({
    coalesceMs: 10,
    syncMaxHoldMs: 35,
    onFlush: (buf) => batches.push(Buffer.from(buf).toString("utf8")),
  });

  // Push a synchronized redraw in 3 chunks: must emit as ONE atomic frame on ESU!
  coalescer.push(Buffer.from("\x1b[?2026h\x1b[2J", "utf8"));
  coalescer.push(Buffer.from("\x1b[1;1HFrame 1", "utf8"));
  assert.equal(batches.length, 0);
  coalescer.push(Buffer.from(" complete\x1b[?2026l", "utf8"));
  assert.equal(batches.length, 1);
  assert.equal(batches[0], "\x1b[?2026h\x1b[2J\x1b[1;1HFrame 1 complete\x1b[?2026l");

  // Unclosed BSU must still flush after syncMaxHoldMs deadline
  coalescer.push(Buffer.from("\x1b[?2026hpartial-stuck", "utf8"));
  assert.equal(batches.length, 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(batches.length, 2);
  assert.equal(batches[1], "\x1b[?2026hpartial-stuck");

  coalescer.dispose();
});

test("OSC 7501 capability probe replies for BEL and ST, strips cleanly across chunks, and never leaks into ANSI paint", async () => {
  const replies: string[] = [];
  const host = new HeadlessVtHost({
    cols: 80,
    rows: 24,
    onQueryReply: (r) => replies.push(r),
  });

  await host.ingest(Buffer.from("\x1b]7501;?\x07\x1b]7501;?\x1b\\", "utf8"));
  assert.deepEqual(replies, [OSC7501_CAPABILITY_REPLY, OSC7501_CAPABILITY_REPLY]);
  assert.equal(host.currentOscStatus, undefined);

  const paint = await host.capturePaint();
  assert.equal(paint.oscStatus, undefined);
  assert.ok(!paint.paint.includes("7501;?"), "ANSI paint MUST NEVER re-emit OSC 7501 probe ?");

  // TerminalQueryStripper strips both BEL and ST forms across chunk boundaries while keeping real reports
  const stripper = new TerminalQueryStripper();
  const stripped =
    stripper.push("A\x1b]7501") +
    stripper.push(";?\x07B\x1b]75") +
    stripper.push("01;?\x1b") +
    stripper.push("\\C\x1b]7501;state=working\x1b\\D") +
    stripper.flush();
  assert.equal(stripped, "ABC\x1b]7501;state=working\x1b\\D");

  host.dispose();
});

test("OSC 7501 rev 0.4 parses full fields, rejects invalid/control-char reports, and tracks hierarchical children + clear", async () => {
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

  // Full rev 0.4 fields including unpadded base64 title, bidi stripping, progress=0..100, hierarchical id
  const full = parseOsc7501Status(
    `state=blocked:kind=auth:progress=75:id=build/step-1:app=claude-code:title=${b64("Sign \u202Ein\u2069").replace(/=+$/, "")}:msg=${b64("Authenticate with SSO")}`,
    5000,
  );
  assert.ok(full);
  assert.equal(full.state, "blocked");
  assert.equal(full.kind, "auth");
  assert.equal(full.progress, 75);
  assert.equal(full.id, "build/step-1");
  assert.equal(full.app, "claude-code");
  assert.equal(full.title, "Sign in");
  assert.equal(full.msg, "Authenticate with SSO");
  assert.equal(full.detail, "Authenticate with SSO");

  // Kind ignored for non-blocked or unknown kind; progress ignored for done or out of range
  const filtered = parseOsc7501Status("state=done:kind=permission:progress=50:app=bad/app");
  assert.ok(filtered);
  assert.equal(filtered.state, "done");
  assert.equal(filtered.kind, undefined);
  assert.equal(filtered.progress, undefined);
  assert.equal(filtered.app, undefined);

  const unknownKind = parseOsc7501Status("state=blocked:kind=custom:progress=101");
  assert.ok(unknownKind);
  assert.equal(unknownKind.kind, undefined);
  assert.equal(unknownKind.progress, undefined);

  // Strict rejections: missing/unknown state, empty/invalid id, >8 segments, >128B id, C0/C1 control chars, >192B title, >2048B msg, >4096B payload
  assert.equal(parseOsc7501Report("?"), null);
  assert.equal(parseOsc7501Report("working"), null);
  assert.equal(parseOsc7501Report("state=unknown"), null);
  assert.equal(parseOsc7501Report("state=working:id="), null);
  assert.equal(parseOsc7501Report("state=clear:id="), null);
  assert.equal(parseOsc7501Report("state=working:id=/leading"), null);
  assert.equal(parseOsc7501Report("state=working:id=a//b"), null);
  assert.equal(parseOsc7501Report("state=working:id=1/2/3/4/5/6/7/8/9"), null);
  assert.equal(parseOsc7501Report(`state=working:id=${"a".repeat(33)}`), null);
  assert.equal(
    parseOsc7501Report(
      `state=working:id=${"a".repeat(32)}/${"b".repeat(32)}/${"c".repeat(32)}/${"d".repeat(30)}`,
    ),
    null,
  );
  assert.equal(parseOsc7501Report(`state=working:title=${b64("ok\x1b[31m")}`), null);
  assert.equal(parseOsc7501Report(`state=working:title=${b64("ok\x7fdel")}`), null);
  assert.equal(parseOsc7501Report(`state=working:title=${b64("ok\u0085c1")}`), null);
  assert.equal(parseOsc7501Report(`state=working:msg=${b64("line1\nline2")}`), null);
  assert.equal(parseOsc7501Report(`state=working:title=${b64("x".repeat(193))}`), null);
  assert.equal(parseOsc7501Report(`state=working:msg=${b64("x".repeat(2049))}`), null);
  assert.equal(parseOsc7501Report(`state=working:app=${"a".repeat(4100)}`), null);

  // Hierarchical tracking + precedence + subtree clear + ANSI paint re-emission in HeadlessVtHost
  const clearedEvents: number[] = [];
  const host = new HeadlessVtHost({
    cols: 80,
    rows: 24,
    onQueryReply: () => {},
    onOscStatusCleared: () => clearedEvents.push(1),
  });

  await host.ingest(
    Buffer.from(
      "\x1b]7501;state=working:progress=20:app=claude-code\x1b\\" +
        "\x1b]7501;state=blocked:kind=permission:id=sub/tool1\x1b\\",
      "utf8",
    ),
  );
  // Child `blocked` outranks root `working` and inherits `app`
  assert.equal(host.currentOscStatus?.state, "blocked");
  assert.equal(host.currentOscStatus?.id, "sub/tool1");
  assert.equal(host.currentOscStatus?.app, "claude-code");

  const paintBlocked = await host.capturePaint();
  assert.ok(
    paintBlocked.paint.includes("\x1b]7501;state=blocked:kind=permission:id=sub/tool1\x1b\\"),
  );

  // Clearing `id=sub` removes descendant `sub/tool1` and falls back to root `working`
  await host.ingest(Buffer.from("\x1b]7501;state=clear:id=sub\x1b\\", "utf8"));
  assert.equal(host.currentOscStatus?.state, "working");
  assert.equal(host.currentOscStatus?.id, undefined);
  assert.equal(clearedEvents.length, 0);

  // Clearing with no `id` clears all records and triggers onOscStatusCleared
  await host.ingest(Buffer.from("\x1b]7501;state=clear\x1b\\", "utf8"));
  assert.equal(host.currentOscStatus, undefined);
  assert.equal(clearedEvents.length, 1);

  const paintCleared = await host.capturePaint();
  assert.equal(paintCleared.oscStatus, undefined);
  assert.ok(!paintCleared.paint.includes("\x1b]7501;"));

  host.dispose();
});

test("OSC 7577 strictly verifies MAC, replay window, monotonicity, need, argv/cwd, clear=1, and ignores ?", async () => {
  const token = generateOsc7577Token();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);

  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  const sign = (body: string) => `${body}:mac=${computeOsc7577Mac(body, token)}`;
  const nowSec = 1770000000;
  const lastTimeByPid = new Map<number, number>();

  // Valid acceptance with bare command + args + POSIX cwd
  const okBare = parseOsc7577Report(
    sign(
      `pid=500:time=${nowSec}:argv=${b64("claude")},${b64("--resume")},${b64("abc")}:cwd=${b64("/Users/dev/repo")}`,
    ),
    { token, nowSec, lastTimeByPid },
  );
  assert.deepEqual(okBare, {
    verdict: "accept",
    pid: 500,
    time: nowSec,
    argv: ["claude", "--resume", "abc"],
    cwd: "/Users/dev/repo",
  });
  lastTimeByPid.set(500, nowSec);

  // Valid Windows drive path and UNC path
  const okWin = parseOsc7577Report(
    sign(
      `pid=501:time=${nowSec}:argv=${b64("C:\\Tools\\claude.exe")}:cwd=${b64("\\\\fileserver\\share\\proj")}`,
    ),
    { token, nowSec, lastTimeByPid },
  );
  assert.equal(okWin.verdict, "accept");

  // Reserved `?`, missing/wrong MAC, mac not last, out-of-window time, backwards time -> ignore
  assert.deepEqual(parseOsc7577Report("?", { token, nowSec, lastTimeByPid }), {
    verdict: "ignore",
  });
  assert.deepEqual(
    parseOsc7577Report(`pid=500:time=${nowSec}:argv=${b64("claude")}:mac=${"a".repeat(64)}`, {
      token,
      nowSec,
      lastTimeByPid,
    }),
    { verdict: "ignore" },
  );
  assert.deepEqual(
    parseOsc7577Report(`pid=500:mac=${"a".repeat(64)}:time=${nowSec}:argv=${b64("claude")}`, {
      token,
      nowSec,
      lastTimeByPid,
    }),
    { verdict: "ignore" },
  );
  assert.deepEqual(
    parseOsc7577Report(sign(`pid=500:time=${nowSec - 61}:argv=${b64("claude")}`), {
      token,
      nowSec,
      lastTimeByPid,
    }),
    { verdict: "ignore" },
  );
  assert.deepEqual(
    parseOsc7577Report(sign(`pid=500:time=${nowSec + 61}:argv=${b64("claude")}`), {
      token,
      nowSec,
      lastTimeByPid,
    }),
    { verdict: "ignore" },
  );
  assert.deepEqual(
    parseOsc7577Report(sign(`pid=500:time=${nowSec - 1}:argv=${b64("claude")}`), {
      token,
      nowSec,
      lastTimeByPid,
    }),
    { verdict: "ignore" },
  );

  // Strict parse failures -> reject with pid
  assert.deepEqual(
    parseOsc7577Report(sign(`pid=500:time=${nowSec}:need=argv,futureext:argv=${b64("claude")}`), {
      token,
      nowSec,
      lastTimeByPid,
    }),
    { verdict: "reject", pid: 500 },
  );
  assert.deepEqual(
    parseOsc7577Report(sign(`pid=500:time=${nowSec}:argv=${b64("./claude")}`), {
      token,
      nowSec,
      lastTimeByPid,
    }),
    { verdict: "reject", pid: 500 },
  );
  assert.deepEqual(
    parseOsc7577Report(sign(`pid=500:time=${nowSec}:argv=${b64("-claude")}`), {
      token,
      nowSec,
      lastTimeByPid,
    }),
    { verdict: "reject", pid: 500 },
  );
  assert.deepEqual(
    parseOsc7577Report(
      sign(`pid=500:time=${nowSec}:argv=${b64("claude")}:cwd=${b64("relative/dir")}`),
      { token, nowSec, lastTimeByPid },
    ),
    { verdict: "reject", pid: 500 },
  );
  assert.deepEqual(
    parseOsc7577Report(
      sign(`pid=500:time=${nowSec}:argv=${b64("claude")}:cwd=${b64("/C:/Users/dev")}`),
      { token, nowSec, lastTimeByPid },
    ),
    { verdict: "reject", pid: 500 },
  );
  // Unpadded base64 ("codex" -> "Y29kZXg=" without "="), invalid UTF-8, control chars, mutual exclusion, duplicates
  assert.deepEqual(
    parseOsc7577Report(sign(`pid=500:time=${nowSec}:argv=${b64("codex").replace(/=+$/, "")}`), {
      token,
      nowSec,
      lastTimeByPid,
    }),
    { verdict: "reject", pid: 500 },
  );
  assert.deepEqual(
    parseOsc7577Report(
      sign(`pid=500:time=${nowSec}:argv=${Buffer.from([0xff, 0xfe]).toString("base64")}`),
      { token, nowSec, lastTimeByPid },
    ),
    { verdict: "reject", pid: 500 },
  );
  assert.deepEqual(
    parseOsc7577Report(
      sign(`pid=500:time=${nowSec}:argv=${b64("claude")}:cwd=${b64("C:relative")}`),
      { token, nowSec, lastTimeByPid },
    ),
    { verdict: "reject", pid: 500 },
  );
  assert.deepEqual(
    parseOsc7577Report(
      sign(`pid=500:time=${nowSec}:argv=${b64("claude")}:cwd=${b64("/work\x07dir")}`),
      { token, nowSec, lastTimeByPid },
    ),
    { verdict: "reject", pid: 500 },
  );
  assert.deepEqual(
    parseOsc7577Report(sign(`pid=500:time=${nowSec}:argv=${b64("claude\x00evil")}`), {
      token,
      nowSec,
      lastTimeByPid,
    }),
    { verdict: "reject", pid: 500 },
  );
  assert.deepEqual(
    parseOsc7577Report(sign(`pid=500:time=${nowSec}:argv=${b64("claude")}:clear=1`), {
      token,
      nowSec,
      lastTimeByPid,
    }),
    { verdict: "reject", pid: 500 },
  );
  assert.deepEqual(
    parseOsc7577Report(sign(`pid=500:time=${nowSec}:clear=0`), { token, nowSec, lastTimeByPid }),
    { verdict: "reject", pid: 500 },
  );
  assert.deepEqual(
    parseOsc7577Report(sign(`pid=500:time=${nowSec}:argv=${b64("claude")}:argv=${b64("codex")}`), {
      token,
      nowSec,
      lastTimeByPid,
    }),
    { verdict: "reject", pid: 500 },
  );

  // HeadlessVtHost ignores `OSC 7577 ; ? ST` with zero replies, accepts valid report, and clears on `clear=1` or reject
  const replies: string[] = [];
  const host = new HeadlessVtHost({
    cols: 80,
    rows: 24,
    osc7577Token: token,
    clock: () => nowSec * 1000,
    onQueryReply: (r) => replies.push(r),
  });

  await host.ingest(Buffer.from("\x1b]7577;?\x1b\\\x1b]7577;?\x07", "utf8"));
  assert.equal(replies.length, 0, "OSC 7577 ; ? MUST NOT produce any reply");

  const validReport = sign(
    `pid=777:time=${nowSec}:need=argv,cwd:argv=${b64("/usr/local/bin/claude")},${b64("--resume")}:cwd=${b64("/work")}`,
  );
  await host.ingest(Buffer.from(`\x1b]7577;${validReport}\x1b\\`, "utf8"));
  assert.deepEqual(host.currentOscResume, {
    pid: 777,
    argv: ["/usr/local/bin/claude", "--resume"],
    cwd: "/work",
    reportedAt: nowSec * 1000,
  });

  // Strict reject from same PID removes its resume record
  const badNeedReport = sign(`pid=777:time=${nowSec + 1}:need=unknown:argv=${b64("claude")}`);
  await host.ingest(Buffer.from(`\x1b]7577;${badNeedReport}\x1b\\`, "utf8"));
  assert.equal(host.currentOscResume, undefined);

  // Re-establish and clear via clear=1
  const validReport2 = sign(`pid=777:time=${nowSec + 2}:argv=${b64("claude")}`);
  await host.ingest(Buffer.from(`\x1b]7577;${validReport2}\x1b\\`, "utf8"));
  assert.equal(host.currentOscResume?.pid, 777);

  const clearReport = sign(`pid=777:time=${nowSec + 3}:clear=1`);
  await host.ingest(Buffer.from(`\x1b]7577;${clearReport}\x1b\\`, "utf8"));
  assert.equal(host.currentOscResume, undefined);

  host.dispose();
});

test("HeadlessVtHost answers OSC 10/11, DSR 996, and DECSET 2031 notifications according to light/dark theme", async () => {
  const replies: string[] = [];
  const host = new HeadlessVtHost({
    cols: 80,
    rows: 24,
    theme: { colorScheme: "light", fgRgb: "1a1c1f", bgRgb: "ffffff" },
    onQueryReply: (r) => replies.push(r),
  });

  // Initial light-mode probes (Codex / Claude / OpenCode / Gemini / Kimi / Pi)
  await host.ingest(Buffer.from("\x1b]10;?\x1b\\\x1b]11;?\x07\x1b[?996n\x1b[?2031$p", "utf8"));
  assert.deepEqual(replies, [
    "\x1b]10;rgb:1a1a/1c1c/1f1f\x1b\\",
    "\x1b]11;rgb:ffff/ffff/ffff\x1b\\",
    "\x1b[?997;2n",
    "\x1b[?2031;2$y",
  ]);
  replies.length = 0;

  // Subscribe to DECSET 2031 live color-scheme notifications
  await host.ingest(Buffer.from("\x1b[?2031h\x1b[?2031$p", "utf8"));
  assert.deepEqual(replies, ["\x1b[?2031;1$y"]);
  replies.length = 0;

  // Flip light -> dark: pushes unsolicited CSI ? 997 ; 1 n and updates subsequent OSC 10/11
  host.setTheme({ colorScheme: "dark", fgRgb: "eceff4", bgRgb: "181818" });
  assert.deepEqual(replies, ["\x1b[?997;1n"]);
  replies.length = 0;

  // Same polarity again does not emit redundant 997 notification
  host.setTheme({ colorScheme: "dark", fgRgb: "e7e5e4", bgRgb: "161618" });
  assert.deepEqual(replies, []);

  // Subsequent OSC 11 / DSR 996 reflect updated dark theme
  await host.ingest(Buffer.from("\x1b]11;?\x1b\\\x1b[?996n", "utf8"));
  assert.deepEqual(replies, ["\x1b]11;rgb:1616/1616/1818\x1b\\", "\x1b[?997;1n"]);
  replies.length = 0;

  // Flip dark -> light: pushes unsolicited CSI ? 997 ; 2 n
  host.setTheme({ colorScheme: "light" });
  assert.deepEqual(replies, ["\x1b[?997;2n"]);
  replies.length = 0;

  // Chained OSC 10;?;? returns both foreground (10) and background (11)
  await host.ingest(Buffer.from("\x1b]10;?;?\x07", "utf8"));
  assert.deepEqual(replies, [
    "\x1b]10;rgb:1818/1a1a/1f1f\x1b\\",
    "\x1b]11;rgb:ffff/ffff/ffff\x1b\\",
  ]);
  replies.length = 0;

  // RIS (ESC c) resets DECSET 2031 so subsequent setTheme does NOT emit CSI ? 997
  await host.ingest(Buffer.from("\x1bc\x1b[?2031$p", "utf8"));
  assert.deepEqual(replies, ["\x1b[?2031;2$y"]);
  replies.length = 0;
  host.setTheme({ colorScheme: "dark" });
  assert.deepEqual(replies, []);

  // TerminalQueryStripper also strips CSI ? 996 n and chained OSC 10;?;? across chunk boundaries
  const stripper = new TerminalQueryStripper();
  const out =
    stripper.push("hello\x1b[?99") +
    stripper.push("6nmid\x1b]10;?") +
    stripper.push(";?\x1b\\world") +
    stripper.flush();
  assert.equal(out, "hellomidworld");

  host.dispose();
});
