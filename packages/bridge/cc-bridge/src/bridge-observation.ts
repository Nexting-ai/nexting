import { bridgeStateDir } from "./bridge-profile.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { constants, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { processAlive, type NetworkResourceBudget } from "./network-resource-budget.js";
import { isStoredEvidenceEvent, type ConnectionEvidence } from "./connection-evidence.js";
import {
  decodeBridgeObservation, observationVersion, OBSERVATION_ENGINES, OBSERVATION_LAYERS,
  type BridgeObservation, type ObservationEngine, type ObservationLayer, type ObservationState,
  type ObservationCode, type ObservationPhase, type ObservationStep, type PhaseObservation,
} from "./observation-schema.js";

export const OBSERVATION_MAX_BYTES = 64 * 1024;
export const OBSERVATION_STALE_MS = 20_000;
export const observationDirectory = (home = os.homedir()) => path.join(bridgeStateDir(home), "bridge-observation-v1");
const elapsed = (now: number, then: number) => Math.max(0, Math.round(now - then));
const count = (value: number) => Number.isSafeInteger(value) && value >= 0 ? value : null;
export type PhaseHandle = {
  isCurrent(): boolean;
  step(step: ObservationStep): void;
  progress(input: { total: number; completed: number; visited?: number; pending?: boolean; generation?: number; basis?: "durable" | "attempt" }): void;
  finish(code?: ObservationCode): void;
  fail(code: ObservationCode): void;
};
export type BridgeObserver = ReturnType<typeof createBridgeObserver>;
export type ObservationStopResult = "flushed" | "failed" | "timeout" | "disabled";

/** Bounded in-memory observations. Runtime callbacks do no I/O. The single
 * coalescing writer runs at most once per 5 seconds and is never awaited by a
 * business transition. Readers cannot trigger recovery or secret storage. */
