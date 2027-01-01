import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  encodeLengthPrefixed,
  LengthPrefixedDecoder,
  MANAGED_PTY_CAPABILITIES,
  PA_HARNESS_CAPABILITY,
  MANAGED_PTY_PROTOCOL_VERSION,
  ManagedPtyError,
  type AttachMode,
  type BoardLeaderHandoverInput,
  type BoardLeaderHandoverResult,
  type BoardLeaderStatusInput,
  type BoardLeaderStatusResult,
  type BoardLeaderStepDownInput,
  type BoardLeaderStepDownResult,
  type BoardListScopesInput,
  type BoardListScopesResult,
  type BoardPeerRpcInput,
  type BoardPeerRpcResult,
  type BoardPostInput,
  type BoardPostResult,
  type BoardPrincipalContext,
  type BoardReadInput,
  type BoardReadResult,
  type BoardReadSessionInput,
  type BoardReadSessionResult,
  type BoardRegisterMemberInput,
  type BoardRegisterMemberResult,
  type BoardResolveInput,
  type BoardResolveResult,
  type BoardStatusInput,
  type BoardStatusResult,
  type BoardSyncSessionDirectoryInput,
  type BoardSyncSessionDirectoryResult,
  type BoardWaitInput,
  type BoardWaitResult,
  type BoardWakeSessionInput,
  type BoardWakeSessionResult,
  type CleanupWorkspaceResult,
  type ClientKind,
  type ClientMessage,
  type DaemonRetireIfIdleResult,
  type DecimalOffset,
  type GetOwnershipTreeResult,
  type HelloAckEvent,
  type InterruptPtyResult,
  type InterruptStrategy,
  type LaunchPermissionMode,
  type PaLaunchConfig,
  type ReasoningEffort,
  type LaunchSessionMode,
  type LaunchSessionResult,
  type ManagedAgentEngine,
  type PromptAttachmentInput,
  type PtyAttachedEvent,
  type PtyMetadata,
  type PtyOwnershipInput,
  type PtyPromptAckEvent,
  type PtySummary,
  type PutAttachmentResult,
  type ResumableSessionEntry,
  type ServerMessage,
  type SessionOccupancyReport,
  type TerminalThemeSpec,
  type StopPtyResult,
  type WorkspaceIsolationRequest,
  type WorkspaceIsolationState,
} from "@nexting/managed-pty";
import {
  buildDetachedDaemonSpawnOptions,
  evaluateDaemonAdoption,
  MANAGED_PTY_DAEMON_VERSION,
} from "./daemon-lifecycle.js";
import {
  defaultManagedPtyDir,
  isProcessAlive,
  readDescriptor,
  resolveEndpointPaths,
  type DaemonDescriptor,
} from "./endpoint.js";

export interface DaemonStatusInfo {
  protocolVersion: number;
  daemonId: string;
  daemonVersion?: string;
  capabilities?: string[];
  pid: number;
  startedAt: number;
  socketPath: string;
  clientCount: number;
  runningPtyCount: number;
  totalPtyCount: number;
}

export interface SendPromptOptions {
  submit?: boolean;
  bracketedPaste?: boolean | "auto";
  attachments?: PromptAttachmentInput[];
}

export interface ConnectClientOptions {
  dir?: string;
  clientId?: string;
  clientKind?: ClientKind;
  principal?: BoardPrincipalContext;
  scopedToken?: string;
  socketPath?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  autoStartDaemon?: boolean;
  daemonEntryPath?: string;
  nodeExecutable?: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function resolveDefaultCliEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const jsPath = path.join(here, "cli.js");
  if (existsSync(jsPath)) return jsPath;
  return path.join(here, "cli.ts");
}

