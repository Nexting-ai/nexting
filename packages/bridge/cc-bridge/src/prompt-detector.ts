import { createHash, randomUUID } from "node:crypto";
import { stripAnsi } from "./turn-probe.js";
import { renderScreen } from "./vt-render.js";

export type PromptKind = "permission" | "select";

export type PromptOption = {
  index: number;
  label: string;
  /** For single-select/permission: the `❯` cursor highlight. For multiSelect:
   *  the `[✔]` checkbox state. */
  selected: boolean;
  /** Indented description line(s) beneath the option (AskUserQuestion only). */
  description?: string;
  /** The "Type something" free-text option — a real answer path (Other), not a
   *  normal label. Kept in the option list so the phone can offer free text. */
  isOther?: boolean;
};

export type DetectedPrompt = {
  kind: PromptKind;
  title: string;
  detail?: string;
  options: PromptOption[];
  /** Row the `❯` cursor sits on (index into `options`), or -1 if off-list. */
  selectedIndex: number;
  /** AskUserQuestion `multiSelect: true` — options render `N. [ ] Label` and are
   *  toggled with Space; submitted via `→` to the Submit tab + Enter. */
  multiSelect?: boolean;
};

const KEY_DOWN = "\x1b[B";
const KEY_UP = "\x1b[A";
const KEY_RIGHT = "\x1b[C";
const KEY_ENTER = "\r";
const KEY_SPACE = " ";
// A multiSelect option row: `❯ 1. [ ] Red` / `2. [✔] Blue`. The checkbox char
// is space (unchecked) or one of ✔/✓/x/X (checked) — captured to read state back.
const CHECKBOX_OPTION_RE = /^\s*(❯|>)?\s*(\d+)\.\s+\[([ xX✔✓])\]\s+(\S.*?)\s*$/;
// AskUserQuestion appends these TUI-only pseudo-options after the real ones.
const OTHER_LABEL_RE = /^type something\b/i;
const CANCEL_LABEL_RE = /^chat about this\b/i;
// The multiSelect "Review your answers" page shown after `→` past the last
// question — its default row is `❯ 1. Submit answers`.
const SUBMIT_ANSWERS_RE = /submit answers/i;

const BOX_TOP = /[╭┌]/;
const BOX_BOTTOM = /[╰└]/;
const BOX_VERTICAL = /[│|]/g;
const PROCEED_RE = /do you want to proceed\?/i;
const OPTION_RE = /^\s*(❯|>)?\s*(\d+)\.\s+(\S.*?)\s*$/;
// AskUserQuestion's menu footer — distinguishes its (corner-less) layout from a
// permission box.
const SELECT_FOOTER_RE = /enter to select/i;
const BUF_CAP = 16 * 1024;

function innerContent(line: string): string {
  const noBorders = line.replace(BOX_VERTICAL, " ");
  const stripped = noBorders.replace(/[╭╮╰╯┌┐└┘─━]/g, "");
  return stripped.trim();
}

function isBorderRow(line: string): boolean {
  return (
    /[╭╮╰╯┌┐└┘]/.test(line) || /^[\s─━]+$/.test(line.replace(BOX_VERTICAL, ""))
  );
}

