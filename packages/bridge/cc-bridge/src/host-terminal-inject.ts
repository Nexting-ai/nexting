// Inject into the official Claude TUI that already owns a Ghostty tab.
// Aim only at a stable identity: nexting-cc-<short>, /tmp/nexting-cc-<short>,
// or the unique on-screen fingerprint (including --resume <sessionId>).
// Project cwd and OSC titles miss or hit the wrong tab. `--print --resume`
// writes sdk-cli the official window does not render.
//
// Ghostty -e windows are separate processes. `tell application "Ghostty"`
// only sees one of them (often the latest grok/cursor -e). JXA
// Application("Ghostty") sees the main app's user-opened Claude tabs.
// List and type against both catalogs. Inside that tell, `tab` is
// «class Gtab», not ASCII 9 — bind the separator outside the tell.
//
// Live Apple Events go through signed Nexting `--ghostty-ctl`, never PATH
// `node`/`osascript`. AgentBridge node is hardened without Apple Events, so
// osascript from that process re-prompts "node wants to control Ghostty"
// on every send.

import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostTerminalAutomationEnabled } from "./bridge-profile.js";
import { ttyPathForPid } from "./adopt-harness.js";
import {
  GhosttyCtlMissingError,
  GhosttyCtlDisabledError,
  runGhosttyCtl,
  type GhosttyCtlKind,
} from "./ghostty-ctl.js";

export type GhosttyCtlRunner = (
  kind: GhosttyCtlKind,
  script?: string,
) => string;

export type HostTerminalApp = "Ghostty" | "Terminal" | "iTerm2";
export type OfficialTuiTarget = { surfaceId: string } | { tty: string };

export function applescriptString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function ghosttyTabName(sessionId: string): string {
  return `nexting-cc-${sessionId.slice(0, 7)}`;
}

/** Stable cwd Nexting writes when it opens the official tab. */
export function ghosttyStableCwd(sessionId: string): string {
  return `/tmp/nexting-cc-${sessionId.slice(0, 7)}`;
}

export type TuiInjectMiss =
  | "host-automation-disabled"
  | "no-live-tui"
  | "no-session-id"
  | "tab-not-found"
  | "tab-ambiguous"
  | "applescript-failed"
  | "automation-permission"
  | "automation-paused"
  | "automation-busy"
  | "dialog-busy"
  | "composer-dirty"
  | "unproven"
  | "wrong-window";

export type TuiInjectResult =
  | { status: "delivered"; proof: "cli-jsonl" | "screen" }
  | { status: "miss"; reason: TuiInjectMiss; typed: boolean };

export type GhosttyTerminal = { id: string; name: string; cwd: string };

export type OfficialTuiSurfaceKind = "idle" | "busy" | "dialog" | "dirty";

/** Nothing reached the terminal. Beside a live TUI this is a refusal, never `--print`. */
export function isUntypedMiss(
  result: TuiInjectResult,
): result is { status: "miss"; reason: TuiInjectMiss; typed: false } {
  return result.status === "miss" && result.typed === false;
}

export const LIVE_TUI_NO_FORK =
  "消息没有发出，Nexting 也不会在后台另开一个 Claude 执行。 / Not sent; Nexting will not start a second background Claude.";

/** Phone-visible copy for a live official TUI the bridge could not type into. */
export function liveTuiMissMessage(reason: TuiInjectMiss): string {
  switch (reason) {
    case "host-automation-disabled":
      return `自建模式不控制电脑上已有的终端窗口。请在原终端继续，或在网页中创建独立会话。 / The self-hosted bridge does not control existing terminal windows. Continue in the original terminal, or create a separate conversation on the Web. ${LIVE_TUI_NO_FORK}`;
    case "automation-permission":
      return `Nexting 没有控制终端的权限，无法把消息打进 Mac 上的 Claude Code 窗口。请在 Mac 上打开「系统设置 → 隐私与安全性 → 自动化 → Nexting」，允许 Ghostty 或 iTerm，然后重发。 / Nexting is not allowed to control the terminal on this Mac. Open System Settings → Privacy & Security → Automation → Nexting, allow Ghostty or iTerm, then resend. ${LIVE_TUI_NO_FORK}`;
    case "automation-paused":
      return `Ghostty 最近没有响应 Nexting 的控制请求，为了不把 Ghostty 卡死，Nexting 暂停了对它的控制，稍后会自动再试；重启 Ghostty 可立即恢复。 / Ghostty recently stopped answering Nexting's control requests, so Nexting paused controlling it to avoid freezing Ghostty and will retry later. Restart Ghostty to recover now. ${LIVE_TUI_NO_FORK}`;
    case "automation-busy":
      return `Mac 上的终端正在处理 Nexting 的另一个操作，这条消息没有打进 Claude Code 窗口，请稍后重发。 / The terminal on the Mac was busy with another Nexting operation, so this message did not reach the Claude Code window. Resend in a moment. ${LIVE_TUI_NO_FORK}`;
    case "dialog-busy":
      return `Mac 上的 Claude Code 窗口正停在一个确认框，请先在 Mac 上处理后重发。 / The Claude Code window on the Mac is waiting on a prompt. Handle it on the Mac, then resend. ${LIVE_TUI_NO_FORK}`;
    case "composer-dirty":
      return `Mac 上的 Claude Code 输入框里有没发完的文字，请先在 Mac 上发送或清空后重发。 / The Claude Code input on the Mac has unsent text. Send or clear it on the Mac, then resend. ${LIVE_TUI_NO_FORK}`;
    default:
      // Reached only for a live Claude with no Nexting-owned pty: a window
      // Nexting cannot type into. Do not imply every session needs Ghostty.
      return `这台 Mac 上的 Claude Code 正在运行这个会话，但 Nexting 没找到可以输入的终端窗口（${reason}）。如果它开在 Ghostty 或 iTerm 里，请确认窗口还在后重发；在其它终端（如 Terminal.app、编辑器内置终端）里运行的会话，请在那个终端里继续。 / Claude Code is running this session on the Mac, but Nexting could not find a terminal window it can type into (${reason}). If it is open in Ghostty or iTerm, make sure that window is still there, then resend; for a session in another terminal (such as Terminal.app or an editor's built-in terminal), continue there. ${LIVE_TUI_NO_FORK}`;
  }
}

/** How long official-TUI inject waits for a cli jsonl user turn.
 * 2s was racing Ghostty/jsonl flush and false-unproven live sends. */
export const OFFICIAL_TUI_JSONL_PROOF_MS = 8_000;

/** Scrape Thinking / Tip / API Error even when jsonl proof raced.
 * Unproven-but-typed still hit the live window; skipping the scrape
 * left the phone blind to terminal API Error. */