export function createBridgeObserver(options: {
  engine: ObservationEngine; directory?: string; persist?: boolean; version?: string;
  now?: () => number; monotonic?: () => number; pid?: number;
  write?: (snapshot: BridgeObservation) => Promise<void>;
}) {
  const now = options.now ?? Date.now, mono = options.monotonic ?? (() => performance.now());
  const startedAt = now(), pid = options.pid ?? process.pid, runId = randomUUID();
  let version = observationVersion(options.version);
  if (!version) try { version = observationVersion(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version); } catch {}
  const layers = Object.fromEntries(OBSERVATION_LAYERS.map(layer => [layer, { state: "unknown", code: "UNKNOWN", changedAt: startedAt, lastHealthyAt: null }])) as BridgeObservation["layers"];
  const state: BridgeObservation = {
    schemaVersion: 1, engine: options.engine, pid, runId, version, startedAt, observedAt: startedAt, sequence: 0, connection: 0,
    layers, phases: { readiness: null, key_sync: null, snapshot: null, local: null },
    retries: { transport: { attempt: 0, nextAt: null, code: "UNKNOWN" }, e2e: { attempt: 0, nextAt: null, code: "UNKNOWN" }, local: { attempt: 0, nextAt: null, code: "UNKNOWN" } },
    lifecycle: { closeOrigin: "unknown", closeCode: null, restartInitiator: "unknown" },
    queues: { inbound: null, outbound: null }, receipts: { policy: null, catalog: null }, events: [], droppedEvents: 0, persistenceFailures: 0,
    connections: [], resources: null, resourceSupport: "unknown",
  };
  let operation = 0, epoch = 0, stopped = false, writing: Promise<void> | null = null;
  let terminalWrite: Promise<Exclude<ObservationStopResult, "timeout">> | null = null;
  let budget: NetworkResourceBudget | undefined;
  const clocks = new Map<ObservationPhase, { started: number; progressed: number; baseline: number | null; maximum: number | null }>();
  function set(layer: ObservationLayer, status: ObservationState, code: ObservationCode = "UNKNOWN") {
    if (stopped || !OBSERVATION_LAYERS.includes(layer)) return;
    const current = layers[layer];
    if (status === "ready" && (layer === "transport" || layer === "e2e" || layer === "local")) state.retries[layer].nextAt = null;
    if (current.state === status && current.code === code) return;
    const at = now();
    layers[layer] = { state: status, code, changedAt: at, lastHealthyAt: status === "ready" ? at : current.lastHealthyAt };
    if (state.events.length === 64) { state.events.shift(); state.droppedEvents++; }
    state.events.push({ sequence: ++state.sequence, at, layer, state: status, code, connection: state.connection, operation });
  }
  function phase(name: ObservationPhase, step: ObservationStep, timeoutMs?: number): PhaseHandle {
    if (stopped) return { isCurrent: () => false, step() {}, progress() {}, finish() {}, fail() {} };
    const previous = state.phases[name], previousClock = clocks.get(name), started = mono();
    const current: PhaseObservation = {
      operation: ++operation, attempt: (previous?.attempt ?? 0) + 1, generation: null, step, status: "running", startedAt: now(),
      elapsedMs: 0, noProgressMs: 0, timeoutMs: count(timeoutMs ?? -1), total: null, completed: null, added: 0, visited: 0,
      pending: null, consecutiveNoProgress: previous?.consecutiveNoProgress ?? 0, code: "UNKNOWN",
      progressBasis: "unknown",
    };
    // Preserve the last genuine advance across retries. Re-visiting completed
    // prefix entries is work, but must not reset the no-progress clock.
    const continuing = previous?.status !== "ready";
    const clock = { started, progressed: continuing ? previousClock?.progressed ?? started : started, baseline: continuing ? previousClock?.maximum ?? null : null, maximum: continuing ? previousClock?.maximum ?? null : null };
    clocks.set(name, clock); state.phases[name] = current;
    const generation = epoch;
    const active = () => !stopped && (name === "local" || epoch === generation) && state.phases[name] === current;
    const finish = (code: ObservationCode, status: "ready" | "failed") => {
      if (!active() || current.status !== "running") return;
      current.status = status; current.code = code;
      current.elapsedMs = elapsed(mono(), clock.started);
      current.noProgressMs = elapsed(mono(), clock.progressed);
      current.consecutiveNoProgress = status === "failed" && current.added === 0 ? current.consecutiveNoProgress + 1 : 0;
    };
    return {
      isCurrent: active,
      step(step) { if (active()) current.step = step; },
      progress(input) {
        if (!active() || current.status !== "running") return;
        const total = count(input.total), completed = count(input.completed);
        if (total === null || completed === null || completed > total) return;
        const generation = input.generation === undefined ? current.generation : count(input.generation);
        if (generation !== current.generation && generation !== previous?.generation) {
          clock.baseline = completed; clock.maximum = completed; clock.progressed = mono(); current.consecutiveNoProgress = 0;
        }
        if (clock.baseline === null) clock.baseline = completed;
        if (clock.maximum !== null && completed > clock.maximum) clock.progressed = mono();
        clock.maximum = Math.max(clock.maximum ?? completed, completed);
        current.generation = generation; current.total = total; current.completed = completed;
        current.added = Math.max(0, completed - clock.baseline);
        if (input.visited !== undefined) current.visited = count(input.visited) ?? current.visited;
        if (input.pending !== undefined) current.pending = input.pending;
        if (input.basis !== undefined) current.progressBasis = input.basis;
      },
      finish: (code = "E2E_READY") => finish(code, "ready"),
      fail: code => finish(code, "failed"),
    };
  }
  function interrupt(code: ObservationCode, includeLocal = false) {
    epoch++;
    for (const [name, clock] of clocks) {
      const current = state.phases[name];
      if (current?.status !== "running" || name === "local" && !includeLocal) continue;
      current.status = "failed"; current.code = code;
      current.elapsedMs = elapsed(mono(), clock.started);
      current.noProgressMs = elapsed(mono(), clock.progressed);
      if (current.added === 0) current.consecutiveNoProgress++;
    }
  }
  function snapshot(): BridgeObservation {
    state.observedAt = now();
    for (const [name, clock] of clocks) {
      const current = state.phases[name];
      if (current?.status === "running") { current.elapsedMs = elapsed(mono(), clock.started); current.noProgressMs = elapsed(mono(), clock.progressed); }
    }
    // Fixed projection is also applied in memory: accidental fields/canaries
    // supplied by future adapters cannot escape via the file or the test seam.
    const result = decodeBridgeObservation(state);
    if (!result) throw new Error("invalid_observation");
    return result;
  }
  const directory = options.directory ?? observationDirectory();
  const persist = options.persist ?? (!process.env.VITEST && !process.env.NODE_TEST_CONTEXT);
  const file = path.join(directory, options.engine, `${pid}-${runId}.json`);
  let retentionChecked = false;
  async function pruneExitedEvidence() {
    // Writers own retention. Export never deletes or "repairs" anything.
    // Keep the 16 most recent exited runs, plus every live/unknown process.
    const old: { file: string; at: number }[] = [];
    const entries = await fs.opendir(path.dirname(file));
    let scanned = 0;
    for await (const entry of entries) {
      if (++scanned > 256) break;
      const match = /^(\d+)-([a-f0-9-]{36})\.json$/.exec(entry.name);
      if (!match || !entry.isFile() || processAlive(Number(match[1])) !== false) continue;
      const candidate = path.join(path.dirname(file), entry.name);
      let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
      try {
        handle = await fs.open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const info = await handle.stat();
        if (!info.isFile() || info.size > OBSERVATION_MAX_BYTES || (typeof process.getuid === "function" && info.uid !== process.getuid())) continue;
        const buffer = Buffer.alloc(OBSERVATION_MAX_BYTES + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > OBSERVATION_MAX_BYTES) continue;
        const saved = decodeBridgeObservation(JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")));
        if (saved?.engine === options.engine && saved.pid === Number(match[1]) && saved.runId === match[2]) old.push({ file: candidate, at: saved.observedAt });
      } catch { /* Unknown evidence is never deleted. */ } finally { await handle?.close().catch(() => {}); }
    }
    old.sort((a, b) => b.at - a.at);
    for (const [index, candidate] of old.entries()) {
      if (index >= 16 || now() - candidate.at > 7 * 86400_000) await fs.unlink(candidate.file).catch(() => {});
    }
  }
  async function write(snapshot: BridgeObservation) {
    if (options.write) return options.write(snapshot);
    const parent = path.dirname(file);
    for (const dir of [directory, parent]) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("unsafe_observation_directory");
    }
    const temporary = `${file}.tmp`;
    const data = JSON.stringify(snapshot);
    if (Buffer.byteLength(data) > OBSERVATION_MAX_BYTES) throw new Error("oversize_observation");
    try {
      await fs.writeFile(temporary, data, { mode: 0o600, flag: "wx" });
      await fs.rename(temporary, file);
      if (!retentionChecked) { retentionChecked = true; await pruneExitedEvidence().catch(() => {}); }
    } finally { await fs.unlink(temporary).catch(() => {}); }
  }
  function flush(): Promise<void> {
    if (!persist || writing) return writing ?? Promise.resolve();
    // No queued snapshots. A slow/failed writer cannot accumulate promises.
    writing = Promise.resolve().then(async () => {
      if (budget?.snapshot) state.resources = await budget.snapshot();
      await write(snapshot());
    }).catch(() => { state.persistenceFailures++; }).finally(() => { writing = null; });
    return writing;
  }
  function endRetry(layer: "transport" | "e2e" | "local", code: "RETRY_CANCELED" | "RETRY_STARTED") {
    if (stopped || state.retries[layer].nextAt === null) return;
    state.retries[layer].nextAt = null;
    state.retries[layer].code = code;
  }
  function stop(code: ObservationCode = "STOPPED") {
    if (stopped) return;
    interrupt(code, true);
    set("process", "stopped", code); set("service", "stopped", code);
    state.lifecycle.closeOrigin = "local";
    for (const retry of Object.values(state.retries)) { retry.nextAt = null; retry.code = "RETRY_CANCELED"; }
    stopped = true;
    if (timer) clearInterval(timer);
    // One final snapshot follows the active write. Existing synchronous stop
    // callers stay non-blocking; explicit process exit paths can await it.
    terminalWrite = !persist ? Promise.resolve("disabled") : (writing ?? Promise.resolve()).then(async () => {
      const failures = state.persistenceFailures;
      await flush();
      return state.persistenceFailures === failures ? "flushed" : "failed";
    });
  }
  function stopAndFlush(code: ObservationCode = "STOPPED", timeoutMs = 1000): Promise<ObservationStopResult> {
    stop(code);
    if (!persist) return Promise.resolve("disabled");
    const budgetMs = Number.isFinite(timeoutMs) ? Math.min(1000, Math.max(0, timeoutMs)) : 1000;
    return new Promise(resolve => {
      // Referenced only for callers explicitly awaiting graceful shutdown.
      const deadline = setTimeout(() => resolve("timeout"), budgetMs);
      terminalWrite!.then(result => { clearTimeout(deadline); resolve(result); });
    });
  }
  const timer = persist ? setInterval(() => { void flush(); }, 5_000) : null;
  timer?.unref();
  set("process", "ready", "STARTING");
  void flush();
  return {
    runId, set, phase, snapshot, flush, stop, stopAndFlush,
    cancelRetry(layer: "transport" | "e2e" | "local") { endRetry(layer, "RETRY_CANCELED"); },
    retryStarted(layer: "transport" | "e2e" | "local") { endRetry(layer, "RETRY_STARTED"); },
    resources(value?: NetworkResourceBudget) { budget = value; state.resourceSupport = value?.snapshot ? "supported" : "not_supported"; },
    connection(event: ConnectionEvidence) {
      if (stopped || !isStoredEvidenceEvent(event)) return;
      if (state.connections.length === 16) state.connections.shift();
      state.connections.push({ ...event });
    },
    dial() {
      if (stopped) return;
      interrupt("TRANSPORT_CLOSED"); state.connection++; state.receipts = { policy: null, catalog: null };
      endRetry("e2e", "RETRY_CANCELED"); endRetry("transport", "RETRY_STARTED");
      set("transport", "starting", "STARTING"); set("service", "blocked", "POLICY_PENDING");
    },
    connected() { set("transport", "ready", "TRANSPORT_OPEN"); },
    closed(code?: number, origin: "local" | "remote" | "unknown" = "unknown") {
      if (stopped) return;
      interrupt("TRANSPORT_CLOSED");
      endRetry("e2e", "RETRY_CANCELED");
      state.lifecycle.closeOrigin = origin; state.lifecycle.closeCode = count(code ?? -1);
      set("transport", "failed", "TRANSPORT_CLOSED"); set("service", "blocked", "TRANSPORT_CLOSED");
      set("authentication", "unknown", "POLICY_PENDING"); set("e2e", "unknown", "POLICY_PENDING");
    },
    retry(layer: "transport" | "e2e" | "local", delayMs: number, code: ObservationCode = "RETRY_SCHEDULED") {
      if (stopped) return;
      state.retries[layer] = { attempt: state.retries[layer].attempt + 1, nextAt: now() + Math.max(0, Math.round(delayMs)), code };
    },
    queues(inbound: number | null, outbound: number | null) {
      if (!stopped) state.queues = { inbound: inbound === null ? null : count(inbound), outbound: outbound === null ? null : count(outbound) };
    },
    receipts(policy?: boolean, catalog?: boolean) {
      if (stopped) return;
      if (typeof policy === "boolean") state.receipts.policy = policy;
      if (typeof catalog === "boolean") state.receipts.catalog = catalog;
    },
  };
}

