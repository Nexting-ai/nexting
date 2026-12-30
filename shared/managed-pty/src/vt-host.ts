import headless from "@xterm/headless";
import type {
  IBuffer,
  IBufferCell,
  IBufferLine,
  Terminal as HeadlessTerminal,
} from "@xterm/headless";
import {
  encodeOsc7501Sequence,
  OSC7501_CAPABILITY_REPLY,
  Osc7501StateTracker,
  parseOsc7501Report,
  parseOsc7577Report,
  sameOscProgramStatus,
  sanitizeTerminalTitle,
} from "./osc-observer.js";
import {
  addDecimalOffset,
  clampGeometry,
  MANAGED_PTY_LIMITS,
  normalizeTerminalTheme,
  type DecimalOffset,
  type NormalizedTerminalTheme,
  type OscProgramStatus,
  type OscResumeSpec,
  type TerminalThemeSpec,
} from "./protocol.js";
import { type agentTerminalTheme, ansiKeys } from "./terminal-colors.js";

const MAX_OSC7577_TRACKED_PIDS = 256;

export interface VtHostOptions {
  palette?: ReturnType<typeof agentTerminalTheme>;
  cols: number;
  rows: number;
  scrollback?: number;
  theme?: TerminalThemeSpec;
  osc7577Token?: string;
  clock?: () => number;
  onQueryReply: (reply: string) => void;
  onTitleChange?: (title: string) => void;
  onOscStatus?: (status: OscProgramStatus) => void;
  onOscStatusCleared?: () => void;
  onOscResume?: (resume: OscResumeSpec) => void;
  onOscResumeCleared?: (pid?: number) => void;
  onBackpressureChange?: (paused: boolean) => void;
  pauseHighWaterBytes?: number;
  resumeLowWaterBytes?: number;
}

export interface CapturedPaint {
  cols: number;
  rows: number;
  cutOffset: DecimalOffset;
  paint: string;
  paintBytes: Uint8Array;
  altScreen: boolean;
  title?: string;
  oscStatus?: OscProgramStatus;
}

interface SgrState {
  fgMode: number;
  fgColor: number;
  bgMode: number;
  bgColor: number;
  bold: number;
  dim: number;
  italic: number;
  underline: number;
  blink: number;
  inverse: number;
  invisible: number;
  strikethrough: number;
  overline: number;
}

const DEFAULT_SGR: SgrState = Object.freeze({
  fgMode: 0,
  fgColor: 0,
  bgMode: 0,
  bgColor: 0,
  bold: 0,
  dim: 0,
  italic: 0,
  underline: 0,
  blink: 0,
  inverse: 0,
  invisible: 0,
  strikethrough: 0,
  overline: 0,
});

function readCellSgr(cell: IBufferCell): SgrState {
  if (cell.isAttributeDefault()) return DEFAULT_SGR;
  return {
    fgMode: cell.isFgRGB() ? 2 : cell.isFgPalette() ? 1 : 0,
    fgColor: cell.isFgDefault() ? 0 : cell.getFgColor(),
    bgMode: cell.isBgRGB() ? 2 : cell.isBgPalette() ? 1 : 0,
    bgColor: cell.isBgDefault() ? 0 : cell.getBgColor(),
    bold: cell.isBold() ? 1 : 0,
    dim: cell.isDim() ? 1 : 0,
    italic: cell.isItalic() ? 1 : 0,
    underline: cell.isUnderline() ? 1 : 0,
    blink: cell.isBlink() ? 1 : 0,
    inverse: cell.isInverse() ? 1 : 0,
    invisible: cell.isInvisible() ? 1 : 0,
    strikethrough: cell.isStrikethrough() ? 1 : 0,
    overline: cell.isOverline() ? 1 : 0,
  };
}

function sameSgr(a: SgrState, b: SgrState): boolean {
  return (
    a.fgMode === b.fgMode &&
    a.fgColor === b.fgColor &&
    a.bgMode === b.bgMode &&
    a.bgColor === b.bgColor &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.blink === b.blink &&
    a.inverse === b.inverse &&
    a.invisible === b.invisible &&
    a.strikethrough === b.strikethrough &&
    a.overline === b.overline
  );
}

