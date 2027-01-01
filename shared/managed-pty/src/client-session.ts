import {
  MANAGED_PTY_LIMITS,
  ManagedPtyError,
  parseDecimalOffset,
  type AttachMode,
  type DecimalOffset,
  type PtyLifecycleState,
  type PtyMetadata,
  type ServerMessage,
} from "./protocol.js";

export interface ClientSessionCallbacks {
  onPaint(
    bytes: Uint8Array,
    meta: { cols: number; rows: number; cutOffset: DecimalOffset; reason: string },
  ): void;
  onData(bytes: Uint8Array, meta: { offset: DecimalOffset; nextOffset: DecimalOffset }): void;
  onResizeNotice?(meta: {
    cols: number;
    rows: number;
    controlEpoch: DecimalOffset;
    controllerId: string | null;
  }): void;
  onModeChanged?(meta: {
    mode: AttachMode;
    controlEpoch: DecimalOffset;
    controllerId: string | null;
    reason: string;
  }): void;
  onMetaUpdated?(metadata: PtyMetadata, oscCleared?: boolean): void;
  onExited?(meta: {
    exitOffset: DecimalOffset;
    exitCode: number | null;
    signal: string | null;
  }): void;
  onSendCredit(ackOffset: DecimalOffset): void;
  onRequestResync(reason: string): void;
}

/**
 * Reusable viewer/controller session coordinator for Desktop Electron, CLI attach,
 * Mobile WebView, or Bridge Relay clients.
 *
 * Guarantees:
 * - Strict `(ptyId, attachEpoch)` fencing against stale frames.
 * - Contiguous `offset` tracking: any detected stream gap automatically requests
 *   a fresh `pty.resync_paint` instead of corrupting the viewer screen.
 * - Input gating: `nextInputSeq()` succeeds only while attached in `control` mode,
 *   running, and paint-hydrated.
 * - Credit pacing: emits `onSendCredit(ackOffset)` once consumed bytes cross threshold.
 */
export class ManagedPtyClientSession {
  private ptyId: string | null = null;
  private attachEpoch: DecimalOffset | null = null;
  private mode: AttachMode = "observe";
  private controlEpoch: DecimalOffset = "0";
  private controllerId: string | null = null;
  private cols = 0;
  private rows = 0;
  private state: PtyLifecycleState = "running";
  private metadata: PtyMetadata = {};

  private hydrated = false;
  private awaitingResync = false;
  private nextExpectedOffset = 0n;
  private lastAckedOffset = 0n;
  private inputSeq = 0n;

  private readonly creditBatchBytes: number;

  constructor(
    private readonly callbacks: ClientSessionCallbacks,
    options?: { creditBatchBytes?: number },
  ) {
    this.creditBatchBytes =
      options?.creditBatchBytes ?? Math.floor(MANAGED_PTY_LIMITS.defaultCreditBytes / 4);
  }

  get currentPtyId(): string | null {
    return this.ptyId;
  }

  get currentAttachEpoch(): DecimalOffset | null {
    return this.attachEpoch;
  }

  get currentControllerId(): string | null {
    return this.controllerId;
  }

  get currentMode(): AttachMode {
    return this.mode;
  }

  get currentGeometry(): { cols: number; rows: number } {
    return { cols: this.cols, rows: this.rows };
  }

  get currentOffset(): DecimalOffset {
    return this.nextExpectedOffset.toString();
  }

  get currentMetadata(): PtyMetadata {
    return { ...this.metadata };
  }

  get canWriteInput(): boolean {
    return (
      this.ptyId !== null &&
      this.attachEpoch !== null &&
      this.hydrated &&
      !this.awaitingResync &&
      this.state === "running" &&
      this.mode === "control"
    );
  }

  nextInputSeq(): DecimalOffset {
    if (!this.canWriteInput) {
      throw new ManagedPtyError("input_gate_closed", "Session is not writable in control mode");
    }
    this.inputSeq += 1n;
    return this.inputSeq.toString();
  }