export function shouldWatchOfficialTuiStatus(result: TuiInjectResult): boolean {
  return (
    result.status === "delivered" ||
    (result.status === "miss" && result.typed)
  );
}

function miss(reason: TuiInjectMiss, typed: boolean): TuiInjectResult {
  return { status: "miss", reason, typed };
}

export function ghosttySubmitScript(
  text: string,
  opts?: { sessionId?: string; cwd?: string; surfaceId?: string },
): string {
  const body = applescriptString(text);
  const pick = ghosttyPickBlock({
    sessionId: opts?.sessionId,
    surfaceId: opts?.surfaceId,
  });
  return `tell application "Ghostty"
  ${pick}
  input text ${body} to target
  delay 0.2
  send key "enter" to target
end tell`;
}

/** Type into the iTerm2 session that owns `tty` — never the focused one.
 * The focused tab may be a shell, where the phone text would execute as a
 * command. No match (closed session, iTerm not running) types nothing and
 * fails with `tab-not-found`; the running check keeps a send from launching
 * iTerm. */
export function iterm2SubmitScript(text: string, tty: string): string {
  const body = applescriptString(text);
  const { token, full } = ttyMatchTokens(tty);
  return `if application "iTerm2" is not running then error "tab-not-found"
tell application "iTerm2"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        set ttyname to ""
        try
          set ttyname to tty of s as text
        end try
        if ttyname is ${token} or ttyname is ${full} then
          tell s to write text ${body}
          return "typed"
        end if
      end repeat
    end repeat
  end repeat
end tell
error "tab-not-found"`;
}

/** Visible contents of the iTerm2 session that owns `tty` (same stable
 * identity as the submit script). Read-only; never launches iTerm. */
export function iterm2ScreenScript(tty: string): string {
  const { token, full } = ttyMatchTokens(tty);
  return `if application "iTerm2" is not running then error "tab-not-found"
tell application "iTerm2"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        set ttyname to ""
        try
          set ttyname to tty of s as text
        end try
        if ttyname is ${token} or ttyname is ${full} then
          return contents of s
        end if
      end repeat
    end repeat
  end repeat
end tell
error "tab-not-found"`;
}

/** AppleScript literals for both tty spellings (`ttys004`, `/dev/ttys004`). */
function ttyMatchTokens(tty: string): { token: string; full: string } {
  const shortName = tty.replace(/^\/dev\//, "");
  return {
    token: applescriptString(shortName),
    full: applescriptString(
      shortName.startsWith("/") ? shortName : `/dev/${shortName}`,
    ),
  };
}

export function terminalHistoryScript(tty: string): string {
  const { token, full } = ttyMatchTokens(tty);
  return `tell application "Terminal"
  repeat with w in windows
    repeat with t in tabs of w
      try
        set ttyname to tty of t as text
        if ttyname is ${token} or ttyname is ${full} then
          return history of t as text
        end if
      end try
    end repeat
  end repeat
  return ""
end tell`;
}

export function isPrintRunnerCommand(command: string): boolean {
  return /(?:^|\s)--print(?:\s|$)/.test(command);
}

export function commandForPid(
  pid: number,
  readCommand: (pid: number) => string = defaultReadCommand,
): string {
  return readCommand(pid);
}

function defaultReadCommand(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
  } catch {
    return "";
  }
}

export function detectHostAppFromCommand(command: string): HostTerminalApp | null {
  const lower = command.toLowerCase();
  if (lower.includes("ghostty")) return "Ghostty";
  if (lower.includes("iterm")) return "iTerm2";
  if (/(^|\/)terminal(\.app)?\b/.test(lower) || lower.endsWith("terminal"))
    return "Terminal";
  return null;
}

export function hostAppForPid(
  pid: number,
  readAncestry: (pid: number) => string[] = defaultReadAncestry,
): HostTerminalApp | null {
  for (const cmd of readAncestry(pid)) {
    const app = detectHostAppFromCommand(cmd);
    if (app) return app;
  }
  return null;
}

function defaultReadAncestry(pid: number): string[] {
  const out: string[] = [];
  let current = pid;
  for (let i = 0; i < 12; i++) {
    let raw = "";
    try {
      raw = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(current)], {
        encoding: "utf8",
      }).trim();
    } catch {
      break;
    }
    if (!raw) break;
    const sp = raw.indexOf(" ");
    const ppid = Number(sp === -1 ? raw : raw.slice(0, sp));
    const command = (sp === -1 ? "" : raw.slice(sp + 1)).trim();
    if (command) out.push(command);
    if (!Number.isInteger(ppid) || ppid <= 1) break;
    current = ppid;
  }
  return out;
}

