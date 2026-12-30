import {
  ManagedPtyError,
  validateBoardNodeId,
  validateBoardNodeRole,
  validateBoardPeerDescriptor,
  type BoardNodeRole,
  type BoardPeerDescriptor,
} from "@nexting/managed-pty";
import { AgentBoardService } from "./board-service.js";
import { DistributedBoardCoordinator } from "./distributed-coordinator.js";
import {
  HttpBoardPeerTransport,
  type HttpPeerServerInfo,
} from "./http-peer-transport.js";

/**
 * Parses a `--peers` CLI item of the form `<nodeId>:<role>:<http(s)Url>`.
 * Safely supports colons inside `nodeId` (e.g., `mac:node-1:voter:http://127.0.0.1:9001`)
 * by anchoring on the `:http://` or `:https://` URL separator first.
 */
export function parseBoardPeerArg(rawItem: string): BoardPeerDescriptor {
  const item = rawItem.trim();
  const urlSepMatch = /:(?=https?:\/\/)/i.exec(item);
  if (!urlSepMatch || urlSepMatch.index <= 0) {
    throw new ManagedPtyError(
      "invalid_board_peer",
      `Invalid peer entry "${rawItem}"; expected <nodeId>:<role>:<http(s)Url>`,
    );
  }
  const head = item.slice(0, urlSepMatch.index);
  const endpoint = item.slice(urlSepMatch.index + 1);
  const roleSep = head.lastIndexOf(":");
  if (roleSep <= 0 || roleSep >= head.length - 1) {
    throw new ManagedPtyError(
      "invalid_board_peer",
      `Invalid peer entry "${rawItem}"; expected <nodeId>:<role>:<http(s)Url>`,
    );
  }
  const nodeId = head.slice(0, roleSep);
  const role = head.slice(roleSep + 1);
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(endpoint);
  } catch {
    throw new ManagedPtyError(
      "invalid_peer_endpoint",
      `Invalid peer endpoint URL in "${rawItem}"`,
    );
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new ManagedPtyError(
      "invalid_peer_endpoint",
      `Unsupported peer endpoint protocol: ${parsedUrl.protocol}`,
    );
  }
  return validateBoardPeerDescriptor({ nodeId, role, endpoint });
}

export function validateBoardPeerPort(rawPort: unknown, flagName = "--port"): number {
  if (typeof rawPort === "string") {
    const trimmed = rawPort.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new ManagedPtyError(
        "invalid_peer_port",
        `${flagName} must be an integer between 0 and 65535 (got "${rawPort}")`,
      );
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      throw new ManagedPtyError(
        "invalid_peer_port",
        `${flagName} must be an integer between 0 and 65535 (got "${rawPort}")`,
      );
    }
    return parsed;
  }
  if (typeof rawPort !== "number" || !Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    throw new ManagedPtyError(
      "invalid_peer_port",
      `${flagName} must be an integer between 0 and 65535 (got ${String(rawPort)})`,
    );
  }
  return rawPort;
}

export interface BoardPeerNodeOptions {
  stateDir: string;
  nodeId: string;
  nodeRole?: BoardNodeRole;
  authToken: string;
  host?: string;
  port?: number;
  peers?: readonly BoardPeerDescriptor[];
  defaultLeaderHandle?: string;
  heartbeatMs?: number;
  electionTimeoutMinMs?: number;
  electionTimeoutMaxMs?: number;
  leaseMs?: number;
  rpcTimeoutMs?: number;
  replicationCommitTimeoutMs?: number;
  maxBodyBytes?: number;
  autoStartTimers?: boolean;
  stallCheckIntervalMs?: number;
  clock?: () => number;
  random?: () => number;
}

/**
 * Self-contained runnable distributed Agent Board peer node pairing
 * `AgentBoardService`, `DistributedBoardCoordinator`, and `HttpBoardPeerTransport`.
 */
export class BoardPeerNode {
  readonly nodeId: string;
  readonly nodeRole: BoardNodeRole;
  readonly board: AgentBoardService;
  readonly transport: HttpBoardPeerTransport;
  readonly coordinator: DistributedBoardCoordinator;

  private started = false;

  constructor(options: BoardPeerNodeOptions) {
    this.nodeId = validateBoardNodeId(options.nodeId, "nodeId");
    this.nodeRole = validateBoardNodeRole(options.nodeRole ?? "voter", "nodeRole");
    const port = validateBoardPeerPort(options.port ?? 0, "port");

    const endpoints: Record<string, string> = {};
    for (const peer of options.peers ?? []) {
      if (peer.endpoint && peer.nodeId !== this.nodeId) {
        endpoints[peer.nodeId] = peer.endpoint;
      }
    }

    this.transport = new HttpBoardPeerTransport({
      authToken: options.authToken,
      host: options.host ?? "127.0.0.1",
      port,
      peerEndpoints: endpoints,
      maxBodyBytes: options.maxBodyBytes,
      defaultTimeoutMs: options.rpcTimeoutMs,
    });

    this.board = new AgentBoardService({
      stateDir: options.stateDir,
      clock: options.clock,
      stallCheckIntervalMs: options.stallCheckIntervalMs ?? 0,
    });

    this.coordinator = new DistributedBoardCoordinator({
      nodeId: options.nodeId,
      nodeRole: this.nodeRole,
      peers: options.peers ?? [],
      transport: this.transport,
      store: this.board.store,
      boardService: this.board,
      defaultLeaderHandle: options.defaultLeaderHandle,
      heartbeatMs: options.heartbeatMs,
      electionTimeoutMinMs: options.electionTimeoutMinMs,
      electionTimeoutMaxMs: options.electionTimeoutMaxMs,
      leaseMs: options.leaseMs,
      rpcTimeoutMs: options.rpcTimeoutMs,
      replicationCommitTimeoutMs: options.replicationCommitTimeoutMs,
      autoStartTimers: options.autoStartTimers,
      now: options.clock,
      random: options.random,
    });

    this.board.setCoordinator(this.coordinator);
    this.transport.setHandler((req) => this.coordinator.handlePeerRpc(req));
  }

  get serverInfo(): HttpPeerServerInfo | undefined {
    return this.transport.info;
  }

  setPeerEndpoint(peerNodeId: string, endpointUrl: string): void {
    this.transport.setPeerEndpoint(peerNodeId, endpointUrl);
  }

  async start(): Promise<HttpPeerServerInfo> {
    const info = await this.transport.start();
    if (!this.started) {
      this.started = true;
      this.board.start();
      this.coordinator.start();
    }
    return info;
  }

  async stop(): Promise<void> {
    this.started = false;
    this.coordinator.dispose();
    this.board.dispose();
    await this.transport.close();
  }
}
