// Before a phone/Next send is typed into a Nexting-owned pty: the same
// "never type into an open question/dialog or over leftover input" rule the
// official-window path enforces for existing sessions.
//
// Questions: the prompt detector's structured, current state is the only
// authority. Screen-text dialog heuristics are NOT used here — the rendered
// pty tail includes conversation scrollback, and an answer that merely
// mentions "Allow" / "Deny" or "Do you want to proceed" would block every
// send until it scrolled away.

import { officialTuiComposerDraft } from "./host-terminal-inject.js";
import { renderScreenCells } from "./vt-render.js";

export type PtyInputBlock = "question" | "composer-dirty";

/** Rows at the bottom of the current frame that can hold the composer and
 * its chrome (rule lines, mode hint, queued-message hint). */
const COMPOSER_REGION_ROWS = 8;

export function ptyInputBlocker(input: {
  /** Prompt detector has an unresolved permission/selection/plan prompt. */
  activePrompt: boolean;
  /** Raw pty output tail (escape sequences intact), when known. */
  rawOutput: string | null;
  /** Leftover input is only possible where a local keyboard exists (shim
   * terminals); phone-started ptys only ever receive whole phone lines. */
  checkComposer: boolean;
}): PtyInputBlock | null {
  if (input.activePrompt) return "question";
  if (!input.checkComposer || !input.rawOutput) return null;
  return composerHasDraft(input.rawOutput) ? "composer-dirty" : null;
}

/** True when the composer row of the CURRENT frame holds typed text — not
 * Claude's faint suggestion placeholder, not scrollback. */
export function composerHasDraft(rawOutput: string): boolean {
  let cells: { lines: string[]; dim: boolean[][] };
  try {
    cells = renderScreenCells(rawOutput);
  } catch {
    return false;
  }
  let end = cells.lines.length;
  while (end > 0 && !cells.lines[end - 1]!.trim()) end -= 1;
  const start = Math.max(0, end - COMPOSER_REGION_ROWS);
  const region = cells.lines.slice(start, end);
  const draft = officialTuiComposerDraft(region.join("\n"));
  if (!draft) return false;
  for (let r = region.length - 1; r >= 0; r--) {
    const line = region[r]!;
    const marker = line.search(/[❯>]/);
    if (marker < 0 || line.slice(0, marker).trim()) continue;
    if (!line.slice(marker + 1).trim().startsWith(draft.slice(0, 1))) continue;
    const dims = cells.dim[start + r] ?? [];
    // Typed text is drawn normally; the suggestion is faint end to end.
    for (let c = marker + 1; c < line.length; c++) {
      if (line[c] !== " " && !dims[c]) return true;
    }
    return false;
  }
  return true;
}