export function findSessionJsonl(
  sessionId: string,
  root = path.join(os.homedir(), ".claude", "projects"),
): string | null {
  const walk = (dir: string, depth: number): string | null => {
    if (depth > 4) return null;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return null;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      if (name === `${sessionId}.jsonl`) return full;
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        const hit = walk(full, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(root, 0);
}

export type OfficialTuiStatus = {
  verb?: string;
  tip?: string;
  error?: string;
  /** Seconds on the official spinner line (`8m 36s` → 516). */
  elapsedSeconds?: number;
  /** Output tokens on the official spinner line (`↓ 18.2k tokens` → 18200). */
  outputTokens?: number;
};

/** Dedup key for `tui_status`. Elapsed/tokens must participate so the phone
 *  ticks with the official window instead of a local-from-open clock. */
export function officialTuiStatusKey(status: OfficialTuiStatus): string {
  if (
    !status.verb &&
    !status.tip &&
    !status.error &&
    status.elapsedSeconds == null &&
    status.outputTokens == null
  ) {
    return "";
  }
  return [
    status.verb ?? "",
    status.tip ?? "",
    status.error ?? "",
    status.elapsedSeconds ?? "",
    status.outputTokens ?? "",
  ].join("|");
}

/** Stop scraping only on API Error. Idle screens stay watched while the
 *  paper is open so a later Mac turn is picked up. Unwatch/stopAll clear it. */
export function shouldStopOfficialTuiWatch(status: OfficialTuiStatus): boolean {
  return Boolean(status.error);
}

function parseOfficialTuiElapsed(paren: string): number | undefined {
  const hour = paren.match(/(\d+)\s*h\s+(\d+)\s*m\s+(\d+)\s*s/i);
  if (hour) {
    return (
      Number(hour[1]) * 3600 + Number(hour[2]) * 60 + Number(hour[3])
    );
  }
  const min = paren.match(/(\d+)\s*m\s+(\d+)\s*s/i);
  if (min) return Number(min[1]) * 60 + Number(min[2]);
  const sec = paren.match(/(\d+)\s*s\b/i);
  if (sec) return Number(sec[1]);
  return undefined;
}

function parseOfficialTuiTokens(paren: string): number | undefined {
  const k = paren.match(/[↓↑]?\s*([\d.]+)\s*k\s*tokens/i);
  if (k) return Math.round(Number(k[1]) * 1000);
  const raw = paren.match(/[↓↑]?\s*(\d+)\s*tokens/i);
  if (raw) return Number(raw[1]);
  return undefined;
}

export function officialTuiShowsText(screen: string, marker: string): boolean {
  const needle = marker.replace(/\s+/g, "");
  if (!needle) return false;
  return screen.replace(/\s+/g, "").includes(needle);
}

export function isOtherAgentTabName(name: string): boolean {
  return / - grok$/i.test(name) || / - cursor$/i.test(name);
}

/** Ghostty's AppleScript `tab` is «class Gtab», not ASCII 9. A glued id
 *  (`<uuid>tab<name>tab<cwd>`) is not a surface we can dump or type into. */
export function isUsableGhosttyCatalogRow(t: GhosttyTerminal): boolean {
  if (!t.id) return false;
  if (
    /^[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}tab/i.test(t.id)
  ) {
    return false;
  }
  return Boolean(t.name || t.cwd);
}

function shouldReadGhosttySurface(t: GhosttyTerminal): boolean {
  return isUsableGhosttyCatalogRow(t) && !isOtherAgentTabName(t.name);
}

export function classifyOfficialTuiSurface(
  screen: string,
): OfficialTuiSurfaceKind {
  const text = screen.replace(/\r/g, "");
  if (isOfficialTuiDialog(text)) return "dialog";
  if (isOfficialTuiDirtyComposer(text)) return "dirty";
  if (parseOfficialTuiScreen(text).verb || hasOfficialQueueHint(text)) {
    return "busy";
  }
  return "idle";
}

function isOfficialTuiDialog(text: string): boolean {
  if (/enter to select/i.test(text) && /\d+\.\s+Chat about this/i.test(text)) return true;
  if (/\bAllow\b/.test(text) && /\bDeny\b/.test(text)) return true;
  if (/Ready to code\?/i.test(text)) return true;
  if (/Do you want to (proceed|make this edit|allow)/i.test(text)) return true;
  if (/Exit plan mode/i.test(text) && /\bYes\b/i.test(text)) return true;
  if (/wants to (edit|run|write|bash)/i.test(text) && /\b(Yes|No|Allow)\b/.test(text))
    return true;
  return false;
}

function hasOfficialQueueHint(text: string): boolean {
  return /press up to edit queued messages/i.test(text);
}

function isOfficialQueueHint(text: string): boolean {
  return /^press up to edit queued messages$/i.test(text.trim());
}

/** Faint text Claude Code shows in an EMPTY composer after a reply fails: try
 * again, fix the login, model or full context first, or go back. A plain-text
 * dump drops the styling, so the hint must be all the composer holds: a draft
 * that only starts this way is still a draft. */
function isOfficialRetryHint(text: string, below: string[]): boolean {
  return /^(?:(?:send a|resend your) message to try again|once fixed, (?:send a|resend your) message|run \/rewind to go back)$/i.test(text.trim())
    && isOfficialTuiChrome(below.find((line) => line.trim()) ?? "");
}

function isOfficialTuiChrome(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (/^[─\-─]+$/.test(t)) return true;
  if (/bypass permissions/i.test(t)) return true;
  if (/shift\+tab/i.test(t)) return true;
  if (/^← for agents/i.test(t)) return true;
  if (isOfficialQueueHint(t)) return true;
  return false;
}

function isSubmittedTurnAfterPrompt(after: string): boolean {
  const body = after
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !isOfficialTuiChrome(l));
  return body.some(
    (l) =>
      /^[⏺✻✱*]/.test(l) ||
      /Thought for|Worked for|Cooked for|Brewed for|Churned for|Cogitated|Crunched|Sautéed|Marinating|Burrowing/i.test(
        l,
      ),
  );
}

/** Text left in the official composer (`❯ …`), or null when it is empty. */
export function officialTuiComposerDraft(text: string): string | null {
  const lines = text.replace(/\r/g, "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].trim().match(/^[❯>]\s*(.*)$/);
    if (!m) continue;
    if (isSubmittedTurnAfterPrompt(lines.slice(i + 1).join("\n"))) continue;
    const draft = m[1].trim();
    if (isOfficialQueueHint(draft)) continue;
    if (isOfficialRetryHint(draft, lines.slice(i + 1))) return null;
    return draft.length > 0 ? draft : null;
  }
  return null;
}

function isOfficialTuiDirtyComposer(text: string): boolean {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].trim().match(/^[❯>]\s*(.*)$/);
    if (!m) continue;
    if (isSubmittedTurnAfterPrompt(lines.slice(i + 1).join("\n"))) continue;
    const draft = m[1].trim();
    if (isOfficialQueueHint(draft)) continue;
    if (isOfficialRetryHint(draft, lines.slice(i + 1))) return false;
    return draft.length > 0;
  }
  return false;
}

export type GhosttyPickHow = "stable-name" | "stable-cwd" | "process-tty" | "surface-id";

export function pickGhosttyTerminal(
  sessionId: string,
  terminals: GhosttyTerminal[],
  opts?: { fingerprints?: string[]; screens?: Record<string, string> },
):
  | { status: "hit"; how: GhosttyPickHow; id: string }
  | { status: "miss"; reason: "tab-not-found" | "tab-ambiguous" } {
  const name = ghosttyTabName(sessionId);
  const cwd = ghosttyStableCwd(sessionId);
  const byName = terminals.find((t) => t.name === name);
  if (byName) return { status: "hit", how: "stable-name", id: byName.id };
  const byCwd = terminals.find((t) => t.cwd === cwd);
  if (byCwd) return { status: "hit", how: "stable-cwd", id: byCwd.id };
  const prints = (opts?.fingerprints ?? []).filter((s) => s.trim().length >= 4);
  const screens = opts?.screens;
  if (!prints.length || !screens) return { status: "miss", reason: "tab-not-found" };
  const needles = prints.map((fp) => fp.replace(/\s+/g, "")).filter(Boolean);
  // A fingerprint on a rendered `❯` user turn is this session's own
  // transcript. The same text anywhere else is weak: another agent tab that
  // read this session's jsonl prints its path (with the session id) and its
  // turns as tool output, which made the live tab tab-ambiguous.
  const turnHits: string[] = [];
  const anyHits: string[] = [];
  for (const t of terminals) {
    const screen = screens[t.id];
    if (!screen) continue;
    if (screenShowsUserTurn(screen, needles)) turnHits.push(t.id);
    // Normalize the dump once per tab, not once per fingerprint.
    const compact = screen.replace(/\s+/g, "");
    if (needles.some((n) => compact.includes(n))) anyHits.push(t.id);
  }
  const hits = turnHits.length ? turnHits : anyHits;
  if (hits.length === 1) return { status: "hit", how: "surface-id", id: hits[0] };
  if (hits.length > 1) return { status: "miss", reason: "tab-ambiguous" };
  return { status: "miss", reason: "tab-not-found" };
}

