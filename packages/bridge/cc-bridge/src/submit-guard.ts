// Phone→PTY input must not deliver "message text" and the submitting Enter in
// the SAME stdin chunk. Claude Code's Ink TUI treats a large multi-byte burst
// (e.g. a ~200-char CJK message) arriving in one data event as a PASTE, and a
// CR embedded in a paste is inserted as a newline — the text lands in the
// composer but is never submitted (verified empirically against claude 2.1.170:
// ASCII+"\r" one-chunk submits, long-CJK+"\r" one-chunk does NOT; splitting the
// trailing "\r" into its own delayed write always submits).
//
// This wrapper splits injected input on "\r": each text segment is written
// first, then the CR follows as its own keystroke after a short delay. Writes
// are serialized through a promise chain so rapid successive messages keep
// their order. Pure pass-through for anything without a CR (mouse/escape
// sequences, pastes without Enter) and for a lone "\r" — so wiring it into a
// path that also carries raw keystrokes adds no typing latency.

/** Delay between a text segment and its submitting CR. Claude's paste detector
 * groups input arriving within ~one frame; 150ms is comfortably outside it. */
const SUBMIT_DELAY_MS = 150;
/** Small gap before the NEXT segment after a CR, so multi-message flushes
 * (ready-gate queue joins) don't glue segment N+1 onto segment N's Enter. */
const INTER_SEGMENT_DELAY_MS = 30;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Wrap a raw pty write so phone-injected "text\r" submits reliably. */
export function createSubmitSafeWriter(
  write: (data: string) => boolean | void,
  delayMs = SUBMIT_DELAY_MS,
): (
  data: string,
  mayWrite?: () => boolean | Promise<boolean>,
) => Promise<boolean> {
  let chain: Promise<void> = Promise.resolve();
  return (data: string, mayWrite?: () => boolean | Promise<boolean>) => {
    const result = chain
      .then(async () => {
        const checkedWrite = async (chunk: string) => {
          // Local predicates run without yielding between validation and write.
          // IPC predicates deliberately ask the owning hub again for each chunk.
          const allowed = mayWrite?.() ?? true;
          if (!(typeof allowed === "boolean" ? allowed : await allowed))
            return false;
          return write(chunk) !== false;
        };
        // Fast path: single keystroke (incl. a bare Enter) or CR-free data.
        if (data.length <= 1 || !data.includes("\r")) {
          return checkedWrite(data);
        }
        const segments = data.split("\r");
        for (let i = 0; i < segments.length; i++) {
          if (segments[i] && !(await checkedWrite(segments[i]))) return false;
          if (i < segments.length - 1) {
            await sleep(delayMs);
            if (!(await checkedWrite("\r"))) return false;
            if (i < segments.length - 2 || segments[segments.length - 1])
              await sleep(INTER_SEGMENT_DELAY_MS);
          }
        }
        return true;
      })
      .catch(() => false);
    chain = result.then(() => undefined);
    return result;
  };
}
