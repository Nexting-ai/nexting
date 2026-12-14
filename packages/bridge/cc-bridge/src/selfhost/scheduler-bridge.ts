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
import { SelfHostedSchedulerChannel, type SchedulerEngineId } from "./scheduler-protocol.js";
import { processAlive } from "./scheduler-local-client.js";
import { serveSchedulerLocal, type SchedulerLocalServer } from "./scheduler-local.js";
import { createSchedulerRuntime } from "./scheduler-runtime.js";
import { isSequenceType } from "./sequence-protocol.js";

export type SchedulerBridgeOptions = {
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
  const runtime = createSchedulerRuntime(runtimeDir, options, {
    canAskForTools: () => ready || Boolean(local?.hasClients()),
  });
  const { kernel, tide, toolApprovals, buildSnapshot } = runtime;
  if (options.localEndpointFile) {
    try {
      local = serveSchedulerLocal(runtime, { endpointFile: options.localEndpointFile, owner: "bridge", now });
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

  function emitSnapshot(ws: WebSocket, force: boolean, epoch: number): void {
    if (stopped || ws !== socket || epoch !== generation || !ready) return;
    const snap = buildSnapshot();
    const stamp = JSON.stringify({ ...snap, now: 0 });
    if (!force && stamp === lastSnapshotStamp) return;
    lastSnapshotStamp = stamp;
    writePreparedOutbound(ws, channel.prepareOutbound({ type: "scheduler_snapshot", revision: ++revision, snapshot: snap }));
  }

  function emitReceipt(ws: WebSocket, epoch: number, requestId: string, result: { ok: boolean; error?: string; workId?: string }): void {
    if (stopped || ws !== socket || epoch !== generation || !ready) return;
    const snap = buildSnapshot();
    writePreparedOutbound(ws, channel.prepareOutbound({
      type: "scheduler_event",
      revision: ++revision,
      kind: "command_receipt",
      requestId,
      ok: result.ok,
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
    await tide.verifyAccounts();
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
          const epoch = generation;
          const peerRev = keys.peerRevision?.();
          // Older peers rely on strict ordering. An opted-in quota read can finish
          // independently so that a time-sensitive approval has its own receipt.
          const pending = commandChain.then(async () => {
              if (stopped || ws !== socket || !ready || epoch !== generation || !channel.readyForRevision(peerRev)) return;
              const result = await runtime.executeCommand(command, (request, live) => channel.canApproveGate(request, live));
              if (stopped || ws !== socket || !ready || epoch !== generation || !channel.readyForRevision(peerRev)) return;
              emitReceipt(ws, epoch, command.requestId, result);
              if (command.type === "scheduler_get_snapshot") emitSnapshot(ws, true, epoch);
            })
            .catch(() => {
              if (ws === socket) ws.terminate();
            });
          if (command.type !== "scheduler_tide_refresh" || !command.concurrent) commandChain = pending;
        }
      } catch {
        ws.close(1008, "invalid_frame");
      }
    });
    ws.on("close", code => {
      if (socket !== ws) return;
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