export function parsePrompt(text: string): DetectedPrompt | null {
  const clean = stripAnsi(text).replace(/\r/g, "");
  const lines = clean.split("\n");

  let bottom = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (BOX_BOTTOM.test(lines[i]) && /[╰╯└┘]/.test(lines[i])) {
      bottom = i;
      break;
    }
  }
  if (bottom < 0) return null;

  for (let i = bottom + 1; i < lines.length; i++) {
    const rest = lines[i].trim();
    if (rest === "") continue;
    if (!/^[\s↑↓←→·•\-—]/.test(rest)) return null;
  }

  let top = -1;
  for (let i = bottom - 1; i >= 0; i--) {
    if (BOX_TOP.test(lines[i]) && /[╭╮┌┐]/.test(lines[i])) {
      top = i;
      break;
    }
  }
  if (top < 0) return null;

  const inner: string[] = [];
  for (let i = top + 1; i < bottom; i++) {
    if (isBorderRow(lines[i])) continue;
    const content = innerContent(lines[i]);
    if (content) inner.push(content);
  }
  if (inner.length === 0) return null;

  const headerLines: string[] = [];
  const options: { num: number; label: string; selected: boolean }[] = [];
  let sawOptions = false;
  for (const content of inner) {
    const match = OPTION_RE.exec(content);
    if (match) {
      sawOptions = true;
      options.push({
        num: Number(match[2]),
        label: match[3].trim(),
        selected: match[1] != null,
      });
    } else if (!sawOptions) {
      headerLines.push(content);
    }
  }

  if (options.length < 2) return null;
  for (let i = 0; i < options.length; i++) {
    if (options[i].num !== i + 1) return null;
  }
  if (headerLines.length === 0) return null;

  const isPermission = headerLines.some((h) => PROCEED_RE.test(h));
  const highlighted = options.filter((o) => o.selected);
  // A `❯`-marked cursor row is the normal single-highlight case. But some Claude
  // Code builds render the selected permission option with COLOR/reverse-video
  // (no literal `❯`); stripAnsi drops the color, so `highlighted.length === 0`.
  // For a permission box that is otherwise well-formed (corner box + "Do you
  // want to proceed?" + sequential 1..N options) we STILL surface it — defaulting
  // the cursor to the first option — instead of returning null and letting the
  // turn freeze with no prompt on the phone (a frozen `curl` permission box).
  // Non-permission selects keep the strict exactly-one-highlight rule.
  if (isPermission) {
    if (highlighted.length > 1) return null;
  } else if (highlighted.length !== 1) {
    return null;
  }

  const kind: PromptKind = isPermission ? "permission" : "select";
  let title: string;
  let detail: string | undefined;

  if (isPermission) {
    const questionIndex = headerLines.findIndex((h) => PROCEED_RE.test(h));
    title = headerLines[questionIndex].trim();
    const detailLines = headerLines.slice(0, questionIndex).filter(Boolean);
    detail = detailLines.length ? detailLines.join("\n") : undefined;
  } else {
    title = headerLines[0].trim();
    const detailLines = headerLines.slice(1).filter(Boolean);
    detail = detailLines.length ? detailLines.join("\n") : undefined;
  }

  // No highlight found (color-only permission box) → default the cursor to the
  // first option so the phone still shows an answerable card.
  const found = options.findIndex((o) => o.selected);
  const selectedIndex = found >= 0 ? found : 0;
  return {
    kind,
    title,
    detail,
    options: options.map((o, index) => ({
      index,
      label: o.label,
      selected: o.selected,
    })),
    selectedIndex,
  };
}

/** Parse a BORDERLESS permission prompt — some Claude Code builds render the
 * Read-file / tool-permission box with a horizontal rule (`────`) and inline
 * layout instead of the classic corner box (`╭╮╰╯`), so `parsePrompt` (which
 * requires the corners) can't see it and the turn freezes with no phone card.
 * Anchored on "Do you want to proceed?" + the numbered options that follow it.
 * Runs on the vt-rendered screen (clean grid rows), as the last fallback after
 * the corner-box and AskUserQuestion parsers. Evidence: a captured Read-file box
 * `❯1. Yes / 2. Yes, allow reading from …/ / 3. No`. */