  handleMessage(msg: ServerMessage): void {
    switch (msg.type) {
      case "pty.attached": {
        // Idempotent guard: if an IPC client both fanned out `pty.attached` synchronously
        // (to preserve ordering ahead of same-chunk `pty.data`) AND the caller passed the
        // resolved reply to `handleMessage`, ignore the duplicate without re-painting.
        if (this.hydrated && this.ptyId === msg.ptyId && this.attachEpoch === msg.attachEpoch) {
          return;
        }
        this.ptyId = msg.ptyId;
        this.attachEpoch = msg.attachEpoch;
        this.mode = msg.mode;
        this.controlEpoch = msg.controlEpoch;
        this.controllerId = msg.controllerId;
        this.cols = msg.cols;
        this.rows = msg.rows;
        this.state = msg.state;
        this.metadata = { ...msg.metadata };
        this.inputSeq = 0n;
        this.awaitingResync = false;

        const cut = parseDecimalOffset(msg.cutOffset);
        this.nextExpectedOffset = cut;
        this.lastAckedOffset = cut;
        this.hydrated = true;

        if (!msg.resumedFromOffset || msg.paintBase64.length > 0) {
          const bytes = Buffer.from(msg.paintBase64, "base64");
          this.callbacks.onPaint(bytes, {
            cols: msg.cols,
            rows: msg.rows,
            cutOffset: msg.cutOffset,
            reason: "initial_attach",
          });
        }
        return;
      }

      case "pty.resync_paint": {
        if (msg.ptyId !== this.ptyId || msg.attachEpoch !== this.attachEpoch) return;
        this.cols = msg.cols;
        this.rows = msg.rows;
        const cut = parseDecimalOffset(msg.cutOffset);
        this.nextExpectedOffset = cut;
        this.lastAckedOffset = cut;
        this.hydrated = true;
        this.awaitingResync = false;

        const bytes = Buffer.from(msg.paintBase64, "base64");
        this.callbacks.onPaint(bytes, {
          cols: msg.cols,
          rows: msg.rows,
          cutOffset: msg.cutOffset,
          reason: msg.reason,
        });
        this.callbacks.onSendCredit(msg.cutOffset);
        return;
      }

      case "pty.data": {
        if (msg.ptyId !== this.ptyId || msg.attachEpoch !== this.attachEpoch) return;
        if (!this.hydrated || this.awaitingResync) return;

        const offset = parseDecimalOffset(msg.offset);
        const nextOffset = parseDecimalOffset(msg.nextOffset);
        const bytes = Buffer.from(msg.dataBase64, "base64");

        if (offset !== this.nextExpectedOffset || offset + BigInt(bytes.length) !== nextOffset) {
          this.awaitingResync = true;
          this.callbacks.onRequestResync("offset_gap");
          return;
        }

        this.nextExpectedOffset = nextOffset;
        this.callbacks.onData(bytes, {
          offset: msg.offset,
          nextOffset: msg.nextOffset,
        });

        if (this.nextExpectedOffset - this.lastAckedOffset >= BigInt(this.creditBatchBytes)) {
          this.lastAckedOffset = this.nextExpectedOffset;
          this.callbacks.onSendCredit(this.lastAckedOffset.toString());
        }
        return;
      }

      case "pty.mode_changed": {
        if (msg.ptyId !== this.ptyId || msg.attachEpoch !== this.attachEpoch) return;
        this.mode = msg.mode;
        this.controlEpoch = msg.controlEpoch;
        this.controllerId = msg.controllerId;
        this.callbacks.onModeChanged?.({
          mode: msg.mode,
          controlEpoch: msg.controlEpoch,
          controllerId: msg.controllerId,
          reason: msg.reason,
        });
        return;
      }

      case "pty.resize_notice": {
        if (
          msg.ptyId !== this.ptyId ||
          (msg.attachEpoch !== undefined && msg.attachEpoch !== this.attachEpoch)
        )
          return;
        this.cols = msg.cols;
        this.rows = msg.rows;
        this.controlEpoch = msg.controlEpoch;
        this.controllerId = msg.controllerId;
        this.callbacks.onResizeNotice?.({
          cols: msg.cols,
          rows: msg.rows,
          controlEpoch: msg.controlEpoch,
          controllerId: msg.controllerId,
        });
        return;
      }

      case "pty.meta_updated": {
        if (
          msg.ptyId !== this.ptyId ||
          (msg.attachEpoch !== undefined && msg.attachEpoch !== this.attachEpoch)
        )
          return;
        this.metadata = { ...msg.metadata };
        this.callbacks.onMetaUpdated?.(this.currentMetadata, msg.oscStatusCleared);
        return;
      }

      case "pty.exited": {
        if (
          msg.ptyId !== this.ptyId ||
          (msg.attachEpoch !== undefined && msg.attachEpoch !== this.attachEpoch)
        )
          return;
        this.state = "exited";
        this.callbacks.onExited?.({
          exitOffset: msg.exitOffset,
          exitCode: msg.exitCode,
          signal: msg.signal,
        });
        return;
      }

      default:
        return;
    }
  }

  /** Explicitly acknowledge all rendered bytes (e.g. from xterm write callback). */
  acknowledgeRendered(): void {
    if (!this.hydrated || this.awaitingResync) return;
    if (this.nextExpectedOffset > this.lastAckedOffset) {
      this.lastAckedOffset = this.nextExpectedOffset;
      this.callbacks.onSendCredit(this.lastAckedOffset.toString());
    }
  }
}
