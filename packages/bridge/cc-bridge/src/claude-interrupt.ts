// Phone Stop for Claude Code. One receipt vocabulary for every route:
//   managed runner      → cancel the child turn
//   Nexting PTY (hub)   → write Esc into the pty the shell owns
//   official TUI window → Esc into that Ghostty surface via signed --ghostty-ctl
// Only observed evidence (jsonl `[Request interrupted by user…]`, the
// official "Interrupted" line, or the running marker disappearing) may claim
// `interrupted`. A key that was sent without that evidence is `unproven`.
// A bounded proof window ending without evidence is never success.

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { CLAUDE_RUNNING_MARKERS } from "./engine/claude-adapter.js";
import {
  AUTOMATION_BUSY_TOKEN,
  AUTOMATION_PAUSED_TOKEN,
  AUTOMATION_PERMISSION_TOKEN,
  type TuiInjectMiss,
} from "./host-terminal-inject.js";
import { INTERRUPT_MARKER } from "./transcript.js";
import { stripAnsi } from "./turn-probe.js";

export type ClaudeInterruptState =
  | "interrupted"
  | "not_running"
  | "unproven"
  | "failed";

export type ClaudeInterruptRoute = "managed" | "pty" | "official_tui" | "desktop";

export type ClaudeInterruptOutcome = {
  state: ClaudeInterruptState;
  route?: ClaudeInterruptRoute;
  error?: string;
};