export async function ensureDaemonRunning(options?: {
  dir?: string;
  daemonEntryPath?: string;
  nodeExecutable?: string;
  timeoutMs?: number;
  desiredVersion?: string;
  requiredCapabilities?: readonly string[];
  preferUpgradeWhenIdle?: boolean;
}): Promise<DaemonDescriptor> {
  const dir = options?.dir ?? defaultManagedPtyDir();
  const paths = resolveEndpointPaths(dir);
  const desiredVersion = options?.desiredVersion ?? MANAGED_PTY_DAEMON_VERSION;
  const requiredCapabilities = options?.requiredCapabilities ?? MANAGED_PTY_CAPABILITIES;
  const preferUpgradeWhenIdle = options?.preferUpgradeWhenIdle ?? true;

  const existing = readDescriptor(paths.descriptorPath);
  if (existing && isProcessAlive(existing.pid)) {
    const descCaps = new Set(existing.capabilities ?? []);
    const descMatches =
      existing.daemonVersion === desiredVersion &&
      requiredCapabilities.every((cap) => descCaps.has(cap));
    if (!preferUpgradeWhenIdle || descMatches) {
      return existing;
    }

    // Outdated or legacy-descriptor live daemon: inspect live status first and NEVER
    // kill a compatible daemon that still hosts active PTYs.
    let shouldReplace = false;
    try {
      const probe = await ManagedPtyClient.connect({
        dir: paths.dir,
        clientId: `upgrade-probe-${process.pid}`,
        clientKind: "internal",
        connectTimeoutMs: 1500,
        requestTimeoutMs: 2500,
        autoStartDaemon: false,
      });
      try {
        const st = await probe.status();
        const plan = evaluateDaemonAdoption(
          {
            protocolVersion: st.protocolVersion,
            daemonVersion:
              st.daemonVersion ?? probe.serverInfo?.daemonVersion ?? existing.daemonVersion,
            capabilities:
              st.capabilities ?? probe.serverInfo?.capabilities ?? existing.capabilities,
            runningPtyCount: st.runningPtyCount,
          },
          {
            protocolVersion: MANAGED_PTY_PROTOCOL_VERSION,
            daemonVersion: desiredVersion,
            requiredCapabilities,
          },
        );
        if (plan.action === "current" || plan.action === "adopt_outdated") {
          return existing;
        }
        if (plan.action === "replace_idle") {
          try {
            const retired = await probe.retireIfIdle();
            shouldReplace = retired.retired;
          } catch {
            // Legacy daemons without daemon.retire_if_idle still enforce active_ptys_running on shutdown(false)
            try {
              const shut = await probe.shutdown(false);
              shouldReplace = shut.stopping;
            } catch {
              shouldReplace = false;
            }
          }
        }
      } finally {
        probe.close();
      }
    } catch {
      // If the existing daemon cannot be probed, fall through to re-check/adopt or respawn if dead
      if (isProcessAlive(existing.pid)) {
        return existing;
      }
    }

    if (shouldReplace) {
      const retireDeadline = Date.now() + 3000;
      while (Date.now() < retireDeadline && isProcessAlive(existing.pid)) {
        await sleep(40);
      }
      if (isProcessAlive(existing.pid)) {
        // Still alive (e.g. a PTY spawned concurrently); adopt rather than force-killing!
        const latest = readDescriptor(paths.descriptorPath);
        if (latest && isProcessAlive(latest.pid)) return latest;
      }
    } else if (isProcessAlive(existing.pid)) {
      return existing;
    }
  }

  const entry = options?.daemonEntryPath ?? resolveDefaultCliEntry();
  const nodeBin = options?.nodeExecutable ?? process.execPath;
  const isTs = entry.endsWith(".ts");
  const args = isTs
    ? ["--import", "tsx", entry, "daemon", "--dir", paths.dir]
    : [entry, "daemon", "--dir", paths.dir];

  const child = spawn(nodeBin, args, buildDetachedDaemonSpawnOptions(paths.dir, process.env));
  child.unref();

  const deadline = Date.now() + (options?.timeoutMs ?? 8000);
  while (Date.now() < deadline) {
    const info = readDescriptor(paths.descriptorPath);
    if (info && isProcessAlive(info.pid)) {
      return info;
    }
    await sleep(50);
  }
  throw new ManagedPtyError("daemon_start_timeout", "Timed out waiting for managed-pty daemon");
}

