import { cancelConnectionEvidence, noteConnectionTermination } from "./connection-evidence.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Agent as HttpAgent } from "node:http";
import WebSocket, { type ClientOptions, type RawData } from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";
import { Agent, ProxyAgent, fetch as networkFetch, type Dispatcher } from "undici";
import { createReconnectBackoff } from "./bridge-lifecycle-guards.js";
import { createNetworkResourceBudget, type NetworkResourceBudget } from "./network-resource-budget.js";
import { createOwnedDirectAgent, createOwnedProxyAgent } from "./owned-proxy-agent.js";
import { createBoundedNetworkFetch } from "./control-plane-transport.js";
import type { SessionNetworkContext } from "./session-network-context.js";

type Frame = Record<string, unknown>;
type Lane = {
  context: SessionNetworkContext;
  socket?: WebSocket;
  ready: boolean;
  retry?: NodeJS.Timeout;
  clockOffset: number;
  peerHandoffMs?: number;
  dispatcher?: Dispatcher;
  backoff: ReturnType<typeof createReconnectBackoff>;
  dialing?: boolean;
  removed?: boolean;
  endDial?: () => void;
  activeHttp?: number;
  fetch?: ReturnType<typeof createBoundedNetworkFetch>;
};
type Binding = {
  context: SessionNetworkContext;
  revision: number;
  acknowledged: boolean;
};
type TermBinding = {
  sessionId: string;
  instanceId: string;
  agentRuntimeInstanceId: string;
};
type TermLease = { termId: string; binding: TermBinding };
type ArchiveLease = {
  sessionId: string;
  requestId: string;
  requestType: string;
  lane: Lane;
  socket: WebSocket;
  expiresAt: number;
};
const archiveResponses: Record<string, readonly string[]> = {
  cc_get_transcript: ["cc_transcript_ack", "cc_transcript_result"],
  cc_get_subagent_transcript: ["cc_transcript_ack", "cc_subagent_transcript_result"],
  cc_get_subagent_file_preview: ["cc_transcript_ack", "cc_subagent_file_preview_result"],
  cc_read_file: ["cc_file_result"],
  cc_file_stream_start: ["cc_file_stream_begin", "cc_file_stream_chunk", "cc_file_stream_end", "cc_file_stream_error"],
};
type Pending = {
  control?: { lane: Lane; socket: WebSocket };
  archive?: ArchiveLease;
  term?: TermLease;
  bytes: number;
  frame: Frame;
  binding?: Binding;
  id: string;
  callback?: (error?: Error) => void;
  queuedAt: number;
};
const object = (v: unknown): v is Frame =>
  !!v && typeof v === "object" && !Array.isArray(v);
export type SessionNetworkTransportOptions = {
  url: string;
  bridgeId: string;
  accountDeviceId: string;
  discover: () => SessionNetworkContext[];
  defaultProxy?: string;
  defaultRouteAvailable?: boolean;
  refreshMs?: number;
  handoffTimeoutMs?: number;
  createSocket?: (url: string, options: ClientOptions) => WebSocket;
  log?: (message: string) => void;
  socketOptions?: ClientOptions;
  /** Explicit v2 separates device control from session routes. Legacy callers use v1. */
  protocolVersion?: 1 | 2;
  /** Local data route bound, further constrained by the host resource budget. */
  maxDataLanes?: number;
  resourceBudget?: NetworkResourceBudget;
};

const access = new WeakMap<
  WebSocket,
  {
    refresh: () => void;
    fetch: (sessionId?: string) => typeof networkFetch;
    current: (data: RawData) => boolean;
    heartbeatDeadline: () => number | undefined;
    recoverHeartbeat: () => boolean;
  }
>();

export function refreshSessionNetwork(socket: WebSocket | null): void {
  if (socket) access.get(socket)?.refresh();
}

/** Probe a surviving physical route once within a fixed liveness recovery budget. */
export function recoverSessionNetworkHeartbeat(socket: WebSocket): boolean {
  return access.get(socket)?.recoverHeartbeat() ?? false;
}

export function isSessionNetworkTransport(socket: WebSocket): boolean {
  return access.has(socket);
}

/** A fixed deadline for the one outstanding serving heartbeat, never extended
 * by later sends or unrelated transport activity. Legacy sockets have none. */
export function sessionNetworkHeartbeatDeadline(socket: WebSocket): number | undefined {
  return access.get(socket)?.heartbeatDeadline();
}

const isPlainHeartbeat = (frame: Frame): boolean => frame.type === "heartbeat" &&
  Object.keys(frame).every(key => ["type", "desktopAlive", "sessionListHealth"].includes(key));
const isPlainHeartbeatAck = (frame: Frame): boolean => frame.type === "heartbeat_ack" &&
  Object.keys(frame).every(key => ["type", "networkReadiness", "networkTransportVersion", "e2eProtectedDeliveryPaused"].includes(key));

export function isCurrentSessionNetworkFrame(
  socket: WebSocket,
  data: RawData,
): boolean {
  return access.get(socket)?.current(data) ?? true;
}

export function sessionNetworkFetch(
  socket: WebSocket | null,
  sessionId?: string,
): typeof networkFetch | undefined {
  return socket ? access.get(socket)?.fetch(sessionId) : undefined;
}

/** One hub/codec, independently reconnecting session routes. Aggregate inventory
 * and protocol heartbeats remain logical bridge control data. */
