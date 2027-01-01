import { randomUUID } from "node:crypto";
import net from "node:net";
import {
  encodeLengthPrefixed,
  LengthPrefixedDecoder,
  MANAGED_PTY_PROTOCOL_VERSION,
  ManagedPtyError,
  type BoardAccessProfile,
  type BoardListScopesInput,
  type BoardListScopesResult,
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
  type BoardWaitInput,
  type BoardWaitResult,
  type BoardWakeSessionInput,
  type BoardWakeSessionResult,
  type LaunchPermissionMode,
  type LaunchSessionMode,
  type LaunchSessionResult,
  type ManagedAgentEngine,
  type PtyLifecycleState,
  type PtyMetadata,
  type PtySummary,
} from "@nexting/managed-pty";
import { resolveDaemonAuth, type AgentEnvConfig } from "./env.js";

export type WorkspaceIsolationMode = "inherit" | "share" | "branch";
export type WorkspaceIsolationStatus = "active" | "retained" | "cleaned";

export interface WorkspaceIsolationRequest {
  mode: WorkspaceIsolationMode;
  baseRef?: string;
  branchName?: string;
  label?: string;
}

export interface WorkspaceIsolationState {
  workspaceIsolationId: string;
  mode: WorkspaceIsolationMode;
  requestedCwd: string;
  resolvedCwd: string;
  repoRoot?: string;
  baseRef?: string;
  branchName?: string;
  isolatedPath?: string;
  provisionedAt: number;
  cleanedAt?: number;
  status: WorkspaceIsolationStatus;
  ownerPtyId?: string;
}

export interface PtyOwnershipInput {
  handle?: string;
  rootWorkspaceId?: string;
  accessProfile?: BoardAccessProfile;
  canSpawnHelpers?: boolean;
}

export interface OwnershipTreeNode {
  ptyId: string;
  handle?: string;
  ownerPtyId?: string;
  ownerHandle?: string;
  rootWorkspaceId?: string;
  accessProfile: BoardAccessProfile;
  canSpawnHelpers: boolean;
  state: PtyLifecycleState;
  helperPtyIds: string[];
}

export interface GetOwnershipTreeResult {
  nodes: OwnershipTreeNode[];
  retiredHandles: Record<string, string[]>;
}

export interface CleanupWorkspaceResult {
  ok: boolean;
  workspaceIsolationId: string;
  mode: WorkspaceIsolationMode;
  cleaned: boolean;
  status: WorkspaceIsolationStatus;
  reason?: string;
  unlanded?: {
    dirtyFiles: number;
    unmergedCommits: number;
  };
}

export interface ExtendedHelloAck {
  type: "hello_ack";
  protocolVersion: typeof MANAGED_PTY_PROTOCOL_VERSION;
  daemonId: string;
  pid: number;
  startedAt: number;
  daemonVersion?: string;
  capabilities?: string[];
  principalRole?: "root" | "member";
  actorPtyId?: string;
  actorHandle?: string;
}

export interface ExtendedPtySummary extends PtySummary {
  metadata: PtyMetadata & {
    ownership?: {
      handle?: string;
      ownerPtyId?: string;
      ownerHandle?: string;
      rootWorkspaceId?: string;
      accessProfile: BoardAccessProfile;
      canSpawnHelpers: boolean;
      createdAt: number;
    };
    workspaceIsolation?: WorkspaceIsolationState;
  };
}

export interface ExtendedLaunchSessionResult extends Omit<LaunchSessionResult, "summary"> {
  summary: ExtendedPtySummary;
  workspaceIsolation?: WorkspaceIsolationState;
}

export interface ExtendedStopPtyResult extends ExtendedPtySummary {
  orphanedHelperPtyIds?: string[];
  workspaceCleanup?: CleanupWorkspaceResult;
}

interface PendingRpc {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface AgentRpcConnectOptions {
  clientId?: string;
  principal?: BoardPrincipalContext;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export class AgentRpcClient {
  private readonly socket: net.Socket;
  private readonly decoder = new LengthPrefixedDecoder();
  private readonly pending = new Map<string, PendingRpc>();
  private readonly requestTimeoutMs: number;
  private closed = false;
  private ack?: ExtendedHelloAck;

  private constructor(socket: net.Socket, requestTimeoutMs: number) {
    this.socket = socket;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  static async connect(
    envConfig: AgentEnvConfig,
    options: AgentRpcConnectOptions = {},
  ): Promise<AgentRpcClient> {
    const auth = resolveDaemonAuth(envConfig);
    const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
    const requestTimeoutMs =
      options.requestTimeoutMs ?? (process.platform === "win32" ? 20_000 : 15_000);

    const socket = net.connect(auth.socketPath);
    const client = new AgentRpcClient(socket, requestTimeoutMs);

    const handshake = new Promise<ExtendedHelloAck>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new ManagedPtyError("connect_timeout", "Timed out connecting to managed-pty daemon"));
      }, connectTimeoutMs);