function encodeSgrTransition(prev: SgrState, next: SgrState): string {
  if (sameSgr(prev, next)) return "";
  if (sameSgr(next, DEFAULT_SGR)) return "\x1b[0m";

  const params: number[] = [];
  const needReset =
    (prev.bold && !next.bold) ||
    (prev.dim && !next.dim) ||
    (prev.italic && !next.italic) ||
    (prev.underline && !next.underline) ||
    (prev.blink && !next.blink) ||
    (prev.inverse && !next.inverse) ||
    (prev.invisible && !next.invisible) ||
    (prev.strikethrough && !next.strikethrough) ||
    (prev.overline && !next.overline);

  const base = needReset ? DEFAULT_SGR : prev;
  if (needReset) params.push(0);

  if (next.bold && !base.bold) params.push(1);
  if (next.dim && !base.dim) params.push(2);
  if (next.italic && !base.italic) params.push(3);
  if (next.underline && !base.underline) params.push(4);
  if (next.blink && !base.blink) params.push(5);
  if (next.inverse && !base.inverse) params.push(7);
  if (next.invisible && !base.invisible) params.push(8);
  if (next.strikethrough && !base.strikethrough) params.push(9);
  if (next.overline && !base.overline) params.push(53);

  if (next.fgMode !== base.fgMode || next.fgColor !== base.fgColor) {
    if (next.fgMode === 0) {
      params.push(39);
    } else if (next.fgMode === 1) {
      if (next.fgColor < 8) params.push(30 + next.fgColor);
      else if (next.fgColor < 16) params.push(90 + (next.fgColor - 8));
      else params.push(38, 5, next.fgColor);
    } else {
      const r = (next.fgColor >> 16) & 0xff;
      const g = (next.fgColor >> 8) & 0xff;
      const b = next.fgColor & 0xff;
      params.push(38, 2, r, g, b);
    }
  }

  if (next.bgMode !== base.bgMode || next.bgColor !== base.bgColor) {
    if (next.bgMode === 0) {
      params.push(49);
    } else if (next.bgMode === 1) {
      if (next.bgColor < 8) params.push(40 + next.bgColor);
      else if (next.bgColor < 16) params.push(100 + (next.bgColor - 8));
      else params.push(48, 5, next.bgColor);
    } else {
      const r = (next.bgColor >> 16) & 0xff;
      const g = (next.bgColor >> 8) & 0xff;
      const b = next.bgColor & 0xff;
      params.push(48, 2, r, g, b);
    }
  }

  return params.length > 0 ? `\x1b[${params.join(";")}m` : "";
}

function findLastSignificantCol(line: IBufferLine, cols: number, cellBuf: IBufferCell): number {
  const limit = Math.min(cols, line.length);
  for (let x = limit - 1; x >= 0; x--) {
    const cell = line.getCell(x, cellBuf);
    if (!cell) continue;
    const width = cell.getWidth();
    if (width === 0) continue;
    const chars = cell.getChars();
    if ((chars && chars !== " ") || !cell.isAttributeDefault()) {
      return width === 2 ? Math.min(limit - 1, x + 1) : x;
    }
  }
  return -1;
}

function serializeLine(
  line: IBufferLine,
  cols: number,
  cellBuf: IBufferCell,
  currentSgr: SgrState,
  fullWidthForWrap: boolean,
): { text: string; sgr: SgrState } {
  const limit = Math.min(cols, line.length);
  const lastCol = fullWidthForWrap ? limit - 1 : findLastSignificantCol(line, limit, cellBuf);
  if (lastCol < 0) return { text: "", sgr: currentSgr };

  let out = "";
  let sgr = currentSgr;
  for (let x = 0; x <= lastCol;) {
    const cell = line.getCell(x, cellBuf);
    if (!cell) {
      x += 1;
      continue;
    }
    const width = cell.getWidth();
    if (width === 0) {
      x += 1;
      continue;
    }
    const nextSgr = readCellSgr(cell);
    const transition = encodeSgrTransition(sgr, nextSgr);
    if (transition) {
      out += transition;
      sgr = nextSgr;
    }
    const chars = cell.getChars();
    // Empty cell in the middle of content or styled blank emits a space.
    out += chars === "" ? " " : chars;
    x += width === 2 ? 2 : 1;
  }
  return { text: out, sgr };
}

// Convert only literal RGB values. Never carry arbitrary OSC payloads or
// queries into a paint that another terminal will interpret as input.
function oscRgb(data: string): string | undefined {
  if (/^#[0-9a-f]{6}$/i.test(data)) return data;
  const rgb = /^rgb:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})$/i.exec(data);
  if (rgb) return "#" + rgb.slice(1).map(c => c.repeat(2).slice(0, 2)).join("");
}

function formatOscColor(hex6: string): string {
  const r = hex6.slice(0, 2);
  const g = hex6.slice(2, 4);
  const b = hex6.slice(4, 6);
  return `rgb:${r}${r}/${g}${g}/${b}${b}`;
}