export function parseBorderlessPermission(text: string): DetectedPrompt | null {
  const lines = stripAnsi(text)
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.replace(BOX_VERTICAL, " "));
  // A live prompt sits near the tail — find the LAST "proceed?" line.
  let proceedIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (PROCEED_RE.test(lines[i])) {
      proceedIdx = i;
      break;
    }
  }
  if (proceedIdx < 0) return null;

  const options: { num: number; label: string; selected: boolean }[] = [];
  let lastOptIdx = -1;
  for (let i = proceedIdx + 1; i < lines.length; i++) {
    const content = lines[i].trim();
    if (content === "") {
      if (options.length) break; // blank line ends the options block
      continue;
    }
    const m = OPTION_RE.exec(content);
    if (m) {
      options.push({
        num: Number(m[2]),
        label: m[3].trim(),
        selected: m[1] != null,
      });
      lastOptIdx = i;
    } else if (options.length) {
      break; // non-option line after options → block ended
    }
  }
  if (options.length < 2) return null;
  for (let i = 0; i < options.length; i++) {
    if (options[i].num !== i + 1) return null;
  }
  const highlighted = options.filter((o) => o.selected);
  if (highlighted.length > 1) return null;

  // Liveness guard: a live prompt is the LAST interactive element on screen. If
  // real output follows the options (a running spinner / tool output), the box
  // has already been superseded and only lingers in the accumulated buffer —
  // treat it as gone (return null) so a stale card isn't re-emitted. Only blank
  // lines, box borders, and the prompt's own footer (Esc/Tab/Enter hints — but
  // NOT a running "esc to interrupt" spinner) may trail it.
  for (let i = lastOptIdx + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "") continue;
    if (/^[─—\-│╰╯└┘╭╮┌┐]+$/.test(t)) continue; // box border / divider
    if (
      /^(❯\s*)?(esc|tab|enter|space|↑|↓|←|→)\b/i.test(t) &&
      !/interrupt/i.test(t)
    ) {
      continue; // prompt footer (not a running spinner)
    }
    return null; // real content after the options → superseded, not live
  }

  // Detail = nearest non-empty, non-divider line above the proceed line (the
  // "Read file (…)" / tool action).
  let detail: string | undefined;
  for (let i = proceedIdx - 1; i >= 0 && i >= proceedIdx - 5; i--) {
    const t = lines[i].trim();
    if (t && !/^[─—\-\s]+$/.test(t)) {
      detail = t;
      break;
    }
  }
  const found = options.findIndex((o) => o.selected);
  return {
    kind: "permission",
    title: lines[proceedIdx].trim(),
    detail,
    options: options.map((o, index) => ({
      index,
      label: o.label,
      selected: o.selected,
    })),
    selectedIndex: found >= 0 ? found : 0,
  };
}

type MenuRow = {
  num: number;
  label: string;
  cursor: boolean; // the `❯` sits on this row
  checked: boolean; // multiSelect `[✔]` state
  multi: boolean; // rendered as a `[ ]` checkbox row
  line: number;
};

/** Collect the contiguous `1..N` numbered rows of an AskUserQuestion menu from a
 *  vt-RENDERED screen. Handles both single-select (`N. Label`) and multiSelect
 *  (`N. [ ] Label`) rows. Returns the ordered rows + the footer line, or null. */
function collectMenuRows(
  lines: string[],
): { ordered: MenuRow[]; footer: number } | null {
  let footer = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (SELECT_FOOTER_RE.test(lines[i])) {
      footer = i;
      break;
    }
  }
  if (footer < 0) return null;

  const rows: MenuRow[] = [];
  for (let i = 0; i < footer; i++) {
    const content = lines[i].replace(/[─━]/g, " ").trimEnd();
    const cb = CHECKBOX_OPTION_RE.exec(content);
    if (cb) {
      rows.push({
        num: Number(cb[2]),
        label: cb[4].trim(),
        cursor: cb[1] != null,
        checked: cb[3] !== " ",
        multi: true,
        line: i,
      });
      continue;
    }
    const pl = OPTION_RE.exec(content.trim());
    if (pl) {
      rows.push({
        num: Number(pl[2]),
        label: pl[3].trim(),
        cursor: pl[1] != null,
        checked: false,
        multi: false,
        line: i,
      });
    }
  }

  const byNum = new Map<number, MenuRow>();
  for (const r of rows) if (!byNum.has(r.num)) byNum.set(r.num, r);
  const nums = [...byNum.keys()].sort((a, b) => a - b);
  if (!byNum.has(1) || nums.length < 2) return null;
  for (let k = 0; k < nums.length; k++) {
    if (nums[k] !== k + 1) return null; // must be contiguous 1..N
  }
  return { ordered: nums.map((n) => byNum.get(n)!), footer };
}

/** Parse Claude's AskUserQuestion menu — a NON-bordered layout (header chip,
 *  question, numbered options separated by ─── rules, an "Enter to select"
 *  footer) that the corner-box `parsePrompt` cannot recognize. Expects a
 *  vt-RENDERED screen. Recovers single vs multiSelect from the on-screen `[ ]`
 *  checkboxes (CC's own ground truth), per-option descriptions, and the "Type
 *  something" (Other) free-text row; the TUI-only "Chat about this" cancel row
 *  is dropped from the answerable set. The phone renders this as its answerable
 *  card; the bridge drives the TUI keystrokes on submit (see planAskAnswer). */