/** Compact chars of a turn that must follow `❯`; long turns scroll off. */
const USER_TURN_PREFIX_CHARS = 48;

function screenShowsUserTurn(screen: string, needles: string[]): boolean {
  const prefixes = needles.map((n) => n.slice(0, USER_TURN_PREFIX_CHARS));
  const lines = screen.split("\n");
  for (let i = 0; i < lines.length; i++) {
    // Column 0 only: indented `>` lines are tool output or quoted text.
    const m = lines[i].match(/^[❯>]\s*(.*)$/);
    if (!m) continue;
    // Wrapped turns continue on the next lines; whitespace never counts.
    const after = [m[1], ...lines.slice(i + 1, i + 8)]
      .join("")
      .replace(/\s+/g, "");
    if (after && prefixes.some((p) => after.startsWith(p))) return true;
  }
  return false;
}

/** OSC 7 working directory only the probed surface will report. Claude never
 * writes OSC 7 (titles it does rewrite, constantly while busy), so the probe
 * cannot be overwritten mid-flight and nothing on screen changes. */
export function ghosttyProbeCwd(nonce: string): string {
  return `/tmp/nexting-probe-${nonce}`;
}

export function osc7(pathname: string, host = os.hostname()): string {
  const encoded = pathname.split("/").map(encodeURIComponent).join("/");
  return `\u001b]7;file://${host}${encoded}\u0007`;
}

function writeToTty(tty: string, data: string): void {
  // Output on the slave is interpreted by the terminal, not read by Claude.
  // O_NOCTTY: the bridge must never adopt the user's tty.
  const fd = openSync(tty, fsConstants.O_WRONLY | fsConstants.O_NOCTTY);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

/** Which Ghostty surface owns this tty — by identity, not by screen text.
 * The live Claude pid (Claude's own ~/.claude/sessions/<pid>.json) gives the
 * tty; a one-off OSC 7 cwd written to that tty shows up on exactly one
 * surface. The surface's previous cwd is restored right after. */
export function probeGhosttySurfaceForTty(opts: {
  tty: string;
  terminals: GhosttyTerminal[];
  list: () => GhosttyTerminal[];
  /** Restore target when the surface never answered (its cwd is unknown). */
  fallbackCwd?: string;
  writeTty?: (tty: string, data: string) => void;
  sleep?: (ms: number) => void;
  nonce?: string;
  host?: string;
}): string | null {
  const write = opts.writeTty ?? writeToTty;
  const sleep =
    opts.sleep ??
    ((ms: number) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    });
  const probe = ghosttyProbeCwd(
    opts.nonce ?? `${process.pid}-${Date.now().toString(36)}`,
  );
  try {
    write(opts.tty, osc7(probe, opts.host));
  } catch {
    return null;
  }
  let id: string | null = null;
  for (let attempt = 0; attempt < 3 && !id; attempt++) {
    sleep(40 + attempt * 60);
    try {
      id = opts.list().find((t) => t.cwd === probe)?.id ?? null;
    } catch {
      /* listing failed; the restore below still runs */
    }
  }
  const restore =
    (id ? opts.terminals.find((t) => t.id === id)?.cwd : "") || opts.fallbackCwd;
  if (restore && !restore.startsWith("/tmp/nexting-probe-")) {
    try {
      write(opts.tty, osc7(restore, opts.host));
    } catch {
      /* the next shell prompt reports cwd again */
    }
  }
  return id;
}

/** Async twin of probeGhosttySurfaceForTty for background observers: the
 * listing is an async helper call and the waits never block the event loop. */
export async function probeGhosttySurfaceForTtyAsync(opts: {
  tty: string;
  list: () => Promise<GhosttyTerminal[]>;
  /** Restore target when the surface never answered (its cwd is unknown). */
  fallbackCwd?: string;
  writeTty?: (tty: string, data: string) => void;
  sleep?: (ms: number) => Promise<void>;
  nonce?: string;
  host?: string;
}): Promise<string | null> {
  const write = opts.writeTty ?? writeToTty;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const before = await opts.list().catch(() => [] as GhosttyTerminal[]);
  const probe = ghosttyProbeCwd(
    opts.nonce ?? `${process.pid}-${Date.now().toString(36)}`,
  );
  try {
    write(opts.tty, osc7(probe, opts.host));
  } catch {
    return null;
  }
  let id: string | null = null;
  for (let attempt = 0; attempt < 3 && !id; attempt++) {
    await sleep(40 + attempt * 60);
    try {
      id = (await opts.list()).find((t) => t.cwd === probe)?.id ?? null;
    } catch {
      /* listing failed; the restore below still runs */
    }
  }
  const restore =
    (id ? before.find((t) => t.id === id)?.cwd : "") || opts.fallbackCwd;
  if (restore && !restore.startsWith("/tmp/nexting-probe-")) {
    try {
      write(opts.tty, osc7(restore, opts.host));
    } catch {
      /* the next shell prompt reports cwd again */
    }
  }
  return id;
}

/** Bulk id + cwd read: one Apple Event per property (~0.2s, not ~1s/22 tabs). */
export const GHOSTTY_CWD_JXA = `
const app = Application("Ghostty");
const ids = app.terminals.id();
let cwds = [];
try { cwds = app.terminals.workingDirectory(); } catch (e) {}
ids.map((id, i) => String(id) + "\\t\\t" + String(cwds[i] || "")).join("\\n");
`;

/** Live default: pid → tty → probed surface. The fast main-app read answers
 * almost always; the full two-catalog list covers a Ghostty -e instance. */
function liveProbeSurface(
  pid: number,
  terminals: GhosttyTerminal[],
  listAll: () => GhosttyTerminal[],
  runJs: (script: string) => string,
  fallbackCwd?: string,
): string | null {
  const tty = ttyPathForPid(pid);
  if (!tty) return null;
  let attempt = 0;
  return probeGhosttySurfaceForTty({
    tty,
    terminals,
    fallbackCwd,
    list: () =>
      attempt++ < 2
        ? safeTerminalList(() => runJs(GHOSTTY_CWD_JXA))
        : listAll(),
  });
}

