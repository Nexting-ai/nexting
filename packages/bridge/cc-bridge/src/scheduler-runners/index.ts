import { tryLocalPiStep } from "./local-pi.js";
import { runDirectOpenClaw } from "./direct-openclaw.js";
import { runWithManagedByok, type ManagedByokLaunch } from "./managed-byok.js";
import { runAcpStep } from "./acp-runner.js";
import { runNativeCliStep } from "./cli-runner.js";
import type { AcpStepEngineId, NativeStreamEngineId, SchedulerEngineId, StepRunEvent, StepRunOptions, StepRunner, StepRunnerDeps } from "./types.js";

export * from "./types.js";
export type { ToolApproval } from "./tool-approval.js";
export { CLI_FOR_ENGINE, CODEX_CONFIG_READ_TIMEOUT_MS, EGRESS_FOR_ENGINE, isEngineSessionState, awaitWindowsTaskkill, canonicalizePath, checkTargetInScope, classifyStepFailure, convertExplicitFileUri, extractToolTargetPaths, extractWinShareOrDeviceRoot, finiteCost, finiteInt, humanTool, normalizeFileUriOrPath, prepareEngineLaunch, relativeIfSameOrUnder, runNativeCliStep, terminateChildTree, toEpochMs, validateStepWorkdir, waitForProcessGroupExit, walkPhysicalPath, type CheckTargetDeps } from "./cli-runner.js";
export { accumulateAcpToolCall, defaultAcpPermissionPolicy, runAcpStep, type AcpToolCallHistoryEntry } from "./acp-runner.js";
export { createLocalQuotaSources, detectByokSignal, type QuotaReadersDeps } from "./quota-readers.js";

const NATIVE_ENGINES = new Set<string>(["cc", "codex", "cursor", "grok"]);

export function isNativeStreamEngine(engine: SchedulerEngineId): engine is NativeStreamEngineId {
  return NATIVE_ENGINES.has(engine);
}

export function createPortableStepRunner(deps: StepRunnerDeps = {}): StepRunner {
  const run = (options: StepRunOptions, onEvent: (event: StepRunEvent) => void, managedByok?: ManagedByokLaunch) => {
    const launchDeps = managedByok ? { ...deps, managedByok } : deps;
    const emptyScope = options.scope !== undefined && options.scope.length === 0;
    const effectiveReadOnly = Boolean(options.readOnly || emptyScope);
    if (options.direct && !effectiveReadOnly) {
      return { done: Promise.resolve({ kind: "down" as const, text: "direct_read_only_required" }), stop() {} };
    }
    if (options.direct && options.engine === "openclaw") return runDirectOpenClaw(options, launchDeps);
    if (options.direct && options.engine === "pi" && !managedByok) {
      const local = tryLocalPiStep(options, onEvent, launchDeps);
      if (local) return local;
    }
    const winAcp = (launchDeps.platform ?? process.platform) === "win32" && (!launchDeps.spawnImpl || launchDeps.platform === "win32");
    if ((options.engine === "cursor" || options.engine === "grok") && (!effectiveReadOnly || winAcp)) {
      const acpDeps = effectiveReadOnly ? { ...launchDeps, allowReadOnlyAcp: true } : launchDeps;
      return runAcpStep({ ...options, readOnly: effectiveReadOnly, engine: options.engine }, onEvent, acpDeps);
    }
    if (isNativeStreamEngine(options.engine)) {
      return runNativeCliStep({ ...options, engine: options.engine }, onEvent, launchDeps);
    }
    return runAcpStep({ ...options, readOnly: effectiveReadOnly, engine: options.engine as AcpStepEngineId }, onEvent, launchDeps);
  };
  const byok = deps.byok;
  return byok ? (options, onEvent) => runWithManagedByok(byok, options, onEvent, run) : run;
}