      const onError = (err: Error) => {
        clearTimeout(timer);
        reject(new ManagedPtyError("connect_failed", err.message));
      };

      socket.once("error", onError);
      socket.once("connect", () => {
        try {
          const helloPayload: Record<string, unknown> = {
            type: "hello",
            protocolVersion: MANAGED_PTY_PROTOCOL_VERSION,
            clientId: options.clientId ?? `nexting-agent-${process.pid}`,
            clientKind: "cli",
          };
          if (auth.authMode === "scoped_member") {
            // Strictly scoped member token — never send or touch root token.
            helloPayload.scopedToken = auth.scopedToken;
          } else {
            helloPayload.token = auth.rootToken;
            if (options.principal) {
              helloPayload.principal = options.principal;
            }
          }
          client.writeFrame(helloPayload);
        } catch (err) {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });

      socket.on("data", (chunk: Buffer) => {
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
          const msg = raw as Record<string, unknown>;
          if (!client.ack) {
            if (msg.type === "hello_ack") {
              client.ack = msg as unknown as ExtendedHelloAck;
              clearTimeout(timer);
              socket.off("error", onError);
              resolve(client.ack);
              continue;
            }
            if (msg.type === "error") {
              clearTimeout(timer);
              socket.destroy();
              reject(
                new ManagedPtyError(
                  typeof msg.code === "string" ? msg.code : "unauthorized",
                  typeof msg.message === "string" ? msg.message : "Authentication failed",
                ),
              );
              return;
            }
          } else {
            client.handleMessage(msg);
          }
        }
      });

