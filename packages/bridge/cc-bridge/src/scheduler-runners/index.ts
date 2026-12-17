import { resolveCli } from "../cli-paths.js";
import { runWithManagedByok, type ManagedByokLaunch } from "./managed-byok.js";
import { runAcpStep } from "./acp-runner.js";
import { runNativeCliStep } from "./cli-runner.js";
import type { AcpStepEngineId, NativeStreamEngineId, SchedulerEngineId, StepRunEvent, StepRunOptions, StepRunner, StepRunnerDeps } from "./types.js";

export * from "./types.js";
export * from "./os-sandbox/index.js";
export type { ToolApproval } from "./tool-approval.js";
export { CLI_FOR_ENGINE, CODEX_CONFIG_READ_TIMEOUT_MS, EGRESS_FOR_ENGINE, OS_SANDBOX_WRAPPED_ENGINES, SENSITIVE_CRED_CMD_RE, isEngineSessionState, awaitWindowsTaskkill, canonicalizePath, ccSandboxSupported, checkTargetInScope, classifyStepFailure, convertExplicitFileUri, engineHasBuiltinSandbox, extractToolTargetPaths, extractWinShareOrDeviceRoot, finiteCost, finiteInt, humanTool, normalizeFileUriOrPath, piAllowedTools, prepareEngineLaunch, prepareOsSandboxedSpawn, relativeIfSameOrUnder, resolveEngineStateWritableDirs, resolveSandboxedCommandEngines, resolveStepOsSandbox, runNativeCliStep, terminateChildTree, toEpochMs, validateStepWorkdir, waitForProcessGroupExit, walkPhysicalPath, type CheckTargetDeps, type EngineStateWritablePlan, type OsSandboxedSpawnPlan } from "./cli-runner.js";
export { accumulateAcpToolCall, defaultAcpPermissionPolicy, runAcpStep, type AcpToolCallHistoryEntry } from "./acp-runner.js";
export { createLocalQuotaSources, detectByokSignal, type QuotaReadersDeps } from "./quota-readers.js";

const NATIVE_ENGINES = new Set<string>(["cc", "codex", "cursor", "grok", "pi"]);

export function isNativeStreamEngine(engine: SchedulerEngineId): engine is NativeStreamEngineId {
  return NATIVE_ENGINES.has(engine);
}

function shouldUseLegacyPiAcp(options: StepRunOptions, effectiveReadOnly: boolean, deps: StepRunnerDeps): boolean {
  if (options.engine !== "pi" || effectiveReadOnly) return false;
  if (options.model && !deps.managedByok) return false;
  const resolveFn = deps.resolveCliImpl ?? resolveCli;
  const ctx = deps.cliContext ?? (deps.env ? { env: deps.env } : undefined);
  if (deps.resolveCliImpl) {
    try {
      return resolveFn("pi-acp", ctx).engine === "pi-acp";
    } catch {
      return false;
    }
  }
  try {
    resolveFn("pi", ctx);
    return false;
  } catch {
    try {
      resolveFn("pi-acp", ctx);
      return true;
    } catch {
      return false;
    }
  }
}

export function createPortableStepRunner(deps: StepRunnerDeps = {}): StepRunner {
  const run = (options: StepRunOptions, onEvent: (event: StepRunEvent) => void, managedByok?: ManagedByokLaunch) => {
    const launchDeps = managedByok ? { ...deps, managedByok } : deps;
    const emptyScope = options.scope !== undefined && options.scope.length === 0;
    const effectiveReadOnly = Boolean(options.readOnly || emptyScope);
    const winAcp = (launchDeps.platform ?? process.platform) === "win32" && (!launchDeps.spawnImpl || launchDeps.platform === "win32");
    if ((options.engine === "cursor" || options.engine === "grok") && (!effectiveReadOnly || winAcp)) {
      const acpDeps = effectiveReadOnly ? { ...launchDeps, allowReadOnlyAcp: true } : launchDeps;
      return runAcpStep({ ...options, readOnly: effectiveReadOnly, engine: options.engine }, onEvent, acpDeps);
    }
    if (shouldUseLegacyPiAcp(options, effectiveReadOnly, launchDeps)) {
      return runAcpStep({ ...options, readOnly: effectiveReadOnly, engine: "pi" }, onEvent, launchDeps);
    }
    if (isNativeStreamEngine(options.engine)) {
      return runNativeCliStep({ ...options, engine: options.engine }, onEvent, launchDeps);
    }
    return runAcpStep({ ...options, readOnly: effectiveReadOnly, engine: options.engine as AcpStepEngineId }, onEvent, launchDeps);
  };
  const byok = deps.byok;
  return byok ? (options, onEvent) => runWithManagedByok(byok, options, onEvent, run) : run;
}
