import { createRealBenchAdapter as createNativeAdapter, probeRealEngineReadiness as probeNativeReadiness, type DirectoryAccess } from "./native-bench-adapter.js";
export { BenchAdapterCleanupError, prepareIsolatedCodexHome, verifyDispatchMarkerInFiles, type DirectoryAccess } from "./native-bench-adapter.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DeliveryOutcome, DeliveryTarget, DispatchAction } from "../dispatch.js";
import { tokens as weightedTokens } from "../scheduler/kernel.js";
import type { Usage } from "../scheduler/types.js";
import { defaultTestRegistryPath, registerTestSessions } from "../test-registry.js";
import type { ExecutionOutcome, HumanInterventionKind } from "./artifacts.js";
import {
  getRealEngineDriver,
  isRealBenchEngine,
  resolvePiAgentDir,
  type DriverIsolatedEnv,
  type DriverTurnHandle,
  type RealBenchEngineId,
  type RealEngineCapabilities,
  type RealEngineDriver,
} from "./drivers/index.js";
import { rawUsageTotal, subtractUsage, ZERO_USAGE } from "./drivers/shared.js";
import type { BenchEngineAdapter, BenchExecution } from "./runner.js";
import type { BenchMode, BenchTask } from "./tasks.js";

export type { RealBenchEngineId, RealEngineCapabilities, RealEngineDriver } from "./drivers/index.js";

export type RealBenchAdapterOptions = {
  accountScope?: string | null;
  terminateGraceMs?: number;
  streamDrainGraceMs?: number;
  spawn?: typeof import("node:child_process").spawn;
  engines?: readonly RealBenchEngineId[];
  computerId?: string;
  claudeBin?: string;
  codexBin?: string;
  piBin?: string;
  engineBins?: Partial<Record<RealBenchEngineId, string>>;
  claudeModel?: string;
  codexModel?: string;
  piModel?: string;
  engineModels?: Partial<Record<RealBenchEngineId, string>>;
  /** Model override applied to the selected single engine (or as fallback when engineModels omits an engine). */
  model?: string;
  codexReasoningEffort?: string;
  claudeConfigDir?: string;
  codexHome?: string;
  /**
   * Isolate CODEX_HOME per fresh task and per next run (copying only auth/config with empty sessions/)
   * so benchmark tasks cannot read host or sibling-mode rollout logs. Defaults to true when codexHome is omitted.
   */
  isolateCodexHome?: boolean;
  /** Source Pi agent directory (defaults to $PI_CODING_AGENT_DIR or ~/.pi/agent). */
  piAgentDir?: string;
  /**
   * Isolate PI_CODING_AGENT_DIR per fresh task and per next run (copying only auth.json + minimal settings,
   * zero mcp.json, dedicated empty sessions/). Defaults to true.
   */
  isolatePiDir?: boolean;
  testRegistryPath?: string | null;
  deliveryTimeoutMs?: number;
  executionTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
};

export type ProbeRealCliOptions = {
  claudeBin?: string;
  codexBin?: string;
  piBin?: string;
  engineBins?: Partial<Record<RealBenchEngineId, string>>;
  engines?: readonly RealBenchEngineId[];
  env?: NodeJS.ProcessEnv;
};

type LiveRun = {
  dispatchId: string;
  engine: RealBenchEngineId;
  driver: RealEngineDriver;
  action: DispatchAction;
  workspaceDir: string;
  computerId: string;
  startedAt: number;
  sessionId: string;
  configDir: string;
  isolatedDir?: string;
  sessionFile?: string;
  priorVendorUsage: Usage;
  handle: DriverTurnHandle;
  cleanupAfterTurn?: () => void;
};

const DEFAULT_DELIVERY_TIMEOUT_MS = 45_000;
const DEFAULT_EXECUTION_TIMEOUT_MS = 360_000;

export function getRealEngineCapabilities(engine: RealBenchEngineId): RealEngineCapabilities {
  return getRealEngineDriver(engine).capabilities;
}

