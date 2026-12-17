import { isSchedulerEngine, SCHEDULER_ENGINES } from "../../portable/engines.js";
import {
  antigravityDriver,
  createAcpBenchDriver,
  dshDriver,
  evaluateAcpBenchPermission,
  hermesDriver,
  kimiDriver,
  openclawDriver,
  opencodeDriver,
  type AcpBenchDriverSpec,
} from "./acp.js";
import { claudeCodeDriver, findClaudeTranscriptFiles } from "./claude-code.js";
import { codexDriver, findCodexRolloutFile, prepareIsolatedCodexHome } from "./codex.js";
import { createNativeStreamBenchDriver, cursorDriver, grokDriver, type NativeStreamDriverSpec } from "./native-stream.js";
import { parsePiSessionFileUsage, piDriver, prepareIsolatedPiAgentDir, resolvePiAgentDir, sanitizePiSessionIdForFile } from "./pi.js";
import type { RealBenchEngineId, RealEngineDriver } from "./types.js";

export type {
  DriverBaselineContext,
  DriverBriefContext,
  DriverDeliveryAck,
  DriverIsolatedEnv,
  DriverIsolationContext,
  DriverReconcileContext,
  DriverReconcileResult,
  DriverTurnContext,
  DriverTurnHandle,
  DriverTurnOutcome,
  RealBenchEngineId,
  RealEngineCapabilities,
  RealEngineDriver,
  RealEngineTransport,
} from "./types.js";

export {
  antigravityDriver,
  claudeCodeDriver,
  codexDriver,
  createAcpBenchDriver,
  createNativeStreamBenchDriver,
  cursorDriver,
  dshDriver,
  evaluateAcpBenchPermission,
  findClaudeTranscriptFiles,
  findCodexRolloutFile,
  grokDriver,
  hermesDriver,
  kimiDriver,
  openclawDriver,
  opencodeDriver,
  parsePiSessionFileUsage,
  piDriver,
  prepareIsolatedCodexHome,
  prepareIsolatedPiAgentDir,
  resolvePiAgentDir,
  sanitizePiSessionIdForFile,
  type AcpBenchDriverSpec,
  type NativeStreamDriverSpec,
};

export const REAL_ENGINE_DRIVERS: Readonly<Record<RealBenchEngineId, RealEngineDriver>> = {
  cc: claudeCodeDriver,
  codex: codexDriver,
  cursor: cursorDriver,
  grok: grokDriver,
  opencode: opencodeDriver,
  kimi: kimiDriver,
  hermes: hermesDriver,
  openclaw: openclawDriver,
  dsh: dshDriver,
  pi: piDriver,
  antigravity: antigravityDriver,
};

export function isRealBenchEngine(id: string): id is RealBenchEngineId {
  return isSchedulerEngine(id);
}

export function getRealEngineDriver(id: RealBenchEngineId): RealEngineDriver {
  return REAL_ENGINE_DRIVERS[id];
}

export function listRealEngineDrivers(): readonly RealEngineDriver[] {
  return SCHEDULER_ENGINES.map(id => REAL_ENGINE_DRIVERS[id]);
}