export function sessionFingerprintsFromJsonl(raw: string): string[] {
  const texts: { text: string; cli: boolean }[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as {
        type?: string;
        entrypoint?: string;
        message?: { content?: unknown };
      };
      if (rec.type !== "user") continue;
      const content = rec.message?.content;
      let text = "";
      if (typeof content === "string") text = content;
      else if (Array.isArray(content)) {
        text = content
          .map((part) => {
            if (!part || typeof part !== "object") return "";
            const row = part as { type?: string; text?: string };
            return row.type === "text" && typeof row.text === "string"
              ? row.text
              : "";
          })
          .join("");
      }
      const compact = text.replace(/\s+/g, " ").trim();
      if (compact.length < 4) continue;
      const row = { text: compact, cli: rec.entrypoint === "cli" };
      texts.push(row);
    } catch {
      /* skip */
    }
  }
  const cli = texts.filter((t) => t.cli).map((t) => t.text);
  const any = texts.map((t) => t.text);
  // The jsonl tail fills with invisible skill/context injections while the
  // TUI viewport keeps the last VISIBLE user turn. Three entries routinely
  // misses every on-screen turn, so a live user-opened tab becomes
  // unfindable. Twelve still scopes matching to this session's recent turns.
  // Newest first: the most recent turn is the one most likely on screen.
  return (cli.length ? cli : any).slice(-12).reverse();
}

export function parseOfficialTuiScreen(text: string): OfficialTuiStatus {
  const out: OfficialTuiStatus = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const tip = line.match(/^Tip:\s+(.+)/i);
    if (tip) out.tip = tip[1].trim();
    // Claude prints its own failure as a line that STARTS with "API Error"
    // (optionally under the ⎿ result gutter). Anywhere-in-line matching
    // flagged tool output such as a grepped `print("API error: …")` source
    // line and stopped the watch on a healthy turn.
    const err = line.match(/^(?:⎿\s*)?(API Error\b.*)/);
    if (err) out.error = err[1];
    const verb = line.match(/^[✻✱*]+\s+([A-Za-z][A-Za-z']*)\b/);
    if (verb) {
      out.verb = verb[1];
      const paren = line.match(/\(([^)]+)\)/);
      if (paren) {
        const elapsed = parseOfficialTuiElapsed(paren[1]);
        const tokens = parseOfficialTuiTokens(paren[1]);
        if (elapsed != null) out.elapsedSeconds = elapsed;
        if (tokens != null) out.outputTokens = tokens;
      }
    }
  }
  return out;
}

function osascript(script: string): string {
  return runGhosttyCtl("osascript", script);
}

function osascriptJs(script: string): string {
  return runGhosttyCtl("jxa", script);
}

export const GHOSTTY_LIST_APPLESCRIPT = `
set fieldSep to ASCII character 9
tell application "Ghostty"
  set out to ""
  repeat with t in terminals
    set tid to id of t
    set tname to name of t
    set twd to ""
    try
      set twd to working directory of t
    end try
    set out to out & (tid as text) & fieldSep & (tname as text) & fieldSep & twd & linefeed
  end repeat
  return out
end tell`;

export const GHOSTTY_LIST_JXA = `
const app = Application("Ghostty");
const terms = app.terminals();
let out = "";
for (const t of terms) {
  let cwd = "";
  try { cwd = String(t.workingDirectory() || ""); } catch (e) {}
  out += String(t.id()) + "\\t" + String(t.name()) + "\\t" + cwd + "\\n";
}
out;
`;

/** Background reads: one Apple Event per property instead of three per tab,
 * so a status poll has fewer chances to meet a momentarily busy Ghostty. */
export const GHOSTTY_LIST_BULK_JXA = `
const app = Application("Ghostty");
const ids = app.terminals.id();
let names = [];
try { names = app.terminals.name(); } catch (e) {}
let cwds = [];
try { cwds = app.terminals.workingDirectory(); } catch (e) {}
ids.map((id, i) => String(id) + "\\t" + String(names[i] || "") + "\\t" + String(cwds[i] || "")).join("\\n");
`;

function parseGhosttyTerminalLine(line: string): GhosttyTerminal {
  if (line.includes("\t")) {
    const [id, name, ...cwdParts] = line.split("\t");
    return { id: id ?? "", name: name ?? "", cwd: cwdParts.join("\t") };
  }
  // Older Nexting builds concatenated «class Gtab» as the letters "tab".
  const glued = line.match(
    /^([0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12})tab(.*)$/i,
  );
  if (!glued) return { id: line, name: "", cwd: "" };
  const rest = glued[2] ?? "";
  const sep = rest.lastIndexOf("tab");
  if (sep < 0) return { id: glued[1] ?? "", name: rest, cwd: "" };
  return {
    id: glued[1] ?? "",
    name: rest.slice(0, sep),
    cwd: rest.slice(sep + 3),
  };
}

export function parseGhosttyTerminalTable(raw: string): GhosttyTerminal[] {
  return raw
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map(parseGhosttyTerminalLine)
    .filter((t) => t.id);
}

export function mergeGhosttyTerminalLists(
  ...lists: GhosttyTerminal[][]
): GhosttyTerminal[] {
  const byId = new Map<string, GhosttyTerminal>();
  for (const list of lists) {
    for (const t of list) byId.set(t.id, t);
  }
  return [...byId.values()];
}

/** Signed helper token when macOS denies Nexting → terminal Apple Events. */
export const AUTOMATION_PERMISSION_TOKEN = "terminal_automation_permission_unavailable";
/** Signed helper token when the per-Ghostty-launch admission budget refuses to send. */
export const AUTOMATION_PAUSED_TOKEN = "terminal_automation_unavailable";
/** Signed helper token when another admitted operation held Ghostty past the send's short wait. */
export const AUTOMATION_BUSY_TOKEN = "terminal_automation_busy";

function safeTerminalList(run: () => string): GhosttyTerminal[] {
  try {
    return parseGhosttyTerminalTable(run());
  } catch (err) {
    if (err instanceof GhosttyCtlMissingError) throw err;
    // A denied permission is not an empty Ghostty: surface it, never "tab-not-found".
    if (errorMentions(err, AUTOMATION_PERMISSION_TOKEN)) throw err;
    // A paused admission is not an empty Ghostty either.
    if (errorMentions(err, AUTOMATION_PAUSED_TOKEN)) throw err;
    if (errorMentions(err, AUTOMATION_BUSY_TOKEN)) throw err;
    return [];
  }
}

export function ghosttySubmitJxa(
  text: string,
  surfaceId: string,
  opts?: { clearComposer?: boolean },
): string {
  const clear = opts?.clearComposer
    ? `app.sendKey("u", { to: target, modifiers: "control" });
delay(0.12);
`
    : "";
  return `const app = Application("Ghostty");
const id = ${JSON.stringify(surfaceId)};
const body = ${JSON.stringify(text)};
const terms = app.terminals();
let target = null;
for (const t of terms) {
  if (String(t.id()) === id) { target = t; break; }
}
if (!target) throw new Error("tab-not-found");
${clear}app.inputText(body, { to: target });
delay(0.2);
app.sendKey("enter", { to: target });
`;
}

export function ghosttyDumpJxa(surfaceId: string): string {
  return `const app = Application("Ghostty");
const se = Application.currentApplication();
se.includeStandardAdditions = true;
const id = ${JSON.stringify(surfaceId)};
const terms = app.terminals();
let target = null;
for (const t of terms) {
  if (String(t.id()) === id) { target = t; break; }
}
if (!target) throw new Error("tab-not-found");
let oldClip = "";
try { oldClip = String(se.theClipboard()); } catch (e) {}
app.performAction("write_screen_file:copy", { on: target });
delay(0.15);
const dumped = String(se.theClipboard());
try { se.setTheClipboardTo(oldClip); } catch (e) {}
dumped;
`;
}

function resolveScreenDump(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed && existsSync(trimmed)) return readFileSync(trimmed, "utf8");
  return raw;
}