export function createSessionNetworkTransport(
  options: SessionNetworkTransportOptions,
): WebSocket {
  const logical = Reflect.construct(WebSocket, [
    null,
    undefined,
    { autoPong: false },
  ]) as WebSocket;
  const runtime = randomUUID();
  const protocolVersion = options.protocolVersion ?? 1;
  const v2 = protocolVersion === 2;
  const maxDataLanes = Math.max(1, Math.min(31, Number.isSafeInteger(options.maxDataLanes) ? options.maxDataLanes! : 8));
  const budget = options.resourceBudget ?? (v2 ? createNetworkResourceBudget() : undefined);
  const lanes = new Map<string, Lane>();
  const bindings = new Map<string, Binding>();
  const terms = new Map<string, TermBinding>();
  const requests = new Map<
    string,
    { sessionId: string; revision: number; expiresAt: number; term?: TermLease }
  >();
  const archives = new Map<string, ArchiveLease>();
  const archiveScope = new AsyncLocalStorage<ArchiveLease>();
  const queue: Pending[] = [];
  const fences = new WeakMap<object, () => boolean>();
  let queuedBytes = 0;
  let bindingWait: NodeJS.Timeout | undefined;
  const createSocket =
    options.createSocket ?? ((url, config) => new WebSocket(url, config));
  const handoffMs = Math.max(1, Math.min(10_000, options.handoffTimeoutMs ?? 8_000));
  let state: number = WebSocket.CONNECTING;
  let closed = false;
  let sentSequence = 0;
  let receivedSequence = 0;
  type Flight = { pending: Pending; lane: Lane; socket: WebSocket; timer: NodeJS.Timeout; deadline: number };
  const inFlight = new Map<string, Flight>();
  let inFlightBytes = 0;
  let draining = false;
  const isBarrier = (frame: Frame) => ["cc_hello", "cc_term_hello", "cc_term_bye"].includes(String(frame.type));
  function finishFlight(id: string): Flight | undefined {
    const flight = inFlight.get(id);
    if (!flight) return undefined;
    clearTimeout(flight.timer);
    inFlight.delete(id);
    inFlightBytes -= flight.pending.bytes;
    return flight;
  }
  let heartbeatWait: { id: string; deadline: number } | undefined;
  let lastHeartbeat: { frame: Frame; lane?: Lane; socket?: WebSocket } | undefined;
  let heartbeatRecovery: { deadline: number; candidates: Set<WebSocket>; attempted: Set<WebSocket> } | undefined;
  let preferredControlSocket: WebSocket | undefined;
  const retiredSockets = new WeakSet<WebSocket>();
  let liveness: { id: string; socket: WebSocket; timer: NodeJS.Timeout; callback?: (error?: Error) => void } | undefined;
  const pendingDials = new Set<Lane>();
  let dialPump: NodeJS.Timeout | undefined;
  let activeDials = 0;
  let activeSockets = 0;
  function closeOwnedBudgetIfIdle(): void {
    if (closed && !options.resourceBudget && activeSockets === 0 &&
        [...lanes.values()].every(lane => !lane.activeHttp)) budget?.close();
  }
  const controlLane = () => v2 ? lanes.get("control") : [...lanes.values()].find(lane => lane.ready);
  function finishLiveness(error?: Error): void {
    const pending = liveness;
    if (!pending) return;
    liveness = undefined;
    clearTimeout(pending.timer);
    heartbeatWait = undefined;
    pending.callback?.(error);
  }
  function retireLane(lane: Lane, socket: WebSocket, reason: string): void {
    if (lane.socket !== socket || retiredSockets.has(socket)) return;
    retiredSockets.add(socket);
    lane.ready = false;
    for (const binding of bindings.values())
      if (binding.context.channelId === lane.context.channelId) binding.acknowledged = false;
    const retired = [...inFlight.values()].filter(flight => flight.socket === socket);
    for (const flight of retired) finishFlight(flight.pending.id);
    // Invalidate every lease before callbacks can enqueue or execute new work.
    for (const flight of retired) fail(flight.pending, reason);
    if (liveness?.socket === socket) {
      finishLiveness(new Error(reason));
      beginControlRecovery();
    }
    noteConnectionTermination(socket, reason);
    socket.terminate();
  }
  function beginControlRecovery(): void {
    if (!v2 || !lastHeartbeat || heartbeatRecovery) return;
    heartbeatRecovery = { deadline: Date.now() + 40_000, candidates: new Set(), attempted: new Set() };
  }
  function sendLiveness(frame: Frame, callback?: (error?: Error) => void): void {
    const lane = controlLane();
    const socket = lane?.socket;
    if (!lane?.ready || !socket || socket.readyState !== WebSocket.OPEN)
      throw new Error("network_control_offline");
    if (liveness) throw new Error("network_heartbeat_pending");
    if (heartbeatRecovery && Date.now() >= heartbeatRecovery.deadline)
      throw new Error("network_heartbeat_timeout");
    const id = randomUUID();
    const deadline = Math.min(Date.now() + handoffMs, heartbeatRecovery?.deadline ?? Infinity);
    const wire = JSON.stringify({ type: "cc_network_liveness", id,
      expiresAt: deadline + lane.clockOffset, frame });
    if (Buffer.byteLength(wire) > 4096) throw new Error("network_liveness_too_large");
    lastHeartbeat = { frame, lane, socket };
    heartbeatWait = { id, deadline };
    const timer = setTimeout(() => {
      if (liveness?.id !== id) return;
      // A probe's short wire TTL is not the connection's receive-silence
      // budget. Release this probe so the next heartbeat can use the same
      // socket; the outer bridge owns sustained-silence reconnection.
      finishLiveness(new Error("network_heartbeat_timeout"));
    }, Math.max(1, deadline - Date.now()));
    timer.unref?.();
    liveness = { id, socket, timer, callback };
    try { socket.send(wire); }
    catch {
      retireLane(lane, socket, "network_send_failed");
      drain();
    }
  }
  function recoverHeartbeat(): boolean {
    if (v2) {
      if (closed || !lastHeartbeat) return false;
      if (!heartbeatRecovery || Date.now() >= heartbeatRecovery.deadline) return false;
      const lane = controlLane();
      if (lane?.ready && !liveness) {
        try { sendLiveness(lastHeartbeat.frame); } catch { /* bounded reconnect owns recovery */ }
      }
      return true;
    }
    if (closed || !lastHeartbeat) return false;
    const now = Date.now();
    if (heartbeatRecovery && now >= heartbeatRecovery.deadline) return false;
    if (heartbeatWait && now < heartbeatWait.deadline) return true;
    const previous = lastHeartbeat;
    if (previous.lane && previous.socket)
      retireLane(previous.lane, previous.socket, "network_heartbeat_timeout");
    const healthy = [...lanes.values()].filter(lane => lane.ready && lane.socket?.readyState === WebSocket.OPEN);
    if (!heartbeatRecovery) {
      if (!healthy.length) return false;
      const remaining = Math.max(0, ...[...inFlight.values()].map(flight => flight.deadline - now));
      const peer = Math.max(...healthy.map(lane => lane.peerHandoffMs ?? 10_000));
      heartbeatRecovery = {
        deadline: now + remaining + handoffMs + 2 * peer,
        candidates: new Set(healthy.map(lane => lane.socket!)),
        attempted: new Set(previous.socket ? [previous.socket] : []),
      };
    }
    const next = healthy.find(lane => heartbeatRecovery!.candidates.has(lane.socket!) && !heartbeatRecovery!.attempted.has(lane.socket!));
    if (!next) return false;
    preferredControlSocket = next.socket;
    heartbeatRecovery.attempted.add(next.socket!);
    heartbeatWait = undefined;
    try {
      // Fresh plaintext liveness only. Never replay uncertain business frames.
      logical.send(JSON.stringify(previous.frame));
      const wait = heartbeatWait as { id: string; deadline: number } | undefined;
      if (wait) wait.deadline = Math.min(wait.deadline, heartbeatRecovery.deadline);
      return !!wait;
    } catch {
      return false;
    }
  }
  const timers = new Set<NodeJS.Timeout>();
  const log = options.log ?? (() => {});
  Object.defineProperty(logical, "readyState", { get: () => state });
  Object.defineProperty(logical, "bufferedAmount", { get: () => queuedBytes + inFlightBytes });
  function fail(item: Pending, reason: string): void {
    if (heartbeatWait?.id === item.id) heartbeatWait = undefined;
    item.callback?.(new Error(reason));
    log(`session network handoff failed: ${reason}`);
  }
  function currentArchive(lease: ArchiveLease): boolean {
    return !closed && !bindings.has(lease.sessionId) &&
      archives.get(lease.requestId) === lease && lease.expiresAt > Date.now() &&
      lease.lane.ready && lease.lane.socket === lease.socket &&
      lease.socket.readyState === WebSocket.OPEN;
  }
  function sessionFor(frame: Frame): string | undefined {
    if (v2 && ["cc_hello", "cc_snapshot", "e2e_policy_ack", "bridge_update_status"].includes(String(frame.type)))
      return undefined;
    if (
      frame.type === "cc_create_turn" ||
      (frame.type === "cc_term_start" && frame.announceAsNew === true)
    )
      return undefined;
    const explicit =
      typeof frame.sessionId === "string" &&
      !["new", "__sessions__"].includes(frame.sessionId)
        ? frame.sessionId
        : typeof frame.provisionalSessionId === "string"
          ? frame.provisionalSessionId
          : undefined;
    const termSession =
      typeof frame.termId === "string"
        ? terms.get(frame.termId)?.sessionId
        : undefined;
    if (
      explicit &&
      termSession &&
      explicit !== termSession &&
      frame.type !== "cc_term_hello"
    )
      throw new Error("network_term_session_mismatch");
    if (
      typeof frame.termId === "string" &&
      !termSession &&
      frame.type !== "cc_term_hello" &&
      (frame.type !== "cc_term_start" || !explicit)
    )
      throw new Error("network_term_unknown");
    const request =
      typeof frame.requestId === "string"
        ? requests.get(frame.requestId)
        : undefined;
    const archive = typeof frame.requestId === "string" ? archives.get(frame.requestId) : undefined;
    const sessionId = explicit ?? termSession ?? request?.sessionId ?? archive?.sessionId;
    if (archive && (archive.sessionId !== sessionId || !currentArchive(archive)))
      throw new Error("network_archive_stale");
    if (
      request &&
      (request.sessionId !== sessionId ||
        bindings.get(request.sessionId)?.revision !== request.revision ||
        (request.term && !currentTerm(request.term)))
    ) {
      throw new Error("network_request_stale");
    }
    return sessionId;
  }
  function currentTerm(term: TermLease): boolean {
    return (
      terms.get(term.termId) === term.binding &&
      bindings.get(term.binding.sessionId)?.context.runtimeInstanceId ===
        term.binding.agentRuntimeInstanceId
    );
  }
  function termFor(frame: Frame): TermLease | undefined {
    const termId = typeof frame.termId === "string" ? frame.termId : undefined;
    const binding = termId ? terms.get(termId) : undefined;
    return termId && binding ? { termId, binding } : undefined;
  }
  function noteFrame(
    frame: Frame,
    binding?: Binding,
    instanceId?: string,
  ): TermLease | undefined {
    if (frame.type === "cc_term_hello") {
      if (
        !binding ||
        typeof frame.termId !== "string" ||
        frame.sessionId !== binding.context.sessionId
      )
        throw new Error("network_term_session_mismatch");
      const previous = terms.get(frame.termId);
      // Whole-hub resync also repeats healthy terminals. Their incarnation is
      // stable until bye, session reassignment, or an actual Agent restart.
      if (
        !previous ||
        previous.sessionId !== binding.context.sessionId ||
        previous.agentRuntimeInstanceId !== binding.context.runtimeInstanceId ||
        (instanceId !== undefined && instanceId !== previous.instanceId)
      ) {
        terms.set(frame.termId, {
          sessionId: binding.context.sessionId,
          instanceId: instanceId ?? randomUUID(),
          agentRuntimeInstanceId: binding.context.runtimeInstanceId,
        });
      }
    }
    const term =
      termFor(frame) ??
      (typeof frame.requestId === "string"
        ? requests.get(frame.requestId)?.term
        : undefined);
    if (
      binding &&
      typeof frame.requestId === "string" &&
      !requests.has(frame.requestId)
    ) {
      if (requests.size >= 4096) throw new Error("network_request_limit");
      requests.set(frame.requestId, {
        sessionId: binding.context.sessionId,
        revision: binding.revision,
        expiresAt: Date.now() + 15 * 60_000,
        term,
      });
    }
    return term;
  }
  function bind(binding: Binding): void {
    const lane = binding.context.unavailable
      ? controlLane()
      : lanes.get(binding.context.channelId);
    if (!lane?.ready || lane.socket?.readyState !== WebSocket.OPEN) return;
    lane.socket.send(
      JSON.stringify({
        type: binding.context.unavailable
          ? "cc_network_unbind"
          : "cc_network_bind",
        sessionId: binding.context.sessionId,
        channelId: binding.context.channelId,
        revision: binding.revision,
        // This authenticated runtime has one binding writer; revisions are monotonic.

        runtimeInstanceId: runtime,
        agentRuntimeInstanceId: binding.context.runtimeInstanceId,
      }),
    );
  }
  function drain(): void {
    if (closed || draining) return;
    draining = true;
    try {
      while (queue.length) {
        if (inFlight.size >= 16) return;
        const pending = queue.shift()!;
        queuedBytes -= pending.bytes;
        if (Date.now() - pending.queuedAt > handoffMs * 2) {
          fail(pending, "network_queue_expired");
          continue;
        }
        if (pending.term && !currentTerm(pending.term)) {
          fail(pending, "network_term_changed");
          continue;
        }
        const archive = pending.archive;
        if (archive && !currentArchive(archive)) {
          fail(pending, "network_archive_stale");
          continue;
        }
        const binding = pending.binding;
        if (binding && bindings.get(binding.context.sessionId) !== binding) {
          fail(pending, "network_route_changed");
          continue;
        }
        if (pending.control && (!pending.control.lane.ready ||
            pending.control.lane.socket !== pending.control.socket ||
            pending.control.socket.readyState !== WebSocket.OPEN)) {
          fail(pending, "network_control_changed");
          continue;
        }
        const lane = pending.control ? pending.control.lane : archive ? archive.lane : binding
          ? lanes.get(binding.context.channelId)
          : v2 ? controlLane() : [...lanes.values()].find((candidate) => candidate.ready && (!preferredControlSocket || candidate.socket === preferredControlSocket))
            ?? [...lanes.values()].find((candidate) => candidate.ready);
        if (
          lane?.ready &&
          binding &&
          !binding.acknowledged &&
          !binding.context.unavailable
        ) {
          queue.unshift(pending);
          queuedBytes += pending.bytes;
          if (!bindingWait) {
            bindingWait = setTimeout(
              () => {
                bindingWait = undefined;
                drain();
              },
              handoffMs * 2 + 1,
            );
            bindingWait.unref?.();
          }
          return;
        }
        if (
          !lane?.ready ||
          lane.socket?.readyState !== WebSocket.OPEN ||
          (binding && !binding.acknowledged)
        ) {
          fail(pending, "session_network_offline");
          continue;
        }
        const first = inFlight.values().next().value as Flight | undefined;
        // Only the contiguous FIFO prefix on one exact physical socket can share
        // a window. Identity announcements are barriers until Cloud accepts them.
        if ((first && (first.socket !== lane.socket || isBarrier(first.pending.frame) || isBarrier(pending.frame))) ||
            inFlightBytes + pending.bytes > 8 * 1024 * 1024) {
          queue.unshift(pending);
          queuedBytes += pending.bytes;
          return;
        }
        const socket = lane.socket;
        if (isPlainHeartbeat(pending.frame) && lastHeartbeat) {
          lastHeartbeat.lane = lane;
          lastHeartbeat.socket = socket;
        }
        const timer = setTimeout(() => {
          if (!inFlight.has(pending.id)) return;
          retireLane(lane, socket, "network_ack_timeout");
          drain();
        }, handoffMs);
        timer.unref?.();
        inFlight.set(pending.id, { pending, lane, socket, timer, deadline: Date.now() + handoffMs });
        inFlightBytes += pending.bytes;
        try {
          socket.send(
            JSON.stringify({
              type: "cc_network_data",
              id: pending.id,
              sequence: ++sentSequence,
              expiresAt: Date.now() + lane.clockOffset + handoffMs,
              ...(binding
                ? {
                    sessionId: binding.context.sessionId,
                    revision: binding.revision,
                  }
                : {}),
              ...(archive ? { readOnlyArchive: true, sessionId: archive.sessionId } : {}),
              ...(pending.term
                ? { termInstanceId: pending.term.binding.instanceId }
                : {}),
              frame: pending.frame,
            }),
          );
          if (
            pending.frame.type === "cc_term_bye" &&
            pending.term &&
            currentTerm(pending.term)
          )
            terms.delete(pending.term.termId);
        } catch {
          finishFlight(pending.id);
          fail(pending, "network_send_failed");
          continue;
        }
      }
    } finally { draining = false; }
  }
  function receive(lane: Lane, data: RawData): void {
    let frame: unknown;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!object(frame)) return;
    if (frame.type === "cc_network_liveness") {
      const pending = liveness;
      const now = Date.now() + lane.clockOffset;
      if (!v2 || lane !== controlLane() || !lane.ready || !pending ||
          pending.socket !== lane.socket || frame.id !== pending.id ||
          Buffer.byteLength(data.toString()) > 4096 ||
          Object.keys(frame).some(key => !["type", "id", "expiresAt", "frame"].includes(key)) ||
          typeof frame.expiresAt !== "number" || !Number.isFinite(frame.expiresAt) ||
          frame.expiresAt <= now || frame.expiresAt > now + 10_000 ||
          !object(frame.frame) || !isPlainHeartbeatAck(frame.frame)) return;
      const physical = pending.socket;
      heartbeatRecovery = undefined;
      lastHeartbeat = undefined;
      finishLiveness();
      lane.backoff.acked();
      const logicalData = Buffer.from(JSON.stringify(frame.frame));
      fences.set(logicalData, () => !closed && lane.ready && lane.socket === physical &&
        !retiredSockets.has(physical) && physical.readyState === WebSocket.OPEN);
      logical.emit("message", logicalData, false);
      return;
    }
    if (frame.type === "cc_network_ready") {
      if (frame.channelId !== lane.context.channelId) return;
      if (v2 && frame.networkProtocol !== 2) {
        shutdown(1002, Buffer.from("network_protocol_mismatch"));
        return;
      }
      lane.clockOffset =
        typeof frame.serverTime === "number"
          ? frame.serverTime - Date.now()
          : 0;
      lane.peerHandoffMs = typeof frame.handoffTimeoutMs === "number" &&
        frame.handoffTimeoutMs > 0 && frame.handoffTimeoutMs <= 10_000
          ? frame.handoffTimeoutMs : 10_000;
      lane.ready = true;
      lane.backoff.acked();
      completeDial(lane);
      for (const binding of bindings.values())
        if (
          binding.context.unavailable ||
          binding.context.channelId === lane.context.channelId
        )
          bind(binding);
      if (state === WebSocket.CONNECTING) {
        state = WebSocket.OPEN;
        logical.emit("open");
      }
      drain();
      if (v2 && lane === controlLane()) {
        scheduleDials();
        // A newly authenticated control socket can probe even after the old
        // recovery window expired. Otherwise passive waiting leaves all future
        // heartbeats rejected by the previous socket's deadline forever.
        if (heartbeatRecovery) {
          heartbeatRecovery = undefined;
          if (lastHeartbeat)
            try { sendLiveness(lastHeartbeat.frame); } catch { /* next heartbeat retries */ }
        }
      }
      return;
    }
    if (frame.type === "cc_network_bound") {
      const binding = bindings.get(String(frame.sessionId));
      if (
        binding &&
        (binding.context.unavailable ||
          binding.context.channelId === lane.context.channelId) &&
        binding.revision === frame.revision
      ) {
        const newlyReady = !binding.acknowledged;
        binding.acknowledged = true;
        if (newlyReady && !binding.context.unavailable)
          logical.emit("session_network_ready", binding.context.sessionId);
        drain();
      }
      return;
    }
    if (frame.type === "cc_network_error") {
      log(
        `session network control rejected: ${String(frame.error ?? "unknown")}`,
      );
      return;
    }
    if (frame.type === "cc_network_ack") {
      const current = inFlight.get(String(frame.id));
      if (!current || current.lane !== lane || current.socket !== lane.socket) return;
      finishFlight(current.pending.id);
      if (typeof frame.error === "string") fail(current.pending, frame.error);
      else current.pending.callback?.();
      drain();
      pruneUnusedLanes();
      return;
    }
    if (
      frame.type !== "cc_network_data" ||
      typeof frame.id !== "string" ||
      !object(frame.frame)
    )
      return;
    let error: string | undefined;
    if (v2 && (isPlainHeartbeat(frame.frame) || isPlainHeartbeatAck(frame.frame)))
      error = "network_liveness_envelope_required";
    if (
      typeof frame.expiresAt !== "number" ||
      frame.expiresAt <= Date.now() + lane.clockOffset
    )
      error = "network_frame_expired";
    else if (
      !Number.isSafeInteger(frame.sequence) ||
      Number(frame.sequence) <= receivedSequence
    )
      error = "network_frame_replayed";
    let binding: Binding | undefined;
    let term: TermLease | undefined;
    let archive: ArchiveLease | undefined;
    try {
      const sessionId = sessionFor(frame.frame);
      binding = sessionId ? bindings.get(sessionId) : undefined;
      if (v2 && ((binding && lane === controlLane()) || (!binding && lane !== controlLane())))
        throw new Error("network_control_route_mismatch");
      if (frame.readOnlyArchive === true) {
        const requestId = frame.frame.requestId;
        const kind = String(frame.frame.type);
        if (!sessionId || binding || typeof requestId !== "string" || !requestId ||
            frame.sessionId !== sessionId || frame.revision !== undefined || !lane.socket ||
            frame.frame.termId !== undefined || requests.has(requestId))
          throw new Error("network_archive_mismatch");
        const previous = archives.get(requestId);
        if (previous) {
          if (!currentArchive(previous) || previous.lane !== lane || previous.socket !== lane.socket ||
              previous.sessionId !== sessionId || previous.requestType !== "cc_file_stream_start" ||
              !["cc_file_stream_ack", "cc_file_stream_cancel"].includes(kind))
            throw new Error("network_archive_stale");
          archive = previous;
        } else {
          if (!Object.hasOwn(archiveResponses, kind) || archives.size >= 4096)
            throw new Error("network_archive_unsupported");
          archive = { sessionId, requestId, requestType: kind, lane, socket: lane.socket,
            expiresAt: Date.now() + 15 * 60_000 };
          if (!error) archives.set(requestId, archive);
        }
      } else if (sessionId && !binding) throw new Error("network_session_unbound");
      if (
        binding &&
        (binding.context.unavailable ||
          frame.sessionId !== sessionId ||
          binding.context.channelId !== lane.context.channelId ||
          frame.revision !== binding.revision ||
          !binding.acknowledged)
      )
        throw new Error("network_route_changed");
      if (
        !binding && !archive &&
        (frame.sessionId !== undefined || frame.revision !== undefined)
      )
        throw new Error("network_route_mismatch");
      const priorTerm =
        termFor(frame.frame) ??
        (typeof frame.frame.requestId === "string"
          ? requests.get(frame.frame.requestId)?.term
          : undefined);
      if (
        frame.frame.type !== "cc_term_hello" &&
        priorTerm &&
        (!currentTerm(priorTerm) ||
          frame.termInstanceId !== priorTerm.binding.instanceId)
      )
        throw new Error("network_term_changed");
      if (
        frame.frame.type === "cc_term_hello" &&
        (typeof frame.termInstanceId !== "string" || !frame.termInstanceId)
      )
        throw new Error("network_term_changed");
      if (!error)
        term = noteFrame(
          frame.frame,
          binding,
          frame.termInstanceId as string | undefined,
        );
    } catch {
      error = "network_route_changed";
    }
    if (!error) {
      if (isPlainHeartbeatAck(frame.frame)) {
        heartbeatWait = undefined;
        heartbeatRecovery = undefined;
        lastHeartbeat = undefined;
      }
      receivedSequence = Number(frame.sequence);
      const logicalData = Buffer.from(JSON.stringify(frame.frame));
      const captured = binding;
      const capturedSocket = lane.socket;
      fences.set(
        logicalData,
        () =>
          !closed &&
          lane.ready &&
          lane.socket === capturedSocket &&
          (!captured ||
            bindings.get(captured.context.sessionId) === captured) &&
          (!term || currentTerm(term)) &&
          (!archive || currentArchive(archive)),
      );
      // Codec replay claiming is synchronous; later asynchronous execution
      // rechecks this captured route at its dispatch boundary.
      if (archive) archiveScope.run(archive, () => logical.emit("message", logicalData, false));
      else logical.emit("message", logicalData, false);
      if (frame.frame.type === "cc_term_bye" && term && currentTerm(term))
        terms.delete(term.termId);
    }
    lane.socket?.send(
      JSON.stringify({
        type: "cc_network_ack",
        id: frame.id,
        ...(error ? { error } : {}),
      }),
    );
  }
  function completeDial(lane: Lane): void {
    lane.endDial?.();
  }
  function retryLane(lane: Lane): void {
    if (closed || lane.removed || lane.retry) return;
    const delay = lane.backoff.nextDelay();
    lane.retry = setTimeout(() => {
      if (lane.retry) timers.delete(lane.retry);
      lane.retry = undefined;
      connect(lane);
    }, delay);
    lane.retry.unref?.();
    timers.add(lane.retry);
  }
  function scheduleDials(): void {
    if (closed || dialPump || !pendingDials.size) return;
    dialPump = setTimeout(() => {
      dialPump = undefined;
      if (closed || activeDials >= 2) return;
      const control = controlLane();
      const next = [...pendingDials].find(lane => !lane.removed &&
        (lane === control || control?.ready));
      if (!next) return;
      pendingDials.delete(next);
      startDial(next);
      scheduleDials();
    }, 100);
    dialPump.unref?.();
  }
  function connect(lane: Lane): void {
    if (closed || lane.removed || lane.dialing || lane.retry || lane.ready) return;
    if (!v2) { startDial(lane); return; }
    pendingDials.add(lane);
    scheduleDials();
  }
  function startDial(lane: Lane): void {
    if (closed || lane.removed || lane.dialing || lane.ready) return;
    let url: URL;
    try { url = new URL(options.url); }
    catch { retryLane(lane); return; }
    const isControl = v2 && lane === controlLane();
    const socketLease = budget?.tryAcquire(isControl ? "controlSocket" : "dataSocket");
    if (budget && !socketLease) { retryLane(lane); return; }
    const dialLease = budget?.tryAcquire(isControl ? "controlDial" : "dataDial");
    if (budget && !dialLease) { socketLease?.release(); retryLane(lane); return; }
    lane.dialing = true;
    activeDials++;
    let watchdog: NodeJS.Timeout | undefined;
    let ended = false;
    const endDial = () => {
      if (ended) return;
      ended = true;
      if (watchdog) clearTimeout(watchdog);
      lane.dialing = false;
      activeDials--;
      dialLease?.release();
      scheduleDials();
    };
    lane.endDial = endDial;
    for (const [key, value] of Object.entries({
      networkRuntime: runtime,
      networkChannel: lane.context.channelId,
      bridgeId: options.bridgeId,
      accountDeviceId: options.accountDeviceId,
      ...(v2 ? { networkProtocol: "2" } : {}),
    })) url.searchParams.set(key, value);
    let agent: HttpAgent | HttpsProxyAgent<string> | undefined;
    let ownedAgent: { close(): Promise<void> } | undefined;
    let disposal: Promise<void> | undefined;
    activeSockets++;
    const dispose = (): Promise<void> => disposal ??= (async () => {
      if (ownedAgent) await ownedAgent.close();
      else agent?.destroy();
      endDial();
      socketLease?.release();
      activeSockets--;
      closeOwnedBudgetIfIdle();
    })();
    let socket: WebSocket;
    try {
      const agentOptions = { keepAlive: false, maxSockets: 1, maxTotalSockets: 1 };
      agent = lane.context.proxyUrl
        ? v2 ? (ownedAgent = createOwnedProxyAgent(lane.context.proxyUrl, agentOptions)) : new HttpsProxyAgent(lane.context.proxyUrl)
        : v2 ? (ownedAgent = createOwnedDirectAgent(url, agentOptions)) : undefined;
      socket = createSocket(url.toString(), {
        ...options.socketOptions, handshakeTimeout: 15_000, agent,
      });
    } catch {
      void dispose().then(() => retryLane(lane)).catch(() => log("session network proxy cleanup failed"));
      return;
    }
    lane.socket = socket;
    watchdog = setTimeout(() => {
      if (lane.socket !== socket || lane.ready || lane.removed) return;
      retireLane(lane, socket, "network_dial_timeout");
    }, 20_000);
    watchdog.unref?.();
    socket.on("open", () => lane.backoff.opened());
    socket.on("message", data => {
      if (lane.socket === socket && !lane.removed && !retiredSockets.has(socket)) receive(lane, data);
    });
    socket.on("ping", () => {
      if (lane.socket === socket && !retiredSockets.has(socket)) logical.emit("ping");
    });
    socket.on("error", () => { /* close drives bounded retry */ });
    socket.on("close", (code, reason) => {
      const disposed = dispose();
      if (lane.socket !== socket || closed || lane.removed) {
        void disposed.catch(() => log("session network proxy cleanup failed"));
        return;
      }
      lane.ready = false;
      for (const binding of bindings.values())
        if (binding.context.channelId === lane.context.channelId) binding.acknowledged = false;
      if (liveness?.socket === socket) {
        finishLiveness(new Error("network_control_offline"));
        beginControlRecovery();
      }
      if (code === 4012 || code === 4003 || (code === 4014 && (!v2 || reason.toString() !== "network_channel_replaced"))) {
        shutdown(code, reason);
        void disposed.catch(() => log("session network proxy cleanup failed"));
        return;
      }
      for (const [id, item] of inFlight) {
        if (item.socket !== socket) continue;
        finishFlight(id);
        fail(item.pending, "session_network_offline");
      }
      drain();
      if (!v2 && state === WebSocket.OPEN && ![...lanes.values()].some(candidate => candidate.ready)) {
        shutdown(1006, Buffer.from("all_network_channels_offline"));
        void disposed.catch(() => log("session network proxy cleanup failed"));
        return;
      }
      void disposed.then(() => retryLane(lane)).catch(() => log("session network proxy cleanup failed"));
      pruneUnusedLanes();
    });
  }
  function pruneUnusedLanes(): void {
    if (!v2) return;
    for (const [id, lane] of lanes) {
      if (id === "control" || lane.activeHttp ||
          [...bindings.values()].some(binding => !binding.context.unavailable && binding.context.channelId === id) ||
          [...inFlight.values()].some(flight => flight.lane === lane) ||
          queue.some(item => item.binding?.context.channelId === id || item.archive?.lane === lane)) continue;
      lane.removed = true;
      lane.ready = false;
      lanes.delete(id);
      pendingDials.delete(lane);
      if (lane.retry) { clearTimeout(lane.retry); timers.delete(lane.retry); lane.retry = undefined; }
      if (lane.socket) cancelConnectionEvidence(lane.socket);
      lane.socket?.terminate();
      void lane.fetch?.close().catch(() => {});
      void lane.dispatcher?.destroy().catch(() => {});
    }
  }
  function refresh(): void {
    if (closed) return;
    if (v2 && !lanes.has("control")) {
      const context = { sessionId: "", runtimeInstanceId: runtime, channelId: "control", proxyUrl: options.defaultProxy };
      const lane: Lane = { context, ready: false, clockOffset: 0, backoff: createReconnectBackoff() };
      lanes.set("control", lane);
      if (options.defaultRouteAvailable !== false) connect(lane);
    }
    let contexts: SessionNetworkContext[];
    try {
      contexts = options.discover();
    } catch {
      log("session network discovery unavailable");
      return;
    }
    if (!v2 && !lanes.size && options.defaultRouteAvailable !== false)
      contexts = [
        ...contexts,
        {
          sessionId: "",
          runtimeInstanceId: runtime,
          channelId: "control",
          ...(options.defaultProxy ? { proxyUrl: options.defaultProxy } : {}),
        },
      ];
    if (v2) {
      const discoveredBySession = new Map(contexts.map(context => [context.sessionId, context]));
      for (const [sessionId, binding] of bindings) {
        const found = discoveredBySession.get(sessionId);
        if (!binding.context.unavailable && (!found || found.unavailable || found.proxyUrl !== binding.context.proxyUrl)) {
          const unavailable: Binding = { context: { ...binding.context, unavailable: true },
            revision: binding.revision + 1, acknowledged: false };
          bindings.set(sessionId, unavailable);
          bind(unavailable);
        }
      }
      drain();
      pruneUnusedLanes();
    }
    for (const discovered of contexts) {
      if (v2 && !discovered.sessionId) continue;
      const context = { ...discovered };
      // Equal data proxy configurations share a connection. V1 also permits
      // sharing control; v2 always reserves its independent control lane.
      const shared =
        !context.unavailable &&
        [...lanes.values()].find(
          (candidate) => (!v2 || candidate !== controlLane()) && candidate.context.proxyUrl === context.proxyUrl,
        );
      if (shared) context.channelId = shared.context.channelId;
      else if (v2 && (context.channelId === "control" ||
          (lanes.has(context.channelId) && lanes.get(context.channelId)!.context.proxyUrl !== context.proxyUrl)))
        context.channelId = `data-${randomUUID()}`;
      let lane = lanes.get(context.channelId);
      if (!lane && !context.unavailable) {
        if (lanes.size >= (v2 ? maxDataLanes + 1 : 32)) {
          log("session network channel limit reached");
          context.unavailable = true;
        } else {
          lane = { context, ready: false, clockOffset: 0, backoff: createReconnectBackoff() };
          lanes.set(context.channelId, lane);
          connect(lane);
        }
      }
      if (!context.sessionId) continue;
      const previous = bindings.get(context.sessionId);
      if (
        previous?.context.channelId === context.channelId &&
        previous.context.runtimeInstanceId === context.runtimeInstanceId &&
        !!previous.context.unavailable === !!context.unavailable
      )
        continue;
      const binding: Binding = {
        context,
        revision: (previous?.revision ?? 0) + 1,
        acknowledged: false,
      };
      bindings.set(context.sessionId, binding);
      bind(binding);
    }
    for (const [id, request] of requests)
      if (request.expiresAt <= Date.now()) requests.delete(id);
    for (const [id, archive] of archives)
      if (archive.expiresAt <= Date.now()) archives.delete(id);
    pruneUnusedLanes();
  }
  function shutdown(code: number, reason: Buffer = Buffer.alloc(0)): void {
    if (closed) return;
    closed = true;
    heartbeatWait = undefined;
    state = WebSocket.CLOSED;
    clearInterval(refreshTimer);
    clearTimeout(openTimer);
    if (dialPump) clearTimeout(dialPump);
    pendingDials.clear();
    finishLiveness(new Error("network_closed"));
    if (bindingWait) clearTimeout(bindingWait);
    for (const timer of timers) clearTimeout(timer);
    for (const [id, item] of inFlight) {
      finishFlight(id);
      fail(item.pending, "network_closed");
    }
    for (const pending of queue.splice(0)) fail(pending, "network_closed");
    for (const lane of lanes.values()) {
      if (lane.socket) cancelConnectionEvidence(lane.socket);
      lane.socket?.terminate();
      void lane.fetch?.close().catch(() => {});
      void lane.dispatcher?.destroy().catch(() => {});
    }
    closeOwnedBudgetIfIdle();
    logical.emit("close", code, reason);
  }
  logical.send = (
    data: unknown,
    optionsOrCallback?: unknown,
    callback?: (error?: Error) => void,
  ): void => {
    if (state !== WebSocket.OPEN) throw new Error("network_not_open");
    const value: unknown = JSON.parse(
      typeof data === "string"
        ? data
        : Buffer.from(data as Uint8Array).toString(),
    );
    if (!object(value)) throw new Error("invalid_network_frame");
    refresh();
    if (v2 && isPlainHeartbeat(value)) {
      sendLiveness(value, typeof optionsOrCallback === "function"
        ? optionsOrCallback as (error?: Error) => void : callback);
      return;
    }
    const sessionId = sessionFor(value);
    const binding = sessionId ? bindings.get(sessionId) : undefined;
    const archive = typeof value.requestId === "string" ? archives.get(value.requestId) : undefined;
    if (archive && (!currentArchive(archive) || value.termId !== undefined ||
        !archiveResponses[archive.requestType]?.includes(String(value.type))))
      throw new Error("network_archive_response_mismatch");
    if (sessionId && !binding && !archive) throw new Error("network_session_unbound");
    if (
      binding &&
      (binding.context.unavailable ||
        !lanes.get(binding.context.channelId)?.ready)
    )
      throw new Error("session_network_offline");
    const bytes = Buffer.byteLength(JSON.stringify(value));
    const heartbeat = isPlainHeartbeat(value) && bytes <= 4096;
    if (heartbeat && heartbeatRecovery && Date.now() >= heartbeatRecovery.deadline)
      throw new Error("network_heartbeat_timeout");
    if (heartbeat && heartbeatWait) throw new Error("network_heartbeat_pending");
    // One reserved control slot cannot evict ciphertext or execution receipts.
    if (queue.length + inFlight.size >= (heartbeat ? 256 : 255) || queuedBytes + inFlightBytes + bytes > 8 * 1024 * 1024 - (heartbeat ? 0 : 4096))
      throw new Error("network_queue_full");
    const term = noteFrame(value, binding);
    const control = v2 && !binding && !archive ? controlLane() : undefined;
    if (v2 && !binding && !archive && (!control?.ready || control.socket?.readyState !== WebSocket.OPEN))
      throw new Error("network_control_offline");
    queuedBytes += bytes;
    const pending: Pending = {
      ...(control?.socket ? { control: { lane: control, socket: control.socket } } : {}),
      bytes,
      frame: value,
      binding,
      archive,
      term,
      id: randomUUID(),
      queuedAt: Date.now(),
      callback:
        typeof optionsOrCallback === "function"
          ? (optionsOrCallback as (error?: Error) => void)
          : callback,
    };
    if (heartbeat) {
      lastHeartbeat = { frame: value };
      const remaining = Math.max(0, ...[...inFlight.values()].map(flight => flight.deadline - Date.now()));
      const peerHandoffMs = Math.max(...[...lanes.values()].filter(lane => lane.ready).map(lane => lane.peerHandoffMs ?? 10_000), 0);
      // Wait behind at most one outbound handoff, then allow our handoff and
      // the peer's current handoff plus its reply. Below Cloud's 75s janitor.
      heartbeatWait = { id: pending.id, deadline: Math.min(
        Date.now() + remaining + handoffMs + 2 * peerHandoffMs,
        heartbeatRecovery?.deadline ?? Number.POSITIVE_INFINITY,
      ) };
      queue.unshift(pending);
    } else queue.push(pending);
    drain();
  };
  logical.close = (code = 1000, data?: string | Buffer) =>
    shutdown(code, Buffer.from(data ?? ""));
  logical.terminate = () => shutdown(1006);
  logical.pong = () => {};
  const refreshTimer = setInterval(refresh, options.refreshMs ?? 10_000);
  refreshTimer.unref?.();
  const openTimer = setTimeout(() => {
    if (state === WebSocket.CONNECTING)
      shutdown(1006, Buffer.from("network_open_timeout"));
  }, 20_000);
  openTimer.unref?.();
  function fetchForLane(lane: Lane): typeof networkFetch {
    if (v2 && budget) {
      lane.fetch ??= createBoundedNetworkFetch({ budget,
        kind: lane === controlLane() ? "controlHttp" : "dataHttp",
        proxyUrl: lane.context.proxyUrl,
        onRequestStart: () => {
          lane.activeHttp = (lane.activeHttp ?? 0) + 1;
          return () => {
            lane.activeHttp = Math.max(0, (lane.activeHttp ?? 1) - 1);
            pruneUnusedLanes();
            closeOwnedBudgetIfIdle();
          };
        },
      });
      return lane.fetch as unknown as typeof networkFetch;
    }
    if (!lane.dispatcher) lane.dispatcher = lane.context.proxyUrl ? new ProxyAgent({ uri: lane.context.proxyUrl, proxyTunnel: true }) : new Agent();
    return (input, init) => networkFetch(input, { ...init, dispatcher: lane.dispatcher });
  }
  access.set(logical, {
    refresh,
    heartbeatDeadline: () => heartbeatWait?.deadline ?? (v2 ? heartbeatRecovery?.deadline : undefined),
    recoverHeartbeat,
    current: (data) => fences.get(data)?.() ?? false,
    fetch: (sessionId) => {
      if (sessionId === undefined && v2) {
        const lane = controlLane();
        const physical = lane?.socket;
        const current = () => !closed && !!lane?.ready && lane.socket === physical &&
          physical?.readyState === WebSocket.OPEN && !retiredSockets.has(physical);
        return async (input, init) => {
          if (!current() || !lane) throw new Error("network_control_offline");
          const response = await fetchForLane(lane)(input, init);
          if (!current()) {
            void response.body?.cancel().catch(() => {});
            throw new Error("network_control_changed");
          }
          return response;
        };
      }
      if (sessionId === undefined)
        return async (input, init) => {
          const lane = [...lanes.values()].find((candidate) => candidate.ready);
          if (!lane) throw new Error("network_control_offline");
          return fetchForLane(lane)(input, init);
        };
      refresh();
      const archive = archiveScope.getStore();
      if (archive?.sessionId === sessionId) {
        return async (input, init) => {
          refresh();
          if (!currentArchive(archive)) throw new Error("network_archive_stale");
          const lane = archive.lane;
          const response = await fetchForLane(lane)(input, init);
          refresh();
          if (!currentArchive(archive)) {
            void response.body?.cancel().catch(() => {});
            throw new Error("network_archive_stale");
          }
          return response;
        };
      }
      const binding = bindings.get(sessionId);
      const lane = binding && lanes.get(binding.context.channelId);
      const physical = lane?.socket;
      if (
        !binding ||
        binding.context.unavailable ||
        !binding.acknowledged ||
        !lane?.ready ||
        !physical ||
        physical.readyState !== WebSocket.OPEN
      ) {
        // A network-mode caller must receive a failing fetch rather than an
        // undefined value that could accidentally select its legacy fallback.
        return async () => {
          throw new Error("session_network_offline");
        };
      }
      const current = () =>
        !closed &&
        bindings.get(sessionId) === binding &&
        !binding.context.unavailable &&
        binding.acknowledged &&
        lane.ready &&
        lane.socket === physical &&
        physical.readyState === WebSocket.OPEN;
      return async (input, init) => {
        refresh();
        if (!current()) throw new Error("session_network_route_changed");
        const response = await fetchForLane(lane)(input, init);
        refresh();
        if (!current()) {
          void response.body?.cancel().catch(() => {});
          throw new Error("session_network_route_changed");
        }
        return response;
      };
    },
  });
  queueMicrotask(refresh);
  return logical;
}