      socket.once("close", () => {
        clearTimeout(timer);
        client.handleClosed();
        if (!client.ack) {
          reject(
            new ManagedPtyError(
              "connection_closed",
              "Daemon closed connection before hello_ack",
            ),
          );
        }
      });
    });

    await handshake;
    socket.on("error", () => {
      client.handleClosed();
    });
    return client;
  }

  get helloAck(): ExtendedHelloAck | undefined {
    return this.ack;
  }

  async sendRequest<T>(
    type: string,
    payload: Record<string, unknown> = {},
    timeoutMsOverride?: number,
  ): Promise<T> {
    if (this.closed) {
      throw new ManagedPtyError("client_closed", "IPC connection is closed");
    }
    const requestId = randomUUID();
    const timeoutMs = timeoutMsOverride ?? this.requestTimeoutMs;
    const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new ManagedPtyError("request_timeout", `Request ${type} timed out`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        this.writeFrame({ ...payload, type, requestId });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    if (reply.type !== "ok") {
      throw new ManagedPtyError(
        "unexpected_reply",
        `Unexpected reply type "${String(reply.type)}" for ${type}`,
      );
    }
    return reply.data as T;
  }

  async launchSession(params: {
    engine: ManagedAgentEngine;
    cwd: string;
    mode?: LaunchSessionMode;
    nativeSessionId?: string;
    model?: string;
    permissionMode?: LaunchPermissionMode;
    commandOverride?: string;
    cols?: number;
    rows?: number;
    reuseExisting?: boolean;
    checkOccupancy?: boolean;
    workspaceIsolation?: WorkspaceIsolationRequest;
    ownership?: PtyOwnershipInput;
    metadata?: Pick<PtyMetadata, "label" | "workspaceId" | "matterId">;
  }): Promise<ExtendedLaunchSessionResult> {
    const timeoutMs =
      params.workspaceIsolation && params.workspaceIsolation.mode !== "inherit"
        ? Math.max(this.requestTimeoutMs, 65_000)
        : undefined;
    return this.sendRequest<ExtendedLaunchSessionResult>(
      "pty.launch_session",
      params as Record<string, unknown>,
      timeoutMs,
    );
  }

  async spawnPty(params: {
    command: string;
    args?: string[];
    cwd: string;
    envOverrides?: Record<string, string>;
    cols?: number;
    rows?: number;
    workspaceIsolation?: WorkspaceIsolationRequest;
    ownership?: PtyOwnershipInput;
    metadata?: Pick<
      PtyMetadata,
      "engine" | "label" | "workspaceId" | "matterId" | "nativeSessionId"
    >;
  }): Promise<ExtendedPtySummary> {
    const timeoutMs =
      params.workspaceIsolation && params.workspaceIsolation.mode !== "inherit"
        ? Math.max(this.requestTimeoutMs, 65_000)
        : undefined;
    return this.sendRequest<ExtendedPtySummary>(
      "pty.spawn",
      params as Record<string, unknown>,
      timeoutMs,
    );
  }

  async listPtys(includeExited = true): Promise<ExtendedPtySummary[]> {
    const res = await this.sendRequest<{ sessions: ExtendedPtySummary[] }>("pty.list", {
      includeExited,
    });
    return res.sessions;
  }

  async getOwnershipTree(rootWorkspaceId?: string): Promise<GetOwnershipTreeResult> {
    return this.sendRequest<GetOwnershipTreeResult>(
      "pty.get_ownership_tree",
      rootWorkspaceId !== undefined ? { rootWorkspaceId } : {},
    );
  }

  async stopPty(
    ptyId: string,
    opts?: { signal?: string; cleanupWorkspace?: boolean; forceCleanupWorkspace?: boolean },
  ): Promise<ExtendedStopPtyResult> {
    const timeoutMs =
      opts?.cleanupWorkspace === true
        ? Math.max(this.requestTimeoutMs, 65_000)
        : undefined;
    return this.sendRequest<ExtendedStopPtyResult>(
      "pty.stop",
      {
        ptyId,
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(opts?.cleanupWorkspace === true ? { cleanupWorkspace: true } : {}),
        ...(opts?.forceCleanupWorkspace === true ? { forceCleanupWorkspace: true } : {}),
      },
      timeoutMs,
    );
  }

  async cleanupWorkspace(opts: {
    ptyId?: string;
    workspaceIsolationId?: string;
    force?: boolean;
  }): Promise<CleanupWorkspaceResult> {
    return this.sendRequest<CleanupWorkspaceResult>(
      "pty.cleanup_workspace",
      {
        ...(opts.ptyId !== undefined ? { ptyId: opts.ptyId } : {}),
        ...(opts.workspaceIsolationId !== undefined
          ? { workspaceIsolationId: opts.workspaceIsolationId }
          : {}),
        ...(opts.force === true ? { force: true } : {}),
      },
      Math.max(this.requestTimeoutMs, 65_000),
    );
  }

  async boardRegisterMember(
    input: BoardRegisterMemberInput,
  ): Promise<BoardRegisterMemberResult> {
    return this.sendRequest<BoardRegisterMemberResult>(
      "board.register_member",
      input as unknown as Record<string, unknown>,
    );
  }

  async boardPost(input: BoardPostInput): Promise<BoardPostResult> {
    return this.sendRequest<BoardPostResult>(
      "board.post",
      input as unknown as Record<string, unknown>,
    );
  }

  async boardRead(input: BoardReadInput): Promise<BoardReadResult> {
    return this.sendRequest<BoardReadResult>(
      "board.read",
      input as unknown as Record<string, unknown>,
    );
  }

  async boardWait(input: BoardWaitInput): Promise<BoardWaitResult> {
    const waitMs =
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
        ? Math.max(0, Math.round(input.timeoutMs))
        : 30_000;
    return this.sendRequest<BoardWaitResult>(
      "board.wait",
      input as unknown as Record<string, unknown>,
      Math.max(this.requestTimeoutMs, waitMs + 5_000),
    );
  }

  async boardStatus(input: BoardStatusInput): Promise<BoardStatusResult> {
    return this.sendRequest<BoardStatusResult>(
      "board.status",
      input as unknown as Record<string, unknown>,
    );
  }

  async boardResolve(input: BoardResolveInput): Promise<BoardResolveResult> {
    return this.sendRequest<BoardResolveResult>(
      "board.resolve",
      input as unknown as Record<string, unknown>,
    );
  }

  async boardReadSession(input: BoardReadSessionInput): Promise<BoardReadSessionResult> {
    return this.sendRequest<BoardReadSessionResult>(
      "board.read_session",
      input as unknown as Record<string, unknown>,
    );
  }

  async boardWakeSession(input: BoardWakeSessionInput): Promise<BoardWakeSessionResult> {
    return this.sendRequest<BoardWakeSessionResult>(
      "board.wake_session",
      input as unknown as Record<string, unknown>,
      Math.max(this.requestTimeoutMs, 25_000),
    );
  }

  async boardListScopes(input?: BoardListScopesInput): Promise<BoardListScopesResult> {
    return this.sendRequest<BoardListScopesResult>(
      "board.list_scopes",
      input?.accountKey ? { accountKey: input.accountKey } : {},
    );
  }

  close(): void {
    if (this.closed) return;
    this.handleClosed();
    this.socket.destroy();
  }

  private writeFrame(message: Record<string, unknown>): void {
    if (this.closed || this.socket.destroyed) {
      throw new ManagedPtyError("client_closed", "IPC connection is closed");
    }
    this.socket.write(encodeLengthPrefixed(message));
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const reqId = typeof msg.requestId === "string" ? msg.requestId : undefined;
    if (!reqId) return;
    const waiter = this.pending.get(reqId);
    if (!waiter) return;
    this.pending.delete(reqId);
    clearTimeout(waiter.timer);
    if (msg.type === "error") {
      waiter.reject(
        new ManagedPtyError(
          typeof msg.code === "string" ? msg.code : "operation_failed",
          typeof msg.message === "string" ? msg.message : "Daemon request failed",
        ),
      );
      return;
    }
    waiter.resolve(msg);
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

export async function withAgentRpcClient<T>(
  envConfig: AgentEnvConfig,
  fn: (client: AgentRpcClient) => Promise<T>,
  options?: AgentRpcConnectOptions,
): Promise<T> {
  const client = await AgentRpcClient.connect(envConfig, options);
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}