export function parseAskQuestionMenu(text: string): DetectedPrompt | null {
  const lines = stripAnsi(text).replace(/\r/g, "").split("\n");
  const collected = collectMenuRows(lines);
  if (!collected) return null;
  const { ordered, footer } = collected;

  const multiSelect = ordered.some((r) => r.multi);
  // Single-select must have exactly one cursor-highlighted row (unchanged guard).
  // MultiSelect starts with none checked, so only require a cursor to exist.
  const cursorRow = ordered.find((r) => r.cursor);
  if (!multiSelect && ordered.filter((r) => r.cursor).length !== 1) return null;

  const firstOptLine = ordered[0].line;
  const descFor = (idx: number): string | undefined => {
    const start = ordered[idx].line + 1;
    const end = idx + 1 < ordered.length ? ordered[idx + 1].line : footer;
    const out: string[] = [];
    for (let i = start; i < end; i++) {
      const c = lines[i].replace(/[─━]/g, "").trim();
      if (!c || /^submit$/i.test(c)) continue; // skip the Type-something Submit hint
      out.push(c);
    }
    return out.length ? out.join(" ") : undefined;
  };

  // Question title = last meaningful line above option 1, skipping the tab bar
  // (`← ☐ Colors ✔ Submit →`) and horizontal rules.
  let title = "";
  for (let i = firstOptLine - 1; i >= 0; i--) {
    // Newer CLIs prefix the question body with a quote bar (`│ `).
    const c = lines[i].replace(/[─━]/g, "").replace(/^\s*[│┃]/, "").trim();
    if (!c) continue;
    if (/^[←→]/.test(c) || /✔\s*submit/i.test(c) || /[☐☒☑]/.test(c)) continue;
    title = c;
    break;
  }
  if (!title) return null;

  // Emit real answer options in order, EXCLUDING the "Chat about this" cancel
  // row. Indices then map 1:1 to on-screen rows 1..M, so the driver can navigate
  // by phone-index directly.
  const answerable = ordered.filter((r) => !CANCEL_LABEL_RE.test(r.label));
  const options: PromptOption[] = answerable.map((r, index) => {
    const description = descFor(ordered.indexOf(r));
    return {
      index,
      label: r.label,
      selected: multiSelect ? r.checked : r.cursor,
      ...(description === undefined ? {} : { description }),
      ...(OTHER_LABEL_RE.test(r.label) ? { isOther: true } : {}),
    };
  });

  const selectedIndex = cursorRow
    ? answerable.findIndex((r) => r === cursorRow)
    : -1;

  return {
    kind: "select",
    title,
    options,
    selectedIndex,
    ...(multiSelect ? { multiSelect: true } : {}),
  };
}

/** Detect the multiSelect "Review your answers" page reached by pressing `→`
 *  past the last question. Its default row is `❯ 1. Submit answers`. Returned so
 *  the driver knows it can press Enter to finalize. */
export function isSubmitReviewScreen(text: string): boolean {
  const lines = stripAnsi(text).replace(/\r/g, "").split("\n");
  return lines.some((l) => SUBMIT_ANSWERS_RE.test(l));
}

export function computePromptId(
  termId: string,
  options: { label: string }[],
  title?: string,
): string {
  const h = createHash("sha1");
  h.update(termId);
  h.update("\0");
  // Title disambiguates multi-question AskUserQuestion tabs whose options are
  // textually identical (e.g. two yes/no questions) — without it Q2 would hash
  // to Q1's promptId and the repaint-dedup would swallow its emit.
  h.update(title ?? "");
  h.update("\0");
  h.update(options.map((o) => o.label).join("\0"));
  return h.digest("hex").slice(0, 16);
}

export function keySequenceForAnswer(from: number, to: number): string[] {
  const delta = to - from;
  const seq: string[] = [];
  const key = delta > 0 ? KEY_DOWN : KEY_UP;
  for (let i = 0; i < Math.abs(delta); i++) seq.push(key);
  seq.push(KEY_ENTER);
  return seq;
}

export type AskAnswerStep = { key: string; done: boolean };