export function officialComposerDraft(screen: string): string {
  const lines = screen.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].trim().match(/^[❯>]\s*(.*)$/);
    if (!m) continue;
    if (isSubmittedTurnAfterPrompt(lines.slice(i + 1).join("\n"))) continue;
    return m[1].trim();
  }
  return "";
}

function ghosttyPickBlock(opts: {
  sessionId?: string;
  surfaceId?: string;
}): string {
  if (opts.surfaceId) {
    const id = applescriptString(opts.surfaceId);
    return `set target to missing value
  repeat with t in terminals
    try
      if (id of t) is ${id} then
        set target to t
        exit repeat
      end if
    end try
  end repeat
  if target is missing value then error "tab-not-found"`;
  }
  if (!opts.sessionId) return `error "no-session-id"`;
  const tab = applescriptString(ghosttyTabName(opts.sessionId));
  const stableCwd = applescriptString(ghosttyStableCwd(opts.sessionId));
  return `set target to missing value
  repeat with t in terminals
    try
      if (name of t) is ${tab} then
        set target to t
        exit repeat
      end if
    end try
  end repeat
  if target is missing value then
    repeat with t in terminals
      try
        if (working directory of t) is ${stableCwd} then
          set target to t
          exit repeat
        end if
      end try
    end repeat
  end if
  if target is missing value then error "tab-not-found"`;
}

export function listGhosttyTerminals(
  run: (script: string) => string = osascript,
  runJs: (script: string) => string = osascriptJs,
): GhosttyTerminal[] {
  return mergeGhosttyTerminalLists(
    safeTerminalList(() => run(GHOSTTY_LIST_APPLESCRIPT)),
    safeTerminalList(() => runJs(GHOSTTY_LIST_JXA)),
  );
}

export function dumpOfficialTuiScreen(
  sessionId: string,
  run: (script: string) => string = osascript,
  surfaceId?: string,
  runJs: (script: string) => string = osascriptJs,
): string {
  if (surfaceId) {
    try {
      return resolveScreenDump(runJs(ghosttyDumpJxa(surfaceId)));
    } catch {
      /* this surface lives on the other Ghostty instance */
    }
  }
  const pick = ghosttyPickBlock({ sessionId, surfaceId });
  const script = `
set oldClip to ""
try
  set oldClip to the clipboard as text
end try
tell application "Ghostty"
  ${pick}
  perform action "write_screen_file:copy" on target
end tell
delay 0.15
set dumped to the clipboard as text
try
  set the clipboard to oldClip
end try
return dumped
`;
  return resolveScreenDump(run(script));
}

/** Resolve once; subsequent watch ticks must retain this exact surface/tty. */
export function readHostTerminalScreen(input: {
  sessionId: string;
  pid?: number;
  target?: OfficialTuiTarget;
  /** Background status polling: Ghostty reads spend the observation budget
   * (`observe-jxa`, never waits for a lock), so a slow poll can pause the
   * status line but never a person's send, answer or interrupt. */
  observe?: boolean;
}, ctl: GhosttyCtlRunner = runGhosttyCtl): { screen: string; target: OfficialTuiTarget } {
  if (!hostTerminalAutomationEnabled()) throw new GhosttyCtlDisabledError();
  const runAs = (script: string) => ctl("osascript", script);
  const runJs = (script: string) => ctl(input.observe ? "observe-jxa" : "jxa", script);
  // Observation is JXA-only; it must never fall back to an interactive script.
  const runFallback = input.observe
    ? () => { throw new Error("observation_jxa_only"); }
    : runAs;
  const listAll = () => input.observe
    ? safeTerminalList(() => runJs(GHOSTTY_LIST_BULK_JXA))
    : listGhosttyTerminals(runAs, runJs);
  let target = input.target;
  if (!target) {
    if (input.pid && hostAppForPid(input.pid) === "Terminal") {
      const tty = ttyPathForPid(input.pid);
      if (!tty) throw new Error("tab-not-found");
      target = { tty };
    } else {
      const terminals = listAll();
      let picked = pickGhosttyTerminal(input.sessionId, terminals);
      if (picked.status === "miss" && input.pid) {
        const id = liveProbeSurface(input.pid, terminals, listAll, runJs);
        if (id) picked = { status: "hit", how: "process-tty", id };
      }
      if (picked.status === "miss") {
        const fingerprints = defaultFingerprints(input.sessionId);
        const screens: Record<string, string> = {};
        for (const terminal of terminals) {
          if (!shouldReadGhosttySurface(terminal)) continue;
          try { screens[terminal.id] = dumpOfficialTuiScreen(input.sessionId, runFallback, terminal.id, runJs); }
          catch { /* an inaccessible surface is not a candidate */ }
        }
        picked = pickGhosttyTerminal(input.sessionId, terminals, { fingerprints, screens });
      }
      if (picked.status === "miss") throw new Error(picked.reason);
      target = { surfaceId: picked.id };
    }
  }
  const screen = "tty" in target
    ? runAs(terminalHistoryScript(target.tty))
    : dumpOfficialTuiScreen(input.sessionId, runFallback, target.surfaceId, runJs);
  return { screen, target };
}

