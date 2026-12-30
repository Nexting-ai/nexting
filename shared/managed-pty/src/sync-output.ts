import { MANAGED_PTY_LIMITS } from "./protocol.js";

const BSU = "\x1b[?2026h"; // Begin Synchronized Update
const ESU = "\x1b[?2026l"; // End Synchronized Update
const MAX_MARKER_HOLD = Math.max(BSU.length, ESU.length) - 1;

export interface OutputCoalescerOptions {
  coalesceMs?: number;
  syncMaxHoldMs?: number;
  syncMaxBytes?: number;
  onFlush: (chunk: Uint8Array) => void;
}

/**
 * Coalesces rapid PTY output chunks over a ~16ms frame window AND respects
 * DEC Mode 2026 (`ESC[?2026h` .. `ESC[?2026l`) synchronized-output brackets so
 * Ink / Claude Code / Bubbletea / Ratatui redraws flush atomically without
 * flashing cleared intermediate frames.
 *
 * A bounded deadline (`syncMaxHoldMs`, default 50ms) and byte ceiling
 * (`syncMaxBytes`, default 256 KiB) guarantee a buggy TUI that omits `2026l`
 * can never stall output delivery.
 */
export class SyncOutputCoalescer {
  private readonly coalesceMs: number;
  private readonly syncMaxHoldMs: number;
  private readonly syncMaxBytes: number;
  private readonly onFlush: (chunk: Uint8Array) => void;

  private parts: Uint8Array[] = [];
  private bufferedBytes = 0;
  private inSyncUpdate = false;
  private markerTail = "";
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private syncDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(options: OutputCoalescerOptions) {
    this.coalesceMs = options.coalesceMs ?? MANAGED_PTY_LIMITS.outputCoalesceMs;
    this.syncMaxHoldMs = options.syncMaxHoldMs ?? MANAGED_PTY_LIMITS.syncOutputMaxHoldMs;
    this.syncMaxBytes = options.syncMaxBytes ?? MANAGED_PTY_LIMITS.syncOutputMaxBytes;
    this.onFlush = options.onFlush;
  }

  push(bytes: Uint8Array): void {
    if (this.disposed || bytes.length === 0) return;

    this.parts.push(bytes);
    this.bufferedBytes += bytes.length;

    // Inspect ASCII marker transitions across chunk boundaries.
    const text = this.markerTail + Buffer.from(bytes).toString("latin1");
    let pos = 0;
    let sawEndSync = false;
    while (pos < text.length) {
      const idxBsu = text.indexOf(BSU, pos);
      const idxEsu = text.indexOf(ESU, pos);
      if (idxBsu === -1 && idxEsu === -1) break;
      if (idxBsu !== -1 && (idxEsu === -1 || idxBsu < idxEsu)) {
        this.inSyncUpdate = true;
        pos = idxBsu + BSU.length;
      } else {
        this.inSyncUpdate = false;
        sawEndSync = true;
        pos = idxEsu + ESU.length;
      }
    }
    this.markerTail = text.slice(Math.max(0, text.length - MAX_MARKER_HOLD));

    if (this.bufferedBytes >= this.syncMaxBytes) {
      this.inSyncUpdate = false;
      this.flushNow();
      return;
    }

    if (this.inSyncUpdate) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
      }
      if (!this.syncDeadlineTimer) {
        this.syncDeadlineTimer = setTimeout(() => {
          this.syncDeadlineTimer = undefined;
          this.inSyncUpdate = false;
          this.flushNow();
        }, this.syncMaxHoldMs);
      }
      return;
    }

    if (sawEndSync) {
      // Complete synchronized frame just ended — flush immediately!
      this.flushNow();
      return;
    }

    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        this.flushNow();
      }, this.coalesceMs);
    }
  }

  flushNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.syncDeadlineTimer) {
      clearTimeout(this.syncDeadlineTimer);
      this.syncDeadlineTimer = undefined;
    }
    if (this.bufferedBytes === 0) return;
    const out =
      this.parts.length === 1
        ? this.parts[0]!
        : Buffer.concat(this.parts, this.bufferedBytes);
    this.parts = [];
    this.bufferedBytes = 0;
    this.onFlush(out);
  }

  dispose(): void {
    this.disposed = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.syncDeadlineTimer) clearTimeout(this.syncDeadlineTimer);
    this.flushTimer = undefined;
    this.syncDeadlineTimer = undefined;
    this.parts = [];
    this.bufferedBytes = 0;
  }
}
