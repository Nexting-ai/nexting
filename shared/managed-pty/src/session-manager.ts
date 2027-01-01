import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { generateOsc7577Token } from "./osc-observer.js";
import {
  addDecimalOffset,
  clampGeometry,
  MANAGED_PTY_LIMITS,
  ManagedPtyError,
  normalizeTerminalTheme,
  parseDecimalOffset,
  type AttachMode,
  type DecimalOffset,
  type InterruptPtyResult,
  type InterruptStrategy,
  type ObservedAgentSession,
  type OscProgramStatus,
  type OscResumeSpec,
  type PromptAttachmentInput,
  type PtyMetadata,
  type PtySummary,
  type ServerMessage,
  type TerminalThemeSpec,
  type WorkspaceIsolationState,
} from "./protocol.js";
import { agentTerminalTheme, macTerminalAgents } from "./terminal-colors.js";
import { TerminalQueryStripper } from "./query-filter.js";
import {
  buildSemanticPromptSteps,
  createPromptStepWriter,
  type PromptWriteStep,
} from "./submit-guard.js";
import { SyncOutputCoalescer } from "./sync-output.js";
import { HeadlessVtHost } from "./vt-host.js";

export interface PtyProcessSpawnOptions {
  command: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  envOverrides?: Record<string, string>;
}

export interface PtyProcessExit {
  exitCode: number | null;
  signal: string | null;
}

export interface PtyProcessHandle {
  readonly pid?: number;
  onData(cb: (data: string | Uint8Array) => void): void;
  onExit(cb: (exit: PtyProcessExit) => void): void;
  write(data: string | Uint8Array): void | Promise<void>;
  resize(cols: number, rows: number): void;
  pause?(): void;
  resume?(): void;
  kill(signal?: string): void | Promise<void>;
}

export type PtySpawner = (
  options: PtyProcessSpawnOptions,
) => PtyProcessHandle | Promise<PtyProcessHandle>;

export type SubscriberSink = (message: ServerMessage) => boolean | void;

export interface ManagedPtyManagerOptions {
  spawnPty: PtySpawner;
  macTerminalAppearance?: () => Promise<"light" | "dark">;
  coalesceMs?: number;
  syncMaxHoldMs?: number;
  resizeDebounceMs?: number;
  creditBytes?: number;
  slowConsumerResyncBytes?: number;
  readyAfterFirstOutputMs?: number;
  readyMaxWaitMs?: number;
  submitDelayMs?: number;
  attachmentDelayMs?: number;
  escapeIntervalMs?: number;
  clock?: () => number;
  onOscStatusReported?: (ptyId: string, status: OscProgramStatus) => void;
  onOscResumeReported?: (ptyId: string, resume: OscResumeSpec) => void;
  onMetadataUpdated?: (summary: PtySummary) => void;
  onBeforePtyExited?: (ptyId: string, exit: PtyProcessExit) => void | Promise<void>;
  onPtyExited?: (ptyId: string, exit: PtyProcessExit) => void;
}

function isSameObservedAgent(
  a: ObservedAgentSession | undefined,
  b: ObservedAgentSession | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.engine === b.engine &&
    a.nativeSessionId === b.nativeSessionId &&
    a.verified === b.verified
  );
}

function cloneMetadata(meta: PtyMetadata): PtyMetadata {
  const copy: PtyMetadata = { ...meta };
  if (meta.observedAgent) {
    copy.observedAgent = { ...meta.observedAgent };
  }
  if (meta.oscStatus) {
    copy.oscStatus = { ...meta.oscStatus };
  }
  if (meta.resumeSpec) {
    copy.resumeSpec = {
      ...meta.resumeSpec,
      argv: [...meta.resumeSpec.argv],
    };
  }
  if (meta.workspaceIsolation) {
    copy.workspaceIsolation = { ...meta.workspaceIsolation };
  }
  if (meta.ownership) {
    copy.ownership = { ...meta.ownership };
  }
  return copy;
}

interface RecentChunk {
  offset: bigint;
  nextOffset: bigint;
  bytes: Uint8Array;
}

interface Subscriber {
  readonly clientId: string;
  readonly attachEpoch: DecimalOffset;
  readonly historyLines: number;
  readonly sink: SubscriberSink;
  mode: AttachMode;
  seq: bigint;
  sentOffset: bigint;
  ackedOffset: bigint;
  pending: RecentChunk[];
  pendingBytes: number;
  lastInputSeq: bigint;
  needsResync: boolean;
  resyncing: boolean;
  closed: boolean;
}

interface PendingPrompt {
  canWrite?: () => boolean;
  fencedControlEpoch: bigint | null;
  requestId: string;
  text: string;
  submit: boolean;
  bracketedPaste?: boolean | "auto";
  attachments?: PromptAttachmentInput[];
  resolve: (result: { ok: boolean; error?: string }) => void;
}

interface ManagedSession {
  readonly ptyId: string;
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly createdAt: number;
  readonly pty: PtyProcessHandle;
  readonly vt: HeadlessVtHost;
  readonly queryStripper: TerminalQueryStripper;
  readonly utf8Decoder: StringDecoder;
  readonly coalescer: SyncOutputCoalescer;
  readonly promptStepWriter: (
    steps: readonly PromptWriteStep[],
    mayWrite?: () => boolean | Promise<boolean>,
  ) => Promise<boolean>;

  cols: number;
  rows: number;
  state: "running" | "exited";
  exitedAt?: number;
  exitCode: number | null;
  signal: string | null;
  metadata: PtyMetadata;

  nextAttachEpoch: bigint;
  controlEpoch: bigint;
  controllerId: string | null;
  subscribers: Map<string, Subscriber>;

  recentChunks: RecentChunk[];
  recentBytes: number;

  // Ready-gate for semantic sendPrompt
  promptReady: boolean;
  promptQueue: PendingPrompt[];
  promptGeneration: number;
  readyTimer?: ReturnType<typeof setTimeout>;
  readyCapTimer?: ReturnType<typeof setTimeout>;

  // Soft turn interrupt idle waiters
  idleWaiters: Set<() => void>;
  exitWaiters: Set<() => void>;
  exitSettled: boolean;

  // Resize debounce to eliminate TUI resize-redraw feedback storms
  pendingResize?: { cols: number; rows: number; controlEpoch: bigint; controllerId: string };
  resizeTimer?: ReturnType<typeof setTimeout>;
}

export class ManagedPtyManager {
  private readonly spawnPty: PtySpawner;
  private readonly coalesceMs: number;
  private readonly syncMaxHoldMs: number;
  private readonly resizeDebounceMs: number;
  private readonly creditBytes: number;
  private readonly slowConsumerResyncBytes: number;
  private readonly readyAfterFirstOutputMs: number;
  private readonly readyMaxWaitMs: number;
  private readonly submitDelayMs: number;
  private readonly attachmentDelayMs: number;
  private readonly escapeIntervalMs: number;
  private readonly clock: () => number;
  private readonly onOscStatusReported?: (ptyId: string, status: OscProgramStatus) => void;
  private readonly onOscResumeReported?: (ptyId: string, resume: OscResumeSpec) => void;
  private readonly onMetadataUpdated?: (summary: PtySummary) => void;
  private readonly onBeforePtyExited?: (ptyId: string, exit: PtyProcessExit) => void | Promise<void>;
  private readonly onPtyExited?: (ptyId: string, exit: PtyProcessExit) => void;

  private readonly macTerminalAppearance?: ManagedPtyManagerOptions["macTerminalAppearance"];
  private readonly sessions = new Map<string, ManagedSession>();
  private disposed = false;