/** One keystroke toward answering the CURRENT multiSelect question, computed from
 *  the freshly-parsed live screen (read-back). The driver loops: send → wait →
 *  re-parse → call again, until `done`. Single key per call so every toggle is
 *  verified against CC's own `[✔]` render before the next move — a mis-parse
 *  stalls (caller caps iterations) instead of blind-submitting the wrong answer.
 *
 *  - On the "Review your answers" page → Enter (submit), done.
 *  - Else, for the current question: move the `❯` cursor toward the first option
 *    whose checkbox state ≠ desired, then Space to toggle it. Once every checkbox
 *    matches → `→` to advance to the next question / submit review.
 *  `desired` = option indices to have CHECKED for THIS question (Other/free-text
 *  rows are skipped here — handled by the driver's free-text branch). */
export function planAskAnswerStep(
  menu: DetectedPrompt | null,
  isReview: boolean,
  desired: number[],
): AskAnswerStep | null {
  if (isReview) return { key: KEY_ENTER, done: true };
  if (!menu) return null;
  const want = new Set(desired);
  const mismatch = menu.options.find(
    (o) => !o.isOther && want.has(o.index) !== o.selected,
  );
  if (mismatch) {
    if (menu.selectedIndex !== mismatch.index) {
      return {
        key: mismatch.index > menu.selectedIndex ? KEY_DOWN : KEY_UP,
        done: false,
      };
    }
    return { key: KEY_SPACE, done: false };
  }
  // Every checkbox in this question matches → advance (`→`) to the next question
  // tab or the Submit review page.
  return { key: KEY_RIGHT, done: false };
}

/** One question's answer from the phone's answerable card. */
export type AskQuestionAnswer = {
  /** Question text, matched against the on-screen menu title. */
  question: string;
  /** Option indices to CHECK for this question (into the emitted options). */
  selected: number[];
  /** Free text when the "Type something" (Other) option is chosen. */
  otherText?: string;
};

export type PromptDetector = {
  /** Bind/refresh a term↔session mapping (cc_term_hello). Lets `reemitForSession`
   *  find the term that owns a session's live prompt. Idempotent. */
  noteTermHello: (termId: string, sessionId?: string) => void;
  noteOutput: (termId: string, dataBase64: string) => void;
  noteTermBye: (termId: string) => void;
  /** A phone (re)subscribed to this session's chat (cc_watch): re-emit the
   *  currently-active prompt so a reopened chat gets its answerable card back.
   *  The `cc_term_prompt` frame is transient and never replayed — when the menu
   *  was drawn while the phone was away, no fresh pty output re-triggers
   *  detection, so without this the phone only shows the read-only record. */
  reemitForSession: (sessionId: string) => void;
  /** An unresolved permission/selection/plan prompt is open on this term. */
  hasActivePrompt: (termId: string) => boolean;
  /** Raw output tail of this term (escape sequences intact), if any. */
  rawOutput: (termId: string) => string | null;
  answer: (
    termId: string,
    promptId: string,
    optionIndex: number,
  ) => string[] | null;
  /** Drive a whole AskUserQuestion (single OR multiSelect, one or more
   *  questions) by injecting keystrokes into the live TUI. Async, fire-and-forget
   *  from the caller. Returns true if it reached submit. */
  answerAsk: (
    termId: string,
    promptId: string,
    answers: AskQuestionAnswer[],
  ) => Promise<boolean>;
  stop: () => void;
};

type TermState = {
  buf: string;
  // Raw (un-stripped) output kept for the vt-render fallback — rich menus
  // (AskUserQuestion) draw with cursor positioning that stripAnsi destroys.
  rawBuf: string;
  /** Session this term belongs to (from cc_term_hello) — the key
   *  `reemitForSession` resolves a session back to its live prompt. */
  sessionId?: string;
  active: { promptId: string; signature: string; prompt: DetectedPrompt } | null;
  lastEmitSig: string | null;
  // True while answerAsk is injecting keystrokes — suppresses prompt emits so the
  // phone's card isn't re-pushed on every cursor move we make.
  driving: boolean;
  // Set once we've logged an unparseable permission box for the current streak;
  // reset when a prompt parses or the "proceed?" text leaves the buffer, so the
  // diagnostic fires once per occurrence, not on every output chunk.
  loggedUnparsedPerm: boolean;
};