export type ObservationRead = {
  schemaVersion: 1; generatedAt: number; engine: ObservationEngine;
  status: "available" | "missing" | "unreadable"; truncated: boolean;
  observations: { snapshot: BridgeObservation; freshness: "fresh" | "stale" | "clock_unknown"; process: "alive" | "exited" | "unknown" }[];
  rejected: number;
};
/** Read-only, bounded, symlink-refusing reader. PID liveness is separate from
 * freshness: a reused PID cannot make old diagnostic evidence current. */
export async function readBridgeObservations(engine: ObservationEngine, options: {
  directory?: string; now?: number; alive?: typeof processAlive;
} = {}): Promise<ObservationRead> {
  const now = options.now ?? Date.now(), directory = options.directory ?? observationDirectory();
  const result: ObservationRead = { schemaVersion: 1, generatedAt: now, engine, status: "missing", truncated: false, observations: [], rejected: 0 };
  if (!OBSERVATION_ENGINES.includes(engine)) return result;
  const parent = path.join(directory, engine);
  try {
    for (const dir of [directory, parent]) {
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("unsafe_observation_directory");
    }
    const entries = await fs.opendir(parent);
    try {
      let scanned = 0;
      for await (const entry of entries) {
        if (++scanned > 64) { result.truncated = true; break; }
        const match = /^(\d+)-([a-f0-9-]{36})\.json$/.exec(entry.name);
        if (!match || !entry.isFile()) { result.rejected++; continue; }
        let file: Awaited<ReturnType<typeof fs.open>> | undefined;
        try {
          file = await fs.open(path.join(parent, entry.name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          const stat = await file.stat();
          if (!stat.isFile() || stat.size > OBSERVATION_MAX_BYTES || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("invalid_observation_file");
          // Read at most the cap even if a file grows after fstat.
          const buffer = Buffer.alloc(OBSERVATION_MAX_BYTES + 1);
          const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
          if (bytesRead > OBSERVATION_MAX_BYTES) throw new Error("oversize_observation");
          const snapshot = decodeBridgeObservation(JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")));
          if (!snapshot || snapshot.engine !== engine || snapshot.pid !== Number(match[1]) || snapshot.runId !== match[2]) throw new Error("invalid_observation_identity");
          const alive = (options.alive ?? processAlive)(snapshot.pid);
          result.observations.push({ snapshot, freshness: snapshot.observedAt > now ? "clock_unknown" : now - snapshot.observedAt > OBSERVATION_STALE_MS ? "stale" : "fresh", process: alive === true ? "alive" : alive === false ? "exited" : "unknown" });
        } catch { result.rejected++; } finally { await file?.close().catch(() => {}); }
      }
    } finally { /* for-await closes the directory even on break */ }
    result.observations.sort((a, b) => b.snapshot.observedAt - a.snapshot.observedAt);
    result.status = result.observations.length ? "available" : result.rejected ? "unreadable" : "missing";
  } catch (error) { result.status = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable"; }
  return result;
}