export function jsonlHasTypedUser(filePath: string, marker: string): boolean {
  if (!existsSync(filePath)) return false;
  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    if (!line.includes(marker)) continue;
    try {
      const rec = JSON.parse(line) as {
        type?: string;
        entrypoint?: string;
      };
      if (rec.type === "user" && rec.entrypoint === "cli") return true;
    } catch {
      /* skip */
    }
  }
  return false;
}

export function waitForTypedUserTurn(
  sessionId: string,
  marker: string,
  timeoutMs = 8_000,
  findJsonl: (id: string) => string | null = findSessionJsonl,
  now: () => number = Date.now,
  sleep: (ms: number) => void = (ms) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
): boolean {
  const deadline = now() + timeoutMs;
  while (now() <= deadline) {
    const filePath = findJsonl(sessionId);
    if (filePath && jsonlHasTypedUser(filePath, marker)) return true;
    if (now() >= deadline) break;
    sleep(200);
  }
  return false;
}

export function proveOfficialTuiDelivery(
  sessionId: string,
  text: string,
  surfaceId?: string,
  readScreen: () => string = () =>
    dumpOfficialTuiScreen(sessionId, osascript, surfaceId),
): TuiInjectResult {
  if (waitForTypedUserTurn(sessionId, text, OFFICIAL_TUI_JSONL_PROOF_MS)) {
    return { status: "delivered", proof: "cli-jsonl" };
  }
  try {
    if (officialTuiShowsText(readScreen(), text)) {
      return { status: "delivered", proof: "screen" };
    }
  } catch {
    /* window not readable; jsonl remains the other proof */
  }
  return miss("unproven", true);
}

/** After a submit script failed we do not know whether keys landed. Only the
 * cli jsonl turn proves it; an on-screen composer line could be unsubmitted. */
function proveAfterSubmitFailure(sessionId: string, text: string): TuiInjectResult {
  return waitForTypedUserTurn(sessionId, text, OFFICIAL_TUI_JSONL_PROOF_MS)
    ? { status: "delivered", proof: "cli-jsonl" }
    : miss("applescript-failed", false);
}

function defaultFingerprints(sessionId: string): string[] {
  const extra = sessionId.trim().length >= 4 ? [sessionId.trim()] : [];
  const filePath = findSessionJsonl(sessionId);
  if (!filePath) return extra;
  try {
    return [...sessionFingerprintsFromJsonl(readFileSync(filePath, "utf8")), ...extra];
  } catch {
    return extra;
  }
}

// NOTE: a pick miss must NOT fall back to writing the session's slave tty.
// Bytes written to a slave tty device are program OUTPUT on the terminal's
// display — the foreground TUI never receives them as input (verified on
// macOS pty semantics). The old harness-tty fallback only scribbled a fake
// composer line onto the user's screen and then reported typed:true, which
// blocked the --print degrade and the send_receipt: the phone waited the
// full receipt timeout and parked the bubble on 等待确认.


export function injectIntoHostTerminal(opts: {
  text: string;
  cwd?: string;
  pid?: number;
  sessionId?: string;
  hostApp?: HostTerminalApp;
  run?: (script: string) => void;
  runJs?: (script: string) => string;
  runCtl?: GhosttyCtlRunner;
  prove?: (sessionId: string, text: string) => TuiInjectResult;
  listTerminals?: () => GhosttyTerminal[];
  dumpScreen?: (id: string) => string;
  fingerprints?: string[];
  /** Ghostty surface owning this pid's tty (default: live OSC 7 probe). */
  probeSurface?: (pid: number, terminals: GhosttyTerminal[]) => string | null;
  onTarget?: (target: OfficialTuiTarget) => void;
  /** iTerm2 only: the live Claude pid's tty (default `ps -o tty=`). */
  resolveTty?: (pid: number) => string | null;
}): TuiInjectResult {
  const text = opts.text.replace(/\r+$/g, "");
  if (!text) return miss("unproven", false);
  try {
    return injectViaHostApp({ ...opts, text });
  } catch {
    // Every post-typing step is guarded inside injectViaHostApp, so a throw
    // here happened before any key reached a window: refuse, never type:true.
    return miss("applescript-failed", false);
  }
}

function submitGhosttyText(opts: {
  text: string;
  sessionId: string;
  cwd?: string;
  surfaceId?: string;
  clearComposer: boolean;
  run: (script: string) => void;
  runJs: (script: string) => string;
  allowJs: boolean;
}): void {
  if (opts.surfaceId && opts.allowJs) {
    try {
      opts.runJs(
        ghosttySubmitJxa(opts.text, opts.surfaceId, {
          clearComposer: opts.clearComposer,
        }),
      );
      return;
    } catch (err) {
      if (!errorMentions(err, "tab-not-found")) throw err;
    }
  }
  opts.run(
    ghosttySubmitScript(opts.text, {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      surfaceId: opts.surfaceId,
    }),
  );
}