/**
 * Host-side Headless VT powered strictly by `@xterm/headless 6.0.0` PUBLIC API.
 *
 * Responsibilities:
 * - Serializes all PTY writes through an ordered queue and tracks exact uint64 byte offset.
 * - Answers terminal capability probes (`DA1/DA2/CPR` via xterm `onData`, plus
 *   `XTVERSION`, `DECRQM`, and `OSC 10/11`) directly on the host so headless/mobile
 *   sessions never deadlock.
 * - Passively observes `OSC 0/2` title, `OSC 7501` status, and private DEC modes
 *   (`?25`, `?1006`, `?9001`, `?2026`) without any private xterm ABI access.
 * - Produces universal ECMA-48 / xterm ANSI Paint snapshots restorable by ANY terminal
 *   renderer (Electron xterm.js, iOS SwiftTerm, Android xterm.js, future NSH GPU, CLI).
 */
export class HeadlessVtHost {
  private readonly terminal: HeadlessTerminal;
  private readonly osc7577Token?: string;
  private readonly clock: () => number;
  private readonly onQueryReply: (reply: string) => void;
  private readonly onTitleChange?: (title: string) => void;
  private readonly onOscStatus?: (status: OscProgramStatus) => void;
  private readonly onOscStatusCleared?: () => void;
  private readonly onOscResume?: (resume: OscResumeSpec) => void;
  private readonly onOscResumeCleared?: (pid?: number) => void;
  private readonly onBackpressureChange?: (paused: boolean) => void;
  private readonly pauseHighWaterBytes: number;
  private readonly resumeLowWaterBytes: number;

  private chain: Promise<void> = Promise.resolve();
  private queuedBytes = 0;
  private backpressurePaused = false;
  private offset: DecimalOffset = "0";
  private disposed = false;

  // Private modes tracked passively via public `registerCsiHandler(..., () => false)`
  private cursorVisible = true;
  private cursorShape?: number;
  private cursorBlink?: boolean;
  // null means the program explicitly restored the default. A resync can
  // target an already-open viewer that missed the reset in the live stream.
  private readonly dynamicColors = new Map<number, string | null>();
  private sgrMouseMode = false;
  private win32InputMode = false;
  private colorSchemeNotifyMode = false;
  private theme: NormalizedTerminalTheme;
  private title?: string;
  private readonly osc7501 = new Osc7501StateTracker();
  private readonly osc7577LastTimeByPid = new Map<number, number>();
  private oscResume?: OscResumeSpec;

  constructor(options: VtHostOptions) {
    const geom = clampGeometry(options.cols, options.rows);
    const scrollback = Math.max(
      0,
      Math.min(
        MANAGED_PTY_LIMITS.maxScrollback,
        Math.round(options.scrollback ?? MANAGED_PTY_LIMITS.defaultScrollback),
      ),
    );
    this.osc7577Token = options.osc7577Token;
    this.theme = normalizeTerminalTheme(options.theme);
    this.clock = options.clock ?? (() => Date.now());
    this.onQueryReply = options.onQueryReply;
    this.onTitleChange = options.onTitleChange;
    this.onOscStatus = options.onOscStatus;
    this.onOscStatusCleared = options.onOscStatusCleared;
    this.onOscResume = options.onOscResume;
    this.onOscResumeCleared = options.onOscResumeCleared;
    this.onBackpressureChange = options.onBackpressureChange;
    this.pauseHighWaterBytes =
      options.pauseHighWaterBytes ?? MANAGED_PTY_LIMITS.vtPauseHighWaterBytes;
    this.resumeLowWaterBytes =
      options.resumeLowWaterBytes ?? MANAGED_PTY_LIMITS.vtResumeLowWaterBytes;

    this.terminal = new headless.Terminal({
      cols: geom.cols,
      rows: geom.rows,
      scrollback,
      allowProposedApi: true,
      logLevel: "off",
    });

    this.installObserversAndQueryResponders(options.palette);
  }