  constructor(options: ManagedPtyManagerOptions) {
    this.spawnPty = options.spawnPty;
    this.macTerminalAppearance = options.macTerminalAppearance;
    this.coalesceMs = options.coalesceMs ?? MANAGED_PTY_LIMITS.outputCoalesceMs;
    this.syncMaxHoldMs = options.syncMaxHoldMs ?? MANAGED_PTY_LIMITS.syncOutputMaxHoldMs;
    this.resizeDebounceMs = options.resizeDebounceMs ?? MANAGED_PTY_LIMITS.resizeDebounceMs;
    this.creditBytes = options.creditBytes ?? MANAGED_PTY_LIMITS.defaultCreditBytes;
    this.slowConsumerResyncBytes =
      options.slowConsumerResyncBytes ?? MANAGED_PTY_LIMITS.slowConsumerResyncBytes;
    this.readyAfterFirstOutputMs = options.readyAfterFirstOutputMs ?? 800;
    this.readyMaxWaitMs = options.readyMaxWaitMs ?? 3500;
    this.submitDelayMs = options.submitDelayMs ?? 150;
    this.attachmentDelayMs = options.attachmentDelayMs ?? 40;
    this.escapeIntervalMs =
      options.escapeIntervalMs ?? MANAGED_PTY_LIMITS.interruptEscapeIntervalMs;
    this.clock = options.clock ?? (() => Date.now());
    this.onOscStatusReported = options.onOscStatusReported;
    this.onOscResumeReported = options.onOscResumeReported;
    this.onMetadataUpdated = options.onMetadataUpdated;
    this.onBeforePtyExited = options.onBeforePtyExited;
    this.onPtyExited = options.onPtyExited;
  }