/** Bridge → cloud `interrupt_receipt` payload (without requestId). */
export function claudeInterruptReceipt(
  outcome: ClaudeInterruptOutcome,
): Record<string, unknown> {
  return {
    ok: outcome.state === "interrupted" || outcome.state === "not_running",
    cancelled: outcome.state === "interrupted",
    state: outcome.state,
    ...(outcome.route ? { route: outcome.route } : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
  };
}

/** Upper bound for collecting stop evidence after Esc. Kept well under the
 * cloud's receipt wait so the phone always gets this bridge's verdict. */
export const CLAUDE_INTERRUPT_PROOF_MS = 4_000;

/** "⎿ Interrupted · What should Claude do instead?" (2.x) or the older
 * "Interrupted by user". Not the bare word, which assistant text can contain. */
const INTERRUPTED_LINE = /Interrupted(?:\s*·|\s+by user)/g;

/** Only the bottom of a dump is live TUI chrome; scrollback can keep an old
 * spinner line from an earlier turn. 40 lines covers the spinner plus a long
 * task list, the composer box and footer below it. */
function liveTail(screen: string, lines = 40): string {
  return stripAnsi(screen)
    .replace(/\r/g, "")
    .split("\n")
    .filter((line) => line.trim())
    .slice(-lines)
    .join("\n");
}

/** The official spinner line ("… (esc to interrupt)") is on screen. */
export function officialTuiShowsRunning(screen: string): boolean {
  const tail = liveTail(screen).toLowerCase();
  return CLAUDE_RUNNING_MARKERS.some((marker) => tail.includes(marker));
}

/** Claude's own acknowledgement after Esc ("⎿ Interrupted · What should
 * Claude do instead?"). */
export function claudeOutputShowsInterrupted(text: string): boolean {
  return countInterruptedLines(stripAnsi(text)) > 0;
}

function countInterruptedLines(text: string): number {
  return text.match(INTERRUPTED_LINE)?.length ?? 0;
}

/** Watches bytes appended to the session jsonl after creation for an
 * interrupted-turn entry. Each check reads only new bytes (with a small carry
 * so a marker split across reads still matches). */
export function watchJsonlForInterrupt(filePath: string | null): () => boolean {
  if (!filePath) return () => false;
  let offset: number;
  try {
    offset = statSync(filePath).size;
  } catch {
    return () => false;
  }
  let carry = "";
  return () => {
    let fd: number | undefined;
    try {
      const size = statSync(filePath).size;
      if (size <= offset) return false;
      const length = Math.min(size - offset, 1024 * 1024);
      const buf = Buffer.alloc(length);
      fd = openSync(filePath, "r");
      readSync(fd, buf, 0, length, offset);
      offset += length;
      const text = carry + buf.toString("utf8");
      carry = text.slice(-INTERRUPT_MARKER.length);
      return text.includes(INTERRUPT_MARKER);
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
}

export type OfficialTuiInterruptIo = {
  /** Resolve the session's terminal surface and dump its screen. */
  read: () => { screen: string; target: { surfaceId: string } | { tty: string } };
  /** Dump the already-resolved surface again. */
  reread: (target: { surfaceId: string }) => string;
  /** Press Esc on that exact surface. */
  pressEscape: (target: { surfaceId: string }) => void;
  /** Session jsonl path (for the interrupt marker), if any. */
  jsonlPath: () => string | null;
  isDialog: (screen: string) => boolean;
  /** Spinner verb on screen (weaker than the running marker: a past-tense
   * summary line can match, so it alone never proves the stop). */
  isBusy: (screen: string) => boolean;
  sleep: (ms: number) => void;
  now: () => number;
  proofMs?: number;
};

const FAILURE_REASONS: ReadonlyArray<[needle: string, reason: TuiInjectMiss | "ghostty-ctl-missing"]> = [
  ["tab-not-found", "tab-not-found"],
  ["tab-ambiguous", "tab-ambiguous"],
  ["no-session-id", "no-session-id"],
  [AUTOMATION_PERMISSION_TOKEN, "automation-permission"],
  [AUTOMATION_PAUSED_TOKEN, "automation-paused"],
  [AUTOMATION_BUSY_TOKEN, "automation-busy"],
  ["ghostty-ctl missing", "ghostty-ctl-missing"],
];

function failureReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return FAILURE_REASONS.find(([needle]) => text.includes(needle))?.[1] ?? "applescript-failed";
}

/** Esc into the official Claude TUI that owns this session. Synchronous by
 * design: runs inside the terminal worker thread, never the socket loop. */
export function interruptOfficialTui(
  io: OfficialTuiInterruptIo,
): ClaudeInterruptOutcome {
  const route: ClaudeInterruptRoute = "official_tui";
  let before: ReturnType<OfficialTuiInterruptIo["read"]>;
  try {
    before = io.read();
  } catch (error) {
    return { state: "failed", route, error: failureReason(error) };
  }
  if (!("surfaceId" in before.target)) {
    // Terminal.app: readable, but it has no keystroke path (a slave-tty write
    // is screen output, not TUI input).
    return { state: "failed", route, error: "terminal_unsupported" };
  }
  const target = before.target;
  const marked = officialTuiShowsRunning(before.screen);
  const dialog = io.isDialog(before.screen);
  if (!marked && !dialog && !io.isBusy(before.screen)) {
    return { state: "not_running", route };
  }
  const interruptedBefore = countInterruptedLines(liveTail(before.screen));
  const recordedInterrupt = watchJsonlForInterrupt(io.jsonlPath());
  try {
    io.pressEscape(target);
  } catch (error) {
    return { state: "failed", route, error: failureReason(error) };
  }
  const deadline = io.now() + (io.proofMs ?? CLAUDE_INTERRUPT_PROOF_MS);
  while (io.now() < deadline) {
    io.sleep(300);
    if (recordedInterrupt()) return { state: "interrupted", route };
    let screen: string;
    try {
      screen = io.reread(target);
    } catch {
      continue;
    }
    const settled = !officialTuiShowsRunning(screen) && !io.isDialog(screen);
    // Claude's own "Interrupted" acknowledgement, or the spinner marker /
    // dialog we saw before Esc is gone. A verb-only "busy" screen needs the
    // acknowledgement: its disappearance proves nothing.
    if (
      (settled && countInterruptedLines(liveTail(screen)) > interruptedBefore) ||
      (settled && (marked || dialog))
    ) {
      return { state: "interrupted", route };
    }
  }
  return { state: "unproven", route, error: "interrupt_unconfirmed" };
}

/** JXA: press one key on the exact Ghostty surface. */
export function ghosttyKeyJxa(surfaceId: string, key: string): string {
  return `const app = Application("Ghostty");
const id = ${JSON.stringify(surfaceId)};
let target = null;
for (const t of app.terminals()) {
  if (String(t.id()) === id) { target = t; break; }
}
if (!target) throw new Error("tab-not-found");
app.sendKey(${JSON.stringify(key)}, { to: target });
`;
}

export type PtyInterruptIo = {
  /** Nexting-owned ptys (shim or phone-started) hosting this session here. */
  terms: () => string[];
  /** Write Esc into those ptys. */
  writeEscape: (termIds: string[]) => void;
  /** Latched turn-probe state for the term. */
  probeState: (termId: string) => "running" | "idle" | null;
  /** Subscribe to raw (base64) cc_term_output of all terms; returns unsubscribe. */
  onOutput: (listener: (termId: string, dataBase64: string) => void) => () => void;
  proofMs?: number;
};

/** Esc into a Nexting-owned pty. Claude answers Esc on its own pty with an
 * "Interrupted" line, so the pty output alone is the proof (no jsonl walk on
 * the bridge's main loop). Returns null when no such pty hosts the session so
 * the caller can try the next route. */
export async function interruptNextingPty(
  io: PtyInterruptIo,
): Promise<ClaudeInterruptOutcome | null> {
  const route: ClaudeInterruptRoute = "pty";
  const termIds = io.terms();
  if (!termIds.length) return null;
  const wasIdle = termIds.every((id) => io.probeState(id) === "idle");
  let proven = false;
  let wake: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = io.onOutput((termId, dataBase64) => {
    if (proven || !termIds.includes(termId)) return;
    const text = Buffer.from(dataBase64, "base64").toString("utf8");
    if (!claudeOutputShowsInterrupted(text)) return;
    proven = true;
    wake?.();
  });
  try {
    io.writeEscape(termIds);
    await new Promise<void>((resolve) => {
      wake = resolve;
      timer = setTimeout(resolve, io.proofMs ?? CLAUDE_INTERRUPT_PROOF_MS);
      timer.unref?.();
    });
    if (proven) return { state: "interrupted", route };
    // Esc into an idle composer changes nothing: the probe had already
    // observed this turn end, so nothing was running.
    if (wasIdle) return { state: "not_running", route };
    return { state: "unproven", route, error: "interrupt_unconfirmed" };
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}
