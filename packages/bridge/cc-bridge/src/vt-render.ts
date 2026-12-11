// Minimal VT screen renderer. Replays the cursor-positioning escape sequences a
// rich TUI (Claude Code's AskUserQuestion menu) emits into a 2D character grid,
// so a downstream LINE-based parser sees the same layout the user sees on screen.
//
// Why: the engine draws option menus with absolute cursor moves (CHA `\e[6G`,
// cursor-down `\e[1B`, CR) instead of literal spaces + newlines. Plain ANSI-
// stripping then collapses "2.<col-6>Blue" into "2.Blue" and concatenates rows,
// so the menu can't be parsed. Rendering reconstructs the real grid.
//
// Only the subset the engine uses is handled; SGR colors, mode set/reset, scroll
// region, and OSC are skipped. Used as a FALLBACK by prompt-detector when plain
// stripAnsi parsing fails — it never replaces the working path.

const MAX_ROWS = 4000;
const MAX_COLS = 600;

export function renderScreen(input: string): string {
  return renderGrid(input).lines.join("\n");
}

/** Rendered rows plus, per cell, whether it was drawn faint/dim (SGR 2) —
 * Claude draws its empty-composer suggestion that way. */
export function renderScreenCells(input: string): { lines: string[]; dim: boolean[][] } {
  return renderGrid(input);
}

function renderGrid(input: string): { lines: string[]; dim: boolean[][] } {
  const grid: string[][] = [];
  const dimGrid: boolean[][] = [];
  let dim = false;
  let row = 0;
  let col = 0;

  const ensureRow = (r: number) => {
    while (grid.length <= r) grid.push([]);
    while (dimGrid.length <= r) dimGrid.push([]);
  };
  // Cursor-up past the top of the grid (e.g. `\e[1A` at row 0 during a repaint)
  // leaves row/col negative; every grid accessor must clamp before reading, or
  // grid[-1] is undefined and the throw takes the whole hub down.
  const clampCursor = () => {
    if (row < 0) row = 0;
    if (col < 0) col = 0;
  };
  const put = (ch: string) => {
    clampCursor();
    if (row >= MAX_ROWS || col >= MAX_COLS) return;
    ensureRow(row);
    const line = grid[row];
    const dims = dimGrid[row];
    while (line.length < col) line.push(" ");
    while (dims.length < col) dims.push(false);
    line[col] = ch;
    dims[col] = dim;
    col += 1;
  };
  const eraseLine = (mode: number) => {
    clampCursor();
    if (row >= MAX_ROWS) return;
    ensureRow(row);
    const line = grid[row];
    const dims = dimGrid[row];
    if (mode === 1) {
      for (let c = 0; c <= col && c < line.length; c++) { line[c] = " "; dims[c] = false; }
    } else if (mode === 2) {
      line.length = 0;
      dims.length = 0;
    } else {
      line.length = Math.min(line.length, col); // 0: cursor → end of line
      dims.length = Math.min(dims.length, col);
    }
  };

  let i = 0;
  const n = input.length;
  while (i < n) {
    const ch = input[i];

    if (ch === "\x1b") {
      const next = input[i + 1];
      if (next === "[") {
        // CSI: ESC [ params... final
        let j = i + 2;
        let params = "";
        while (j < n && /[0-9;?]/.test(input[j])) {
          params += input[j];
          j += 1;
        }
        const final = input[j];
        const parts = params.replace("?", "").split(";");
        const p0 = parts[0] === "" ? NaN : parseInt(parts[0], 10);
        const p1 =
          parts[1] === "" || parts[1] === undefined
            ? NaN
            : parseInt(parts[1], 10);
        const d = Number.isNaN(p0) ? 1 : p0;
        switch (final) {
          case "A":
            row -= d;
            break;
          case "B":
            row += d;
            break;
          case "C":
            col += d;
            break;
          case "D":
            col -= d;
            break;
          case "G":
            col = (Number.isNaN(p0) ? 1 : p0) - 1;
            break; // CHA, 1-based
          case "H":
          case "f": {
            row = (Number.isNaN(p0) ? 1 : p0) - 1;
            col = (Number.isNaN(p1) ? 1 : p1) - 1;
            break;
          }
          case "K":
            eraseLine(Number.isNaN(p0) ? 0 : p0);
            break;
          case "J": {
            const m = Number.isNaN(p0) ? 0 : p0;
            if (m === 2) {
              grid.length = 0;
              dimGrid.length = 0;
              row = 0;
              col = 0;
            } else if (m === 0) {
              clampCursor(); // negative row → Invalid array length below
              grid.length = Math.min(grid.length, row + 1);
              dimGrid.length = Math.min(dimGrid.length, row + 1);
              eraseLine(0);
            }
            break;
          }
          case "m":
            // Only faint/dim is tracked: 2 sets it; 0/empty and 22 clear it.
            {
              const codes = params.split(";").map((part) => (part === "" ? 0 : parseInt(part, 10)));
              for (let k = 0; k < codes.length; k++) {
                const code = codes[k];
                // 38/48/58;5;n and ;2;r;g;b are colors, not attributes.
                if (code === 38 || code === 48 || code === 58) {
                  k += codes[k + 1] === 5 ? 2 : codes[k + 1] === 2 ? 4 : 0;
                  continue;
                }
                if (code === 2) dim = true;
                else if (code === 0 || code === 22) dim = false;
              }
            }
            break;
          // mode(h/l), scroll-region(r), device(c), etc: cursor unchanged.
          default:
            break;
        }
        i = j + 1;
        continue;
      }
      if (next === "]") {
        // OSC: ESC ] ... terminated by BEL or ST (ESC \)
        let j = i + 2;
        while (
          j < n &&
          input[j] !== "\x07" &&
          !(input[j] === "\x1b" && input[j + 1] === "\\")
        ) {
          j += 1;
        }
        i = input[j] === "\x1b" ? j + 2 : j + 1;
        continue;
      }
      // other ESC x (charset select, keypad mode, …): skip the 1-char selector.
      i += 2;
      continue;
    }

    if (ch === "\r") {
      col = 0;
      i += 1;
      continue;
    }
    if (ch === "\n") {
      row += 1;
      col = 0;
      i += 1;
      continue;
    }
    if (ch === "\b") {
      col = Math.max(0, col - 1);
      i += 1;
      continue;
    }
    if (ch === "\x07") {
      i += 1;
      continue;
    }
    if (ch === "\t") {
      col = (Math.floor(col / 8) + 1) * 8;
      i += 1;
      continue;
    }

    if (ch.charCodeAt(0) >= 32) put(ch);
    i += 1;
  }

  return {
    lines: grid.map((r) => r.join("").replace(/\s+$/, "")),
    dim: dimGrid,
  };
}
