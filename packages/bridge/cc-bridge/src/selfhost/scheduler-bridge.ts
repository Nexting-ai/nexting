import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import { SessionKeyStore } from "../e2e/key-store.js";
import { createGrokE2EKeys } from "../engine/grok/e2e-keys.js";
import type { ByokStore, Limits, QuotaSource, StepRunner } from "../scheduler/index.js";
import type { StepRunnerDeps } from "../scheduler-runners/index.js";
import { SCHEDULER_CHANNEL } from "./agent-engines.js";
import { selfHostedBridgeUrl, type SelfHostedConnection } from "./config.js";
import { isPushType } from "./push-protocol.js";
import { SelfHostedSchedulerChannel, type SchedulerEngineId, type OriginTransferFrame, type SchedulerInboundPayload } from "./scheduler-protocol.js";
import { processAlive } from "./scheduler-local-client.js";
import { installedSchedulerAgents, serveSchedulerLocal, type SchedulerLocalServer } from "./scheduler-local.js";
import { createSchedulerRuntime, schedulerScope, type OriginReportSinkPort, type SchedulerRuntimeOptions } from "./scheduler-runtime.js";
import { isSequenceType } from "./sequence-protocol.js";

export type SchedulerBridgeOptions = SchedulerRuntimeOptions & {
  configPath?: string;
  stateBaseDir?: string;
  stepRunner?: StepRunner;
  runnerFactory?: (deps: StepRunnerDeps) => StepRunner;
  byok?: ByokStore;
  quotaSources?: Partial<Record<SchedulerEngineId, QuotaSource>>;
  inUse?: () => SchedulerEngineId[];
  now?: () => number;
  limits?: Partial<Limits>;
  allowedRoots?: readonly string[];
  debounceMs?: number;
  heartbeatIntervalMs?: number;
  fetchImpl?: typeof fetch;
  /** Also answer programs on this computer through the local door; names the endpoint file. Off when absent. */
  localEndpointFile?: string;
  /** Shared local scheduler directory (e.g. ~/.nexting-harness/scheduler) so MCP and paired phone share one ledger. */
  schedulerRuntimeDir?: string;
};

function tryClaimLedgerLock(dir: string): string | null {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = path.join(dir, "owner.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockFile, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
      return lockFile;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
      const holder = Number(fs.readFileSync(lockFile, "utf8").trim());
      if (holder !== process.pid && processAlive(holder)) return null;
      fs.rmSync(lockFile, { force: true });
    }
  }
  return null;
}