  async spawn(opts: {
    ptyId?: string;
    command: string;
    args?: string[];
    cwd: string;
    envOverrides?: Record<string, string>;
    theme?: TerminalThemeSpec;
    cols?: number;
    rows?: number;
    scrollback?: number;
    metadata?: Pick<
      PtyMetadata,
      | "engine"
      | "label"
      | "displayTitle"
      | "conversationId"
      | "workspaceName"
      | "workspaceRoot"
      | "sidebarOrder"
      | "workspaceId"
      | "matterId"
      | "nativeSessionId"
      | "workspaceIsolation"
      | "ownership"
      | "paRole"
      | "botDir"
      | "projectPath"
    >;
  }): Promise<PtySummary> {
    if (this.disposed) throw new ManagedPtyError("manager_disposed");
    if (!opts.command || !opts.command.trim()) {
      throw new ManagedPtyError("invalid_command", "command is required");
    }
    if (!opts.cwd || !opts.cwd.trim()) {
      throw new ManagedPtyError("invalid_cwd", "cwd is required");
    }

    // Resolve once, before the CLI can query its colours. Reattach uses the
    // same base even if the terminal profile was edited in the meantime.
    const engine = opts.metadata?.engine;
    const terminalAppearance = engine && macTerminalAgents.has(engine)
      ? await this.macTerminalAppearance?.()
      : undefined;
    if (this.disposed) throw new ManagedPtyError("manager_disposed");
    const geom = clampGeometry(opts.cols, opts.rows);
    const args = opts.args ? [...opts.args] : [];
    const ptyId = opts.ptyId?.trim() || `pty_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    if (this.sessions.has(ptyId)) {
      throw new ManagedPtyError("pty_id_conflict", `PTY ID already exists: ${ptyId}`);
    }
    // Fresh per-PTY secret for OSC 7577; never reused from host env and never exposed in metadata/IPC.
    const osc7577Token = generateOsc7577Token();

    const palette = terminalAppearance && agentTerminalTheme(engine, terminalAppearance);
    const resolvedTheme = normalizeTerminalTheme(palette
      ? { colorScheme: terminalAppearance, fgRgb: palette.foreground, bgRgb: palette.background }
      : opts.theme);

    let session!: ManagedSession;

    const vt = new HeadlessVtHost({
      cols: geom.cols,
      rows: geom.rows,
      scrollback: opts.scrollback,
      theme: resolvedTheme,
      palette,
      osc7577Token,
      clock: this.clock,
      onQueryReply: (reply) => {
        if (!session || session.state !== "running") return;
        try {
          void Promise.resolve(session.pty.write(reply)).catch(() => undefined);
        } catch {
          // PTY already closing
        }
      },
      onTitleChange: (title) => {
        if (!session) return;
        session.metadata = { ...session.metadata, title };
        this.broadcastMeta(session);
      },
      onOscStatus: (oscStatus) => {
        if (!session) return;
        session.metadata = { ...session.metadata, oscStatus };
        this.broadcastMeta(session);
        this.notifyIdleWaiters(session);
        try {
          this.onOscStatusReported?.(session.ptyId, { ...oscStatus });
        } catch {
          // Isolate external observer hook errors
        }
      },
      onOscStatusCleared: () => {
        if (!session || session.metadata.oscStatus === undefined) return;
        const { oscStatus: _removed, ...rest } = session.metadata;
        session.metadata = rest;
        this.broadcastMeta(session, { oscStatusCleared: true });
        this.notifyIdleWaiters(session);
      },
      onOscResume: (resumeSpec) => {
        if (!session) return;
        const copy: OscResumeSpec = { ...resumeSpec, argv: [...resumeSpec.argv] };
        session.metadata = { ...session.metadata, resumeSpec: copy };
        this.broadcastMeta(session);
        try {
          this.onOscResumeReported?.(session.ptyId, { ...copy, argv: [...copy.argv] });
        } catch {
          // Isolate external observer hook errors
        }
      },
      onOscResumeCleared: (pid) => {
        if (!session || session.metadata.resumeSpec === undefined) return;
        if (pid !== undefined && session.metadata.resumeSpec.pid !== pid) return;
        const { resumeSpec: _removed, ...rest } = session.metadata;
        session.metadata = rest;
        this.broadcastMeta(session, { resumeSpecCleared: true });
      },
      onBackpressureChange: (paused) => {
        if (!session || session.state !== "running") return;
        try {
          if (paused) session.pty.pause?.();
          else session.pty.resume?.();
        } catch {
          // Optional platform flow control
        }
      },
    });

    const spawnEnvOverrides: Record<string, string> = {
      // Inform CLIs that read static env vars before (or instead of) probing OSC 10/11
      COLORFGBG: resolvedTheme.colorScheme === "light" ? "0;15" : "15;0",
      TERM_THEME: resolvedTheme.colorScheme,
      ...(opts.envOverrides ?? {}),
      OSC7577_TOKEN: osc7577Token,
    };

    let pty: PtyProcessHandle;
    try {
      pty = await this.spawnPty({
        command: opts.command,
        args,
        cwd: opts.cwd,
        cols: geom.cols,
        rows: geom.rows,
        envOverrides: spawnEnvOverrides,
      });
    } catch (err) {
      vt.dispose();
      throw new ManagedPtyError(
        "pty_spawn_failed",
        err instanceof Error ? err.message : String(err),
      );
    }

    const coalescer = new SyncOutputCoalescer({
      coalesceMs: this.coalesceMs,
      syncMaxHoldMs: this.syncMaxHoldMs,
      onFlush: (batch) => {
        void this.handleFlushedOutput(session, batch);
      },
    });

    const promptStepWriter = createPromptStepWriter(async (chunk) => {
      if (session.state !== "running") return false;
      await session.pty.write(chunk);
      return true;
    });

    session = {
      ptyId,
      command: opts.command,
      args,
      cwd: opts.cwd,
      createdAt: this.clock(),
      pty,
      vt,
      queryStripper: new TerminalQueryStripper(!!terminalAppearance),
      utf8Decoder: new StringDecoder("utf8"),
      coalescer,
      promptStepWriter,
      cols: geom.cols,
      rows: geom.rows,
      state: "running",
      exitCode: null,
      signal: null,
      metadata: {
        ...(terminalAppearance && { terminalAppearance }),
        ...(opts.metadata?.engine ? { engine: opts.metadata.engine } : {}),
        ...(opts.metadata?.label ? { label: opts.metadata.label } : {}),
        ...(opts.metadata?.displayTitle ? { displayTitle: opts.metadata.displayTitle } : {}),
        ...(opts.metadata?.conversationId ? { conversationId: opts.metadata.conversationId } : {}),
        ...(opts.metadata?.workspaceName ? { workspaceName: opts.metadata.workspaceName } : {}),
        ...(opts.metadata?.workspaceRoot ? { workspaceRoot: opts.metadata.workspaceRoot } : {}),
        ...(opts.metadata?.paRole === true ? {
          paRole: true as const, botDir: opts.metadata.botDir, projectPath: opts.metadata.projectPath,
        } : {}),
        ...(typeof opts.metadata?.sidebarOrder === "number" &&
        Number.isSafeInteger(opts.metadata.sidebarOrder) &&
        opts.metadata.sidebarOrder >= 0
          ? { sidebarOrder: opts.metadata.sidebarOrder }
          : {}),
        ...(opts.metadata?.workspaceId ? { workspaceId: opts.metadata.workspaceId } : {}),
        ...(opts.metadata?.matterId ? { matterId: opts.metadata.matterId } : {}),
        ...(opts.metadata?.nativeSessionId
          ? { nativeSessionId: opts.metadata.nativeSessionId }
          : {}),
        ...(opts.metadata?.workspaceIsolation
          ? { workspaceIsolation: { ...opts.metadata.workspaceIsolation } }
          : {}),
        ...(opts.metadata?.ownership ? { ownership: { ...opts.metadata.ownership } } : {}),
      },
      nextAttachEpoch: 0n,
      controlEpoch: 0n,
      controllerId: null,
      subscribers: new Map(),
      recentChunks: [],
      recentBytes: 0,
      promptReady: false,
      promptQueue: [],
      promptGeneration: 0,
      idleWaiters: new Set(),
      exitWaiters: new Set(),
      exitSettled: false,
    };

    session.readyCapTimer = setTimeout(() => {
      this.markPromptReady(session);
    }, this.readyMaxWaitMs);

    pty.onData((raw) => {
      if (session.state !== "running") return;
      if (!session.promptReady && !session.readyTimer) {
        session.readyTimer = setTimeout(() => {
          this.markPromptReady(session);
        }, this.readyAfterFirstOutputMs);
      }
      const bytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
      if (bytes.length > 0) {
        session.coalescer.push(bytes);
      }
    });

    pty.onExit((exit) => {
      void this.handlePtyExit(session, exit);
    });

    this.sessions.set(ptyId, session);
    return this.summaryOf(session);
  }

  list(options?: { includeExited?: boolean }): PtySummary[] {
    const includeExited = options?.includeExited ?? true;
    const result: PtySummary[] = [];
    for (const session of this.sessions.values()) {
      if (!includeExited && session.state !== "running") continue;
      result.push(this.summaryOf(session));
    }
    return result;
  }

  inspect(ptyId: string): PtySummary {
    return this.summaryOf(this.requireSession(ptyId));
  }

  setTheme(
    theme: TerminalThemeSpec,
    ptyId?: string,
    filter?: (summary: PtySummary) => boolean,
  ): { updated: number } {
    // Mac profiles are pinned at creation. Reattaching viewers and the CLI
    // must keep the same colours even after the window appearance changes.
    const canUpdate = (session: ManagedSession) => session.state === "running" &&
      !session.metadata.terminalAppearance && (!filter || filter(this.summaryOf(session)));
    if (ptyId !== undefined) {
      const session = this.requireSession(ptyId);
      if (canUpdate(session)) {
        session.vt.setTheme(theme);
        return { updated: 1 };
      }
      return { updated: 0 };
    }
    let updated = 0;
    for (const session of this.sessions.values()) {
      if (canUpdate(session)) {
        session.vt.setTheme(theme);
        updated += 1;
      }
    }
    return { updated };
  }

  getSubscriberMode(clientId: string, ptyId: string): AttachMode | null {
    const session = this.sessions.get(ptyId);
    if (!session) return null;
    const sub = session.subscribers.get(clientId);
    if (!sub || sub.closed) return null;
    return sub.mode;
  }

  async attach(opts: {
    requestId: string;
    clientId: string;
    ptyId: string;
    sink: SubscriberSink;
    mode?: AttachMode;
    takeover?: boolean;
    cols?: number;
    rows?: number;
    historyLines?: number;
    lastOffset?: DecimalOffset;
  }): Promise<PtySummary> {
    const session = this.requireSession(opts.ptyId);

    const requestedMode: AttachMode = opts.mode ?? "observe";
    if (requestedMode !== "observe" && requestedMode !== "control") {
      throw new ManagedPtyError("invalid_mode", `Unsupported attach mode: ${String(opts.mode)}`);
    }

    // Replace any stale subscription for the same clientId on this PTY
    const existing = session.subscribers.get(opts.clientId);
    if (existing) {
      existing.closed = true;
      session.subscribers.delete(opts.clientId);
    }

    let grantedMode: AttachMode = "observe";

    if (requestedMode === "control" && session.state === "running") {
      if (
        session.controllerId === null ||
        session.controllerId === opts.clientId ||
        opts.takeover === true
      ) {
        this.grantControl(session, opts.clientId, opts.takeover ? "takeover" : "granted");
        grantedMode = "control";
        if (opts.cols !== undefined && opts.rows !== undefined) {
          await this.applyResizeNow(
            session,
            opts.cols,
            opts.rows,
            session.controlEpoch,
            opts.clientId,
          );
        }
      }
    } else if (session.controllerId === opts.clientId) {
      // Re-attached explicitly in observe mode -> release control lease without shrinking geometry
      this.releaseControl(session, opts.clientId);
    }

    // Flush coalescer so the VT snapshot includes all output produced before attach.
    session.coalescer.flushNow();

    const attachEpoch = (++session.nextAttachEpoch).toString();
    const historyLines = Math.max(
      0,
      Math.min(
        MANAGED_PTY_LIMITS.maxScrollback,
        Math.round(opts.historyLines ?? MANAGED_PTY_LIMITS.defaultScrollback),
      ),
    );

    // Fast-resume path if caller provides a recent lastOffset still inside recentChunks
    let resumedFromOffset = false;
    let resumeTail: RecentChunk[] = [];
    let cutOffset: DecimalOffset;
    let paintBase64 = "";

    const snapshot = await session.vt.capturePaint({ historyLines });
    const snapshotCut = parseDecimalOffset(snapshot.cutOffset);

    if (opts.lastOffset !== undefined) {
      const wanted = parseDecimalOffset(opts.lastOffset, "lastOffset");
      if (wanted === snapshotCut) {
        resumedFromOffset = true;
        cutOffset = snapshot.cutOffset;
      } else if (wanted < snapshotCut) {
        const tail = this.findContiguousTail(session, wanted, snapshotCut);
        if (tail) {
          resumedFromOffset = true;
          resumeTail = tail;
          cutOffset = wanted.toString();
        } else {
          cutOffset = snapshot.cutOffset;
          paintBase64 = Buffer.from(snapshot.paintBytes).toString("base64");
        }
      } else {
        cutOffset = snapshot.cutOffset;
        paintBase64 = Buffer.from(snapshot.paintBytes).toString("base64");
      }
    } else {
      cutOffset = snapshot.cutOffset;
      paintBase64 = Buffer.from(snapshot.paintBytes).toString("base64");
    }

    const cutBigInt = parseDecimalOffset(cutOffset);
    const sub: Subscriber = {
      clientId: opts.clientId,
      attachEpoch,
      historyLines,
      sink: opts.sink,
      mode: grantedMode,
      seq: 0n,
      sentOffset: cutBigInt,
      ackedOffset: cutBigInt,
      pending: [],
      pendingBytes: 0,
      lastInputSeq: 0n,
      needsResync: false,
      resyncing: false,
      closed: false,
    };
    session.subscribers.set(opts.clientId, sub);

    this.safeEmit(session, sub, {
      type: "pty.attached",
      requestId: opts.requestId,
      ptyId: session.ptyId,
      attachEpoch,
      mode: grantedMode,
      controlEpoch: session.controlEpoch.toString(),
      controllerId: session.controllerId,
      cols: session.cols,
      rows: session.rows,
      cutOffset,
      paintBase64,
      ...(resumedFromOffset ? { resumedFromOffset: true } : {}),
      state: session.state,
      exitCode: session.exitCode,
      signal: session.signal,
      metadata: cloneMetadata(session.metadata),
    });

    if (resumeTail.length > 0) {
      for (const chunk of resumeTail) {
        this.enqueueForSubscriber(session, sub, chunk);
      }
      this.drainSubscriber(session, sub);
    }

    return this.summaryOf(session);
  }

  detach(clientId: string, ptyId: string, attachEpoch?: DecimalOffset): void {
    const session = this.sessions.get(ptyId);
    if (!session) return;
    const sub = session.subscribers.get(clientId);
    if (!sub) return;
    if (attachEpoch !== undefined && sub.attachEpoch !== attachEpoch) return;

    sub.closed = true;
    session.subscribers.delete(clientId);
    if (session.controllerId === clientId) {
      // Detaching releases the control lease while keeping the PTY geometry intact.
      this.releaseControl(session, clientId);
    }
  }

  disconnectClient(clientId: string): void {
    for (const session of this.sessions.values()) {
      if (session.subscribers.has(clientId)) {
        this.detach(clientId, session.ptyId);
      }
    }
  }

  async setMode(opts: {
    clientId: string;
    ptyId: string;
    attachEpoch: DecimalOffset;
    mode: AttachMode;
    takeover?: boolean;
    cols?: number;
    rows?: number;
  }): Promise<{ mode: AttachMode; controlEpoch: DecimalOffset; controllerId: string | null }> {
    if (opts.mode !== "observe" && opts.mode !== "control") {
      throw new ManagedPtyError("invalid_mode", `Unsupported attach mode: ${String(opts.mode)}`);
    }

    const session = this.requireSession(opts.ptyId);
    const sub = this.requireSubscriber(session, opts.clientId, opts.attachEpoch);

    if (opts.mode === "observe") {
      if (sub.mode === "control") {
        sub.mode = "observe";
        this.releaseControl(session, opts.clientId);
        this.safeEmit(session, sub, {
          type: "pty.mode_changed",
          ptyId: session.ptyId,
          attachEpoch: sub.attachEpoch,
          mode: "observe",
          controlEpoch: session.controlEpoch.toString(),
          controllerId: session.controllerId,
          reason: "released",
        });
      }
      return {
        mode: sub.mode,
        controlEpoch: session.controlEpoch.toString(),
        controllerId: session.controllerId,
      };
    }

    if (session.state !== "running") {
      throw new ManagedPtyError("pty_exited", "Cannot claim control of an exited PTY");
    }

    if (
      session.controllerId !== null &&
      session.controllerId !== opts.clientId &&
      opts.takeover !== true
    ) {
      throw new ManagedPtyError(
        "control_occupied",
        `PTY is currently controlled by ${session.controllerId}; pass takeover: true to take control`,
      );
    }

    const reason =
      session.controllerId && session.controllerId !== opts.clientId ? "takeover" : "granted";
    this.grantControl(session, opts.clientId, reason);
    sub.mode = "control";
    this.safeEmit(session, sub, {
      type: "pty.mode_changed",
      ptyId: session.ptyId,
      attachEpoch: sub.attachEpoch,
      mode: "control",
      controlEpoch: session.controlEpoch.toString(),
      controllerId: session.controllerId,
      reason,
    });

    if (opts.cols !== undefined && opts.rows !== undefined) {
      await this.applyResizeNow(session, opts.cols, opts.rows, session.controlEpoch, opts.clientId);
    }

    return {
      mode: sub.mode,
      controlEpoch: session.controlEpoch.toString(),
      controllerId: session.controllerId,
    };
  }

  async input(opts: {
    clientId: string;
    ptyId: string;
    attachEpoch: DecimalOffset;
    seq: DecimalOffset;
    dataBase64: string;
  }): Promise<{ accepted: boolean; duplicate?: boolean }> {
    const session = this.requireSession(opts.ptyId);
    const sub = this.requireSubscriber(session, opts.clientId, opts.attachEpoch);
    if (session.state !== "running") {
      throw new ManagedPtyError("pty_exited", "PTY has exited");
    }
    if (sub.mode !== "control" || session.controllerId !== opts.clientId) {
      throw new ManagedPtyError(
        "observer_input_forbidden",
        "Read-only observer cannot write input; claim control mode first",
      );
    }
    const seq = parseDecimalOffset(opts.seq, "seq");
    if (seq === 0n) throw new ManagedPtyError("invalid_seq", "seq must be >= 1");
    if (seq <= sub.lastInputSeq) {
      return { accepted: true, duplicate: true };
    }
    if (seq > sub.lastInputSeq + 1n) {
      throw new ManagedPtyError("input_seq_gap", "Input sequence gap detected");
    }
    const raw = Buffer.from(opts.dataBase64, "base64");
    if (raw.length > MANAGED_PTY_LIMITS.maxInputBytes) {
      throw new ManagedPtyError("input_too_large", "Input payload exceeds limit");
    }
    sub.lastInputSeq = seq;
    if (raw.length > 0) {
      await session.pty.write(raw.toString("utf8"));
    }
    return { accepted: true };
  }

  /**
   * Semantic prompt delivery (for GUI chat -> TUI handoff or CLI `send`):
   * waits for the TUI ready-gate and writes through bracketed-paste framing
   * (auto-detected via DEC Mode 2004 or bracketed attachments) or submit-safe
   * CR splitting so multi-byte/multi-line prompts are never swallowed or split.
   */
  sendPrompt(opts: {
    requestId: string;
    ptyId: string;
    text: string;
    submit?: boolean;
    bracketedPaste?: boolean | "auto";
    attachments?: PromptAttachmentInput[];
    /** Local-only guard checked again before each delayed write. */
    canWrite?: () => boolean;
    controllerFence?: boolean;
  }): Promise<{ ok: boolean; error?: string }> {
    const session = this.requireSession(opts.ptyId);
    if (session.state !== "running") {
      return Promise.resolve({ ok: false, error: "pty_exited" });
    }
    const submit = opts.submit ?? true;
    const attachments = opts.attachments ? opts.attachments.map((a) => ({ ...a })) : undefined;
    if (opts.text === "" && (!attachments || attachments.length === 0) && !submit) {
      return Promise.resolve({ ok: true });
    }

    const built = this.preparePromptSteps(session, {
      text: opts.text,
      submit,
      bracketedPaste: opts.bracketedPaste,
      attachments,
    });
    if (!built.ok) {
      return Promise.resolve({ ok: false, error: built.error });
    }

    // Fence controlEpoch only when caller is controller-fenced AND a controller actually
    // owns the PTY at submission time. Unowned startup prompts (controllerId === null) and
    // co-operative semantic callers (controllerFence: false, e.g. mobile_relay) survive
    // viewport attach/detach/takeover transitions.
    const fencedControlEpoch =
      opts.controllerFence !== false && session.controllerId !== null ? session.controlEpoch : null;

    if (!session.promptReady) {
      return new Promise((resolve) => {
        session.promptQueue.push({
          canWrite: opts.canWrite,
          fencedControlEpoch,
          requestId: opts.requestId,
          text: opts.text,
          submit,
          bracketedPaste: opts.bracketedPaste,
          attachments,
          resolve,
        });
      });
    }

    return this.writePromptSteps(session, built.steps, fencedControlEpoch, opts.canWrite);
  }

  /**
   * Two-tier soft turn interrupt:
   * - `"escape"`: sends paced double ESC (`\x1b`, wait, `\x1b`) for TUI agents.
   * - `"ctrl_c"`: sends ETX (`\x03`) for plain shells.
   * - `"auto"`: selects `"escape"` when the session has OSC 7501 status, a
   *   non-shell engine, or DEC Mode 2004 bracketed paste enabled; otherwise `"ctrl_c"`.
   * Optionally waits up to `waitForIdleMs` for the turn to settle.
   */
  async interrupt(opts: {
    ptyId: string;
    strategy?: InterruptStrategy;
    waitForIdleMs?: number;
    controllerFence?: boolean;
  }): Promise<InterruptPtyResult> {
    const session = this.requireSession(opts.ptyId);
    const requested = opts.strategy ?? "auto";
    let resolved: "escape" | "ctrl_c";
    if (requested === "escape" || requested === "ctrl_c") {
      resolved = requested;
    } else {
      const hasOsc = session.metadata.oscStatus !== undefined;
      const isAgentEngine =
        session.metadata.engine !== undefined && session.metadata.engine !== "shell";
      const hasBracketedPaste = session.vt.bracketedPasteMode;
      resolved = hasOsc || isAgentEngine || hasBracketedPaste ? "escape" : "ctrl_c";
    }

    if (session.state !== "running") {
      return {
        ok: false,
        ptyId: session.ptyId,
        strategy: resolved,
        settled: true,
        ...(session.metadata.oscStatus ? { oscState: session.metadata.oscStatus.state } : {}),
        error: "pty_exited",
      };
    }

    const fencedControlEpoch =
      opts.controllerFence !== false && session.controllerId !== null ? session.controlEpoch : null;
    // Cancel any unsent queued prompts and invalidate in-flight prompt tails.
    session.promptGeneration += 1;
    for (const pending of session.promptQueue.splice(0, session.promptQueue.length)) {
      pending.resolve({ ok: false, error: "interrupted" });
    }

    try {
      if (resolved === "escape") {
        await session.pty.write("\x1b");
        if (this.escapeIntervalMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, this.escapeIntervalMs));
        }
        if (fencedControlEpoch !== null && session.controlEpoch !== fencedControlEpoch) {
          return {
            ok: false,
            ptyId: session.ptyId,
            strategy: resolved,
            settled: this.isInterruptSettled(session),
            ...(session.metadata.oscStatus ? { oscState: session.metadata.oscStatus.state } : {}),
            error: "controller_changed",
          };
        }
        if (session.state === "running") {
          await session.pty.write("\x1b");
        }
      } else {
        await session.pty.write("\x03");
      }
    } catch {
      return {
        ok: false,
        ptyId: session.ptyId,
        strategy: resolved,
        settled: this.isInterruptSettled(session),
        ...(session.metadata.oscStatus ? { oscState: session.metadata.oscStatus.state } : {}),
        error: "pty_write_failed",
      };
    }

    const rawWait = opts.waitForIdleMs ?? 0;
    const waitMs =
      typeof rawWait === "number" && Number.isFinite(rawWait)
        ? Math.max(0, Math.min(MANAGED_PTY_LIMITS.interruptMaxWaitMs, Math.round(rawWait)))
        : 0;

    if (waitMs > 0 && !this.isInterruptSettled(session)) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          session.idleWaiters.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, waitMs);
        session.idleWaiters.add(finish);
        if (this.isInterruptSettled(session) || this.disposed) {
          finish();
        }
      });
    }

    const settled = this.isInterruptSettled(session);
    return {
      ok: true,
      ptyId: session.ptyId,
      strategy: resolved,
      settled,
      ...(session.metadata.oscStatus ? { oscState: session.metadata.oscStatus.state } : {}),
    };
  }

  resize(opts: {
    clientId: string;
    ptyId: string;
    attachEpoch: DecimalOffset;
    cols: number;
    rows: number;
  }): { applied: boolean; cols: number; rows: number } {
    const session = this.requireSession(opts.ptyId);
    const sub = this.requireSubscriber(session, opts.clientId, opts.attachEpoch);
    if (session.state !== "running") {
      throw new ManagedPtyError("pty_exited", "PTY has exited");
    }
    if (sub.mode !== "control" || session.controllerId !== opts.clientId) {
      throw new ManagedPtyError(
        "observer_resize_forbidden",
        "Observer cannot resize PTY; only active control lease holder may resize",
      );
    }

    const geom = clampGeometry(opts.cols, opts.rows, {
      cols: session.cols,
      rows: session.rows,
    });

    // No-op resize filter: prevents resize-redraw ping-pong storms.
    if (geom.cols === session.cols && geom.rows === session.rows && !session.pendingResize) {
      return { applied: false, cols: session.cols, rows: session.rows };
    }

    session.pendingResize = {
      cols: geom.cols,
      rows: geom.rows,
      controlEpoch: session.controlEpoch,
      controllerId: opts.clientId,
    };

    if (this.resizeDebounceMs <= 0) {
      const pending = session.pendingResize;
      session.pendingResize = undefined;
      void this.applyResizeNow(
        session,
        pending.cols,
        pending.rows,
        pending.controlEpoch,
        pending.controllerId,
      );
      return { applied: true, cols: geom.cols, rows: geom.rows };
    }

    if (session.resizeTimer) clearTimeout(session.resizeTimer);
    session.resizeTimer = setTimeout(() => {
      session.resizeTimer = undefined;
      const pending = session.pendingResize;
      session.pendingResize = undefined;
      if (!pending || session.state !== "running") return;
      if (pending.controlEpoch !== session.controlEpoch) return;
      void this.applyResizeNow(
        session,
        pending.cols,
        pending.rows,
        pending.controlEpoch,
        pending.controllerId,
      );
    }, this.resizeDebounceMs);

    return { applied: true, cols: geom.cols, rows: geom.rows };
  }

  credit(opts: {
    clientId: string;
    ptyId: string;
    attachEpoch: DecimalOffset;
    ackOffset: DecimalOffset;
  }): void {
    const session = this.sessions.get(opts.ptyId);
    if (!session) return;
    const sub = session.subscribers.get(opts.clientId);
    if (!sub || sub.attachEpoch !== opts.attachEpoch || sub.closed) return;

    const ack = parseDecimalOffset(opts.ackOffset, "ackOffset");
    if (ack > sub.ackedOffset && ack <= sub.sentOffset) {
      sub.ackedOffset = ack;
    }
    if (sub.needsResync && !sub.resyncing) {
      sub.needsResync = false;
      void this.triggerSubscriberResync(session, sub, "slow_consumer", sub.historyLines);
      return;
    }
    this.drainSubscriber(session, sub);
  }

  async requestResync(opts: {
    clientId: string;
    ptyId: string;
    attachEpoch: DecimalOffset;
    historyLines?: number;
  }): Promise<void> {
    const session = this.requireSession(opts.ptyId);
    const sub = this.requireSubscriber(session, opts.clientId, opts.attachEpoch);
    await this.triggerSubscriberResync(
      session,
      sub,
      "client_requested",
      opts.historyLines ?? sub.historyLines,
    );
  }

  readScreen(
    ptyId: string,
    lines = 200,
    options?: { unwrapWrapped?: boolean },
  ): Promise<string[]> {
    const session = this.requireSession(ptyId);
    session.coalescer.flushNow();
    return session.vt.readScreenText(lines, options);
  }

  updateMetadata(
    ptyId: string,
    patch: Partial<
      Pick<
        PtyMetadata,
        | "engine"
        | "label"
        | "displayTitle"
        | "conversationId"
        | "workspaceName"
        | "workspaceRoot"
        | "sidebarOrder"
        | "workspaceId"
        | "matterId"
        | "nativeSessionId"
        | "nativeSessionVerified"
        | "observedAgent"
      >
    >,
  ): PtySummary {
    const session = this.requireSession(ptyId);
    const prev = session.metadata;
    const next: PtyMetadata = { ...prev };
    let changed = false;

    for (const key of [
      "engine",
      "label",
      "displayTitle",
      "conversationId",
      "workspaceName",
      "workspaceRoot",
      "sidebarOrder",
      "workspaceId",
      "matterId",
      "nativeSessionId",
      "nativeSessionVerified",
    ] as const) {
      if (Object.hasOwn(patch, key) && patch[key] !== prev[key]) {
        if (patch[key] === undefined) delete next[key];
        else (next as Record<string, unknown>)[key] = patch[key];
        changed = true;
      }
    }

    if (Object.hasOwn(patch, "observedAgent")) {
      const incoming = patch.observedAgent ?? undefined;
      if (!isSameObservedAgent(prev.observedAgent, incoming)) {
        if (incoming === undefined) {
          delete next.observedAgent;
        } else {
          next.observedAgent = {
            engine: incoming.engine,
            nativeSessionId: incoming.nativeSessionId,
            verified: incoming.verified,
            observedAt: incoming.observedAt,
          };
        }
        changed = true;
      }
    }

    const summary = this.summaryOf(session);
    if (changed) {
      session.metadata = next;
      const updatedSummary = this.summaryOf(session);
      this.broadcastMeta(session);
      try {
        this.onMetadataUpdated?.(updatedSummary);
      } catch {
        // Isolate external observer hook errors
      }
      return updatedSummary;
    }
    return summary;
  }

  /**
   * Update the workspace isolation snapshot attached to a PTY's metadata and
   * notify subscribers. Used by the host daemon when binding ownerPtyId or
   * transitioning workspace status (`active` -> `retained` -> `cleaned`).
   */
  setWorkspaceIsolation(ptyId: string, state: WorkspaceIsolationState): PtySummary {
    const session = this.requireSession(ptyId);
    session.metadata = {
      ...session.metadata,
      workspaceIsolation: { ...state },
    };
    this.broadcastMeta(session);
    return this.summaryOf(session);
  }

  /**
   * Clear all latched OSC 7501 status records for a PTY (e.g. when a host-side
   * foreground process group monitor detects the reporting program exited).
   */
  clearOscStatus(ptyId: string): boolean {
    const session = this.sessions.get(ptyId);
    if (!session) return false;
    const vtCleared = session.vt.clearOscStatus();
    const hadMeta = session.metadata.oscStatus !== undefined;
    if (!vtCleared && !hadMeta) return false;
    if (hadMeta) {
      const { oscStatus: _removed, ...rest } = session.metadata;
      session.metadata = rest;
      this.broadcastMeta(session, { oscStatusCleared: true });
      this.notifyIdleWaiters(session);
    }
    return true;
  }

  /**
   * Clear a stale OSC 7577 resume record for a PTY when `expectedPid` matches
   * (or unconditionally when `expectedPid` is omitted) and notify subscribers.
   */
  clearResumeSpec(ptyId: string, expectedPid?: number): boolean {
    const session = this.sessions.get(ptyId);
    if (!session) return false;
    if (
      expectedPid !== undefined &&
      session.metadata.resumeSpec !== undefined &&
      session.metadata.resumeSpec.pid !== expectedPid
    ) {
      return false;
    }
    const vtCleared = session.vt.clearOscResume(expectedPid);
    const hadMeta =
      session.metadata.resumeSpec !== undefined &&
      (expectedPid === undefined || session.metadata.resumeSpec.pid === expectedPid);
    if (!vtCleared && !hadMeta) return false;
    if (hadMeta) {
      const { resumeSpec: _removed, ...rest } = session.metadata;
      session.metadata = rest;
      this.broadcastMeta(session, { resumeSpecCleared: true });
    }
    return true;
  }

  async stop(ptyId: string, signal?: string): Promise<PtySummary> {
    const session = this.requireSession(ptyId);
    if (session.state === "running") {
      await session.pty.kill(signal);
    }
    // kill() may only dispatch the signal, or handlePtyExit may still be settling.
    // Wait until handlePtyExit completes (controllerId cleared, OSC pruned, pty.exited emitted).
    if (!session.exitSettled) {
      await new Promise<void>((resolve, reject) => {
        const finish = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          session.exitWaiters.delete(finish);
          reject(new ManagedPtyError("stop_unconfirmed"));
        }, 2000);
        timer.unref?.();
        session.exitWaiters.add(finish);
      });
    }
    return this.summaryOf(session);
  }

  async stopAll(): Promise<void> {
    const running = [...this.sessions.values()].filter((s) => s.state === "running");
    await Promise.allSettled(running.map((s) => this.stop(s.ptyId)));
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.stopAll();
    for (const session of this.sessions.values()) {
      if (session.readyTimer) clearTimeout(session.readyTimer);
      if (session.readyCapTimer) clearTimeout(session.readyCapTimer);
      if (session.resizeTimer) clearTimeout(session.resizeTimer);
      for (const pending of session.promptQueue.splice(0, session.promptQueue.length)) {
        pending.resolve({ ok: false, error: "manager_disposed" });
      }
      session.exitSettled = true;
      for (const finish of session.exitWaiters) finish();
      session.exitWaiters.clear();
      this.notifyIdleWaiters(session);
      session.coalescer.dispose();
      session.vt.dispose();
      session.subscribers.clear();
    }
    this.sessions.clear();
  }

  private async handleFlushedOutput(session: ManagedSession, rawBytes: Uint8Array): Promise<void> {
    // Strip host-answered terminal queries from viewer-bound bytes so viewer emulators
    // never reply to queries the host VT already answered.
    const decoded = session.utf8Decoder.write(Buffer.from(rawBytes));
    const filtered = session.queryStripper.push(decoded);
    const viewerBytes = filtered.length > 0 ? Buffer.from(filtered, "utf8") : new Uint8Array(0);

    // Ingest raw bytes into Host VT, advancing the canonical offset by viewerBytes.length
    const { offset, nextOffset } = await session.vt.ingest(rawBytes, viewerBytes.length);
    if (viewerBytes.length === 0) return;

    const startBig = parseDecimalOffset(offset);
    const endBig = parseDecimalOffset(nextOffset);
    const chunk: RecentChunk = { offset: startBig, nextOffset: endBig, bytes: viewerBytes };

    session.recentChunks.push(chunk);
    session.recentBytes += viewerBytes.length;
    while (
      session.recentBytes > MANAGED_PTY_LIMITS.maxRecentChunksBytes &&
      session.recentChunks.length > 1
    ) {
      const evicted = session.recentChunks.shift();
      if (evicted) session.recentBytes -= evicted.bytes.length;
    }

    for (const sub of session.subscribers.values()) {
      if (sub.closed || sub.resyncing || sub.needsResync) continue;
      // Only enqueue chunks strictly after subscriber's last sent/pending frontier
      const frontier =
        sub.pending.length > 0 ? sub.pending[sub.pending.length - 1]!.nextOffset : sub.sentOffset;
      if (chunk.offset < frontier) continue;

      this.enqueueForSubscriber(session, sub, chunk);
      this.drainSubscriber(session, sub);
    }
  }

  private async handlePtyExit(session: ManagedSession, exit: PtyProcessExit): Promise<void> {
    if (session.state === "exited") return;
    session.state = "exited";
    session.exitedAt = this.clock();
    session.exitCode = exit.exitCode;
    session.signal = exit.signal;

    try {
      if (session.readyTimer) {
        clearTimeout(session.readyTimer);
        session.readyTimer = undefined;
      }
      if (session.readyCapTimer) {
        clearTimeout(session.readyCapTimer);
        session.readyCapTimer = undefined;
      }
      if (session.resizeTimer) {
        clearTimeout(session.resizeTimer);
        session.resizeTimer = undefined;
      }

      // Fail any queued semantic prompts cleanly
      for (const pending of session.promptQueue.splice(0, session.promptQueue.length)) {
        pending.resolve({ ok: false, error: "pty_exited" });
      }

      // Flush any buffered output + utf8/query tail before publishing pty.exited
      session.coalescer.flushNow();
      const tailStr = session.utf8Decoder.end() + session.queryStripper.flush();
      if (tailStr) {
        const tailBytes = Buffer.from(tailStr, "utf8");
        const { offset, nextOffset } = await session.vt.ingest(tailBytes, tailBytes.length);
        const chunk: RecentChunk = {
          offset: parseDecimalOffset(offset),
          nextOffset: parseDecimalOffset(nextOffset),
          bytes: tailBytes,
        };
        session.recentChunks.push(chunk);
        session.recentBytes += tailBytes.length;
        for (const sub of session.subscribers.values()) {
          if (!sub.closed && !sub.resyncing) {
            this.enqueueForSubscriber(session, sub, chunk);
            this.drainSubscriber(session, sub);
          }
        }
      }

      // Wait for all pending VT ingest tasks to settle so exitOffset is exact
      // and any final OSC 7501/7577 sequences are ingested before exit cleanup.
      const finalSnapshot = await session.vt.capturePaint({ historyLines: 0 });
      session.controllerId = null;

      // Per OSC 7501 rev 0.4: drop `working` and `blocked` records on PTY exit,
      // preserving terminal completion records (`done`, `error`).
      const exitOsc = session.vt.pruneTransientOscStatusOnExit();
      if (exitOsc.changed) {
        if (exitOsc.active) {
          session.metadata = { ...session.metadata, oscStatus: exitOsc.active };
          this.broadcastMeta(session);
        } else if (session.metadata.oscStatus !== undefined) {
          const { oscStatus: _removed, ...rest } = session.metadata;
          session.metadata = rest;
          this.broadcastMeta(session, { oscStatusCleared: true });
        }
      }

      this.notifyIdleWaiters(session);

      if (this.onBeforePtyExited) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, 1500);
          timer.unref?.();
          Promise.resolve()
            .then(() =>
              this.onBeforePtyExited?.(session.ptyId, {
                exitCode: exit.exitCode,
                signal: exit.signal,
              }),
            )
            .then(finish, finish);
        });
      }

      for (const sub of session.subscribers.values()) {
        if (sub.closed) continue;
        this.safeEmit(session, sub, {
          type: "pty.exited",
          attachEpoch: sub.attachEpoch,
          ptyId: session.ptyId,
          exitOffset: finalSnapshot.cutOffset,
          exitCode: exit.exitCode,
          signal: exit.signal,
        });
      }

      try {
        this.onPtyExited?.(session.ptyId, {
          exitCode: exit.exitCode,
          signal: exit.signal,
        });
      } catch {
        // Isolate external observer hook errors
      }
    } finally {
      session.controllerId = null;
      session.exitSettled = true;
      for (const finish of session.exitWaiters) finish();
      session.exitWaiters.clear();
    }
  }

  private enqueueForSubscriber(session: ManagedSession, sub: Subscriber, chunk: RecentChunk): void {
    if (sub.needsResync) return;
    sub.pending.push(chunk);
    sub.pendingBytes += chunk.bytes.length;
    if (sub.pendingBytes > this.slowConsumerResyncBytes) {
      // Slow consumer exceeded lag budget: discard stale backlog and coalesce
      // into a single resync_paint serialized once the subscriber grants credit
      // (backpressure invariant: zero OOM and zero wasted snapshots for stalled peers).
      sub.pending = [];
      sub.pendingBytes = 0;
      const inFlight = sub.sentOffset - sub.ackedOffset;
      if (inFlight < BigInt(this.creditBytes)) {
        void this.triggerSubscriberResync(session, sub, "slow_consumer", sub.historyLines);
      } else {
        sub.needsResync = true;
      }
    }
  }

  private drainSubscriber(session: ManagedSession, sub: Subscriber): void {
    if (sub.closed || sub.resyncing) return;
    const creditCap = BigInt(this.creditBytes);

    while (sub.pending.length > 0 && !sub.closed && !sub.resyncing) {
      const inFlight = sub.sentOffset - sub.ackedOffset;
      if (inFlight >= creditCap) break;

      const head = sub.pending[0]!;
      const maxSend = Math.min(
        MANAGED_PTY_LIMITS.maxOutputChunkBytes,
        Number(creditCap - inFlight),
      );
      if (maxSend <= 0) break;

      let slice: Uint8Array;
      let startOffset: bigint;
      let endOffset: bigint;

      if (head.bytes.length <= maxSend) {
        sub.pending.shift();
        sub.pendingBytes -= head.bytes.length;
        slice = head.bytes;
        startOffset = head.offset;
        endOffset = head.nextOffset;
      } else {
        slice = head.bytes.subarray(0, maxSend);
        startOffset = head.offset;
        endOffset = head.offset + BigInt(maxSend);
        head.bytes = head.bytes.subarray(maxSend);
        head.offset = endOffset;
        sub.pendingBytes -= maxSend;
      }

      sub.seq += 1n;
      sub.sentOffset = endOffset;
      this.safeEmit(session, sub, {
        type: "pty.data",
        ptyId: session.ptyId,
        attachEpoch: sub.attachEpoch,
        seq: sub.seq.toString(),
        offset: startOffset.toString(),
        nextOffset: endOffset.toString(),
        dataBase64: Buffer.from(slice).toString("base64"),
      });
    }
  }

  private async triggerSubscriberResync(
    session: ManagedSession,
    sub: Subscriber,
    reason: "slow_consumer" | "offset_missed" | "client_requested" | "mode_change",
    historyLines: number,
  ): Promise<void> {
    if (sub.closed || sub.resyncing) return;
    sub.resyncing = true;
    sub.needsResync = false;
    sub.pending = [];
    sub.pendingBytes = 0;

    try {
      session.coalescer.flushNow();
      const snapshot = await session.vt.capturePaint({ historyLines });
      if (sub.closed) return;
      const cutBig = parseDecimalOffset(snapshot.cutOffset);
      sub.sentOffset = cutBig;
      sub.ackedOffset = cutBig;
      sub.resyncing = false;

      this.safeEmit(session, sub, {
        type: "pty.resync_paint",
        ptyId: session.ptyId,
        attachEpoch: sub.attachEpoch,
        cols: snapshot.cols,
        rows: snapshot.rows,
        cutOffset: snapshot.cutOffset,
        paintBase64: Buffer.from(snapshot.paintBytes).toString("base64"),
        reason,
      });
    } catch {
      sub.resyncing = false;
    }
  }

  private grantControl(
    session: ManagedSession,
    newControllerId: string,
    reason: "granted" | "takeover",
  ): void {
    const prevControllerId = session.controllerId;
    session.controlEpoch += 1n;
    session.controllerId = newControllerId;

    if (prevControllerId && prevControllerId !== newControllerId) {
      const prevSub = session.subscribers.get(prevControllerId);
      if (prevSub && !prevSub.closed) {
        prevSub.mode = "observe";
        this.safeEmit(session, prevSub, {
          type: "pty.mode_changed",
          ptyId: session.ptyId,
          attachEpoch: prevSub.attachEpoch,
          mode: "observe",
          controlEpoch: session.controlEpoch.toString(),
          controllerId: newControllerId,
          reason: "downgraded",
        });
      }
    }
    void reason;
  }

  private releaseControl(session: ManagedSession, clientId: string): void {
    if (session.controllerId !== clientId) return;
    session.controlEpoch += 1n;
    session.controllerId = null;
    if (session.resizeTimer) {
      clearTimeout(session.resizeTimer);
      session.resizeTimer = undefined;
    }
    session.pendingResize = undefined;
  }

  private async applyResizeNow(
    session: ManagedSession,
    cols: number,
    rows: number,
    controlEpoch: bigint,
    controllerId: string,
  ): Promise<void> {
    const geom = clampGeometry(cols, rows, { cols: session.cols, rows: session.rows });
    if (geom.cols === session.cols && geom.rows === session.rows) return;
    session.cols = geom.cols;
    session.rows = geom.rows;
    try {
      session.pty.resize(geom.cols, geom.rows);
    } catch {
      // Ignore if process exited concurrently
    }
    await session.vt.resize(geom.cols, geom.rows);

    for (const sub of session.subscribers.values()) {
      if (sub.closed) continue;
      this.safeEmit(session, sub, {
        type: "pty.resize_notice",
        attachEpoch: sub.attachEpoch,
        ptyId: session.ptyId,
        cols: geom.cols,
        rows: geom.rows,
        controlEpoch: controlEpoch.toString(),
        controllerId,
      });
    }
  }

  private resolveBracketedPaste(
    session: ManagedSession,
    requested: boolean | "auto" | undefined,
    attachments: PromptAttachmentInput[] | undefined,
  ): boolean {
    if (typeof requested === "boolean") return requested;
    return (
      session.vt.bracketedPasteMode ||
      Boolean(
        attachments &&
        attachments.length > 0 &&
        attachments.some((a) => (a.style ?? "bracketed") === "bracketed"),
      )
    );
  }

  private preparePromptSteps(
    session: ManagedSession,
    opts: {
      text: string;
      submit: boolean;
      bracketedPaste?: boolean | "auto";
      attachments?: PromptAttachmentInput[];
    },
  ): { ok: true; steps: PromptWriteStep[] } | { ok: false; error: string } {
    const useBracketedPaste = this.resolveBracketedPaste(
      session,
      opts.bracketedPaste,
      opts.attachments,
    );
    let steps: PromptWriteStep[];
    try {
      steps = buildSemanticPromptSteps({
        text: opts.text,
        attachments: opts.attachments,
        bracketedPaste: useBracketedPaste,
        submit: opts.submit,
        submitDelayMs: this.submitDelayMs,
        attachmentDelayMs: this.attachmentDelayMs,
      });
    } catch (err) {
      if (err instanceof ManagedPtyError) {
        return { ok: false, error: err.code };
      }
      return { ok: false, error: "invalid_prompt" };
    }

    let totalBytes = 0;
    for (const step of steps) {
      totalBytes += Buffer.byteLength(step.data, "utf8");
      if (totalBytes > MANAGED_PTY_LIMITS.maxInputBytes) {
        return { ok: false, error: "input_too_large" };
      }
    }
    return { ok: true, steps };
  }

  private writePromptSteps(
    session: ManagedSession,
    steps: readonly PromptWriteStep[],
    fencedControlEpoch: bigint | null,
    canWrite?: () => boolean,
  ): Promise<{ ok: boolean; error?: string }> {
    const gen = session.promptGeneration;
    return session
      .promptStepWriter(
        steps,
        () =>
          session.state === "running" &&
          session.promptGeneration === gen &&
          (!canWrite || canWrite()) &&
          (fencedControlEpoch === null || session.controlEpoch === fencedControlEpoch),
      )
      .then((ok) => {
        if (ok) return { ok: true };
        if (session.promptGeneration !== gen) return { ok: false, error: "interrupted" };
        if (session.state !== "running") return { ok: false, error: "pty_exited" };
        if (fencedControlEpoch !== null && session.controlEpoch !== fencedControlEpoch) {
          return { ok: false, error: "controller_changed" };
        }
        return { ok: false, error: "pty_write_failed" };
      });
  }

  private isInterruptSettled(session: ManagedSession): boolean {
    if (session.state !== "running") return true;
    const status = session.metadata.oscStatus;
    if (status === undefined) return true;
    return status.state !== "working" && status.state !== "blocked";
  }

  private notifyIdleWaiters(session: ManagedSession): void {
    if (session.idleWaiters.size === 0) return;
    if (!this.isInterruptSettled(session) && !this.disposed) return;
    const waiters = [...session.idleWaiters];
    session.idleWaiters.clear();
    for (const wake of waiters) {
      wake();
    }
  }

  private markPromptReady(session: ManagedSession): void {
    if (session.promptReady) return;
    session.promptReady = true;
    if (session.readyTimer) {
      clearTimeout(session.readyTimer);
      session.readyTimer = undefined;
    }
    if (session.readyCapTimer) {
      clearTimeout(session.readyCapTimer);
      session.readyCapTimer = undefined;
    }
    const queued = session.promptQueue.splice(0, session.promptQueue.length);
    for (const item of queued) {
      if (item.fencedControlEpoch !== null && item.fencedControlEpoch !== session.controlEpoch) {
        item.resolve({ ok: false, error: "controller_changed" });
        continue;
      }
      if (session.state !== "running") {
        item.resolve({ ok: false, error: "pty_exited" });
        continue;
      }
      const built = this.preparePromptSteps(session, {
        text: item.text,
        submit: item.submit,
        bracketedPaste: item.bracketedPaste,
        attachments: item.attachments,
      });
      if (!built.ok) {
        item.resolve({ ok: false, error: built.error });
        continue;
      }
      void this.writePromptSteps(session, built.steps, item.fencedControlEpoch, item.canWrite).then((res) =>
        item.resolve(res),
      );
    }
  }

  private findContiguousTail(
    session: ManagedSession,
    wanted: bigint,
    target: bigint,
  ): RecentChunk[] | null {
    if (session.recentChunks.length === 0) return null;
    const tail: RecentChunk[] = [];
    let cursor = wanted;

    for (const chunk of session.recentChunks) {
      if (chunk.nextOffset <= cursor) continue;
      if (chunk.offset > cursor) return null; // Gap! Must send full paint
      if (chunk.offset < cursor) {
        const skip = Number(cursor - chunk.offset);
        const sliced = chunk.bytes.subarray(skip);
        tail.push({ offset: cursor, nextOffset: chunk.nextOffset, bytes: sliced });
      } else {
        tail.push(chunk);
      }
      cursor = chunk.nextOffset;
      if (cursor >= target) break;
    }
    return cursor === target ? tail : null;
  }

  private broadcastMeta(
    session: ManagedSession,
    flags?: { oscStatusCleared?: boolean; resumeSpecCleared?: boolean },
  ): void {
    for (const sub of session.subscribers.values()) {
      if (sub.closed) continue;
      this.safeEmit(session, sub, {
        type: "pty.meta_updated",
        attachEpoch: sub.attachEpoch,
        ptyId: session.ptyId,
        metadata: cloneMetadata(session.metadata),
        ...(flags?.oscStatusCleared ? { oscStatusCleared: true } : {}),
        ...(flags?.resumeSpecCleared ? { resumeSpecCleared: true } : {}),
      });
    }
  }

  private safeEmit(session: ManagedSession, sub: Subscriber, message: ServerMessage): void {
    if (sub.closed) return;
    try {
      const ok = sub.sink(message);
      if (ok === false) {
        sub.closed = true;
        session.subscribers.delete(sub.clientId);
        if (session.controllerId === sub.clientId) {
          this.releaseControl(session, sub.clientId);
        }
      }
    } catch {
      sub.closed = true;
      session.subscribers.delete(sub.clientId);
      if (session.controllerId === sub.clientId) {
        this.releaseControl(session, sub.clientId);
      }
    }
  }

  private requireSession(ptyId: string): ManagedSession {
    const session = this.sessions.get(ptyId);
    if (!session) throw new ManagedPtyError("pty_unknown", `Unknown PTY: ${ptyId}`);
    return session;
  }

  private requireSubscriber(
    session: ManagedSession,
    clientId: string,
    attachEpoch: DecimalOffset,
  ): Subscriber {
    const sub = session.subscribers.get(clientId);
    if (!sub || sub.closed || sub.attachEpoch !== attachEpoch) {
      throw new ManagedPtyError("attachment_fenced", "Stale or unknown attachment epoch");
    }
    return sub;
  }

  private summaryOf(session: ManagedSession): PtySummary {
    let observerCount = 0;
    for (const sub of session.subscribers.values()) {
      if (sub.mode === "observe") observerCount += 1;
    }
    return {
      ptyId: session.ptyId,
      command: session.command,
      args: [...session.args],
      cwd: session.cwd,
      ...(session.pty.pid !== undefined ? { pid: session.pty.pid } : {}),
      cols: session.cols,
      rows: session.rows,
      state: session.state,
      createdAt: session.createdAt,
      ...(session.exitedAt !== undefined ? { exitedAt: session.exitedAt } : {}),
      exitCode: session.exitCode,
      signal: session.signal,
      offset: session.vt.currentOffset,
      controlEpoch: session.controlEpoch.toString(),
      controllerId: session.controllerId,
      viewerCount: session.subscribers.size,
      observerCount,
      metadata: cloneMetadata(session.metadata),
    };
  }
}
