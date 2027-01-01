/**
 * Stateful streaming filter that strips terminal capability queries already
 * answered by the host PTY daemon, so downstream viewer emulators (xterm.js,
 * SwiftTerm, CLI attach terminals) never emit duplicate query replies back into
 * the PTY stdin.
 *
 * Stripped queries (chunk-boundary safe):
 *   - Primary DA:    ESC [ c   | ESC [ 0 c
 *   - Secondary DA:  ESC [ > c | ESC [ > 0 c
 *   - CPR:           ESC [ 6 n
 *   - DSR status:    ESC [ 5 n
 *   - XTVERSION:     ESC [ > q | ESC [ > 0 q
 *   - DECRQM:        ESC [ ? <digits> $ p  |  ESC [ <digits> $ p
 *   - OSC 10/11 ?:   ESC ] 10 ; ? (BEL | ST)  |  ESC ] 11 ; ? (BEL | ST)
 *   - OSC 7501 ?:    ESC ] 7501 ; ? (BEL | ST)
 */

const EXACT_QUERIES: ReadonlyArray<string> = [
  "\x1b[c",
  "\x1b[0c",
  "\x1b[>c",
  "\x1b[>0c",
  "\x1b[6n",
  "\x1b[5n",
  "\x1b[?996n",
  "\x1b[>q",
  "\x1b[>0q",
  "\x1b]10;?\x07",
  "\x1b]10;?\x1b\\",
  "\x1b]10;?;?\x07",
  "\x1b]10;?;?\x1b\\",
  "\x1b]11;?\x07",
  "\x1b]11;?\x1b\\",
  "\x1b]7501;?\x07",
  "\x1b]7501;?\x1b\\",
];

// Single-index queries only. Combined requests or palette writes must pass through.
const ANSI_QUERY = /^\x1b\]4;(?:[0-9]|1[0-5]);\?(?:\x07|\x1b\\)/;
const ANSI_PREFIX = /^\x1b\]4(?:;(?:[0-9]|1[0-5])?(?:;\??\x1b?)?)?$/;
const DECRQM_RE = /^\x1b\[\??[0-9]{1,5}\$p/;
const DECRQM_PREFIX_RE = /^\x1b(?:\[(?:\??(?:[0-9]{0,5}\$?)?)?)?$/;
const MAX_HOLD_LEN = 24;

function isPotentialPrefix(tail: string): boolean {
  if (!tail || tail.length > MAX_HOLD_LEN || tail[0] !== "\x1b") return false;
  if (DECRQM_PREFIX_RE.test(tail)) return true;
  for (const seq of EXACT_QUERIES) {
    if (seq.startsWith(tail)) return true;
  }
  return false;
}

export class TerminalQueryStripper {
  private pending = "";

  constructor(private readonly answerAnsiPalette = false) {}

  push(chunk: string): string {
    if (!chunk) return "";
    const input = this.pending + chunk;
    this.pending = "";
    let out = "";
    let i = 0;

    while (i < input.length) {
      const esc = input.indexOf("\x1b", i);
      if (esc === -1) {
        out += input.slice(i);
        break;
      }
      if (esc > i) {
        out += input.slice(i, esc);
      }

      const rest = input.slice(esc);

      // 1. Exact known query match
      let matchedLen = 0;
      for (const seq of EXACT_QUERIES) {
        if (rest.startsWith(seq)) {
          matchedLen = seq.length;
          break;
        }
      }
      if (!matchedLen && this.answerAnsiPalette) matchedLen = ANSI_QUERY.exec(rest)?.[0].length ?? 0;
      if (matchedLen > 0) {
        i = esc + matchedLen;
        continue;
      }

      // 2. DECRQM pattern: ESC [ ? <digits> $ p or ESC [ <digits> $ p
      const decrqm = DECRQM_RE.exec(rest);
      if (decrqm) {
        i = esc + decrqm[0].length;
        continue;
      }

      // 3. Could the remainder at the end of this chunk be an incomplete query?
      if (rest.length <= MAX_HOLD_LEN &&
          (isPotentialPrefix(rest) || (this.answerAnsiPalette && ANSI_PREFIX.test(rest)))) {
        this.pending = rest;
        break;
      }

      // Not a query we strip: emit the ESC byte and keep scanning.
      out += "\x1b";
      i = esc + 1;
    }

    return out;
  }

  flush(): string {
    const rest = this.pending;
    this.pending = "";
    return rest;
  }
}