interface PendingRequest {
  resolve: (msg: ServerMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class ManagedPtyClient {
  private readonly socket: net.Socket;
  private readonly decoder = new LengthPrefixedDecoder();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly listeners = new Set<(msg: ServerMessage) => void>();
  private readonly requestTimeoutMs: number;
  private closed = false;
  private helloAck?: HelloAckEvent;

  private constructor(socket: net.Socket, requestTimeoutMs: number) {
    this.socket = socket;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  static async connect(options: ConnectClientOptions = {}): Promise<ManagedPtyClient> {
    const dir = options.dir ?? defaultManagedPtyDir();
    const paths = resolveEndpointPaths(dir);
    const hasScopedToken =
      typeof options.scopedToken === "string" && options.scopedToken.length > 0;

    let socketPath: string;
    let rootToken: string | undefined;

    if (hasScopedToken) {
      const desc = readDescriptor(paths.descriptorPath);
      socketPath = options.socketPath ?? desc?.socketPath ?? paths.socketPath;
    } else {
      let info = readDescriptor(paths.descriptorPath);

      if ((!info || !isProcessAlive(info.pid)) && options.autoStartDaemon) {
        info = await ensureDaemonRunning({
          dir: paths.dir,
          daemonEntryPath: options.daemonEntryPath,
          nodeExecutable: options.nodeExecutable,
        });
      }
      if (!info) {
        throw new ManagedPtyError("daemon_not_running", "Managed PTY daemon is not running");
      }
      socketPath = options.socketPath ?? info.socketPath;
      rootToken = info.token;
    }

    const connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    const requestTimeoutMs =
      options.requestTimeoutMs ?? (process.platform === "win32" ? 20000 : 15000);

    const socket = net.connect(socketPath);
    const client = new ManagedPtyClient(socket, requestTimeoutMs);

    const handshake = new Promise<HelloAckEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(
          new ManagedPtyError("connect_timeout", "Timed out connecting to managed-pty daemon"),
        );
      }, connectTimeoutMs);

      const onError = (err: Error) => {
        clearTimeout(timer);
        reject(new ManagedPtyError("connect_failed", err.message));
      };

      socket.once("error", onError);
      socket.once("connect", () => {
        try {
          client.writeRaw({
            type: "hello",
            protocolVersion: MANAGED_PTY_PROTOCOL_VERSION,
            ...(hasScopedToken ? { scopedToken: options.scopedToken } : { token: rootToken }),
            clientId: options.clientId ?? `client-${process.pid}`,
            clientKind: options.clientKind ?? "cli",
            ...(options.principal ? { principal: options.principal } : {}),
          });
        } catch (err) {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });

      const onData = (chunk: Buffer) => {
        let frames: unknown[];
        try {
          frames = client.decoder.push(chunk);
        } catch (err) {
          clearTimeout(timer);
          socket.destroy();
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        for (const raw of frames) {
          const msg = raw as ServerMessage;
          if (!client.helloAck) {
            if (msg.type === "hello_ack") {
              client.helloAck = msg;
              clearTimeout(timer);
              socket.off("error", onError);
              resolve(msg);
              continue;
            }
            if (msg.type === "error") {
              clearTimeout(timer);
              socket.destroy();
              reject(new ManagedPtyError(msg.code, msg.message));
              return;
            }
          } else {
            client.handleMessage(msg);
          }
        }
      };

      socket.on("data", onData);
      socket.once("close", () => {
        clearTimeout(timer);
        client.handleClosed();
      });
    });

    await handshake;
    socket.on("error", () => {
      client.handleClosed();
    });
    return client;
  }

  get serverInfo(): HelloAckEvent | undefined {
    return this.helloAck;
  }

  onMessage(listener: (msg: ServerMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async status(): Promise<DaemonStatusInfo> {
    const reply = await this.request({ type: "daemon.status", requestId: randomUUID() });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as DaemonStatusInfo;
  }

  async shutdown(forceStopPtys = false): Promise<{ stopping: boolean; stoppedPtys: number }> {
    const reply = await this.request({
      type: "daemon.shutdown",
      requestId: randomUUID(),
      forceStopPtys,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as { stopping: boolean; stoppedPtys: number };
  }

  async retireIfIdle(): Promise<DaemonRetireIfIdleResult> {
    const reply = await this.request({
      type: "daemon.retire_if_idle",
      requestId: randomUUID(),
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as DaemonRetireIfIdleResult;
  }

  async spawn(opts: {
    command: string;
    args?: string[];
    cwd: string;
    envOverrides?: Record<string, string>;
    theme?: TerminalThemeSpec;
    cols?: number;
    rows?: number;
    scrollback?: number;
    workspaceIsolation?: WorkspaceIsolationRequest;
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
    >;
    ownership?: PtyOwnershipInput;
  }): Promise<PtySummary> {
    const timeoutMs =
      opts.workspaceIsolation && opts.workspaceIsolation.mode !== "inherit"
        ? Math.max(this.requestTimeoutMs, 65_000)
        : undefined;
    const reply = await this.request(
      {
        type: "pty.spawn",
        requestId: randomUUID(),
        ...opts,
      },
      timeoutMs,
    );
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as PtySummary;
  }

  async launchSession(opts: {
    engine: ManagedAgentEngine;
    pa?: PaLaunchConfig;
    cwd: string;
    mode?: LaunchSessionMode;
    nativeSessionId?: string;
    model?: string;
    permissionMode?: LaunchPermissionMode;
    reasoningEffort?: ReasoningEffort;
    serviceTier?: string;
    commandOverride?: string;
    theme?: TerminalThemeSpec;
    cols?: number;
    rows?: number;
    scrollback?: number;
    reuseExisting?: boolean;
    checkOccupancy?: boolean;
    workspaceIsolation?: WorkspaceIsolationRequest;
    metadata?: Pick<
      PtyMetadata,
      | "label"
      | "displayTitle"
      | "conversationId"
      | "workspaceName"
      | "workspaceRoot"
      | "sidebarOrder"
      | "workspaceId"
      | "matterId"
    >;
    ownership?: PtyOwnershipInput;
  }): Promise<LaunchSessionResult> {
    if (opts.pa !== undefined && !this.serverInfo?.capabilities?.includes(PA_HARNESS_CAPABILITY)) {
      throw new ManagedPtyError("pa_harness_unavailable", "This host has no local lead provider");
    }
    const timeoutMs =
      opts.workspaceIsolation && opts.workspaceIsolation.mode !== "inherit"
        ? Math.max(this.requestTimeoutMs, 65_000)
        : undefined;
    const reply = await this.request(
      {
        type: "pty.launch_session",
        requestId: randomUUID(),
        ...opts,
      },
      timeoutMs,
    );
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as LaunchSessionResult;
  }

  async setTheme(opts: { ptyId?: string; theme: TerminalThemeSpec }): Promise<{ updated: number }> {
    try {
      const reply = await this.request({
        type: "pty.set_theme",
        requestId: randomUUID(),
        ...opts,
      });
      if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
      return reply.data as { updated: number };
    } catch (err) {
      if (err instanceof ManagedPtyError && err.code === "unsupported_message") {
        return { updated: 0 };
      }
      throw err;
    }
  }

  async cleanupWorkspace(opts: {
    ptyId?: string;
    workspaceIsolationId?: string;
    force?: boolean;
  }): Promise<CleanupWorkspaceResult> {
    const reply = await this.request(
      {
        type: "pty.cleanup_workspace",
        requestId: randomUUID(),
        ...(opts.ptyId !== undefined ? { ptyId: opts.ptyId } : {}),
        ...(opts.workspaceIsolationId !== undefined
          ? { workspaceIsolationId: opts.workspaceIsolationId }
          : {}),
        ...(opts.force === true ? { force: true } : {}),
      },
      Math.max(this.requestTimeoutMs, 65_000),
    );
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as CleanupWorkspaceResult;
  }

  async listWorkspaces(includeCleaned = true): Promise<WorkspaceIsolationState[]> {
    const reply = await this.request({
      type: "pty.list_workspaces",
      requestId: randomUUID(),
      includeCleaned,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return (reply.data as { workspaces: WorkspaceIsolationState[] }).workspaces;
  }

  async getOwnershipTree(rootWorkspaceId?: string): Promise<GetOwnershipTreeResult> {
    const reply = await this.request({
      type: "pty.get_ownership_tree",
      requestId: randomUUID(),
      ...(rootWorkspaceId !== undefined ? { rootWorkspaceId } : {}),
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as GetOwnershipTreeResult;
  }

  async probeOccupancy(engine: string, nativeSessionId: string): Promise<SessionOccupancyReport> {
    const reply = await this.request({
      type: "pty.probe_occupancy",
      requestId: randomUUID(),
      engine,
      nativeSessionId,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as SessionOccupancyReport;
  }

  async listResumable(): Promise<ResumableSessionEntry[]> {
    const reply = await this.request({
      type: "pty.list_resumable",
      requestId: randomUUID(),
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return (reply.data as { entries: ResumableSessionEntry[] }).entries;
  }

  async list(includeExited = true): Promise<PtySummary[]> {
    const reply = await this.request({
      type: "pty.list",
      requestId: randomUUID(),
      includeExited,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return (reply.data as { sessions: PtySummary[] }).sessions;
  }

  async inspect(ptyId: string): Promise<PtySummary> {
    const reply = await this.request({
      type: "pty.inspect",
      requestId: randomUUID(),
      ptyId,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as PtySummary;
  }

  async attach(opts: {
    ptyId: string;
    mode?: AttachMode;
    takeover?: boolean;
    cols?: number;
    rows?: number;
    historyLines?: number;
    lastOffset?: DecimalOffset;
  }): Promise<PtyAttachedEvent> {
    const reply = await this.request({
      type: "pty.attach",
      requestId: randomUUID(),
      ...opts,
    });
    if (reply.type !== "pty.attached") throw new ManagedPtyError("unexpected_reply");
    return reply;
  }

  async detach(ptyId: string, attachEpoch: DecimalOffset): Promise<void> {
    await this.request({
      type: "pty.detach",
      requestId: randomUUID(),
      ptyId,
      attachEpoch,
    });
  }

  async setMode(opts: {
    ptyId: string;
    attachEpoch: DecimalOffset;
    mode: AttachMode;
    takeover?: boolean;
    cols?: number;
    rows?: number;
  }): Promise<{ mode: AttachMode; controlEpoch: DecimalOffset; controllerId: string | null }> {
    const reply = await this.request({
      type: "pty.set_mode",
      requestId: randomUUID(),
      ...opts,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as {
      mode: AttachMode;
      controlEpoch: DecimalOffset;
      controllerId: string | null;
    };
  }

  sendInput(opts: {
    ptyId: string;
    attachEpoch: DecimalOffset;
    seq: DecimalOffset;
    data: string | Uint8Array;
  }): void {
    const bytes =
      typeof opts.data === "string" ? Buffer.from(opts.data, "utf8") : Buffer.from(opts.data);
    this.writeRaw({
      type: "pty.input",
      ptyId: opts.ptyId,
      attachEpoch: opts.attachEpoch,
      seq: opts.seq,
      dataBase64: bytes.toString("base64"),
    });
  }

  async sendPrompt(
    ptyId: string,
    text: string,
    submitOrOpts: boolean | SendPromptOptions = true,
  ): Promise<PtyPromptAckEvent> {
    const opts: SendPromptOptions =
      typeof submitOrOpts === "boolean" ? { submit: submitOrOpts } : submitOrOpts;
    const reply = await this.request({
      type: "pty.send_prompt",
      requestId: randomUUID(),
      ptyId,
      text,
      submit: opts.submit ?? true,
      ...(opts.bracketedPaste !== undefined ? { bracketedPaste: opts.bracketedPaste } : {}),
      ...(opts.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
    });
    if (reply.type !== "pty.prompt_ack") throw new ManagedPtyError("unexpected_reply");
    return reply;
  }

  async putAttachment(opts: {
    ptyId: string;
    filename?: string;
    mimeType?: string;
    dataBase64: string;
  }): Promise<PutAttachmentResult> {
    const reply = await this.request({
      type: "pty.put_attachment",
      requestId: randomUUID(),
      ptyId: opts.ptyId,
      ...(opts.filename ? { filename: opts.filename } : {}),
      ...(opts.mimeType ? { mimeType: opts.mimeType } : {}),
      dataBase64: opts.dataBase64,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as PutAttachmentResult;
  }

  async interrupt(opts: {
    ptyId: string;
    strategy?: InterruptStrategy;
    waitForIdleMs?: number;
  }): Promise<InterruptPtyResult> {
    const reply = await this.request({
      type: "pty.interrupt",
      requestId: randomUUID(),
      ptyId: opts.ptyId,
      ...(opts.strategy ? { strategy: opts.strategy } : {}),
      ...(opts.waitForIdleMs !== undefined ? { waitForIdleMs: opts.waitForIdleMs } : {}),
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as InterruptPtyResult;
  }

  resize(opts: { ptyId: string; attachEpoch: DecimalOffset; cols: number; rows: number }): void {
    this.writeRaw({
      type: "pty.resize",
      ptyId: opts.ptyId,
      attachEpoch: opts.attachEpoch,
      cols: opts.cols,
      rows: opts.rows,
    });
  }

  credit(ptyId: string, attachEpoch: DecimalOffset, ackOffset: DecimalOffset): void {
    this.writeRaw({
      type: "pty.credit",
      ptyId,
      attachEpoch,
      ackOffset,
    });
  }

  resync(ptyId: string, attachEpoch: DecimalOffset, historyLines?: number): void {
    this.writeRaw({
      type: "pty.resync",
      ptyId,
      attachEpoch,
      ...(historyLines !== undefined ? { historyLines } : {}),
    });
  }

  async readScreen(ptyId: string, lines = 200): Promise<string[]> {
    const reply = await this.request({
      type: "pty.read_screen",
      requestId: randomUUID(),
      ptyId,
      lines,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return (reply.data as { lines: string[] }).lines;
  }

  async updateMetadata(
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
      >
    >,
  ): Promise<PtySummary> {
    const reply = await this.request({
      type: "pty.update_metadata",
      requestId: randomUUID(),
      ptyId,
      patch,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as PtySummary;
  }

  async stop(
    ptyId: string,
    signalOrOpts?:
      | string
      | { signal?: string; cleanupWorkspace?: boolean; forceCleanupWorkspace?: boolean },
  ): Promise<StopPtyResult> {
    const opts =
      typeof signalOrOpts === "string" ? { signal: signalOrOpts } : (signalOrOpts ?? {});
    const timeoutMs =
      opts.cleanupWorkspace === true ? Math.max(this.requestTimeoutMs, 65_000) : undefined;
    const reply = await this.request(
      {
        type: "pty.stop",
        requestId: randomUUID(),
        ptyId,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.cleanupWorkspace === true ? { cleanupWorkspace: true } : {}),
        ...(opts.forceCleanupWorkspace === true ? { forceCleanupWorkspace: true } : {}),
      },
      timeoutMs,
    );
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as StopPtyResult;
  }

  async boardRegisterMember(input: BoardRegisterMemberInput): Promise<BoardRegisterMemberResult> {
    const reply = await this.request({
      type: "board.register_member",
      requestId: randomUUID(),
      ...input,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardRegisterMemberResult;
  }

  async boardPost(input: BoardPostInput): Promise<BoardPostResult> {
    const reply = await this.request({
      type: "board.post",
      requestId: randomUUID(),
      ...input,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardPostResult;
  }

  async boardRead(input: BoardReadInput): Promise<BoardReadResult> {
    const reply = await this.request({
      type: "board.read",
      requestId: randomUUID(),
      ...input,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardReadResult;
  }

  async boardWait(input: BoardWaitInput): Promise<BoardWaitResult> {
    const waitMs =
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
        ? Math.max(0, Math.round(input.timeoutMs))
        : 30_000;
    const reply = await this.request(
      {
        type: "board.wait",
        requestId: randomUUID(),
        ...input,
      },
      Math.max(this.requestTimeoutMs, waitMs + 5_000),
    );
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardWaitResult;
  }

  async boardStatus(input: BoardStatusInput): Promise<BoardStatusResult> {
    const reply = await this.request({
      type: "board.status",
      requestId: randomUUID(),
      ...input,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardStatusResult;
  }

  async boardSyncSessionDirectory(
    input: BoardSyncSessionDirectoryInput,
  ): Promise<BoardSyncSessionDirectoryResult> {
    const reply = await this.request({
      type: "board.sync_session_directory",
      requestId: randomUUID(),
      ...input,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardSyncSessionDirectoryResult;
  }

  async boardResolve(input: BoardResolveInput): Promise<BoardResolveResult> {
    const reply = await this.request({
      type: "board.resolve",
      requestId: randomUUID(),
      ...input,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardResolveResult;
  }

  async boardReadSession(input: BoardReadSessionInput): Promise<BoardReadSessionResult> {
    const reply = await this.request({
      type: "board.read_session",
      requestId: randomUUID(),
      ...input,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardReadSessionResult;
  }

  async boardWakeSession(input: BoardWakeSessionInput): Promise<BoardWakeSessionResult> {
    const reply = await this.request(
      {
        type: "board.wake_session",
        requestId: randomUUID(),
        ...input,
      },
      Math.max(this.requestTimeoutMs, 25_000),
    );
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardWakeSessionResult;
  }

  async boardListScopes(input?: BoardListScopesInput): Promise<BoardListScopesResult> {
    const reply = await this.request({
      type: "board.list_scopes",
      requestId: randomUUID(),
      ...(input?.accountKey ? { accountKey: input.accountKey } : {}),
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardListScopesResult;
  }

  async boardLeaderStatus(input: BoardLeaderStatusInput): Promise<BoardLeaderStatusResult> {
    const reply = await this.request({
      type: "board.leader_status",
      requestId: randomUUID(),
      ...input,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardLeaderStatusResult;
  }

  async boardLeaderHandover(input: BoardLeaderHandoverInput): Promise<BoardLeaderHandoverResult> {
    const reply = await this.request(
      {
        type: "board.leader_handover",
        requestId: randomUUID(),
        ...input,
      },
      input.timeoutMs !== undefined
        ? Math.max(this.requestTimeoutMs, input.timeoutMs + 2_000)
        : undefined,
    );
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardLeaderHandoverResult;
  }

  async boardLeaderStepDown(input: BoardLeaderStepDownInput): Promise<BoardLeaderStepDownResult> {
    const reply = await this.request({
      type: "board.leader_step_down",
      requestId: randomUUID(),
      ...input,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardLeaderStepDownResult;
  }

  async boardPeerRpc(input: BoardPeerRpcInput): Promise<BoardPeerRpcResult> {
    const reply = await this.request({
      type: "board.peer_rpc",
      requestId: randomUUID(),
      ...input,
    });
    if (reply.type !== "ok") throw new ManagedPtyError("unexpected_reply");
    return reply.data as BoardPeerRpcResult;
  }

  close(): void {
    if (this.closed) return;
    this.handleClosed();
    this.socket.destroy();
  }

  private writeRaw(message: ClientMessage): void {
    if (this.closed || this.socket.destroyed) {
      throw new ManagedPtyError("client_closed", "IPC connection is closed");
    }
    this.socket.write(encodeLengthPrefixed(message));
  }

  private request(
    message: ClientMessage & { requestId: string },
    timeoutMsOverride?: number,
  ): Promise<ServerMessage> {
    if (this.closed) {
      return Promise.reject(new ManagedPtyError("client_closed", "IPC connection is closed"));
    }
    const timeoutMs = timeoutMsOverride ?? this.requestTimeoutMs;
    return new Promise<ServerMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(message.requestId);
        reject(new ManagedPtyError("request_timeout", `Request ${message.type} timed out`));
      }, timeoutMs);
      this.pending.set(message.requestId, { resolve, reject, timer });
      try {
        this.writeRaw(message);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(message.requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleMessage(msg: ServerMessage): void {
    const reqId =
      "requestId" in msg && typeof msg.requestId === "string" ? msg.requestId : undefined;
    if (reqId) {
      const waiter = this.pending.get(reqId);
      if (waiter) {
        this.pending.delete(reqId);
        clearTimeout(waiter.timer);
        if (msg.type === "error") {
          waiter.reject(new ManagedPtyError(msg.code, msg.message));
          return;
        }
        // Fan out `pty.attached` synchronously BEFORE resolving so listeners process
        // `pty.attached` strictly ahead of any `pty.data` frame in the same socket read.
        if (msg.type === "pty.attached") {
          for (const listener of this.listeners) {
            try {
              listener(msg);
            } catch {
              // Isolate listener failures
            }
          }
        }
        waiter.resolve(msg);
        return;
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(msg);
      } catch {
        // Isolate listener failures
      }
    }
  }

  private handleClosed(): void {
    if (this.closed) return;
    this.closed = true;
    const err = new ManagedPtyError("connection_closed", "IPC connection closed");
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.pending.clear();
  }
}

export { ManagedPtyClient as ManagedPtyIpcClient };
