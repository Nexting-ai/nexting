// Stateful filter for the pty-output → local-terminal path. While a manual
// session-title override exists, child OSC 0/2 (window/tab title) sequences
// are swallowed and re-emitted with the override title, so the CLI's periodic
// auto-titles never clobber a phone rename in the Ghostty tab. Everything else
// passes through byte-identical. Pure string in/out — fully unit-testable.

const OSC = "\x1b]";
const HOLD_CAP = 4096;

export type TabTitleFilter = {
  /** Set (or replace) the manual title. Empty-after-sanitize clears. */
  set: (title: string) => void;
  clear: () => void;
  /** One immediate title sequence for the override ("" when none). */
  applySequence: () => string;
  /** set() + applySequence() in one call — the rename-landing idiom. */
  apply: (title: string) => string;
  /** Process one pty output chunk; returns what the local terminal may see. */
  push: (chunk: string) => string;
};

/** Titles cross JSON/WS frames; strip C0/C1/DEL so a title can never inject. */
function sanitize(title: string): string {
  return title.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
}

/** Leading non-letter/non-number run (spinner glyphs like ✳ / braille) ≤ 8.
 * Control chars are excluded — re-emitting a raw ESC/BEL prefix would inject
 * into the terminal stream we are rewriting. */
function spinnerPrefix(payload: string): string {
  const m = payload.match(/^[^\p{L}\p{N}\u0000-\u001f\u007f-\u009f]{1,8}/u);
  return m ? m[0] : "";
}

export function createTabTitleFilter(): TabTitleFilter {
  let override: string | null = null;
  let held = "";
  const apply = (title: string): string => {
    const clean = sanitize(title);
    override = clean.length > 0 ? clean : null;
    return override ? `${OSC}0;${override}\x07` : "";
  };
  return {
    set(title) {
      apply(title);
    },
    clear() {
      override = null;
    },
    applySequence() {
      return override ? `${OSC}0;${override}\x07` : "";
    },
    apply,
    push(chunk) {
      // Hot-path fast return: with no override the filter's only job is
      // byte-transparency, which needs no scanning or copying at all (even a
      // chunk-split OSC forwards correctly as two halves).
      if (override === null && held === "") return chunk;
      const data = held + chunk;
      held = "";
      let out = "";
      let i = 0;
      while (i < data.length) {
        const s = data.indexOf(OSC, i);
        if (s === -1) {
          let tail = data.slice(i);
          if (tail.endsWith("\x1b")) {
            held = "\x1b";
            tail = tail.slice(0, -1);
          }
          out += tail;
          break;
        }
        out += data.slice(i, s);
        const bel = data.indexOf("\x07", s + 2);
        const st = data.indexOf("\x1b\\", s + 2);
        let end = -1;
        let tlen = 0;
        if (bel !== -1 && (st === -1 || bel < st)) {
          end = bel;
          tlen = 1;
        } else if (st !== -1) {
          end = st;
          tlen = 2;
        }
        if (end === -1) {
          // Unterminated OSC (possibly split across chunks): hold it back, but
          // never let a broken child stall terminal output forever.
          held = data.slice(s);
          if (held.length > HOLD_CAP) {
            out += held;
            held = "";
          }
          break;
        }
        const body = data.slice(s + 2, end);
        const semi = body.indexOf(";");
        const code = semi === -1 ? body : body.slice(0, semi);
        const payload = semi === -1 ? "" : body.slice(semi + 1);
        if (override && (code === "0" || code === "2")) {
          out += `${OSC}${code};${spinnerPrefix(payload)}${override}${data.slice(end, end + tlen)}`;
        } else {
          out += data.slice(s, end + tlen);
        }
        i = end + tlen;
      }
      return out;
    },
  };
}