  private installObserversAndQueryResponders(theme: VtHostOptions["palette"]): void {
    // 1. Native xterm responses (Primary DA, Secondary DA, CPR with real cursor position, DSR)
    this.terminal.onData((reply) => {
      if (!this.disposed && reply) {
        this.onQueryReply(reply);
      }
    });

    // 2. Title updates (OSC 0 / OSC 2)
    this.terminal.onTitleChange((rawTitle) => {
      if (this.disposed) return;
      const clean = sanitizeTerminalTitle(rawTitle);
      if (clean && clean !== this.title) {
        this.title = clean;
        this.onTitleChange?.(clean);
      }
    });

    // 3. Passive DECSET (?h) / DECRST (?l) mode observer (returns false so xterm processes normally)
    this.terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
      for (const p of params) {
        const code = Array.isArray(p) ? p[0] : p;
        if (code === 12) this.cursorBlink = true;
        else if (code === 25) this.cursorVisible = true;
        else if (code === 1006) this.sgrMouseMode = true;
        else if (code === 2031) this.colorSchemeNotifyMode = true;
        else if (code === 9001) this.win32InputMode = true;
      }
      return false;
    });
    this.terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
      for (const p of params) {
        const code = Array.isArray(p) ? p[0] : p;
        if (code === 12) this.cursorBlink = false;
        else if (code === 25) this.cursorVisible = false;
        else if (code === 1006) this.sgrMouseMode = false;
        else if (code === 2031) this.colorSchemeNotifyMode = false;
        else if (code === 9001) this.win32InputMode = false;
      }
      return false;
    });

    this.terminal.parser.registerCsiHandler({ intermediates: " ", final: "q" }, (params) => {
      const shape = params[0];
      if (params.length === 1 && typeof shape === "number" && shape >= 0 && shape <= 6) {
        this.cursorShape = shape;
      }
      return false;
    });
    this.terminal.parser.registerEscHandler({ final: "c" }, () => {
      this.cursorVisible = true;
      this.sgrMouseMode = false;
      this.win32InputMode = false;
      this.colorSchemeNotifyMode = false;
      if (this.cursorBlink !== undefined) this.cursorBlink = true;
      if (this.cursorShape !== undefined) this.cursorShape = 0;
      for (const code of this.dynamicColors.keys()) this.dynamicColors.set(code, null);
      return false;
    });

    // 3b. DSR Color Scheme Query: CSI ? 996 n -> CSI ? 997 ; 1 n (dark) | CSI ? 997 ; 2 n (light)
    this.terminal.parser.registerCsiHandler({ prefix: "?", final: "n" }, (params) => {
      const p0 = Array.isArray(params[0]) ? params[0][0] : params[0];
      if (p0 === 996 && params.length === 1) {
        const code = this.theme.colorScheme === "light" ? 2 : 1;
        this.onQueryReply(`\x1b[?997;${code}n`);
        return true;
      }
      return false;
    });

    // 4. XTVERSION: CSI > 0 q  ->  DCS > | nexting-pty ST
    this.terminal.parser.registerCsiHandler({ prefix: ">", final: "q" }, (params) => {
      const p0 = params[0];
      if (params.length === 0 || p0 === 0) {
        this.onQueryReply("\x1bP>|nexting-pty\x1b\\");
        return true;
      }
      return false;
    });

    // 5. DECRQM (Private mode request): CSI ? Ps $ p
    //    Reply: CSI ? Ps ; Pm $ y  (1=set, 2=reset, 0=not recognized)
    this.terminal.parser.registerCsiHandler(
      { prefix: "?", intermediates: "$", final: "p" },
      (params) => {
        const p0 = Array.isArray(params[0]) ? params[0][0] : params[0];
        if (typeof p0 !== "number") return false;
        let pm = 0;
        const m = this.terminal.modes;
        switch (p0) {
          case 1:
            pm = m.applicationCursorKeysMode ? 1 : 2;
            break;
          case 6:
            pm = m.originMode ? 1 : 2;
            break;
          case 7:
            pm = m.wraparoundMode ? 1 : 2;
            break;
          case 25:
            pm = this.cursorVisible ? 1 : 2;
            break;
          case 45:
            pm = m.reverseWraparoundMode ? 1 : 2;
            break;
          case 1000:
            pm = m.mouseTrackingMode === "vt200" ? 1 : 2;
            break;
          case 1002:
            pm = m.mouseTrackingMode === "drag" ? 1 : 2;
            break;
          case 1003:
            pm = m.mouseTrackingMode === "any" ? 1 : 2;
            break;
          case 1004:
            pm = m.sendFocusMode ? 1 : 2;
            break;
          case 1006:
            pm = this.sgrMouseMode ? 1 : 2;
            break;
          case 1049:
            pm = this.terminal.buffer.active.type === "alternate" ? 1 : 2;
            break;
          case 2004:
            pm = m.bracketedPasteMode ? 1 : 2;
            break;
          case 2026:
            pm = m.synchronizedOutputMode ? 1 : 2;
            break;
          case 2031:
            pm = this.colorSchemeNotifyMode ? 1 : 2;
            break;
          case 9001:
            pm = this.win32InputMode ? 1 : 2;
            break;
          default:
            pm = 0;
        }
        this.onQueryReply(`\x1b[?${p0};${pm}$y`);
        return true;
      },
    );

    // Pi asks for each ANSI colour separately. Answer only the same single
    // index queries the session strips from the viewer-bound stream.
    if (theme) {
      this.terminal.parser.registerOscHandler(4, (data) => {
        const index = /^([0-9]|1[0-5]);\?$/.exec(data)?.[1];
        if (index === undefined) return false;
        const key = ansiKeys[Number(index)];
        if (!key) return false;
        const color = theme[key];
        this.onQueryReply("\x1b]4;" + index + ";" + formatOscColor(color.slice(1)) + "\x1b\\");
        return true;
      });
    }

    // Dynamic foreground, background and cursor colours survive reattaching.
    for (const code of [10, 11, 12]) {
      this.terminal.parser.registerOscHandler(code, (data) => {
        if (code !== 12 && (data === "?" || (code === 10 && data === "?;?"))) {
          // A running program's dynamic colour wins until it issues OSC 110/111 or RIS.
          for (const index of data === "?;?" ? [10, 11] : [code]) {
            const color = this.dynamicColors.get(index)?.slice(1) ??
              (index === 10 ? this.theme.fgRgb : this.theme.bgRgb);
            this.onQueryReply("\x1b]" + index + ";" + formatOscColor(color) + "\x1b\\");
          }
          return true;
        }
        const color = oscRgb(data);
        if (color) this.dynamicColors.set(code, color);
        return false;
      });
      this.terminal.parser.registerOscHandler(100 + code, () => {
        this.dynamicColors.set(code, null);
        return false;
      });
    }

    // 7. OSC 7501 Program Status Protocol (rev 0.4): capability probe + passive state tracking
    this.terminal.parser.registerOscHandler(7501, (data) => {
      if (this.disposed) return true;
      if (data === "?") {
        this.onQueryReply(OSC7501_CAPABILITY_REPLY);
        return true;
      }
      const report = parseOsc7501Report(data, this.clock());
      if (!report) return true;
      const prevActive = this.osc7501.resolveActive();
      const nextActive = this.osc7501.apply(report);
      if (report.action === "status") {
        if (nextActive) {
          this.onOscStatus?.(nextActive);
        }
      } else if (nextActive === undefined) {
        if (prevActive !== undefined) {
          this.onOscStatusCleared?.();
        }
      } else if (!sameOscProgramStatus(prevActive, nextActive)) {
        this.onOscStatus?.(nextActive);
      }
      return true;
    });

    // 8. OSC 7577 Program Resume Protocol: passive authenticated observation (no query/reply)
    this.terminal.parser.registerOscHandler(7577, (data) => {
      if (this.disposed) return true;
      // Per spec, OSC 7577 ; ? ST is reserved and MUST be ignored with no reply.
      if (data === "?" || !this.osc7577Token) return true;
      const nowMs = this.clock();
      const result = parseOsc7577Report(data, {
        token: this.osc7577Token,
        nowSec: Math.floor(nowMs / 1000),
        lastTimeByPid: this.osc7577LastTimeByPid,
      });
      switch (result.verdict) {
        case "accept": {
          this.recordOsc7577Time(result.pid, result.time);
          const resume: OscResumeSpec = {
            pid: result.pid,
            argv: result.argv,
            ...(result.cwd !== undefined ? { cwd: result.cwd } : {}),
            reportedAt: nowMs,
          };
          this.oscResume = resume;
          this.onOscResume?.(resume);
          break;
        }
        case "clear": {
          this.recordOsc7577Time(result.pid, result.time);
          if (this.oscResume && this.oscResume.pid === result.pid) {
            this.oscResume = undefined;
            this.onOscResumeCleared?.(result.pid);
          }
          break;
        }
        case "reject": {
          // Strict parse failure removes existing resume record owned by that PID.
          if (this.oscResume && this.oscResume.pid === result.pid) {
            this.oscResume = undefined;
            this.onOscResumeCleared?.(result.pid);
          }
          break;
        }
        case "ignore":
          break;
      }
      return true;
    });
  }

  private recordOsc7577Time(pid: number, time: number): void {
    if (
      !this.osc7577LastTimeByPid.has(pid) &&
      this.osc7577LastTimeByPid.size >= MAX_OSC7577_TRACKED_PIDS
    ) {
      const oldestKey = this.osc7577LastTimeByPid.keys().next().value;
      if (oldestKey !== undefined) {
        this.osc7577LastTimeByPid.delete(oldestKey);
      }
    }
    this.osc7577LastTimeByPid.set(pid, time);
  }

  get currentTheme(): Readonly<NormalizedTerminalTheme> {
    return this.theme;
  }

  /**
   * Update the host's reported terminal color scheme & OSC 10/11 RGB palette.
   * When the running CLI subscribed to DECSET 2031 (`CSI ? 2031 h`) and the
   * light/dark polarity changed, pushes an unsolicited `CSI ? 997 ; 1|2 n`
   * color-scheme notification so TUIs can re-theme in place without restart.
   */
  setTheme(next: TerminalThemeSpec): void {
    if (this.disposed) return;
    const prevScheme = this.theme.colorScheme;
    const normalized = normalizeTerminalTheme(next);
    this.theme = normalized;
    if (this.colorSchemeNotifyMode && normalized.colorScheme !== prevScheme) {
      const code = normalized.colorScheme === "light" ? 2 : 1;
      this.onQueryReply(`\x1b[?997;${code}n`);
    }
  }

  get cols(): number {
    return this.terminal.cols;
  }

  get rows(): number {
    return this.terminal.rows;
  }

  get currentOffset(): DecimalOffset {
    return this.offset;
  }

  get currentTitle(): string | undefined {
    return this.title;
  }

  get currentOscStatus(): OscProgramStatus | undefined {
    return this.osc7501.resolveActive();
  }

  get currentOscRecords(): ReadonlyMap<string, OscProgramStatus> {
    return this.osc7501.records;
  }

  get currentOscResume(): OscResumeSpec | undefined {
    return this.oscResume;
  }

  get bracketedPasteMode(): boolean {
    if (this.disposed) return false;
    return Boolean(this.terminal.modes.bracketedPasteMode);
  }

  clearOscStatus(): boolean {
    return this.osc7501.clearAll();
  }

  pruneTransientOscStatusOnExit(): {
    changed: boolean;
    active: OscProgramStatus | undefined;
    cleared: boolean;
  } {
    return this.osc7501.pruneTransientOnExit();
  }

  clearOscResume(expectedPid?: number): boolean {
    if (!this.oscResume) return false;
    if (expectedPid !== undefined && this.oscResume.pid !== expectedPid) {
      return false;
    }
    this.oscResume = undefined;
    return true;
  }

  private updateBackpressure(deltaQueued: number): void {
    this.queuedBytes = Math.max(0, this.queuedBytes + deltaQueued);
    if (!this.backpressurePaused && this.queuedBytes >= this.pauseHighWaterBytes) {
      this.backpressurePaused = true;
      this.onBackpressureChange?.(true);
    } else if (this.backpressurePaused && this.queuedBytes <= this.resumeLowWaterBytes) {
      this.backpressurePaused = false;
      this.onBackpressureChange?.(false);
    }
  }

  /**
   * Feed raw PTY output bytes through the serialized VT queue.
   * Resolves with the exact `[offset, nextOffset)` assigned to `viewerBytes`
   * (note: offset advances by `trackedByteLength`, matching what subscribers receive).
   */
  ingest(
    rawPtyBytes: Uint8Array,
    trackedByteLength = rawPtyBytes.length,
  ): Promise<{ offset: DecimalOffset; nextOffset: DecimalOffset }> {
    if (this.disposed) {
      return Promise.resolve({ offset: this.offset, nextOffset: this.offset });
    }
    this.updateBackpressure(rawPtyBytes.length);
    const work = this.chain.then(
      () =>
        new Promise<{ offset: DecimalOffset; nextOffset: DecimalOffset }>((resolve) => {
          if (this.disposed) {
            this.updateBackpressure(-rawPtyBytes.length);
            resolve({ offset: this.offset, nextOffset: this.offset });
            return;
          }
          const start = this.offset;
          const next = addDecimalOffset(start, trackedByteLength);
          this.terminal.write(rawPtyBytes, () => {
            this.offset = next;
            this.updateBackpressure(-rawPtyBytes.length);
            resolve({ offset: start, nextOffset: next });
          });
        }),
    );
    this.chain = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }

  resize(cols: number, rows: number): Promise<{ cols: number; rows: number }> {
    const geom = clampGeometry(cols, rows);
    const work = this.chain.then(() => {
      if (
        !this.disposed &&
        (this.terminal.cols !== geom.cols || this.terminal.rows !== geom.rows)
      ) {
        this.terminal.resize(geom.cols, geom.rows);
      }
      return { cols: this.terminal.cols, rows: this.terminal.rows };
    });
    this.chain = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }

  /**
   * Capture a byte-exact universal ANSI Paint snapshot inside the serialized queue
   * barrier so `cutOffset` aligns with zero gap and zero duplication against live frames.
   */
  capturePaint(options?: { historyLines?: number }): Promise<CapturedPaint> {
    const work = this.chain.then(() => this.capturePaintSync(options));
    this.chain = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }

  /** Bound work by physical rows even when returning soft-wrapped logical lines. */
  readScreenText(maxLines = 200, options?: { unwrapWrapped?: boolean }): Promise<string[]> {
    const work = this.chain.then(() => {
      if (this.disposed) return [];
      const buf = this.terminal.buffer.active;
      const total = buf.length;
      const start = Math.max(0, total - Math.max(1, maxLines));
      const lines: string[] = [];
      for (let y = start; y < total; y++) {
        const line = buf.getLine(y);
        if (!line) continue;
        if (options?.unwrapWrapped && line.isWrapped) {
          // Don't return an orphaned suffix when the read starts mid-line.
          if (lines.length) lines[lines.length - 1] += line.translateToString(true);
        } else {
          lines.push(line.translateToString(true));
        }
      }
      // Trim trailing empty lines
      while (lines.length > 0 && lines[lines.length - 1] === "") {
        lines.pop();
      }
      return lines;
    });
    this.chain = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }

  private capturePaintSync(options?: { historyLines?: number }): CapturedPaint {
    const cols = this.terminal.cols;
    const rows = this.terminal.rows;
    if (this.disposed) {
      return {
        cols,
        rows,
        cutOffset: this.offset,
        paint: "",
        paintBytes: new Uint8Array(0),
        altScreen: false,
      };
    }

    const maxHistory = Math.max(
      0,
      Math.min(
        MANAGED_PTY_LIMITS.maxScrollback,
        Math.round(options?.historyLines ?? MANAGED_PTY_LIMITS.defaultScrollback),
      ),
    );
    const activeIsAlt = this.terminal.buffer.active.type === "alternate";
    let out = "";

    // 1. Clean baseline: reset SGR, ensure normal buffer, hide cursor during paint,
    //    reset scroll region, clear screen + scrollback, home cursor, enable auto-wrap.
    out += "\x1b[0m\x1b[?1049l\x1b[?25l\x1b[r\x1b[2J\x1b[3J\x1b[H\x1b[?7h";

    // 2. Serialize Normal buffer (scrollback up to maxHistory + viewport)
    out += this.serializeNormalBuffer(this.terminal.buffer.normal, cols, rows, maxHistory);

    // 3. Position normal cursor cleanly and reset pen
    const normalBuf = this.terminal.buffer.normal;
    out += `\x1b[0m\x1b[${normalBuf.cursorY + 1};${Math.min(cols, normalBuf.cursorX + 1)}H`;

    // 4. If alternate screen is active, enter alt buffer (?1049h saves normal cursor)
    //    and paint every alternate viewport row using explicit CUP positioning so bottom-right
    //    writes never trigger unintended scrolling.
    if (activeIsAlt) {
      out += "\x1b[?1049h\x1b[2J\x1b[H";
      const altBuf = this.terminal.buffer.alternate;
      out += this.serializeFixedViewport(altBuf, cols, rows);
      out += `\x1b[0m\x1b[${altBuf.cursorY + 1};${Math.min(cols, altBuf.cursorX + 1)}H`;
    }

    // 5. Restore terminal modes
    out += this.serializeModes();

    // 6. Restore title & active OSC 7501 status (never emit a probe `?` or OSC 7577)
    if (this.title) {
      out += `\x1b]0;${this.title}\x07`;
    }
    const activeOscStatus = this.osc7501.resolveActive();
    if (activeOscStatus) {
      out += encodeOsc7501Sequence(activeOscStatus);
    }

    const paintBytes = Buffer.from(out, "utf8");
    return {
      cols,
      rows,
      cutOffset: this.offset,
      paint: out,
      paintBytes,
      altScreen: activeIsAlt,
      ...(this.title ? { title: this.title } : {}),
      ...(activeOscStatus ? { oscStatus: activeOscStatus } : {}),
    };
  }

  private serializeNormalBuffer(
    buf: IBuffer,
    cols: number,
    rows: number,
    maxHistory: number,
  ): string {
    const cellBuf = buf.getNullCell();
    const startY = Math.max(0, buf.baseY - maxHistory);
    const viewportEnd = Math.min(buf.length - 1, buf.baseY + rows - 1);

    // When there is scrollback (startY < buf.baseY), emit all lines through
    // viewportEnd so the destination terminal scrolls the exact count into scrollback.
    // When there is NO scrollback (startY === 0 && buf.baseY === 0), we can stop at
    // the last non-empty viewport row (or cursorY) so we don't emit trailing blank lines.
    let endY = viewportEnd;
    if (startY === 0 && buf.baseY === 0) {
      let lastNonEmpty = -1;
      for (let y = viewportEnd; y >= 0; y--) {
        const line = buf.getLine(y);
        if (line && findLastSignificantCol(line, cols, cellBuf) >= 0) {
          lastNonEmpty = y;
          break;
        }
      }
      endY = lastNonEmpty;
    }

    if (endY < startY) return "";

    let out = "";
    let sgr = DEFAULT_SGR;
    for (let y = startY; y <= endY; y++) {
      const line = buf.getLine(y);
      const nextLine = y < endY ? buf.getLine(y + 1) : undefined;
      const nextWrapped = Boolean(nextLine?.isWrapped);

      if (line) {
        // When the next line is wrapped, check if next line starts with a width-2 char
        // that wrapped from column cols-1; otherwise pad full width to guarantee wrap.
        let fullWidth = false;
        if (nextWrapped && nextLine) {
          const nextFirst = nextLine.getCell(0, cellBuf);
          const nextFirstWidth = nextFirst?.getWidth() ?? 1;
          const lastSig = findLastSignificantCol(line, cols, cellBuf);
          // If line ends at cols-2 and next char is width-2, writing up to cols-2 + next char wraps cleanly.
          // If line fills cols or next char is width-1, emit full width so pending-wrap triggers.
          fullWidth = !(nextFirstWidth === 2 && lastSig === cols - 2);
        }
        const serialized = serializeLine(line, cols, cellBuf, sgr, fullWidth);
        out += serialized.text;
        sgr = serialized.sgr;
      }

      if (y < endY && !nextWrapped) {
        if (!sameSgr(sgr, DEFAULT_SGR)) {
          out += "\x1b[0m";
          sgr = DEFAULT_SGR;
        }
        out += "\r\n";
      }
    }

    if (!sameSgr(sgr, DEFAULT_SGR)) {
      out += "\x1b[0m";
    }
    return out;
  }

  private serializeFixedViewport(buf: IBuffer, cols: number, rows: number): string {
    const cellBuf = buf.getNullCell();
    let out = "";
    let sgr = DEFAULT_SGR;
    const limitRows = Math.min(rows, buf.length);
    for (let r = 0; r < limitRows; r++) {
      const line = buf.getLine(r);
      if (!line) continue;
      const lastSig = findLastSignificantCol(line, cols, cellBuf);
      if (lastSig < 0) continue;
      if (!sameSgr(sgr, DEFAULT_SGR)) {
        out += "\x1b[0m";
        sgr = DEFAULT_SGR;
      }
      out += `\x1b[${r + 1};1H`;
      const serialized = serializeLine(line, cols, cellBuf, sgr, false);
      out += serialized.text;
      sgr = serialized.sgr;
    }
    if (!sameSgr(sgr, DEFAULT_SGR)) {
      out += "\x1b[0m";
    }
    return out;
  }

  private serializeModes(): string {
    const m = this.terminal.modes;
    let out = "";
    if (m.applicationCursorKeysMode) out += "\x1b[?1h";
    if (m.applicationKeypadMode) out += "\x1b[?66h";
    if (m.insertMode) out += "\x1b[4h";
    if (m.originMode) out += "\x1b[?6h";
    if (!m.wraparoundMode) out += "\x1b[?7l";
    if (m.reverseWraparoundMode) out += "\x1b[?45h";
    if (m.bracketedPasteMode) out += "\x1b[?2004h";
    if (m.sendFocusMode) out += "\x1b[?1004h";

    if (m.mouseTrackingMode === "x10") out += "\x1b[?9h";
    else if (m.mouseTrackingMode === "vt200") out += "\x1b[?1000h";
    else if (m.mouseTrackingMode === "drag") out += "\x1b[?1002h";
    else if (m.mouseTrackingMode === "any") out += "\x1b[?1003h";

    if (this.sgrMouseMode) out += "\x1b[?1006h";
    if (this.win32InputMode) out += "\x1b[?9001h";
    for (const [code, color] of this.dynamicColors) {
      out += color === null
        ? "\x1b]" + (code + 100) + "\x1b\\"
        : "\x1b]" + code + ";" + color + "\x1b\\";
    }
    if (this.cursorBlink !== undefined) out += this.cursorBlink ? "\x1b[?12h" : "\x1b[?12l";
    if (this.cursorShape !== undefined) out += "\x1b[" + this.cursorShape + " q";
    out += this.cursorVisible ? "\x1b[?25h" : "\x1b[?25l";
    return out;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.terminal.dispose();
  }
}