function injectViaHostApp(opts: {
  text: string;
  cwd?: string;
  pid?: number;
  sessionId?: string;
  hostApp?: HostTerminalApp;
  run?: (script: string) => void;
  runJs?: (script: string) => string;
  runCtl?: GhosttyCtlRunner;
  prove?: (sessionId: string, text: string) => TuiInjectResult;
  listTerminals?: () => GhosttyTerminal[];
  dumpScreen?: (id: string) => string;
  fingerprints?: string[];
  /** Ghostty surface owning this pid's tty (default: live OSC 7 probe). */
  probeSurface?: (pid: number, terminals: GhosttyTerminal[]) => string | null;
  onTarget?: (target: OfficialTuiTarget) => void;
  /** iTerm2 only: the live Claude pid's tty (default `ps -o tty=`). */
  resolveTty?: (pid: number) => string | null;
}): TuiInjectResult {
  if (!hostTerminalAutomationEnabled()) return miss("host-automation-disabled", false);
  const text = opts.text;
  const detected =
    opts.hostApp ?? (opts.pid ? hostAppForPid(opts.pid) : null);
  const app = detected ?? "Ghostty";
  const runCtl = opts.runCtl ?? runGhosttyCtl;
  const runAs = (script: string) => runCtl("osascript", script);
  const runJsCtl = (script: string) => runCtl("jxa", script);
  const run =
    opts.run ??
    ((script: string) => {
      runAs(script);
    });
  const customJs = Boolean(opts.runJs);
  const runJs = opts.runJs ?? runJsCtl;
  const liveOsascript = !opts.run;
  if (app === "iTerm2") {
    const sessionId = opts.sessionId;
    if (!sessionId) return miss("no-session-id", false);
    const tty = opts.pid ? (opts.resolveTty ?? ttyPathForPid)(opts.pid) : null;
    if (!tty) return miss("tab-not-found", false);
    const readScreen =
      opts.dumpScreen ??
      (liveOsascript ? (id: string) => runAs(iterm2ScreenScript(id)) : undefined);
    if (readScreen) {
      let screen = "";
      try {
        screen = readScreen(tty);
      } catch (error) {
        return preTypingMiss(error);
      }
      const kind = classifyOfficialTuiSurface(screen);
      if (kind === "dialog") return miss("dialog-busy", false);
      // iTerm `write text` cannot clear a half-typed composer first.
      if (kind === "dirty") return miss("composer-dirty", false);
    }
    try {
      run(iterm2SubmitScript(text, tty));
    } catch (error) {
      if (errorMentions(error, "tab-not-found")) return miss("tab-not-found", false);
      if (errorMentions(error, AUTOMATION_PERMISSION_TOKEN)) return miss("automation-permission", false);
      if (error instanceof GhosttyCtlMissingError) return miss("applescript-failed", false);
      return safeProof(() => (opts.prove ?? proveAfterSubmitFailure)(sessionId, text));
    }
    return withTyped(
      safeProof(() =>
        (opts.prove ??
          ((id, marker) =>
            proveOfficialTuiDelivery(id, marker, undefined, () =>
              readScreen ? readScreen(tty) : "",
            )))(sessionId, text),
      ),
    );
  }
  if (app !== "Ghostty") return miss("tab-not-found", false);
  if (!opts.sessionId) return miss("no-session-id", false);

  let terminals: GhosttyTerminal[] | null = null;
  try {
    terminals = opts.listTerminals
      ? opts.listTerminals()
      : liveOsascript
        ? listGhosttyTerminals(runAs, runJsCtl)
        : null;
  } catch (err) {
    if (errorMentions(err, AUTOMATION_PERMISSION_TOKEN)) return miss("automation-permission", false);
    if (errorMentions(err, AUTOMATION_PAUSED_TOKEN)) return miss("automation-paused", false);
    if (errorMentions(err, AUTOMATION_BUSY_TOKEN)) return miss("automation-busy", false);
    return miss("applescript-failed", false);
  }
  let surfaceId: string | undefined;
  let clearComposer = false;
  if (terminals) {
    let picked = pickGhosttyTerminal(opts.sessionId, terminals);
    // Identity before content: the live Claude pid's own tty names its surface.
    // Screen fingerprints are only a fallback when there is no process to ask.
    const probe =
      opts.probeSurface ??
      (liveOsascript
        ? (pid: number, rows: GhosttyTerminal[]) =>
            liveProbeSurface(pid, rows, () => listGhosttyTerminals(runAs, runJsCtl), runJsCtl, opts.cwd)
        : undefined);
    if (picked.status === "miss" && opts.pid && probe) {
      const id = probe(opts.pid, terminals);
      if (id) picked = { status: "hit", how: "process-tty", id };
    }
    if (picked.status === "miss") {
      const fingerprints = opts.fingerprints ?? defaultFingerprints(opts.sessionId);
      const dump =
        opts.dumpScreen ??
        (liveOsascript
          ? (id: string) =>
              dumpOfficialTuiScreen(opts.sessionId!, runAs, id, runJsCtl)
          : undefined);
      if (fingerprints.length && dump) {
        const screens: Record<string, string> = {};
        for (const t of terminals) {
          if (!shouldReadGhosttySurface(t)) continue;
          try {
            screens[t.id] = dump(t.id);
          } catch {
            /* skip a surface we cannot read */
          }
        }
        picked = pickGhosttyTerminal(opts.sessionId, terminals, {
          fingerprints,
          screens,
        });
      }
    }
    if (picked.status === "miss") return miss(picked.reason, false);
    surfaceId = picked.id;
    opts.onTarget?.({ surfaceId });
    const dump =
      opts.dumpScreen ??
      (liveOsascript
        ? (id: string) =>
            dumpOfficialTuiScreen(opts.sessionId!, runAs, id, runJsCtl)
        : undefined);
    if (dump) {
      let screen = "";
      try {
        screen = dump(surfaceId);
      } catch (err) {
        return preTypingMiss(err);
      }
      const kind = classifyOfficialTuiSurface(screen);
      if (kind === "dialog") return miss("dialog-busy", false);
      if (kind === "dirty") {
        const draft = officialComposerDraft(screen);
        if (!draft || !text.startsWith(draft)) {
          return miss("composer-dirty", false);
        }
        clearComposer = true;
      }
    }
  }

  try {
    submitGhosttyText({
      text,
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      surfaceId,
      clearComposer,
      run,
      runJs,
      allowJs: liveOsascript || customJs,
    });
  } catch (err) {
    if (errorMentions(err, "tab-not-found") || errorMentions(err, "no-session-id")) {
      return miss("tab-not-found", false);
    }
    if (errorMentions(err, AUTOMATION_PERMISSION_TOKEN)) return miss("automation-permission", false);
    if (err instanceof GhosttyCtlMissingError) return miss("applescript-failed", false);
    const sessionId = opts.sessionId;
    return safeProof(() => (opts.prove ?? proveAfterSubmitFailure)(sessionId, text));
  }
  const sessionId = opts.sessionId;
  return withTyped(
    safeProof(() =>
      (opts.prove ?? ((id, marker) => proveOfficialTuiDelivery(id, marker, surfaceId)))(
        sessionId,
        text,
      ),
    ),
  );
}

/** Read/list failure before any key was sent: always an untyped refusal. */
function preTypingMiss(error: unknown): TuiInjectResult {
  if (errorMentions(error, "tab-not-found")) return miss("tab-not-found", false);
  if (errorMentions(error, AUTOMATION_PERMISSION_TOKEN)) return miss("automation-permission", false);
  if (errorMentions(error, AUTOMATION_PAUSED_TOKEN)) return miss("automation-paused", false);
  if (errorMentions(error, AUTOMATION_BUSY_TOKEN)) return miss("automation-busy", false);
  return miss("applescript-failed", false);
}

/** A proof step that throws after a submit attempt must not look untyped. */
function safeProof(prove: () => TuiInjectResult): TuiInjectResult {
  try {
    return prove();
  } catch {
    return miss("unproven", true);
  }
}

function errorMentions(error: unknown, token: string): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes(token);
}

function withTyped(result: TuiInjectResult): TuiInjectResult {
  if (result.status === "delivered") return result;
  return { ...result, typed: true };
}