export function createPromptDetector(opts: {
  emit: (frame: Record<string, unknown>) => void;
  /** Write keystrokes to a term's PTY (for answerAsk). No-op if omitted. */
  inject?: (termId: string, data: string) => void;
  /** Diagnostic sink: called once per unique buffer when a permission box
   * ("Do you want to proceed?") is on screen but parsePrompt could NOT parse it
   * — captures the exact TUI layout so an unrecognized box shape (the root cause
   * of a frozen turn with no phone prompt) can be fixed from real evidence
   * instead of a guess. */
  log?: (msg: string) => void;
}): PromptDetector {
  const terms = new Map<string, TermState>();
  const generation = randomUUID().slice(0, 8);
  let occurrence = 0;

  function getState(termId: string): TermState {
    let st = terms.get(termId);
    if (!st) {
      st = {
        buf: "",
        rawBuf: "",
        active: null,
        lastEmitSig: null,
        driving: false,
        loggedUnparsedPerm: false,
      };
      terms.set(termId, st);
    }
    return st;
  }

  function emitGone(termId: string, st: TermState) {
    if (!st.active) return;
    opts.emit({
      type: "cc_term_prompt_gone",
      termId,
      promptId: st.active.promptId,
    });
    st.active = null;
    st.lastEmitSig = null;
  }

  /** Serialize a term's active prompt into a `cc_term_prompt` frame. Shared by
   *  the live-detection path and `reemitForSession` so both stay in sync. */
  function emitPrompt(
    termId: string,
    promptId: string,
    prompt: DetectedPrompt,
  ) {
    opts.emit({
      type: "cc_term_prompt",
      termId,
      promptId,
      kind: prompt.kind,
      title: prompt.title,
      ...(prompt.detail != null ? { detail: prompt.detail } : {}),
      // options carry description + isOther (AskUserQuestion); the phone renders
      // its answerable card from these. multiSelect is CC's own ground truth
      // (recovered from the on-screen `[ ]` checkboxes).
      options: prompt.options,
      multiSelect: prompt.multiSelect === true,
    });
  }

  // Parse the current buffers and emit/clear the prompt card accordingly.
  // Called on every output chunk (unless we're driving the menu ourselves)
  // and once more after answerAsk finishes, so a follow-up question that was
  // painted while we were injecting keystrokes still reaches the phone.
  //
  // The corner-box parser on stripped text stays the primary path (unchanged
  // for permission prompts). Only when it finds nothing — AND the raw buffer
  // plausibly holds an interactive menu (a `❯` cursor or the select footer),
  // so plain log spew never pays for it — do we vt-render the raw output and
  // try the AskUserQuestion menu shape, whose cursor-positioned, corner-less
  // layout is invisible to the stripped path.
  function scan(termId: string, st: TermState) {
    // Prompt detection is a passive, best-effort observer of the PTY stream,
    // but it runs inline in the hub's frame dispatch — any throw here (a
    // renderer bug once killed the whole hub) takes the data
    // plane down. The whole detection path degrades to "no prompt parsed".
    try {
      scanInner(termId, st);
    } catch {
      /* degrade: emit nothing this chunk */
    }
  }

  function scanInner(termId: string, st: TermState) {
    let prompt = parsePrompt(st.buf);
    if (
      !prompt &&
      (st.rawBuf.includes("❯") ||
        SELECT_FOOTER_RE.test(st.rawBuf) ||
        PROCEED_RE.test(st.buf))
    ) {
      const rendered = renderScreen(st.rawBuf);
      prompt =
        parsePrompt(rendered) ??
        // Permission-specific (requires "proceed?"), so it can't steal an
        // AskUserQuestion menu — but catches the borderless Read-file box.
        parseBorderlessPermission(rendered) ??
        parseAskQuestionMenu(rendered);
    }

    if (!prompt) {
      // Diagnostic: a permission box is clearly on screen ("Do you want to
      // proceed?") but we couldn't parse it → the phone gets no card and the
      // turn freezes. Dump the raw buffer ONCE per occurrence (per-term flag,
      // reset when the box leaves) so the unrecognized shape is fixable from
      // evidence instead of a guess.
      if (PROCEED_RE.test(st.buf)) {
        if (opts.log && !st.loggedUnparsedPerm) {
          st.loggedUnparsedPerm = true;
          const sig = createHash("sha1")
            .update(st.buf.slice(-1024))
            .digest("hex")
            .slice(0, 12);
          opts.log(
            `UNPARSED permission box on ${termId} [${sig}] — raw tail:\n` +
              st.buf.slice(-1024),
          );
        }
      } else {
        st.loggedUnparsedPerm = false;
      }
      emitGone(termId, st);
      return;
    }

    // A prompt parsed — the "unparsed permission" streak (if any) is over.
    st.loggedUnparsedPerm = false;
    const signature = computePromptId(termId, prompt.options, `${prompt.title}\0${prompt.detail ?? ""}`);
    if (st.active && st.active.signature !== signature) emitGone(termId, st);
    // The same menu may appear again after it disappears. Give that occurrence
    // a fresh identity so old receipts cannot approve it or block its answer.
    const promptId = st.active?.promptId ?? `${signature}-${generation}-${++occurrence}`;

    const sig = `${promptId}:${prompt.selectedIndex}`;
    if (sig === st.lastEmitSig) {
      st.active = { promptId, signature, prompt };
      return;
    }

    st.active = { promptId, signature, prompt };
    st.lastEmitSig = sig;
    emitPrompt(termId, promptId, prompt);
  }

  return {
    noteTermHello(termId, sessionId) {
      const st = getState(termId);
      if (sessionId) st.sessionId = sessionId;
    },

    hasActivePrompt(termId) {
      return Boolean(terms.get(termId)?.active);
    },

    rawOutput(termId) {
      return terms.get(termId)?.rawBuf || null;
    },

    reemitForSession(sessionId) {
      if (!sessionId) return;
      for (const [termId, st] of terms) {
        if (st.sessionId !== sessionId || !st.active) continue;
        // Don't re-push while answerAsk is injecting keystrokes: st.active is
        // frozen at the pre-drive menu (noteOutput suppresses updates while
        // driving), so a re-emit here would resurrect a card that's already
        // being answered.
        if (st.driving) continue;
        // Bypass the repaint-dedup: a re-subscribe is exactly the case where the
        // phone lost the transient card and needs it pushed again unconditionally.
        emitPrompt(termId, st.active.promptId, st.active.prompt);
      }
    },

    noteOutput(termId, dataBase64) {
      let text: string;
      try {
        text = Buffer.from(dataBase64, "base64").toString("utf8");
      } catch {
        return;
      }

      const st = getState(termId);
      st.buf = (st.buf + stripAnsi(text).replace(/\r/g, "")).slice(-BUF_CAP);
      st.rawBuf = (st.rawBuf + text).slice(-BUF_CAP);
      // While we're driving the menu on the phone's behalf, keep the buffers fresh
      // (answerAsk reads them for read-back) but do NOT emit — otherwise every
      // cursor move we inject re-pushes the card to the phone.
      if (st.driving) return;
      scan(termId, st);
    },

    noteTermBye(termId) {
      const st = terms.get(termId);
      if (st) emitGone(termId, st);
      terms.delete(termId);
    },

    answer(termId, promptId, optionIndex) {
      const st = terms.get(termId);
      if (!st?.active) return null;
      if (st.active.promptId !== promptId) return null;
      const { prompt } = st.active;
      if (
        !Number.isInteger(optionIndex) ||
        optionIndex < 0 ||
        optionIndex >= prompt.options.length
      ) {
        return null;
      }
      return keySequenceForAnswer(prompt.selectedIndex, optionIndex);
    },

    async answerAsk(termId, promptId, answers) {
      const st = terms.get(termId);
      if (!st?.active || st.active.promptId !== promptId) return false;
      const inject = opts.inject;
      if (!inject) return false;
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

      // Wait for a stable multiSelect menu / single-select menu / submit review to
      // parse off the live screen — never drive a half-drawn "thinking" frame.
      async function waitFor(
        pred: (s: string) => boolean,
        timeoutMs: number,
      ): Promise<string | null> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          let screen: string | null;
          try {
            screen = renderScreen(st!.rawBuf);
          } catch {
            screen = null; // renderer bug must not reject the answer flow
          }
          if (screen != null && pred(screen)) return screen;
          await sleep(300);
        }
        return null;
      }

      st.driving = true;
      let submitted = false;
      try {
        // Each iteration handles ONE question tab, then advances (`→`) to the next
        // question or the submit review. Bounded by question count + slack.
        for (let q = 0; q < answers.length + 2; q++) {
          const screen = await waitFor(
            (s) => isSubmitReviewScreen(s) || parseAskQuestionMenu(s) != null,
            15000,
          );
          if (!screen) break;
          if (isSubmitReviewScreen(screen)) {
            inject(termId, KEY_ENTER); // `❯ 1. Submit answers`
            await sleep(400);
            submitted = true;
            break;
          }
          const menu = parseAskQuestionMenu(screen);
          if (!menu) break;
          const ans = matchAnswer(answers, menu.title);
          // In a term session the TUI shows ONE question at a time, so the phone
          // answers each as its own card. If this on-screen question isn't one we
          // were handed, stop (don't submit) — the next emitted cc_term_prompt
          // lets the phone answer it. Prevents applying Q1's answer to Q2.
          if (!ans) break;
          const targets = (ans.selected ?? [])
            .filter((i) => !menu.options[i]?.isOther)
            .sort((a, b) => a - b);

          // "Type something" (Other) with NO concrete option picked → CC's free-text
          // escape hatch: selecting it declines the structured question and drops
          // into the normal composer, so we navigate there, Enter (decline + open
          // composer), type the text, Enter (send). Concrete option selections take
          // precedence (the TUI can't do both — declining discards toggles).
          const otherText = (ans.otherText ?? "").trim();
          if (otherText && targets.length === 0) {
            const otherIdx = menu.options.findIndex((o) => o.isOther);
            if (otherIdx >= 0) {
              const cur = menu.selectedIndex >= 0 ? menu.selectedIndex : 0;
              const delta = otherIdx - cur;
              for (let k = 0; k < Math.abs(delta); k++) {
                inject(termId, delta > 0 ? KEY_DOWN : KEY_UP);
                await sleep(130);
              }
              inject(termId, KEY_ENTER); // declines the question, opens the composer
              await sleep(500);
              inject(termId, otherText); // free-form reply text
              await sleep(300);
              inject(termId, KEY_ENTER); // send it
              await sleep(400);
              submitted = true;
            }
            break;
          }

          if (menu.multiSelect) {
            // Deterministic from the freshly-shown (all-unchecked) menu: track the
            // cursor ourselves (the highlighted row's vt-render is lossy), Space to
            // toggle each target, then `→` to advance.
            let cursor = menu.selectedIndex >= 0 ? menu.selectedIndex : 0;
            for (const idx of targets) {
              const delta = idx - cursor;
              for (let k = 0; k < Math.abs(delta); k++) {
                inject(termId, delta > 0 ? KEY_DOWN : KEY_UP);
                await sleep(130);
              }
              cursor = idx;
              inject(termId, KEY_SPACE);
              await sleep(400);
            }
            inject(termId, KEY_RIGHT); // → next question tab / submit review
            await sleep(700);
          } else {
            // Single-select: navigate to the one choice + Enter (selects and, on
            // the last/only question, submits).
            const idx = targets.length ? targets[0] : menu.selectedIndex;
            for (const key of keySequenceForAnswer(menu.selectedIndex, idx)) {
              inject(termId, key);
              await sleep(150);
            }
            await sleep(700);
            // A lone single-select question submits on Enter — nothing to advance.
            if (answers.length <= 1) {
              submitted = true;
              break;
            }
          }
        }
      } finally {
        st.driving = false;
        st.lastEmitSig = null; // force a fresh emit/gone on the next real frame
        // Re-scan the settled screen right away: emits were suppressed while we
        // were driving, so a follow-up question (or the next AskUserQuestion
        // card) painted during injection would otherwise sit invisible until
        // the PTY happens to produce another output chunk.
        scan(termId, st);
      }
      return submitted;
    },

    stop() {
      terms.clear();
    },
  };
}

/** Match a question's answer by its text. AskUserQuestion titles round-trip
 *  verbatim, but guard against whitespace/truncation drift with a prefix check
 *  and a single-question fallback. */
function matchAnswer(
  answers: AskQuestionAnswer[],
  title: string,
): AskQuestionAnswer | undefined {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const t = norm(title);
  const exact = answers.find((a) => norm(a.question) === t);
  if (exact) return exact;
  // Whitespace/truncation drift only — never a blind single-answer fallback, or
  // a multi-question walk would apply the wrong question's answer.
  return answers.find(
    (a) => norm(a.question).startsWith(t) || t.startsWith(norm(a.question)),
  );
}