export function startSchedulerBridge(
  connection: SelfHostedConnection,
  stateDir: string,
  store: SessionKeyStore,
  options: SchedulerBridgeOptions = {},
) {
  const now = options.now ?? Date.now;
  const debounceMs = options.debounceMs ?? 50;
  const heartbeatMs = options.heartbeatIntervalMs ?? 15_000;
  let stopped = false;
  let ready = false;
  let local: SchedulerLocalServer | undefined;
  let ledgerLockFile: string | null = null;
  let runtimeDir = path.join(stateDir, "scheduler");
  if (options.schedulerRuntimeDir) {
    const claimed = tryClaimLedgerLock(options.schedulerRuntimeDir);
    if (claimed) {
      runtimeDir = options.schedulerRuntimeDir;
      ledgerLockFile = claimed;
    }
  }
  type Message = Parameters<OriginReportSinkPort["writeOnce"]>[0];
  type Result = Extract<SchedulerInboundPayload, { type: "scheduler_origin_result" }>;
  const queries = new Map<string, (result?: Result) => void>();
  function exchange(origin: OriginTransferFrame): Promise<Result> {
    return new Promise((resolve, reject) => {
      if (!ready || !socket || stopped) return reject(Error("origin_disconnected"));
      const requestId = randomUUID(), epoch = generation, ws = socket;
      const prepared = channel.prepareOutbound({ type: "scheduler_event", revision: ++revision,
        kind: "origin_report", requestId, origin });
      const timer = setTimeout(() => queries.get(requestId)?.(), 4000);
      queries.set(requestId, result => {
        clearTimeout(timer);
        queries.delete(requestId);
        if (!result || !ready || stopped || ws !== socket || epoch !== generation ||
            result.originSessionKey !== origin.originSessionKey || result.reportId !== origin.reportId ||
            result.transferId !== origin.transferId || result.chunkIndex !== origin.chunkIndex)
          return reject(Error("origin_unconfirmed"));
        resolve(result);
      });
      writePreparedOutbound(ws, prepared);
    });
  }
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const peerSink: OriginReportSinkPort = {
    async read(key, id, expected) {
      if (!expected || expected.originSessionKey !== key || expected.reportId !== id) throw Error("origin_mismatch");
      const { text, ...address } = expected;
      // Read challenges never disclose the expected digest or content.
      const result = await exchange({ ...address, transferId: randomUUID(), totalLength: text.length, chunkCount: 0, chunkIndex: 0 });
      if (result.actualMessageCountForReportId === 0) return [];
      if (result.actualMessageCountForReportId !== 1 || result.storedDigest !== digest(text)) throw Error("origin_mismatch");
      return [expected];
    },
    async writeOnce(message: Message) {
      const { text, ...address } = message;
      const size = 65536;
      const meta = { ...address, transferId: randomUUID(), digest: digest(text), totalLength: text.length,
        chunkCount: Math.max(1, Math.ceil(text.length / size)) };
      const epoch = generation;
      const current = () => epoch === generation && !stopped && [...kernel.works.values()].some(work =>
        work.status !== "cancelled" && work.executionPlan?.matterId === message.matterId &&
        work.executionPlan.matterRevision === message.matterRevision && kernel.workOrigin(work.id) === message.originSessionKey);
      let cancelled = false;
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        if (epoch === generation) void exchange({ ...meta, chunkIndex: meta.chunkCount, control: "cancel" }).catch(() => {});
      };
      const unsubscribe = kernel.onChange(() => { if (!current()) cancel(); });
      try {
        for (let chunkIndex = 0; chunkIndex < meta.chunkCount; chunkIndex++) {
          if (cancelled || !current()) throw Error("stale_report");
          await exchange({ ...meta, chunkIndex, chunk: text.slice(chunkIndex * size, (chunkIndex + 1) * size) });
        }
        if (cancelled || !current()) throw Error("stale_report");
        await exchange({ ...meta, chunkIndex: meta.chunkCount, control: "commit" });
      } catch (error) {
        cancel();
        throw error;
      } finally { unsubscribe(); }
    },
  };
  const runtime = createSchedulerRuntime(runtimeDir, { schedulerInbox: true, ...options, reportSink: options.reportSink ?? peerSink }, {
    canAskForTools: () => ready || Boolean(local?.hasClients()),
  });
  const { kernel, tide, toolApprovals, buildSnapshot } = runtime;
  if (options.localEndpointFile) {
    try {
      const scope = schedulerScope(options.allowedEngines);
      local = serveSchedulerLocal(runtime, { endpointFile: options.localEndpointFile, owner: "bridge", now,
        agents: () => installedSchedulerAgents(scope.permits) });
    } catch {
      // The local door is optional; the paired channel works without it.
    }
  }
  // A tool request a local program can still answer outlives a phone disconnect.
  const cancelPhoneApprovals = (): void => { if (!local?.hasClients()) toolApprovals.cancel(); };

  const url = selfHostedBridgeUrl(connection);
  const keys = createGrokE2EKeys({
    url,
    token: connection.token,
    bridgeId: connection.bridgeId,
    keyStore: store,
    fetchImpl: options.fetchImpl,
    selfHostedEngine: SCHEDULER_CHANNEL,
  });
  const channel = new SelfHostedSchedulerChannel(keys, store, connection.bridgeId);

  let socket: WebSocket | undefined;
  let generation = 0;
  let attempts = 0;
  let revision = 0;
  let focus: { workId?: string; workOffset?: number } = {};
  let lastSnapshotStamp = "";
  let retryTimer: NodeJS.Timeout | undefined;
  let debounceTimer: NodeJS.Timeout | undefined;
  let syncAbort: AbortController | undefined;
  let commandChain = Promise.resolve();

  function write(ws: WebSocket, data: unknown): void {
    if (ws !== socket || stopped || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 4 * 1024 * 1024) {
      ws.terminate();
      return;
    }
    ws.send(JSON.stringify(data));
  }

  function writePreparedOutbound(ws: WebSocket, prepared: { wire: unknown; commitSent: () => void }): void {
    if (ws !== socket || stopped || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 4 * 1024 * 1024) {
      ws.terminate();
      return;
    }
    ws.send(JSON.stringify(prepared.wire), (err) => {
      if (!err && ws === socket && !stopped) {
        prepared.commitSent();
      }
    });
  }

  function emitSnapshot(ws: WebSocket, force: boolean, epoch: number, workId?: string, workOffset?: number): void {
    if (stopped || ws !== socket || epoch !== generation || !ready) return;
    const snap = buildSnapshot(undefined, workId ?? focus.workId, workOffset ?? focus.workOffset);
    const stamp = JSON.stringify({ ...snap, now: 0 });
    if (!force && stamp === lastSnapshotStamp) return;
    lastSnapshotStamp = stamp;
    writePreparedOutbound(ws, channel.prepareOutbound({ type: "scheduler_snapshot", revision: ++revision, snapshot: snap }));
  }

  function emitReceipt(ws: WebSocket, epoch: number, requestId: string, result: import("./scheduler-runtime.js").SchedulerCommandResult): void {
    if (stopped || ws !== socket || epoch !== generation || !ready) return;
    const snap = buildSnapshot(undefined, focus.workId, focus.workOffset);
    writePreparedOutbound(ws, channel.prepareOutbound({
      type: "scheduler_event",
      revision: ++revision,
      kind: "command_receipt",
      requestId,
      ok: result.ok,
      ...(result.page && { page: result.page }),
      ...(result.error ? { error: result.error } : {}),
      ...(result.workId ? { workId: result.workId } : {}),
      snapshot: snap,
    }));
  }

  function scheduleSnapshotPush(): void {
    if (stopped || !ready || !socket) return;
    if (debounceTimer) return;
    const ws = socket;
    const epoch = generation;
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      try {
        emitSnapshot(ws, false, epoch);
      } catch {
        // Channel paused or not ready; next synchronize/tick will emit cleanly.
      }
    }, debounceMs);
    debounceTimer.unref?.();
  }

  const unsubscribeRuntime = runtime.onChange(scheduleSnapshotPush);

  async function synchronize(ws: WebSocket, msg: Record<string, unknown>, epoch: number, signal: AbortSignal): Promise<void> {
    if (epoch !== generation || ws !== socket || signal.aborted) return;
    keys.handleCloudFrame(msg);
    await channel.synchronize(signal);
    if (epoch !== generation || ws !== socket || stopped || signal.aborted) return;
    ready = true;
    emitSnapshot(ws, true, epoch);
    if (epoch !== generation || ws !== socket) return;
    write(ws, {
      type: "e2e_policy_ack",
      revision: 1,
      enabled: true,
      snapshotSynchronized: true,
      e2ePeerRevision: keys.peerRevision?.(),
    });
    attempts = 0;
  }

  function dial(): void {
    if (stopped) return;
    const ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${connection.token}` },
      handshakeTimeout: 10_000,
      maxPayload: 2 * 1024 * 1024,
      perMessageDeflate: false,
    });
    focus = {};
    socket = ws;
    ready = false;
    lastSnapshotStamp = "";
    ws.on("open", () => {
      write(ws, {
        type: "gb_hello",
        ...channel.hello(),
        sourceDeviceId: connection.bridgeId,
        accountDeviceId: connection.accountDeviceId,
      });
    });
    ws.on("error", () => {});
    ws.on("message", raw => {
      if (socket !== ws || stopped) return;
      try {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type === "e2e_policy" || msg.type === "e2e_peer_keys_changed") {
          syncAbort?.abort();
          channel.observeControl(msg);
          channel.pause();
          cancelPhoneApprovals();
          ready = false;
          const epoch = ++generation;
          const ac = new AbortController();
          syncAbort = ac;
          void synchronize(ws, msg, epoch, ac.signal).catch(() => {
            if (epoch === generation && ws === socket && !ac.signal.aborted) ws.terminate();
          });
        } else if (ready && isSequenceType(msg.type)) {
          write(ws, channel.recoverSequence(msg));
        } else if (ready && isPushType(msg.type)) {
          channel.registerPush(msg, reply => write(ws, reply), () => {});
        } else if (ready && msg.type === "selfhost_grok_request") {
          const command = channel.decrypt(msg);
          // A recheck can be awaiting this reply inside the command queue.
          if (command.type === "scheduler_origin_result") {
            queries.get(command.requestId)?.(command);
            return;
          }
          const epoch = generation;
          const peerRev = keys.peerRevision?.();
          // A revision or cancellation must not queue behind the delivery it invalidates.
          const interruptsDelivery = queries.size > 0 && (command.type === "scheduler_work_cancel" || command.type === "scheduler_work_followup");
          const next = (interruptsDelivery ? Promise.resolve() : commandChain)
            .catch(() => {})
            .then(async () => {
              if (stopped || ws !== socket || !ready || epoch !== generation || !channel.readyForRevision(peerRev)) return;
              const result = await runtime.executeInteractiveCommand(command, (request, live) => channel.canApproveGate(request, live));
              if (stopped || ws !== socket || !ready || epoch !== generation || !channel.readyForRevision(peerRev)) return;
              if (command.type === "scheduler_get_snapshot") focus = { workId: command.workId, workOffset: command.workOffset };
              if (command.type === "scheduler_work_create") focus = {};
              emitReceipt(ws, epoch, command.requestId, result);
              if (command.type === "scheduler_get_snapshot") emitSnapshot(ws, true, epoch, command.workId, command.workOffset);
            })
            .catch(() => {
              if (ws === socket) ws.terminate();
            });
          commandChain = interruptsDelivery ? Promise.all([commandChain, next]).then(() => {}) : next;
        }
      } catch {
        ws.close(1008, "invalid_frame");
      }
    });
    ws.on("close", code => {
      if (socket !== ws) return;
      for (const finish of queries.values()) finish();
      syncAbort?.abort();
      syncAbort = undefined;
      generation++;
      socket = undefined;
      ready = false;
      channel.pause();
      cancelPhoneApprovals();
      if (!stopped && ![4001, 4003, 4012, 4014].includes(code)) {
        retryTimer = setTimeout(dial, Math.min(30_000, 1000 * 2 ** Math.min(5, attempts++)));
        retryTimer.unref?.();
      }
    });
  }

  const heartbeat = setInterval(() => {
    kernel.tick();
    if (!socket) return;
    write(socket, { type: "heartbeat" });
    if (ready) {
      const ws = socket;
      try {
        emitSnapshot(ws, false, generation);
      } catch {
        // Channel paused or not ready; next synchronize/tick will emit cleanly.
      }
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  dial();

  return {
    kernel,
    tide,
    runtime,
    async stop(): Promise<void> {
      stopped = true;
      generation++;
      ready = false;
      for (const finish of queries.values()) finish();
      syncAbort?.abort();
      syncAbort = undefined;
      unsubscribeRuntime();
      clearTimeout(retryTimer);
      clearTimeout(debounceTimer);
      clearInterval(heartbeat);
      channel.pause();
      socket?.terminate();
      try {
        await local?.close();
        await runtime.stop();
      } finally {
        if (ledgerLockFile) fs.rmSync(ledgerLockFile, { force: true });
      }
    },
  };
}