export function parseGitPorcelainChangedFiles(out: string): string[] {
  const trimmedEnd = out.trimEnd();
  if (!trimmedEnd) return [];
  const files: string[] = [];
  for (const line of trimmedEnd.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const body = line.slice(3).trim();
    const target = (body.includes(" -> ") ? body.split(" -> ").pop()! : body)
      .replace(/^"|"$/g, "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    if (target === "node_modules" || target.endsWith("/node_modules")) continue;
    if (target && !files.includes(target)) files.push(target);
  }
  return files;
}

function readGitChangedFiles(workspaceDir: string): string[] {
  try {
    const out = execFileSync("git", ["status", "--porcelain=v1", "-uall"], {
      cwd: workspaceDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parseGitPorcelainChangedFiles(out);
  } catch {
    return [];
  }
}

function resolveEngineBin(
  engine: RealBenchEngineId,
  options: Pick<RealBenchAdapterOptions, "claudeBin" | "codexBin" | "piBin" | "engineBins">,
  env: NodeJS.ProcessEnv,
): string {
  const fromMap = options.engineBins?.[engine];
  if (fromMap?.trim()) return fromMap.trim();
  if (engine === "cc" && options.claudeBin?.trim()) return options.claudeBin.trim();
  if (engine === "codex" && options.codexBin?.trim()) return options.codexBin.trim();
  if (engine === "pi" && options.piBin?.trim()) return options.piBin.trim();
  const driver = getRealEngineDriver(engine);
  for (const key of driver.binEnvKeys) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  return driver.defaultBin;
}

function resolveEngineModel(
  engine: RealBenchEngineId,
  options: Pick<RealBenchAdapterOptions, "claudeModel" | "codexModel" | "piModel" | "engineModels" | "model">,
): string | undefined {
  const fromMap = options.engineModels?.[engine];
  if (fromMap?.trim()) return fromMap.trim();
  if (engine === "cc" && options.claudeModel?.trim()) return options.claudeModel.trim();
  if (engine === "codex" && options.codexModel?.trim()) return options.codexModel.trim();
  if (engine === "pi" && options.piModel?.trim()) return options.piModel.trim();
  return options.model?.trim() || undefined;
}

export function probeRealCliVersions(options: ProbeRealCliOptions = {}): Partial<Record<RealBenchEngineId, string>> {
  const env = options.env ?? process.env;
  const targets: readonly RealBenchEngineId[] = options.engines && options.engines.length > 0
    ? options.engines
    : options.engineBins
      ? [...new Set<RealBenchEngineId>(["cc", "codex", ...(Object.keys(options.engineBins).filter(isRealBenchEngine))])]
      : ["cc", "codex"];
  const out: Partial<Record<RealBenchEngineId, string>> = {};
  for (const id of targets) {
    const driver = getRealEngineDriver(id);
    const bin = resolveEngineBin(id, options, env);
    const version = driver.probeVersion(bin, env);
    if (version) out[id] = version;
  }
  return out;
}

export function probeRealEngineReadiness(
  engine: RealBenchEngineId,
  options: RealBenchAdapterOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const driver = getRealEngineDriver(engine);
  const bin = resolveEngineBin(engine, options, env);
  if (engine === "cc" || engine === "codex") {
    return probeNativeReadiness(engine, { ...options, engines: [engine],
      ...(engine === "cc" ? { claudeBin: bin } : { codexBin: bin }) });
  }
  return driver.probeReadiness(bin, env);
}

/**
 * Real benchmark engine adapter backed by the layered `RealEngineDriver` architecture across all 11 bridge CLIs.
 *
 * - Layer 1 (`cc`, `codex`): proven native CLI drivers with full transcript/rollout Red Line 5 auditing.
 * - Layer 2 (`pi`): first-class native CLI driver with isolated `PI_CODING_AGENT_DIR`, session resume, and JSONL auditing.
 * - Layer 2b (`cursor`, `grok`): reusable native-stream drivers (honest Red Line 5 `unchecked` without fabricated vendor totals).
 * - Layer 3 (`opencode`, `kimi`, `hermes`, `openclaw`, `dsh`, `antigravity`): zero-dependency ACP JSON-RPC 2.0 over stdio driver.
 */
export function createRealBenchAdapter(options: RealBenchAdapterOptions = {}): BenchEngineAdapter & {
  getDirectoryAudit(): readonly DirectoryAccess[];
  cleanup(): Promise<void>;
} {
  const env = options.env ?? process.env;
  const engines: readonly RealBenchEngineId[] = options.engines && options.engines.length > 0 ? options.engines : ["codex", "cc"];
  const nativeEngines = engines.filter(engine => engine === "cc" || engine === "codex");
  const native = nativeEngines.length ? createNativeAdapter({
    ...options, engines: nativeEngines,
    claudeBin: resolveEngineBin("cc", options, env),
    codexBin: resolveEngineBin("codex", options, env),
    claudeModel: resolveEngineModel("cc", options),
    codexModel: resolveEngineModel("codex", options),
  }) : undefined;
  const computerId = options.computerId ?? os.hostname();
  const claudeConfigDir = options.claudeConfigDir ?? env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
  const codexHome = options.codexHome ?? env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
  const isolateCodexHome = options.isolateCodexHome ?? (options.codexHome === undefined && !env.CODEX_HOME);
  const piAgentDir = options.piAgentDir ?? resolvePiAgentDir(env);
  const isolatePiDir = options.isolatePiDir ?? true;
  const testRegistryPath = options.testRegistryPath === undefined ? defaultTestRegistryPath(env) : options.testRegistryPath;
  const deliveryTimeoutMs = options.deliveryTimeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
  const executionTimeoutMs = options.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;

  const liveRuns = new Map<string, LiveRun>();
  // `codex exec resume --json` emits the thread's cumulative usage in `turn.completed.usage`;
  // track the last cumulative stream total per session so resumed turns book only their own delta.
  const cumulativeStreamUsage = new Map<string, Usage>();
  const nextModeIsolatedByEngine = new Map<RealBenchEngineId, DriverIsolatedEnv>();
  const isolatedBySessionKey = new Map<string, DriverIsolatedEnv>();
  const sessionFileBySessionKey = new Map<string, string>();
  const resumableBySessionKey = new Map<string, boolean>();
  const ownedCleanups = new Set<() => void>();
  let exitHookRegistered = false;

  const runAllCleanups = () => {
    for (const fn of [...ownedCleanups]) {
      ownedCleanups.delete(fn);
      try { fn(); } catch { /* ignore */ }
    }
    nextModeIsolatedByEngine.clear();
    isolatedBySessionKey.clear();
    sessionFileBySessionKey.clear();
    resumableBySessionKey.clear();
    if (exitHookRegistered) {
      exitHookRegistered = false;
      process.off("exit", runAllCleanups);
    }
  };

  const trackCleanup = (fn: () => void) => {
    ownedCleanups.add(fn);
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once("exit", runAllCleanups);
    }
  };

  const shouldIsolate = (engine: RealBenchEngineId): boolean => {
    if (engine === "codex") return isolateCodexHome;
    if (engine === "pi") return isolatePiDir;
    return false;
  };

  const sourceConfigDirFor = (engine: RealBenchEngineId): string => {
    if (engine === "cc") return claudeConfigDir;
    if (engine === "codex") return codexHome;
    if (engine === "pi") return piAgentDir;
    return "";
  };

  const resolveIsolatedForTurn = (
    driver: RealEngineDriver,
    mode: BenchMode,
    taskId: string,
    resumeSessionId: string | null,
  ): { isolated?: DriverIsolatedEnv; cleanupAfterTurn?: () => void } => {
    if (!driver.prepareIsolatedEnv || !shouldIsolate(driver.id)) {
      return {};
    }
    if (resumeSessionId) {
      const existing = isolatedBySessionKey.get(`${driver.id}:${resumeSessionId}`);
      if (existing) return { isolated: existing };
    }
    if (mode === "fresh") {
      const isolated = driver.prepareIsolatedEnv({
        mode,
        taskId,
        sourceDir: sourceConfigDirFor(driver.id),
        env,
      });
      trackCleanup(isolated.cleanup);
      return {
        isolated,
        cleanupAfterTurn: () => {
          ownedCleanups.delete(isolated.cleanup);
          isolated.cleanup();
        },
      };
    }
    let shared = nextModeIsolatedByEngine.get(driver.id);
    if (!shared) {
      shared = driver.prepareIsolatedEnv({
        mode,
        taskId,
        sourceDir: sourceConfigDirFor(driver.id),
        env,
      });
      nextModeIsolatedByEngine.set(driver.id, shared);
      trackCleanup(shared.cleanup);
    }
    return { isolated: shared };
  };

  const register = (additions: { roots?: string[]; sessionIds?: string[] }) => {
    if (testRegistryPath) registerTestSessions(testRegistryPath, additions);
  };

  const name = engines.length === 1 ? engines[0]! : `real(${engines.join("+")})`;

  return {
    name,
    engines,
    computerId,
    createsNativeSessions: true,

    supportsResume(engine, sessionId) {
      if (!isRealBenchEngine(engine) || !getRealEngineCapabilities(engine).supportsResume) return false;
      if (sessionId) {
        const runtimeResumable = resumableBySessionKey.get(`${engine}:${sessionId}`);
        if (runtimeResumable !== undefined) return runtimeResumable;
      }
      return true;
    },

    accountScope: native?.accountScope ?? options.accountScope ?? null,
    getDirectoryAudit: () => native?.getDirectoryAudit() ?? [],
    async cleanup() {
      try { await native?.cleanup(); } finally { runAllCleanups(); }
    },

    async deliver(target: DeliveryTarget & { mode: BenchMode; task: BenchTask; workspaceDir?: string }): Promise<DeliveryOutcome> {
      const engine = target.engine;
      if (native && (engine === "cc" || engine === "codex")) return native.deliver(target);
      if (!isRealBenchEngine(engine)) {
        return { status: "target_unavailable", detail: `real bench adapter does not support engine ${engine}` };
      }
      if (!engines.includes(engine)) {
        return { status: "target_unavailable", detail: `engine ${engine} is not enabled on this adapter` };
      }
      const workspaceDir = target.workspaceDir ?? target.task.workspaceDir;
      if (!fs.existsSync(workspaceDir)) {
        return { status: "target_unavailable", detail: `workspace directory does not exist: ${workspaceDir}` };
      }
      register({ roots: [workspaceDir] });

      const driver = getRealEngineDriver(engine);
      const bin = resolveEngineBin(engine, options, env);
      const model = resolveEngineModel(engine, options);
      const configDir = sourceConfigDirFor(engine);
      const resumeSid = target.action !== "open_new" ? target.sessionId : null;
      const { isolated, cleanupAfterTurn } = resolveIsolatedForTurn(driver, target.mode, target.task.id, resumeSid);
      const spawnEnv = isolated ? isolated.env : env;
      const existingSessionFile = resumeSid ? sessionFileBySessionKey.get(`${engine}:${resumeSid}`) : undefined;

      const startedAt = Date.now();
      let priorVendorUsage: Usage = { ...ZERO_USAGE };
      let cleanupHandedOff = false;
      try {
        if (driver.capabilities.supportsNativeUsageAudit && driver.readBaselineUsage && resumeSid) {
          try {
            const baseline = await driver.readBaselineUsage({
              sessionId: resumeSid,
              workspaceDir,
              configDir,
              ...(isolated ? { isolatedDir: isolated.dir } : {}),
              ...(existingSessionFile ? { sessionFile: existingSessionFile } : {}),
              startedAt,
            });
            if (baseline) priorVendorUsage = baseline;
          } catch { /* fallback to zero baseline */ }
        }

        const handle = driver.executeTurn({
          bin,
          action: target.action,
          dispatchId: target.dispatchId,
          taskId: target.task.id,
          mode: target.mode,
          sessionId: target.sessionId,
          ...(existingSessionFile ? { sessionFile: existingSessionFile } : {}),
          workspaceDir,
          decoratedPrompt: target.decoratedPrompt,
          ...(model ? { model } : {}),
          ...(options.codexReasoningEffort ? { codexReasoningEffort: options.codexReasoningEffort } : {}),
          ...(isolated ? { isolatedDir: isolated.dir } : {}),
          env: spawnEnv,
          deliveryTimeoutMs,
          executionTimeoutMs,
          onSessionObserved: sid => register({ sessionIds: [sid] }),
        });

        const ack = await handle.delivered;
        if (ack.status !== "delivered") {
          if (cleanupAfterTurn) {
            cleanupHandedOff = true;
            void handle.done.finally(() => cleanupAfterTurn());
          }
          return { status: ack.status, detail: ack.detail };
        }

        const sid = ack.sessionId;
        register({ sessionIds: [sid] });
        const key = `${engine}:${sid}`;
        if (isolated) isolatedBySessionKey.set(key, isolated);
        const effectiveSessionFile = ack.sessionFile ?? existingSessionFile;
        if (effectiveSessionFile) sessionFileBySessionKey.set(key, effectiveSessionFile);
        if (ack.resumable !== undefined) resumableBySessionKey.set(key, ack.resumable);

        const actualComputerId = target.computerId ?? computerId;
        liveRuns.set(target.dispatchId, {
          dispatchId: target.dispatchId,
          engine,
          driver,
          action: target.action,
          workspaceDir,
          computerId: actualComputerId,
          startedAt,
          sessionId: sid,
          configDir,
          ...(isolated ? { isolatedDir: isolated.dir } : {}),
          ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
          priorVendorUsage,
          handle,
          ...(cleanupAfterTurn ? { cleanupAfterTurn } : {}),
        });
        cleanupHandedOff = true;

        return {
          status: "delivered",
          sessionId: sid,
          computerId: actualComputerId,
          deliveryId: `native-${engine}-${target.dispatchId}`,
        };
      } finally {
        if (!cleanupHandedOff && cleanupAfterTurn) {
          cleanupAfterTurn();
        }
      }
    },

    async execute(input): Promise<BenchExecution> {
      if (native && (input.engine === "cc" || input.engine === "codex")) return native.execute(input);
      const live = liveRuns.get(input.dispatchId);
      liveRuns.delete(input.dispatchId);
      if (!live) {
        return {
          outcome: "failed",
          usage: ZERO_USAGE,
          interventions: [{ kind: "execution_failed", detail: `missing live execution handle for ${input.dispatchId}` }],
        };
      }

      const fin = await live.handle.done;
      const finishedAt = Date.now();
      const sessionKey = `${live.engine}:${live.sessionId}`;
      const effectiveSessionFile = fin.sessionFile ?? live.sessionFile;
      if (effectiveSessionFile) sessionFileBySessionKey.set(sessionKey, effectiveSessionFile);

      let turnVendorUsage: Usage | null = null;
      let nativeDeliveryVerified: boolean | undefined;
      let contextTokens: number | undefined;
      let observedModel: string | undefined = fin.model;

      // Only perform independent native usage reconciliation when the driver genuinely supports it.
      // Drivers with `supportsNativeUsageAudit: false` leave `vendorTokens` undefined so Red Line 5
      // stays honestly `unchecked` rather than fabricated.
      try {
        if (live.driver.capabilities.supportsNativeUsageAudit && live.driver.reconcilePostTurn) {
          try {
            const reconciled = await live.driver.reconcilePostTurn({
              dispatchId: live.dispatchId,
              sessionId: live.sessionId,
              workspaceDir: live.workspaceDir,
              computerId: live.computerId,
              configDir: live.configDir,
              ...(live.isolatedDir ? { isolatedDir: live.isolatedDir } : {}),
              ...(effectiveSessionFile ? { sessionFile: effectiveSessionFile } : {}),
              finishedAt,
            });
            if (reconciled.vendorUsage) {
              turnVendorUsage = subtractUsage(reconciled.vendorUsage, live.priorVendorUsage);
            }
            nativeDeliveryVerified = reconciled.dispatchMarkerFound;
            if (reconciled.contextTokens !== undefined) contextTokens = reconciled.contextTokens;
            if (reconciled.model) observedModel = reconciled.model;
          } catch {
            nativeDeliveryVerified = false;
          }
        }
      } finally {
        live.cleanupAfterTurn?.();
      }

      let streamTurnUsage: Usage | null = fin.usage;
      if (fin.usageIsCumulative && fin.usage) {
        const priorCum = live.action !== "open_new" ? cumulativeStreamUsage.get(sessionKey) : undefined;
        if (priorCum && rawUsageTotal(fin.usage) >= rawUsageTotal(priorCum)) {
          streamTurnUsage = subtractUsage(fin.usage, priorCum);
        }
        cumulativeStreamUsage.set(sessionKey, fin.usage);
      }

      // If the turn failed or timed out before emitting a final stream usage record, fall back to
      // the vendor record delta for this turn so spent tokens are still booked into the ledger.
      const usage: Usage = streamTurnUsage ?? turnVendorUsage ?? ZERO_USAGE;
      const vendorTokens = turnVendorUsage ? weightedTokens(turnVendorUsage) : undefined;
      const touchedFiles = readGitChangedFiles(live.workspaceDir);
      const outcome: ExecutionOutcome = fin.timedOut ? "cancelled" : fin.code === 0 ? "success" : "failed";

      const interventions: { kind: HumanInterventionKind; detail: string }[] = [];
      if (fin.waitingUser) {
        interventions.push({ kind: "waiting_user", detail: `${live.engine} requested user input or approval` });
      }
      if (outcome !== "success") {
        interventions.push({
          kind: "execution_failed",
          detail: fin.timedOut
            ? `execution timed out after ${executionTimeoutMs}ms`
            : fin.errorDetail ?? `process exited with ${fin.code ?? fin.signal ?? "unknown"}`,
        });
      }

      return {
        outcome,
        usage,
        engine: live.engine,
        hasReply: fin.hasReply,
        computerId: live.computerId,
        ...(observedModel ? { model: observedModel } : {}),
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
        ...(vendorTokens !== undefined ? { vendorTokens } : {}),
        ...(nativeDeliveryVerified !== undefined ? { nativeDeliveryVerified } : {}),
        ...(interventions.length > 0 ? { interventions } : {}),
      };
    },

    async generateTurnEndBrief(input) {
      const { sessionId, engine, workspaceDir, prompt } = input;
      if (!engines.includes(engine)) return null;
      if (native && (engine === "cc" || engine === "codex")) return native.generateTurnEndBrief!(input);
      if (!isRealBenchEngine(engine)) return null;
      const driver = getRealEngineDriver(engine);
      if (!driver.generateTurnEndBrief) return null;
      const key = `${engine}:${sessionId}`;
      const isolated = isolatedBySessionKey.get(key);
      const configDir = sourceConfigDirFor(engine);
      const bin = resolveEngineBin(engine, options, env);
      const model = resolveEngineModel(engine, options);
      return driver.generateTurnEndBrief({
        bin,
        sessionId,
        workspaceDir,
        prompt,
        ...(model ? { model } : {}),
        ...(options.codexReasoningEffort ? { codexReasoningEffort: options.codexReasoningEffort } : {}),
        configDir,
        ...(isolated ? { isolatedDir: isolated.dir } : {}),
        env: isolated ? isolated.env : env,
        executionTimeoutMs,
        priorCumulativeStreamUsage: cumulativeStreamUsage.get(key),
        onCumulativeStreamUsage: u => cumulativeStreamUsage.set(key, u),
      });
    },
  };
}
