import { allowCliResume, RELAY_MESSAGE, RELAY_UNAVAILABLE, sessionOwnership } from "./session-ownership.js";
import { createAdmissionConsumer } from "./admission-consumer.js";
import { SessionSnapshotService, updateSidebarObservation } from "./session-snapshot/index.js";
import { approvedPeers, bootstrapAllowed } from "./selfhost/phone-approvals.js";
import { bridgeStateDir, selfHostedComputerName, selfHostedProfileEnabled, assertSelfHostedAccountScope, profileControlFetch } from "./bridge-profile.js";
import { SelfHostedSequenceRecovery } from "./selfhost/sequence-recovery.js";
import { SEQUENCE_RECOVERY, isSequenceType } from "./selfhost/sequence-protocol.js";
import { PUSH_REGISTRATION, isPushType } from "./selfhost/push-protocol.js";
import { SelfHostedPushEndpoint } from "./selfhost/push-endpoint.js";
import { createCodexObserverDelivery, isCodexObserverFrame } from "./codex-observer-delivery.js";
import { supportsCodexHostSelection } from "./bridge-profile.js";
import { createFrameStats } from "./frame-stats.js";
import { startProcessHealthMonitor } from "./process-health.js";
import { createTermControlResponder } from "./cc-term-control.js";
import { isCodexGoalAction, parseCodexGoalIntent, type CodexGoalRequest, type CodexGoalResult } from "./engine/codex-thread-goal.js";
import { parseSettingsIntent, type CodexSettingsRequest, type CodexSettingsResult } from "./engine/codex-session-settings.js";
import { currentMacMachineId, bridgeAccountDeviceId, checkCopiedIdentity, currentHardwareAccountDeviceId } from "./account-machine-identity.js";
import { byteBoundTranscript } from "./transcript-byte-window.js";
import { createBridgeObserver, type BridgeObserver, type PhaseHandle } from "./bridge-observation.js";
import type { BridgeObservation } from "./observation-schema.js";
import { createConnectionEvidence } from "./connection-evidence.js";
import { readLegacyClaudeCredentialEnv } from "./legacy-claude-credential.js";
import { createCodexSessionTitleSync } from "./codex-session-title-sync.js";
import { observeCodexFallbacks } from "./engine/codex-item-projection.js";
import { createCodexCompatibilityJournal } from "./engine/codex-compatibility-journal.js";
import { watchNetworkRecovery } from "./network-recovery-watch.js";
import { createControlPlaneTransport } from "./control-plane-transport.js";
import { createNetworkResourceBudget, type NetworkResourceBudget } from "./network-resource-budget.js";
import { createBudgetedControlSocket } from "./bridge-network-admission.js";
import { createReconnectBackoff } from "./bridge-lifecycle-guards.js";
import { BRIDGE_RECEIVE_WAIT_MS, BRIDGE_REPLACEMENT_PROBE_MS, createBridgeReceiveLiveness } from "./bridge-receive-liveness.js";
import { createCodexObservationSource } from "./engine/codex-observation-source.js";
import WebSocket from "ws";
import { bindNetworkExecutionFence, inheritNetworkExecutionFence, isNetworkExecutionCurrent } from "./network-execution-fence.js";
import { createSessionNetworkDiscovery } from "./session-network-context.js";
import { createSessionNetworkTransport, isCurrentSessionNetworkFrame, isSessionNetworkTransport, refreshSessionNetwork, sessionNetworkFetch, sessionNetworkHeartbeatDeadline, recoverSessionNetworkHeartbeat } from "./session-network-transport.js";
import {
  BRIDGE_CLIENT_HANDSHAKE_BUDGET_MS,
  decideClientLiveness,
} from "./bridge-handshake-liveness.js";
import {
  isDeviceInUseRejectionFrame,
  planBridgeReconnect,
  planPolicySyncFailure,
} from "./bridge-reconnect-policy.js";
import {
  classifyCloudClose,
  classifyCloudDialError,
  closeCause,
  parseCloudRejection,
  reconnectCloseCode,
  type CloudDialCause,
  type CloudRejection,
} from "./bridge-cloud-rejection.js";
import { currentMachineFingerprint } from "./machine-fingerprint.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawnEngine } from "./engine-spawn.js";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { HttpsProxyAgent } from "https-proxy-agent";
import { startLocalShell } from "./local-shell.js";
import { createHub, createSessionNetworkResync } from "./hub.js";
import {
  syncAdoptedHarnesses,
  termInputToSessionSend,
} from "./adopt-harness.js";
import {
  defaultHarnessSessionsDir,
  loadLiveHarnessSessions,
} from "./harness-sessions.js";
import { createCCSubagentRosterTracker } from "./cc-subagent-roster.js";
import {
  claudeProviderLaunchForNewSession,
  rememberProviderLaunch,
} from "./harness-env.js";
import {
  harnessCommandForSession,
  providerLaunchForResume,
  rememberHarnessCommand,
  wrapperNameForSettingsPath,
  readShellRc,
} from "./claude-harness-command.js";
import { startHubServer } from "./hub-server.js";
import {
  applyEngineEgress,
  describeEngineEgress,
  ENGINE_EGRESS_CODE,
  egressRefusedChild,
  probeEngineEgress,
  type ClaudeProviderContext,
  type EngineEgress,
  type EngineEgressPolicy,
  type EngineEgressResolver,
  type UnknownEngineEgress,
} from "./engine-egress.js";
import { createTabTitleFilter } from "./tab-title-filter.js";
import { createTabTitleSync } from "./tab-title-sync.js";
import { sessionIdFromArgs } from "./cli-args.js";
import { decorateEngineTitles } from "./engine/decorate-session-titles.js";
import {
  createClaudeSurfaceResolver,
  createClaudeTabRenameWatch,
} from "./engine/claude-tab-renames.js";
import {
  pickCodexSessionList,
  shouldSkipCodexListRpc,
  shouldWatchCodexJsonlForPicker,
} from "./codex-list-refresh.js";
import { attachCodexPhoneWatch } from "./engine/codex-phone-watch.js";
import { registerNewCodexSessionInSidebar } from "./engine/codex-new-session-sidebar.js";
import { rekeyCodexSession } from "./engine/codex-session-rekey.js";
import { canUseManagedCodexAccount } from "./engine/codex-account-route.js";

type ProxyEnvironment = Readonly<Record<string, string | undefined>>;

function firstProxyValue(
  environment: ProxyEnvironment,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = environment[key];
    if (value) return value;
  }
  return undefined;
}

const proxyUrlKeys = [
  "NEXTING_CC_PROXY",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;
const noProxyKeys = ["NO_PROXY", "no_proxy"] as const;

/** Standalone terminal environment: strip inherited delegation metadata. */
export function termStartEnv<T extends Record<string, string | undefined>>(
  base: T,
  _message: CcTermStart,
): T {
  const env: Record<string, string | undefined> = { ...base };
  delete env.NEXTING_LINK_TASK_ID;
  return env as T;
}

/** Build a proxy agent from env, if any. A direct China→US WSS gets reset by the
 * network (ETIMEDOUT) and the bridge's own DNS intermittently fails (ENOTFOUND);
 * routing the socket through the local proxy (Clash etc.) fixes both — the bridge
 * dials 127.0.0.1 and the proxy resolves + tunnels to the server. The explicit
 * bridge config wins because launchd intentionally starts with a minimal env. */
export function proxyAgentFromEnv(
  targetUrl?: string,
  configuredEnv: ProxyEnvironment = {},
): HttpsProxyAgent<string> | undefined {
  const url =
    firstProxyValue(configuredEnv, proxyUrlKeys) ??
    firstProxyValue(process.env, proxyUrlKeys);
  if (!url) return undefined;
  const noProxy =
    firstProxyValue(configuredEnv, noProxyKeys) ??
    firstProxyValue(process.env, noProxyKeys);
  if (targetUrl && hostBypassesProxy(targetUrl, noProxy)) return undefined;
  return new HttpsProxyAgent(url);
}

/**
 * Coalesce CEK upload attempts per session. A caller that arrives while an
 * upload is already in flight awaits that same promise, so readiness is never
 * reported before the original cloud POST finishes.
 */
export function createSessionCekUploadCoordinator(
  isUploaded: (sessionId: string) => boolean,
  uploadBatch: (sessionIds: string[]) => Promise<void>,
): (sessionIds: string[]) => Promise<void> {
  const inFlight = new Map<string, Promise<void>>();

  return async (sessionIds: string[]): Promise<void> => {
    const waits = new Set<Promise<void>>();
    const fresh: string[] = [];

    for (const sessionId of new Set(sessionIds)) {
      if (isUploaded(sessionId)) continue;
      const existing = inFlight.get(sessionId);
      if (existing) waits.add(existing);
      else fresh.push(sessionId);
    }

    if (fresh.length > 0) {
      let batchPromise!: Promise<void>;
      batchPromise = uploadBatch(fresh).finally(() => {
        for (const sessionId of fresh) {
          if (inFlight.get(sessionId) === batchPromise) {
            inFlight.delete(sessionId);
          }
        }
      });
      for (const sessionId of fresh) inFlight.set(sessionId, batchPromise);
      waits.add(batchPromise);
    }

    await Promise.all(waits);
  };
}

export function createSnapshotPublicationQueue(
  publish: (force: boolean, requestId?: string, activityChange?: boolean) => Promise<void>,
  maxCorrelatedPending = 64,
): {
  enqueue(force?: boolean, requestId?: string, activityChange?: boolean): Promise<void>;
} {
  type Task = {
    force: boolean;
    activityChange: boolean;
    requestId?: string;
    promise: Promise<void>;
    resolve: () => void;
    reject: (error: unknown) => void;
  };
  const createTask = (force: boolean, requestId?: string, activityChange = false): Task => {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { force, activityChange, requestId, promise, resolve, reject };
  };
  const correlated: Task[] = [];
  let anonymous: Task | null = null;
  let activeTask: Task | null = null;
  let running = false;

  function nextTask(): Task | undefined {
    const task = correlated.shift();
    if (task) return task;
    const nextAnonymous = anonymous ?? undefined;
    anonymous = null;
    return nextAnonymous;
  }

  function hasPending(): boolean {
    return correlated.length > 0 || anonymous !== null;
  }

  async function drain(): Promise<void> {
    if (running) return;
    running = true;
    try {
      for (let task = nextTask(); task; task = nextTask()) {
        activeTask = task;
        try {
          await publish(task.force, task.requestId, task.activityChange);
          task.resolve();
        } catch (error) {
          task.reject(error);
        } finally {
          activeTask = null;
        }
      }
    } finally {
      running = false;
      if (hasPending()) void drain();
    }
  }

  return {
    enqueue(force = false, requestId?: string, activityChange = false): Promise<void> {
      if (requestId) {
        if (activeTask?.requestId === requestId) return activeTask.promise;
        const existing = correlated.find(
          (task) => task.requestId === requestId,
        );
        if (existing) return existing.promise;
        if (correlated.length >= maxCorrelatedPending) {
          return Promise.reject(new Error("snapshot_queue_full"));
        }
        const task = createTask(force, requestId, activityChange);
        correlated.push(task);
        void drain();
        return task.promise;
      }
      if (anonymous) {
        // At most one anonymous scan may wait behind the active scan. Preserve
        // the strongest request while coalescing watcher/activity bursts.
        anonymous.force ||= force;
        anonymous.activityChange ||= activityChange;
        return anonymous.promise;
      }
      const task = createTask(force, undefined, activityChange);
      anonymous = task;
      void drain();
      return task.promise;
    },
  };
}

/** Retry a just-created session's key publication within the attach window. */
export async function retrySessionCekUpload(
  sessionId: string,
  upload: (sessionIds: string[]) => Promise<void>,
  isUploaded: (sessionId: string) => boolean,
  retryDelaysMs: number[] = [250, 500, 1_000],
): Promise<boolean> {
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    await upload([sessionId]);
    if (isUploaded(sessionId)) return true;
    const delayMs = retryDelaysMs[attempt];
    if (delayMs !== undefined) {
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return false;
}

/** Standard NO_PROXY handling: comma-separated host[:port] entries, `*` matches
 * everything, leading-dot / bare entries match domain suffixes. Without this,
 * a proxied shell hijacks even loopback WS dials (which broke local tests that
 * spin up ws://127.0.0.1 servers). */
function hostBypassesProxy(targetUrl: string, noProxy?: string): boolean {
  if (!noProxy) return false;
  let host: string;
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  for (const raw of noProxy.split(",")) {
    let entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    entry = entry.replace(/:\d+$/, ""); // strip :port
    const suffix = entry.startsWith(".") ? entry : `.${entry}`;
    if (host === entry || host.endsWith(suffix)) return true;
  }
  return false;
}

import {
  createClaudeAdapter,
  resolveClaudeBin,
  ccExtraFlags,
} from "./engine/claude-adapter.js";
import type { EngineAdapterFactory } from "./engine/adapter.js";
import { existingManagedTermId } from "./reuse-managed-term.js";
import { createCodexAdapter, resolveCodexBin } from "./engine/codex-adapter.js";
import { createCodexSidebarUnreadReader, projectCodexUnread } from "./codex-sidebar-unread.js";
import { CodexAccountFollower } from "./engine/codex-account-follow.js";
import { CODEX_DESKTOP_CONTROL_DISABLED } from "./engine/codex-desktop-driver.js";
import {
  createCodexDesktopRuntime,
  createCodexEngineSelect,
  CodexAccountUnverifiedError,
  CODEX_ACCOUNT_UNVERIFIED_MESSAGE,
  CODEX_ACCOUNT_UNVERIFIED_MESSAGE_EN,
  CODEX_APP_LINK_UNAVAILABLE_MESSAGE,
  CODEX_APP_LINK_UNAVAILABLE_MESSAGE_EN,
  type CodexDesktopRuntime,
} from "./engine/codex-engine-select.js";
import type { DesktopSidebarState } from "./engine/codex-stream-map.js";
import { createCodexDesktopObservedControls } from "./engine/codex-desktop-observed-controls.js";
import { resolveCodexSourceLocale } from "./engine/codex-source-locale.js";
import { codexRolloutsRecordChild, observeAuthorizedCodexChild } from "./engine/codex-child-observation.js";
import { CodexParentChildIndex } from "./engine/codex-observer-refs.js";
export { resolveClaudeBin, resolveCodexBin };

import type {
  SessionInfo,
  TranscriptEntry,
  SkillListing,
  FilePreview,
} from "./types.js";
import type {
  BridgeInbound,
  BridgeCapabilitiesV2,
  CcSnapshot,
  CcTermStart,
  CCGetSubagentFilePreview,
  CCGetSubagentTranscript,
  CCSubagentFilePreviewPayload,
  CCSubagentRpcError,
  CCSubagentSummary,
  OwnershipFence,
  CodexSessionListHealth,
  E2ECapabilities,
  Heartbeat,
} from "./protocol.js";
import {
  createCodexPatchActionService,
  type CodexPatchActionRequest,
  type CodexPatchActionResult,
} from "./codex-patch-actions.js";
import {
  discoverSessions,
  readFullTranscript,
  readFirstLine,
  listDir,
  findSessionFile,
  indexClaudeSessionFiles,
  projectsDir,
} from "./scanner.js";
import { createTranscriptProjector, parseTranscript } from "./transcript.js";
import { ccFollowerIndexDir, readCcTranscriptWindow } from "./cc-transcript-window.js";
import { createContentForegroundGate } from "./content-foreground-gate.js";
import { isNewTopLevelClaudeSession } from "./discovery.js";
import {
  readCCSubagentFilePreview,
  type CCSubagentFilePreviewRequestCore,
} from "./cc-subagent-file-preview.js";
import {
  createCCSubagentWatcher,
  type CCSubagentWatcher,
  type CCSubagentWatcherEvent,
  type CreateCCSubagentWatcherOptions,
} from "./cc-subagent-watcher.js";
import {
  ccSubagentRegistryManifestPath,
  defaultCCSubagentRegistry,
  type CCSubagentRegistry,
} from "./cc-subagent-registry.js";
import {
  placeParentSubagentCards,
  projectParentSubagentSummaries,
  type CCParsedParentLine,
} from "./cc-subagent-parent-projector.js";
import type { CCSubagentStatus } from "./cc-subagent-types.js";
import {
  CCSubagentLocator,
  type CCSubagentLocatorError,
} from "./cc-subagent-locator.js";
import { transcriptWindowBounds } from "./transcript-window-core.js";
import { createTurnSummaryTailer } from "./turn-summary-tailer.js";
import { listSkills } from "./skills-scanner.js";
import {
  claudeUsageFetchPlan,
  fetchClaudeUsage,
  fetchCodexUsage,
  fetchKimiCodeUsage,
} from "./usage-fetch.js";
import { fetchClaudeModelInfo, fetchCodexModelInfo } from "./model-info.js";
import {
  confinedReadFilePreview,
  confinedStreamFilePreview,
  definedFields,
  type ReadFilePreviewInput,
  type StreamFilePreviewInput,
  type StreamFilePreviewResult,
} from "./file-preview.js";
import { listCodexPrompts } from "./codex-prompts.js";
import { createCodexRecencyToucher } from "./codex-state-sync.js";
import {
  createCodexThreadSource,
  createCodexDesktopStateSpawn,
  CODEX_PROBE_CWD,
  applyCodexSidebarState,
  codexSidebarFollowIds,
  overlayManagedRunning,
  readCodexGlobalState,
  controlSocketForCodexSidebarQuery,
  parseCodexSidebarWindowRequest,
  type CodexSidebarWindow,
  type CodexSidebarWindowRequest,
} from "./codex-thread-source.js";
import {
  isPickerVisibleManagedCwd,
  managedThreadFromSystemInit,
  managedThreadSessionInfo,
  mergeManagedThreads,
  pruneListedManagedThreads,
  readManagedRecency,
  readManagedStateDbThreads,
  readManagedThreadLedger,
  rememberManagedThread,
  writeManagedThreadLedger,
} from "./codex-managed-thread-ledger.js";
import { createAttachManager, type AttachManagerDeps } from "./attach-manager.js";
import { processParentLookup, reconcilePtySessions } from "./pty-session-identity.js";
import { ptyInputBlocker } from "./pty-send-guard.js";
import {
  createCodexDaemonSpawn,
  listManagedDaemonListenerPids,
  resolveCodexControlSocketPath,
  resolveCodexStandalonePath,
  startCodexDaemonWatchdog,
  bridgeCodexHomeDir,
  refreshBridgeOwnedAuthFromDesktopDetailed,
  resolveCodexEngineEgress,
} from "./codex-daemon-transport.js";
import { createWatchManager } from "./watch-manager.js";
import { claudeModelFrames, claudeModelFramesFromFile } from "./claude-session-model.js";
import { startLocalChannel, type LocalChannel } from "./local-channel/server.js";
import { sanitizeLocalCommand } from "./local-channel/allowlist.js";
import { codexNotificationTerminals } from "./engine/codex-notification-terminal.js";
import { createTurnProbe, stripAnsi } from "./turn-probe.js";
import { interruptNextingPty } from "./claude-interrupt.js";
import { createClaudeNotificationTracker } from "./claude-notification-tracker.js";
import { createDeliveryConfirm } from "./delivery-confirm.js";
import { createPromptDetector } from "./prompt-detector.js";
import { createSessionMediaClients } from "./session-media.js";
import { busTokenAccountUid } from "./media-upload-store.js";
import { createMediaResignClient } from "./media-resign-client.js";
import { createCcMediaKeys } from "./cc-media-localize.js";
import { defaultMediaRoot, sessionMediaDirPath } from "./session-media-dir.js";
import { prepareCcPhoneContent } from "./cc-phone-media.js";
import { startManagedTerm, type ManagedTerm } from "./managed-term.js";
import { ensureClaudeWorkspaceTrusted } from "./claude-trust.js";
import {
  CLAUDE_SESSION_ACTIVE_ELSEWHERE,
  claudeSelfhostProfile,
  claudeSessionsActiveElsewhere,
  claudeTranscriptExists,
  refuseSelfhostClaudeMutation,
} from "./claude-execution-policy.js";
import { lookupSessionFlags, recordSessionFlags } from "./session-flags.js";
import { capturePtyProcessFence, realSpawnPtySelfHealing } from "./pty-spawn.js";
import { createOutboundEventCoalescer } from "./outbound-event-coalescer.js";
import { splitQuestionReplyAppend, withoutQuestionReplies } from "./codex-user-message.js";
import {
  parseCodexTranscript,
  findCodexSessionFile,
  indexCodexSessionFiles,
  readCodexTranscript,
  readCodexTranscriptWindow,
  countCodexTranscriptEntries,
  codexProjectionIndexDir,
  type CodexTranscriptWindowOptions,
  type CodexTranscriptWindowResult,
} from "./codex-transcript.js";
import {
  removeAllCodexMcpConfig,
  writeMcpConfig,
  cleanupMcpConfig,
  releaseMcpRelay,
  scrubLegacyBusTokenConfigs,
  type McpConfigInput,
} from "./mcp-config.js";
import { createLazyBusRelay, createRelayLease } from "./bus-relay.js";
import { expandHomeCwd, resolveSafeCwd, type ChildLike, type SpawnFn } from "./session-runner.js";
import {
  type TranscriptMediaUploader,
  hydrateTranscriptMedia,
  mediaSignUrlForBridge,
} from "./media-hydrator.js";
import { cloudHttpBaseFromWsUrl } from "./mcp-config.js";
import { createSubmitSafeWriter } from "./submit-guard.js";
import {
  peerSyncPublicKeyFingerprint,
  SessionKeyStore,
  type IdentityStore,
  type SequencePersistenceCapability,
  type SessionKeyPersistence,
  type PeerSyncWrapEntry,
} from "./e2e/key-store.js";
import {
  E2EReplayRejectedError,
  EnvelopeCodec,
  isRealisticPtyDimensions,
  isProtectedOutboundFrame,
  outboundProtectionSessionIds,
  protectedFrameNames,
} from "./e2e/codec.js";
import {
  keychainIdentityStore,
  keychainSessionKeyPersistence,
  resolveE2EStorage,
} from "./e2e/keychain-identity.js";
import { E2EStorageError } from "./e2e/storage-seal.js";
import { generateCEK, sealEnvelope } from "./e2e/crypto.js";
import {
  fileSessionRevisionFloors,
  floorKey,
  memorySessionRevisionFloors,
  selectDormantSessionKeys,
  untrustedFloorRevision,
} from "./e2e/session-key-pruning.js";

import { materializePhoneMediaReferences } from "./e2e/phone-media.js";
import { hasCodexPhoneFileAttachments, localizeCodexPhoneFiles } from "./codex-file-localize.js";
import {
  E2EPolicyState,
  synchronizeE2EPolicy,
  type E2EPolicyConfig,
} from "./e2e/policy.js";
import { startCursorBridge } from "./cursor/cursor-bridge-runtime.js";
export {
  listActiveCursorSessions,
  probeCursorAcp,
  probeCursorDesktop,
} from "./cursor/cursor-bridge-runtime.js";

type PeerSyncPersistence = SessionKeyPersistence &
  Required<
    Pick<
      SessionKeyPersistence,
      | "listSessionIds"
      | "loadPeerSyncMetadata"
      | "beginPeerSyncGeneration"
      | "ensurePeerSyncRotation"
      | "recordPeerSyncWrap"
      | "completePeerSyncSession"
      | "commitPeerSyncGeneration"
    >
  >;

function supportsPeerSyncPersistence(
  persistence: SessionKeyPersistence,
): persistence is PeerSyncPersistence {
  return (
    typeof persistence.listSessionIds === "function" &&
    typeof persistence.loadPeerSyncMetadata === "function" &&
    typeof persistence.beginPeerSyncGeneration === "function" &&
    typeof persistence.ensurePeerSyncRotation === "function" &&
    typeof persistence.recordPeerSyncWrap === "function" &&
    typeof persistence.completePeerSyncSession === "function" &&
    typeof persistence.commitPeerSyncGeneration === "function"
  );
}
import { createTitleRevisionTracker } from "./session-title.js";
import {
  createClaudeSessionTitleWriter,
  SessionTitleError,
  type SessionTitleErrorCode,
  type SessionTitleMutation,
} from "./session-title.js";
import { createCodexThreadTitleWriter } from "./codex-thread-title.js";
import {
  CodexSidebarActionError,
  createCodexSidebarActionWriter,
} from "./codex-sidebar-actions.js";

type PackageMetadata = { version?: unknown };

const require = createRequire(import.meta.url);
const packageMetadata = require("../package.json") as PackageMetadata;

export const VERSION =
  typeof packageMetadata.version === "string"
    ? packageMetadata.version
    : "0.0.0";

export function bridgeDistribution(
  env: { NEXTING_BRIDGE_DISTRIBUTION?: string } = process.env,
): "nexting-mac-managed" | undefined {
  return env.NEXTING_BRIDGE_DISTRIBUTION === "nexting-mac-managed"
    ? "nexting-mac-managed"
    : undefined;
}

export type BuildBridgeCapabilitiesOptions = {
  isCodex: boolean;
  e2eEnabled: boolean;
  subagentRegistryReady: boolean;
  subagentWatcherReady: boolean;
  distribution?: "nexting-mac-managed";
};

export function buildBridgeCapabilities(
  options: BuildBridgeCapabilitiesOptions,
): BridgeCapabilitiesV2 {
  return {
    protocolVersion: 2,
    atomicCreateTurn: true,
    approvalKinds: [
      "command_execution",
      "file_change",
      "user_input",
      "permissions",
      "mcp_elicitation",
    ],
    desktopFollower: options.isCodex,
    runtimes: options.isCodex ? ["managed", "desktop"] : ["managed"],
    ...(options.distribution ? { distribution: options.distribution } : {}),
    encryptedAtomicCreate: options.isCodex && options.e2eEnabled,
    ...(options.isCodex && supportsCodexHostSelection ? { codexHostSelection: true as const } : {}),
    e2eVersions: options.e2eEnabled ? [1] : [],
    sessionRename: true,
    transcriptAck: true,
    transcriptByteWindows: true,
    transcriptAdaptiveWindows: true,
    ...(options.isCodex ? { transcriptQuestionReplies: true } : {}),
    ...(options.isCodex ? { codexSidebarWindow: 1 as const } : {}),
    correlatedProjection: true,
    ...(!options.isCodex &&
    options.e2eEnabled &&
    options.subagentRegistryReady &&
    options.subagentWatcherReady
      ? { subagentLaneV2: 1 as const }
      : {}),
  };
}

export function shouldUpdateSubagentCapabilities(
  advertisedE2EEnabled: boolean,
  appliedE2EEnabled: boolean,
): boolean {
  return advertisedE2EEnabled !== appliedE2EEnabled;
}

export function stampSubagentLaneAvailability<
  T extends SessionInfo & {
    parentHandle?: string;
    subagentLaneAvailable?: boolean;
  },
>(
  sessions: readonly T[],
  readiness: {
    e2eEnabled: boolean;
    preflightReady: boolean;
    serviceReady: boolean;
  },
): T[] {
  const ready = readiness.e2eEnabled &&
    readiness.preflightReady && readiness.serviceReady;
  return sessions.map((session) => ({
    ...session,
    ...(session.subagentLaneAvailable !== undefined
      ? {
          subagentLaneAvailable: ready &&
            session.subagentLaneAvailable === true &&
            typeof session.parentHandle === "string",
        }
      : {}),
  }));
}

export type CCSubagentLanePreflightOptions = {
  allowedProjectRoot: string;
  registryManifestPath?: string;
  generationManifestDirectory?: string;
  appManifestRoot?: string;
};

function pathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." &&
      !relative.startsWith(`..${path.sep}`));
}

function ensurePrivateManifestDirectory(
  directory: string,
  appRoot: string,
): void {
  const target = path.resolve(directory);
  if (!pathInside(appRoot, target)) {
    throw new Error("subagent manifest directory is outside the app-owned root");
  }
  const parsed = path.parse(target);
  let current = parsed.root;
  for (const component of target.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" ||
        !pathInside(appRoot, current)) throw error;
      fs.mkdirSync(current, { mode: 0o700 });
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("subagent manifest directory is unsafe");
    }
    if (pathInside(appRoot, current) && process.platform !== "win32") {
      fs.chmodSync(current, 0o700);
    }
  }
  const probe = path.join(target, `.nexting-subagent-preflight-${randomUUID()}`);
  const descriptor = fs.openSync(
    probe,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    if (process.platform !== "win32") fs.fchmodSync(descriptor, 0o600);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() ||
      (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600)) {
      throw new Error("subagent manifest probe is unsafe");
    }
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(probe);
  }
}

/** Read-only root validation plus probes confined to app-owned manifest dirs. */
export function preflightCCSubagentLane(
  options: CCSubagentLanePreflightOptions,
): true {
  const configuredRoot = path.resolve(options.allowedProjectRoot);
  const rootStat = fs.lstatSync(configuredRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() ||
    fs.realpathSync(configuredRoot) !== configuredRoot) {
    throw new Error("subagent allowed root is invalid");
  }
  fs.accessSync(configuredRoot, fs.constants.R_OK);
  const watcher = fs.watch(configuredRoot, () => undefined);
  watcher.close();

  const appRoot = path.resolve(
    options.appManifestRoot ?? path.join(bridgeStateDir(os.homedir())),
  );
  const registryPath = path.resolve(
    options.registryManifestPath ?? ccSubagentRegistryManifestPath(),
  );
  const generationDirectory = path.resolve(
    options.generationManifestDirectory ??
      path.join(appRoot, "cc-subagent-manifests"),
  );
  ensurePrivateManifestDirectory(path.dirname(registryPath), appRoot);
  ensurePrivateManifestDirectory(generationDirectory, appRoot);
  return true;
}

export function buildE2ECapabilities(
  sequencePersistence: SequencePersistenceCapability | null,
  features: Pick<
    E2ECapabilities,
    "encryptedMedia" | "encryptedPushPreview"
  > = {
    encryptedMedia: false,
    encryptedPushPreview: false,
  },
): E2ECapabilities {
  return {
    envelopeVersions: ["e2e:v1"],
    policyRevisionAck: true,
    protectedFrames: protectedFrameNames(),
    ...features,
    bridgeEpoch: "per_process_echo_required",
    aadVersions: [2],
    replayProtection: "persistent_sender_sequence",
    sequencePersistence: sequencePersistence ?? {
      restoreProtection: "crash_safe_local_only",
      requiresExplicitRekeyAfterRestore: true,
    },
  };
}

/** Real spawn of an engine child process (bidirectional pipes). spawnEngine:
 * on Windows the npm claude/codex bins are .cmd shims that Node refuses to
 * spawn directly (EINVAL) — the engine spawn goes through the shell there;
 * darwin/Linux is a straight passthrough. */
const realSpawn: SpawnFn = (command, args, opts) =>
  spawnEngine(command, args, {
    cwd: opts.cwd,
    stdio: ["pipe", "pipe", "pipe"],
  }) as unknown as ChildLike;

type SnapshotRouting = {
  peerRevision: number;
  keyRevisionFor: (sessionId: string) => number;
};

export function buildSnapshot(
  sessions: SessionInfo[],
  routing?: SnapshotRouting,
  sessionListHealth?: CodexSessionListHealth,
): CcSnapshot {
  // The native CC scanner includes these optional own-properties with an
  // undefined value for untitled sessions. JSON omits them, whereas the E2E
  // canonical manifest correctly rejects non-JSON values. Materialize only
  // these known omissions before signing; preserve unknown fields for strict
  // classification and leave the discovery rows unchanged.
  const wireSessions = sessions.map((session) => {
    if (session.titleRevision !== undefined && session.titleUpdatedAt !== undefined) return session;
    const row = { ...session };
    if (row.titleRevision === undefined) delete row.titleRevision;
    if (row.titleUpdatedAt === undefined) delete row.titleUpdatedAt;
    return row;
  });
  const health = sessionListHealth ? { sessionListHealth } : {};
  if (!routing) {
    return {
      type: "cc_snapshot",
      sessions: wireSessions,
      ...health,
    };
  }
  const routedSessions = wireSessions.map((session) => ({
    ...session,
    e2eKeyRevision: routing.keyRevisionFor(session.sessionId),
  }));
  const revisions = new Set(
    routedSessions.map((session) => session.e2eKeyRevision),
  );
  return {
    type: "cc_snapshot",
    sessions: routedSessions,
    e2ePeerRevision: routing.peerRevision,
    ...health,
    ...(revisions.size === 1
      ? { e2eKeyRevision: routedSessions[0]?.e2eKeyRevision }
      : {}),
  } as CcSnapshot;
}

/** Plaintext Codex window metadata (ids and counts only). */
export function buildCodexSidebarWindowFrame(
  window: CodexSidebarWindow,
  requestId?: string,
): { type: "codex_sidebar_window"; requestId?: string; window: CodexSidebarWindow } {
  return {
    type: "codex_sidebar_window",
    ...(requestId ? { requestId } : {}),
    window: {
      ...window,
      found: [...window.found],
      missing: [...window.missing],
    },
  };
}

export function advanceCodexSessionListHealth(
  previous: CodexSessionListHealth | undefined,
  official: boolean,
  observedAt: number,
): CodexSessionListHealth {
  return {
    source: official ? "official_sidebar" : "disk_fallback",
    observedAt,
    lastOfficialAt: official ? observedAt : (previous?.lastOfficialAt ?? null),
  };
}

/** Phone picker = Desktop catalog. Never let a disk scan replace a confirmed
 * official snapshot with extra jsonl rows Desktop does not show. */
export function resolveCodexSidebarSessions(input: {
  official: SessionInfo[] | null;
  lastOfficial?: SessionInfo[];
  disk: SessionInfo[];
}): { sessions: SessionInfo[]; official: boolean } {
  if (input.official) return { sessions: input.official, official: true };
  if (input.lastOfficial && input.lastOfficial.length > 0) {
    return { sessions: input.lastOfficial, official: false };
  }
  return { sessions: input.disk, official: false };
}

/** Build the 5s heartbeat frame. Pure for testing. `desktopAlive` is codex-only
 * (CC bridges omit it so the cloud keeps "unknown"); pass undefined to omit. */
export function buildHeartbeatFrame(opts: {
  activeAsyncControls?: Heartbeat["activeAsyncControls"];
  sessionListHealth?: CodexSessionListHealth;
  desktopAlive?: boolean;
}): Heartbeat {
  // Plain literal: JSON.stringify drops undefined keys, so a CC bridge (or
  // an unknown desktop state) simply omits the field while an explicit
  // desktopAlive:false survives — exactly the wire contract.
  return {
    type: "heartbeat",
    sessionListHealth: opts.sessionListHealth,
    desktopAlive: opts.desktopAlive,
    ...(opts.desktopAlive === true && opts.activeAsyncControls?.length
      ? { activeAsyncControls: opts.activeAsyncControls.slice(0, 100) } : {}),
  };
}

export function snapshotComparisonKey(frame: CcSnapshot): string {
  const health = frame.sessionListHealth;
  return JSON.stringify({
    ...frame,
    ...(health ? { sessionListHealth: { source: health.source } } : {}),
  });
}

/** Row fields that move on every write of a running conversation. A change
 * confined to these is list "churn", not a new or finished session. */
const SNAPSHOT_CHURN_FIELDS = [
  "lastActiveAt", "lastAgentMessageAt", "recentMessages", "totalMessages", "summary", "titleUpdatedAt",
] as const;

/** Comparison key without churn fields and without activity ordering: it
 * changes when a session appears, disappears, starts or stops running, is
 * renamed, rekeyed or changes control — never just because it is writing. */
export function snapshotStructureKey(frame: CcSnapshot): string {
  const sessions = frame.sessions
    .map((row) => {
      const copy: Record<string, unknown> = { ...row };
      for (const field of SNAPSHOT_CHURN_FIELDS) delete copy[field];
      return copy as unknown as SessionInfo;
    })
    .sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
  return snapshotComparisonKey({ ...frame, sessions });
}

export type SnapshotChurnDecision = { send: true } | { send: false; retryInMs: number };

/** The phone parses only whole snapshots, so a busy computer cannot send a
 * delta. Instead, a snapshot whose only change is churn on the same socket
 * goes out at most once per `minGapMs`; the skipped change is coalesced into
 * one trailing send. Structural changes, forced/requested refreshes and
 * activity changes are never delayed. */
export function createSnapshotChurnLimiter(minGapMs: number, now: () => number = Date.now) {
  let socket: unknown = null;
  let structure: string | null = null;
  let sentAt = Number.NEGATIVE_INFINITY;
  return {
    decide(sock: unknown, structureKey: string, urgent: boolean): SnapshotChurnDecision {
      if (urgent || minGapMs <= 0 || sock !== socket || structureKey !== structure) return { send: true };
      const wait = sentAt + minGapMs - now();
      return wait <= 0 ? { send: true } : { send: false, retryInMs: wait };
    },
    sent(sock: unknown, structureKey: string): void {
      socket = sock; structure = structureKey; sentAt = now();
    },
  };
}

/** One pending trailing publication. A failed run is logged and retried
 * after `retryMs` while `isActive()`; it is never silently dropped. */
export function createTrailingFlush(options: {
  run: () => Promise<void>;
  log: (line: string) => void;
  isActive: () => boolean;
  retryMs: number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}) {
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms); timer.unref?.(); return timer;
  });
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout));
  let handle: unknown = null;
  const schedule = (delayMs: number): void => {
    if (handle !== null || !options.isActive()) return;
    handle = setTimer(() => {
      handle = null;
      if (!options.isActive()) return;
      options.run().catch((error: unknown) => {
        options.log(`coalesced snapshot failed: ${error instanceof Error ? error.message : String(error)}; retrying in ${options.retryMs}ms`);
        schedule(options.retryMs);
      });
    }, Math.max(0, delayMs));
  };
  return {
    schedule,
    pending: () => handle !== null,
    cancel(): void { if (handle !== null) clearTimer(handle); handle = null; },
  };
}

/** Stamp `controllable:true` on sessions the local shell owns. Pure for testing. */
export function overlayCodexSidebarActivity(
  sessions: SessionInfo[],
  activityFor: (sessionId: string) => "running" | "idle" | undefined,
): SessionInfo[] {
  return sessions.map((session) => {
    const activity = activityFor(session.sessionId);
    return activity ? { ...session, status: activity } : session;
  });
}

// Equal timestamps cannot establish ordering. Prefer the state that blocks dispatch.
function runtimePriority(row: SessionInfo) {
  if (row.activeFlags?.some(flag => flag === "waitingOnApproval" || flag === "waitingOnUserInput")) return 2;
  return row.status === "running" ? 1 : 0;
}

/** Overlay the live Desktop state that `thread/list` cannot provide from a
 * separate read-only app-server process. */
export function overlayCodexSidebarState(
  sessions: SessionInfo[],
  stateFor: (sessionId: string) => DesktopSidebarState | undefined,
): SessionInfo[] {
  return sessions.map((session) => {
    const state = stateFor(session.sessionId);
    return state
      ? {
          ...session,
          status: state.status,
          activeFlags: state.activeFlags,
          hasUnreadTurn: state.hasUnreadTurn,
        }
      : session;
  });
}

export function stampControllable(
  sessions: SessionInfo[],
  controllable: Set<string>,
): SessionInfo[] {
  return sessions.map((s) => ({
    ...s,
    controllable: controllable.has(s.sessionId),
  }));
}

/** Match the self-hosted execution fence without treating history or openIn
 * metadata as evidence of a hosted Desktop control route. */
export function stampCodexControlAvailability(
  sessions: SessionInfo[],
  selfHosted: boolean,
  isDesktopControlled: (sessionId: string) => boolean,
): SessionInfo[] {
  if (!selfHosted) return sessions;
  return sessions.map((session) => {
    if (isDesktopControlled(session.sessionId)) return { ...session, controlDisabledReason: CODEX_DESKTOP_CONTROL_DISABLED };
    if (session.controlDisabledReason !== CODEX_DESKTOP_CONTROL_DISABLED) return session;
    const row = { ...session };
    delete row.controlDisabledReason;
    return row;
  });
}

/** Self-hosted only: a session another (non-owned) native process is running
 * is read-only here until that process ends. Everything else is controllable. */
export function stampClaudeControlAvailability(
  sessions: SessionInfo[],
  activeElsewhere: ((sessionId: string) => boolean) | null,
): SessionInfo[] {
  if (!activeElsewhere) return sessions;
  return sessions.map((session) => {
    if (activeElsewhere(session.sessionId)) return { ...session, controlDisabledReason: CLAUDE_SESSION_ACTIVE_ELSEWHERE };
    if (session.controlDisabledReason !== CLAUDE_SESSION_ACTIVE_ELSEWHERE) return session;
    const row = { ...session };
    delete row.controlDisabledReason;
    return row;
  });
}

/** Snapshot slimming: idle sessions used to ship up to 20×2KB
 * recentMessages each, so a few hundred discovered sessions made every
 * snapshot push several MB. Running sessions and the SNAPSHOT_FULL_KEEP
 * most-recently-active ones keep the full recent-message window (the phone
 * shows those first); everything older is trimmed to a short list preview.
 * Pure for testing. */
export const SNAPSHOT_FULL_KEEP = 30;
export const SLIM_RECENT_LIMIT = 2;
export const SLIM_TEXT_CAP = 300;

export const SNAPSHOT_SESSION_LIMIT = 500;
/** Codex rows per snapshot: the deepest phone-requested window
 * (CODEX_SIDEBAR_MAX_PAGES active + CODEX_SIDEBAR_ARCHIVED_MAX_PAGES archived
 * pages of 100 = 2500), up to 64 ids resolved by id, 50 phone-activity lifts
 * and 200 managed-ledger rows (2814), rounded up. Cloud serves 3000 Codex rows
 * plus pins, so every row the bridge selected reaches the phone. */
export const CODEX_SNAPSHOT_SESSION_LIMIT = 2900;

/** Keep the bounded phone window plus every Desktop-pinned thread/project row
 * and every row the caller must deliver (`keep`, e.g. ids resolved by id).
 * The same selected set is encrypted and indexed, so Advanced Privacy never
 * bypasses the API's memory bound or creates an unauthenticated ordering split. */
export function selectSnapshotSessions(
  sessions: SessionInfo[],
  limit = SNAPSHOT_SESSION_LIMIT,
  keep: (session: SessionInfo) => boolean = () => false,
): SessionInfo[] {
  const byId = new Map<string, SessionInfo>();
  for (const session of sessions) {
    const existing = byId.get(session.sessionId);
    if (!existing) {
      byId.set(session.sessionId, session);
      continue;
    }

    byId.set(session.sessionId, {
      ...existing,
      pinned:
        existing.pinned === true || session.pinned === true
          ? true
          : existing.pinned,
      pinnedPosition:
        session.pinned === true
          ? (session.pinnedPosition ?? existing.pinnedPosition)
          : existing.pinnedPosition,
      projectId: existing.projectId ?? session.projectId,
      projectRoot: existing.projectRoot ?? session.projectRoot,
      projectPinned:
        existing.projectPinned === true || session.projectPinned === true
          ? true
          : existing.projectPinned,
      projectPosition:
        session.projectPinned === true
          ? (session.projectPosition ?? existing.projectPosition)
          : existing.projectPosition,
    });
  }

  return [...byId.values()].filter(
    (session, index) =>
      index < limit ||
      session.pinned === true ||
      session.projectPinned === true ||
      keep(session),
  );
}

export function slimSessions(sessions: SessionInfo[]): SessionInfo[] {
  const byActivity = [...sessions].sort((a, b) =>
    (b.lastActiveAt ?? "").localeCompare(a.lastActiveAt ?? ""),
  );
  const keepFull = new Set(
    byActivity.slice(0, SNAPSHOT_FULL_KEEP).map((s) => s.sessionId),
  );
  return sessions.map((s) => {
    if (s.status === "running" || keepFull.has(s.sessionId)) return s;
    if (s.recentMessages.length === 0) return s;
    return {
      ...s,
      recentMessages: s.recentMessages
        .slice(-SLIM_RECENT_LIMIT)
        .map((m) =>
          m.text.length > SLIM_TEXT_CAP
            ? { ...m, text: m.text.slice(0, SLIM_TEXT_CAP) }
            : m,
        ),
    };
  });
}

const CODEX_STATE_FILES = new Set([
  "state_5.sqlite",
  "state_5.sqlite-wal",
  "state_5.sqlite-shm",
  "session_index.jsonl",
  ".codex-global-state.json",
]);

/** Top-level Codex App files that can change the visible sidebar title/list
 * without a session JSONL write. `fs.watch` can omit filename on macOS, so
 * null is treated as relevant and let the snapshot diff decide. */
export function isCodexStateFileChange(
  filename: string | Buffer | null,
): boolean {
  if (filename == null) return true;
  const raw = String(filename);
  if (raw.includes("/") || raw.includes("\\")) return false;
  return CODEX_STATE_FILES.has(path.basename(raw));
}

type ParentTranscriptWindowRequest = CodexTranscriptWindowOptions & {
  sessionId: string;
  parentHandle: string;
  ownership: OwnershipFence;
};

type ParentTranscriptWindowResult = CodexTranscriptWindowResult & {
  subagents: CCSubagentSummary[];
  error?: "unknown_parent_handle" | "parent_identity_conflict";
};

type CCSubagentLaneService = {
  readParentTranscriptWindow(
    request: ParentTranscriptWindowRequest,
  ): Promise<ParentTranscriptWindowResult>;
  readSubagentTranscript(
    request: CCGetSubagentTranscript,
  ): Promise<CCSubagentWatcherEvent>;
  readSubagentFilePreview(
    request: CCGetSubagentFilePreview,
  ): Promise<CCSubagentFilePreviewPayload>;
  reconcileParentLifecycle(parentHandle: string): Promise<void>;
  resourceCounts(): {
    parentWatchers: number;
    childWatchers: number;
    watcherStarts: number;
    contexts: number;
    parentContexts: number;
    lifecycleLedger: number;
  };
  stop(): Promise<void>;
};

const CC_SUBAGENT_PARENT_RESOURCE_MAX = 32;
const CC_SUBAGENT_CHILD_RESOURCE_MAX = 240;
const CC_PARENT_PROJECTION_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const CC_PARENT_PARSE_YIELD_BYTES = 256 * 1024;
const CC_SUBAGENT_LOCATE_CONCURRENCY = 16;

async function forEachWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next]!;
      next += 1;
      await run(item);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  );
}

type ParentFileWatcher = Pick<fs.FSWatcher, "close">;

type CCSubagentLaneServiceOptions = {
  registry: CCSubagentRegistry;
  allowedProjectRoot: string;
  send: (frame: unknown) => void;
  isEnabled?: () => boolean;
  manifestDirectory?: string;
  createWatcher?: (options: CreateCCSubagentWatcherOptions) => CCSubagentWatcher;
  watchParent?: (file: string, listener: () => void) => ParentFileWatcher;
};

type ActiveParentContext = {
  sessionId: string;
  ownership: OwnershipFence;
};

type ActiveSubagentContext = {
  sessionId: string;
  ownership: OwnershipFence;
  parentHandle: string;
  childHandle: string;
  cardAnchor: string;
  toolUseId: string;
  status: CCSubagentStatus;
};

export function mergeCCSubagentStatus(
  previous: CCSubagentStatus | undefined,
  observed: CCSubagentStatus,
): CCSubagentStatus {
  return previous && previous !== "running" ? previous : observed;
}

export function projectCCSubagentLocatorFailure(
  summary: CCSubagentSummary,
  error: CCSubagentLocatorError,
): void {
  let mapped: Pick<CCSubagentSummary, "failureCode" | "nextAction">;
  switch (error) {
    case "subagent_clone_ambiguous":
      mapped = { failureCode: error, nextAction: "retry" };
      break;
    case "workspace_removed":
      mapped = { failureCode: error, nextAction: "reopen_workspace" };
      break;
    case "subagent_identity_conflict":
      mapped = { failureCode: error, nextAction: "return_to_parent" };
      break;
    case "invalid_subagent_identity":
    case "unknown_parent_handle":
    case "subagent_path_unsafe":
    case "subagent_non_regular_file":
    case "subagent_source_changed":
    case "detail_unavailable":
      mapped = { failureCode: "detail_unavailable", nextAction: "wait_for_mac" };
      break;
    default: {
      const exhaustive: never = error;
      throw new Error(`unsupported locator error: ${exhaustive}`);
    }
  }
  summary.detailAvailable = false;
  summary.failureCode = mapped.failureCode;
  summary.nextAction = mapped.nextAction;
}

function* verifiedSnapshotLines(snapshot: Buffer): Generator<string> {
  let start = 0;
  for (let index = 0; index < snapshot.byteLength; index += 1) {
    if (snapshot[index] !== 0x0a) continue;
    yield snapshot.subarray(start, index).toString("utf8");
    start = index + 1;
  }
  if (start < snapshot.byteLength) {
    yield snapshot.subarray(start).toString("utf8");
  }
}

type ParsedParentSnapshot = {
  lines: CCParsedParentLine[];
  entries: TranscriptEntry[];
  userIndexes: number[];
};

async function parseVerifiedParentSnapshot(
  snapshot: Buffer,
): Promise<ParsedParentSnapshot> {
  const projector = createTranscriptProjector();
  const lines: CCParsedParentLine[] = [];
  const entries: TranscriptEntry[] = [];
  const userIndexes: number[] = [];
  let bytesSinceYield = 0;
  for (const raw of verifiedSnapshotLines(snapshot)) {
    const lineBytes = Buffer.byteLength(raw, "utf8") + 1;
    if (bytesSinceYield + lineBytes >= CC_PARENT_PARSE_YIELD_BYTES) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      bytesSinceYield = 0;
    }
    const parsed = projector.projectLine(raw);
    for (const entry of parsed) {
      if (entry.kind === "user_text") userIndexes.push(entries.length);
      entries.push(entry);
    }
    lines.push({ raw, entries: parsed });
    bytesSinceYield += lineBytes;
  }
  return { lines, entries, userIndexes };
}

function parentWindowBoundsFromSnapshot(
  parsed: ParsedParentSnapshot,
  request: ParentTranscriptWindowRequest,
): { start: number; end: number } {
  return transcriptWindowBounds(
    parsed.entries.length,
    request,
    () => parsed.userIndexes,
  );
}

function parentPresentationToolUseIds(
  entries: readonly TranscriptEntry[],
  requiredToolUseIds: ReadonlySet<string> = new Set(),
): ReadonlySet<string> {
  const toolUseIds = new Set(requiredToolUseIds);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.kind !== "tool_result" || !entry.toolUseId) continue;
    toolUseIds.add(entry.toolUseId);
  }
  return toolUseIds;
}

function subagentError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

function isWorkspaceRemovedSourceError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function mapBoundChildSourceError(error: unknown): never {
  if (isWorkspaceRemovedSourceError(error)) {
    throw subagentError("workspace_removed");
  }
  throw error;
}

/** Production registry + locator + generation-watcher integration for CC only. */
export function createCCSubagentLaneService(
  options: CCSubagentLaneServiceOptions,
): CCSubagentLaneService {
  const manifestDirectory =
    options.manifestDirectory ??
    path.join(bridgeStateDir(os.homedir()), "cc-subagent-manifests");
  const createWatcher = options.createWatcher ?? createCCSubagentWatcher;
  const watchParent = options.watchParent ?? ((file, listener) => fs.watch(file, listener));
  const watchers = new Map<string, CCSubagentWatcher>();
  const watcherStarts = new Map<string, Promise<CCSubagentWatcher>>();
  const contexts = new Map<string, ActiveSubagentContext>();
  const parentContexts = new Map<string, ActiveParentContext>();
  const parentWatchers = new Map<string, {
    watcher: ParentFileWatcher;
    pathFingerprint: string;
  }>();
  const parentReconciliations = new Map<string, Promise<void>>();
  const lifecycleLedger = new Map<string, CCSubagentStatus>();
  const parentProjectionCache = new Map<string, {
    cacheKey: string;
    sourceBytes: number;
    requestKey: string;
    projected: ReturnType<typeof projectParentSubagentSummaries>;
    bounds: { start: number; end: number };
    entries: TranscriptEntry[];
  }>();
  let parentProjectionCacheBytes = 0;
  let stopped = false;
  const locator = new CCSubagentLocator({
    allowedProjectRoots: [options.allowedProjectRoot],
    registry: options.registry,
  });

  const lifecycleKey = (parentHandle: string, toolUseId: string): string =>
    JSON.stringify([parentHandle, toolUseId]);
  const activeParents = new Map<string, number>();
  const activeChildren = new Map<string, number>();
  const closedWatchers = new WeakSet<CCSubagentWatcher>();

  const touch = <K, V>(map: Map<K, V>, key: K, value: V): void => {
    map.delete(key);
    map.set(key, value);
  };
  const enter = (map: Map<string, number>, key: string): void => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };
  const leave = (map: Map<string, number>, key: string): void => {
    const remaining = (map.get(key) ?? 1) - 1;
    if (remaining > 0) map.set(key, remaining);
    else map.delete(key);
  };
  const closeChildWatcher = (watcher: CCSubagentWatcher): void => {
    if (closedWatchers.has(watcher)) return;
    closedWatchers.add(watcher);
    watcher.stop();
  };
  const deleteLifecycle = (parentHandle: string, toolUseId?: string): void => {
    if (toolUseId !== undefined) {
      lifecycleLedger.delete(lifecycleKey(parentHandle, toolUseId));
      return;
    }
    for (const key of lifecycleLedger.keys()) {
      const [candidateParent] = JSON.parse(key) as [string, string];
      if (candidateParent === parentHandle) lifecycleLedger.delete(key);
    }
  };
  const evictChild = async (childHandle: string): Promise<void> => {
    const context = contexts.get(childHandle);
    contexts.delete(childHandle);
    if (context) deleteLifecycle(context.parentHandle, context.toolUseId);
    const active = watchers.get(childHandle);
    watchers.delete(childHandle);
    if (active) closeChildWatcher(active);
    const starting = watcherStarts.get(childHandle);
    watcherStarts.delete(childHandle);
    if (starting) {
      const watcher = await starting.catch(() => undefined);
      if (watcher) closeChildWatcher(watcher);
    }
  };
  const trimChildren = async (): Promise<void> => {
    const ordered = new Set([
      ...contexts.keys(),
      ...watchers.keys(),
      ...watcherStarts.keys(),
    ]);
    while (ordered.size > CC_SUBAGENT_CHILD_RESOURCE_MAX) {
      const candidate = Array.from(ordered).find((childHandle) => {
        const context = contexts.get(childHandle);
        return !activeChildren.has(childHandle) &&
          !(context && activeParents.has(context.parentHandle));
      });
      if (!candidate) return;
      ordered.delete(candidate);
      await evictChild(candidate);
    }
    while (lifecycleLedger.size > CC_SUBAGENT_CHILD_RESOURCE_MAX) {
      const candidate = lifecycleLedger.keys().next().value as string | undefined;
      if (!candidate) break;
      const [parentHandle, toolUseId] = JSON.parse(candidate) as [string, string];
      const active = Array.from(contexts.values()).some(
        (context) => context.parentHandle === parentHandle && context.toolUseId === toolUseId,
      );
      if (active) {
        const value = lifecycleLedger.get(candidate)!;
        touch(lifecycleLedger, candidate, value);
        continue;
      }
      lifecycleLedger.delete(candidate);
    }
  };
  const evictParent = async (parentHandle: string): Promise<void> => {
    const parentWatcher = parentWatchers.get(parentHandle);
    parentWatchers.delete(parentHandle);
    parentWatcher?.watcher.close();
    parentContexts.delete(parentHandle);
    parentReconciliations.delete(parentHandle);
    const cached = parentProjectionCache.get(parentHandle);
    if (cached) parentProjectionCacheBytes -= cached.sourceBytes;
    parentProjectionCache.delete(parentHandle);
    deleteLifecycle(parentHandle);
    const children = Array.from(contexts.entries())
      .filter(([, context]) => context.parentHandle === parentHandle)
      .map(([childHandle]) => childHandle);
    await Promise.all(children.map((childHandle) => evictChild(childHandle)));
  };
  const trimParents = async (): Promise<void> => {
    const ordered = new Set([...parentContexts.keys(), ...parentWatchers.keys()]);
    while (ordered.size > CC_SUBAGENT_PARENT_RESOURCE_MAX) {
      const candidate = Array.from(ordered).find(
        (parentHandle) => !activeParents.has(parentHandle),
      );
      if (!candidate) return;
      ordered.delete(candidate);
      await evictParent(candidate);
    }
  };

  const activeContextFor = (
    parentHandle: string,
    toolUseId: string,
  ): ActiveSubagentContext | undefined =>
    Array.from(contexts.values()).find(
      (context) =>
        context.parentHandle === parentHandle && context.toolUseId === toolUseId,
    );

  const emitLifecycleChange = (context: ActiveSubagentContext): void => {
    if (options.isEnabled?.() === false) return;
    const watcher = watchers.get(context.childHandle);
    if (!watcher) return;
    touch(watchers, context.childHandle, watcher);
    touch(contexts, context.childHandle, context);
    const manifest = watcher.currentManifest();
    options.send({
      type: "cc_subagent_changed",
      sessionId: context.sessionId,
      ownership: context.ownership,
      parentHandle: context.parentHandle,
      childHandle: context.childHandle,
      cardAnchor: context.cardAnchor,
      toolUseId: context.toolUseId,
      resetEpoch: manifest.resetEpoch,
      generation: manifest.generation,
      revision: manifest.revision,
      status: context.status,
      authoritativeReset: false,
    });
  };

  const reconcileParentLifecycleNow = async (
    parentHandle: string,
  ): Promise<void> => {
    const parentContext = parentContexts.get(parentHandle);
    if (!parentContext) throw subagentError("unknown_parent_handle");
    touch(parentContexts, parentHandle, parentContext);
    const parentWatcher = parentWatchers.get(parentHandle);
    if (parentWatcher) touch(parentWatchers, parentHandle, parentWatcher);
    const parent = options.registry.lookupParent(parentHandle);
    if (!parent.ok) throw subagentError(parent.error);
    if (parent.binding.parentSessionId !== parentContext.sessionId) {
      throw subagentError("parent_identity_conflict");
    }
    const activeToolUseIds = new Set<string>();
    for (const context of contexts.values()) {
      if (context.parentHandle === parentHandle) {
        activeToolUseIds.add(context.toolUseId);
      }
    }
    const snapshot = await readVerifiedParentSnapshot({
      sessionId: parentContext.sessionId,
      ownership: parentContext.ownership,
      parentHandle,
      tail: 0,
    }, activeToolUseIds);
    if (stopped) throw subagentError("subagent_lane_stopped");
    const projected = snapshot.projected;
    for (const summary of projected.subagents) {
      const key = lifecycleKey(parentHandle, summary.toolUseId);
      const previous = lifecycleLedger.get(key);
      const current = mergeCCSubagentStatus(previous, summary.status);
      touch(lifecycleLedger, key, current);
      const context = activeContextFor(parentHandle, summary.toolUseId);
      if (context) context.status = mergeCCSubagentStatus(context.status, current);
      if (context && previous !== undefined && current !== previous) {
        emitLifecycleChange(context);
      }
    }
  };

  const reconcileParentLifecycle = (parentHandle: string): Promise<void> => {
    const previous = parentReconciliations.get(parentHandle) ?? Promise.resolve();
    const current = previous
      .catch(() => undefined)
      .then(async () => {
        enter(activeParents, parentHandle);
        try {
          await reconcileParentLifecycleNow(parentHandle);
        } finally {
          leave(activeParents, parentHandle);
          await trimParents();
          await trimChildren();
        }
      });
    touch(parentReconciliations, parentHandle, current);
    void current.finally(() => {
      if (parentReconciliations.get(parentHandle) === current) {
        parentReconciliations.delete(parentHandle);
      }
    }).catch(() => undefined);
    return current;
  };

  const ensureParentWatcher = async (parentHandle: string): Promise<void> => {
    if (stopped) throw subagentError("subagent_lane_stopped");
    const parent = options.registry.lookupParent(parentHandle);
    if (!parent.ok) throw subagentError(parent.error);
    const current = parentWatchers.get(parentHandle);
    if (current?.pathFingerprint === parent.binding.pathFingerprint) {
      touch(parentWatchers, parentHandle, current);
      return;
    }
    current?.watcher.close();
    const watcher = watchParent(parent.binding.canonicalParentPath, () => {
      void reconcileParentLifecycle(parentHandle).catch(() => undefined);
    });
    touch(parentWatchers, parentHandle, {
      watcher,
      pathFingerprint: parent.binding.pathFingerprint,
    });
    await trimParents();
  };

  const ensureWatcher = async (
    childHandle: string,
    context: ActiveSubagentContext,
  ): Promise<CCSubagentWatcher> => {
    const child = options.registry.lookupChild(childHandle);
    if (!child.ok) throw subagentError(child.error);
    try {
      fs.lstatSync(child.binding.canonicalChildPath);
    } catch (error) {
      if (isWorkspaceRemovedSourceError(error)) {
        throw subagentError("workspace_removed");
      }
      throw error;
    }
    if (
      child.binding.parentHandle !== context.parentHandle ||
      child.binding.parentToolUseId !== context.toolUseId ||
      options.registry.cardAnchor(context.parentHandle, context.toolUseId) !==
        context.cardAnchor
    ) {
      throw subagentError("subagent_identity_conflict");
    }
    if (stopped) throw subagentError("subagent_lane_stopped");
    const previousContext = contexts.get(childHandle);
    const key = lifecycleKey(context.parentHandle, context.toolUseId);
    const ledgerStatus = mergeCCSubagentStatus(
      lifecycleLedger.get(key),
      context.status,
    );
    touch(lifecycleLedger, key, ledgerStatus);
    touch(contexts, childHandle, {
      ...context,
      status: mergeCCSubagentStatus(previousContext?.status, ledgerStatus),
    });
    const existing = watchers.get(childHandle);
    if (existing) {
      touch(watchers, childHandle, existing);
      return existing;
    }
    const starting = watcherStarts.get(childHandle);
    if (starting) {
      touch(watcherStarts, childHandle, starting);
      return starting;
    }
    let watcher: CCSubagentWatcher;
    try {
      watcher = createWatcher({
        childHandle,
        file: child.binding.canonicalChildPath,
        manifestPath: path.join(manifestDirectory, `${childHandle}.json`),
        // 2: tool-result and inline assistant images became image rows.
        parserRevision: 2,
        ...(child.binding.workspaceAuthority
          ? { workspaceAuthority: child.binding.workspaceAuthority }
          : {}),
        ...(child.binding.workspaceRootIdentity
          ? { workspaceRootIdentity: child.binding.workspaceRootIdentity }
          : {}),
        ...(child.binding.workspaceAuthorityState
          ? { workspaceAuthorityState: child.binding.workspaceAuthorityState }
          : {}),
        emit: (event) => {
          const current = contexts.get(event.childHandle);
          if (!current || options.isEnabled?.() === false || stopped) return false;
          touch(contexts, event.childHandle, current);
          options.send({
            type: "cc_subagent_changed",
            sessionId: current.sessionId,
            ownership: current.ownership,
            parentHandle: current.parentHandle,
            childHandle: current.childHandle,
            cardAnchor: current.cardAnchor,
            toolUseId: current.toolUseId,
            resetEpoch: event.resetEpoch,
            generation: event.generation,
            revision: event.revision,
            status: current.status,
            authoritativeReset: event.authoritativeReset,
          });
          return true;
        },
      });
    } catch (error) {
      contexts.delete(childHandle);
      deleteLifecycle(context.parentHandle, context.toolUseId);
      throw error;
    }
    let startPromise!: Promise<CCSubagentWatcher>;
    startPromise = (async () => {
      try {
        await watcher.start();
        if (stopped) throw subagentError("subagent_lane_stopped");
        touch(watchers, childHandle, watcher);
        return watcher;
      } catch (error) {
        closeChildWatcher(watcher);
        contexts.delete(childHandle);
        deleteLifecycle(context.parentHandle, context.toolUseId);
        throw error;
      } finally {
        if (watcherStarts.get(childHandle) === startPromise) {
          watcherStarts.delete(childHandle);
        }
      }
    })();
    touch(watcherStarts, childHandle, startPromise);
    await trimChildren();
    return startPromise;
  };

  const validateChildRequest = (
    request: Pick<
      CCGetSubagentTranscript,
      "sessionId" | "parentHandle" | "childHandle" | "cardAnchor" | "toolUseId"
    >,
  ) => {
    const parent = options.registry.lookupParent(request.parentHandle);
    if (!parent.ok) throw subagentError(parent.error);
    if (parent.binding.parentSessionId !== request.sessionId) {
      throw subagentError("parent_identity_conflict");
    }
    const child = options.registry.lookupChild(request.childHandle);
    if (!child.ok) throw subagentError(child.error);
    if (
      child.binding.parentHandle !== request.parentHandle ||
      child.binding.parentToolUseId !== request.toolUseId ||
      options.registry.cardAnchor(request.parentHandle, request.toolUseId) !==
        request.cardAnchor
    ) {
      throw subagentError("subagent_identity_conflict");
    }
    return child.binding;
  };

  const cloneParentProjection = (value: {
    projected: ReturnType<typeof projectParentSubagentSummaries>;
    bounds: { start: number; end: number };
    entries: TranscriptEntry[];
  }) => ({
    projected: {
      total: value.projected.total,
      coordinates: value.projected.coordinates.map((coordinate) => ({ ...coordinate })),
      subagents: value.projected.subagents.map((summary) => ({ ...summary })),
    },
    bounds: { ...value.bounds },
    entries: value.entries.map((entry) => ({ ...entry })),
  });

  const readVerifiedParentSnapshot = async (
    request: ParentTranscriptWindowRequest,
    requiredToolUseIds?: ReadonlySet<string>,
  ) => {
    if (stopped) throw subagentError("subagent_lane_stopped");
    const parent = options.registry.lookupParent(request.parentHandle);
    if (!parent.ok) throw subagentError(parent.error);
    if (parent.binding.parentSessionId !== request.sessionId) {
      throw subagentError("parent_identity_conflict");
    }
    const snapshot = options.registry.readVerifiedParentSource(
      request.parentHandle,
      options.allowedProjectRoot,
    );
    const digest = createHash("sha256").update(snapshot).digest("base64url");
    const cacheKey = `${parent.binding.pathFingerprint}:${snapshot.byteLength}:${digest}`;
    const requestKey = JSON.stringify([
      request.fromIndex ?? null,
      request.limit ?? null,
      request.tail ?? null,
      request.tailTurns ?? null,
      [...(requiredToolUseIds ?? [])].sort(),
    ]);
    const cached = parentProjectionCache.get(request.parentHandle);
    if (cached?.cacheKey === cacheKey && cached.requestKey === requestKey) {
      touch(parentProjectionCache, request.parentHandle, cached);
      return cloneParentProjection(cached);
    }
    if (cached) {
      parentProjectionCacheBytes -= cached.sourceBytes;
      parentProjectionCache.delete(request.parentHandle);
    }

    const parsed = await parseVerifiedParentSnapshot(snapshot);
    if (stopped) throw subagentError("subagent_lane_stopped");
    const bounds = parentWindowBoundsFromSnapshot(parsed, request);
    const entries = parsed.entries.slice(bounds.start, bounds.end);
    const projected = projectParentSubagentSummaries(parsed.lines, {
      parentHandle: request.parentHandle,
      parentSessionId: request.sessionId,
      cardAnchorFor: (toolUseId) =>
        options.registry.cardAnchor(request.parentHandle, toolUseId),
      presentationWindow: {
        startIndex: bounds.start,
        endIndex: bounds.end,
      },
      presentationToolUseIds: parentPresentationToolUseIds(
        entries,
        requiredToolUseIds,
      ),
    });
    const result = { projected, bounds, entries };
    if (snapshot.byteLength <= CC_PARENT_PROJECTION_CACHE_MAX_BYTES) {
      const cacheEntry = {
        cacheKey,
        sourceBytes: snapshot.byteLength,
        requestKey,
        ...cloneParentProjection(result),
      };
      touch(parentProjectionCache, request.parentHandle, cacheEntry);
      parentProjectionCacheBytes += snapshot.byteLength;
      while (parentProjectionCacheBytes > CC_PARENT_PROJECTION_CACHE_MAX_BYTES) {
        const oldest = parentProjectionCache.keys().next().value as string | undefined;
        if (!oldest) break;
        const evicted = parentProjectionCache.get(oldest)!;
        parentProjectionCache.delete(oldest);
        parentProjectionCacheBytes -= evicted.sourceBytes;
      }
    }
    return cloneParentProjection(result);
  };

  const restoreContext = async (
    request: CCGetSubagentTranscript | CCGetSubagentFilePreview,
    agentId: string,
  ): Promise<ActiveSubagentContext> => {
    const snapshot = await readVerifiedParentSnapshot({
      sessionId: request.sessionId,
      parentHandle: request.parentHandle,
      ownership: request.ownership,
      tail: 0,
    }, new Set([request.toolUseId]));
    const summary = snapshot.projected.subagents.find(
      (candidate) =>
        candidate.toolUseId === request.toolUseId &&
        candidate.agentId === agentId,
    );
    if (!summary) throw subagentError("subagent_identity_pending");
    return {
      sessionId: request.sessionId,
      ownership: request.ownership,
      parentHandle: request.parentHandle,
      childHandle: request.childHandle,
      cardAnchor: request.cardAnchor,
      toolUseId: request.toolUseId,
      status: summary.status,
    };
  };

  const contextForRequest = async (
    request: CCGetSubagentTranscript | CCGetSubagentFilePreview,
  ): Promise<ActiveSubagentContext> => {
    const child = validateChildRequest(request);
    const previous = contexts.get(request.childHandle);
    if (previous) {
      const updated = { ...previous, sessionId: request.sessionId, ownership: request.ownership };
      touch(contexts, request.childHandle, updated);
      return updated;
    }
    return restoreContext(request, child.agentId);
  };

  return {
    async readParentTranscriptWindow(request) {
      if (stopped) throw subagentError("subagent_lane_stopped");
      enter(activeParents, request.parentHandle);
      try {
        const snapshot = await readVerifiedParentSnapshot(request);
        if (stopped) throw subagentError("subagent_lane_stopped");
        touch(parentContexts, request.parentHandle, {
          sessionId: request.sessionId,
          ownership: request.ownership,
        });
        for (const summary of snapshot.projected.subagents) {
          const key = lifecycleKey(request.parentHandle, summary.toolUseId);
          const status = mergeCCSubagentStatus(
            lifecycleLedger.get(key),
            summary.status,
          );
          touch(lifecycleLedger, key, status);
          const context = activeContextFor(
            request.parentHandle,
            summary.toolUseId,
          );
          if (context) context.status = mergeCCSubagentStatus(context.status, status);
          summary.status = status;
        }
        const summaryOrder = new Map(
          snapshot.projected.subagents.map((summary, index) => [summary.toolUseId, index]),
        );
        const retainedContexts = Array.from(contexts.entries())
          .filter(([, context]) => context.parentHandle === request.parentHandle)
          .sort(([, left], [, right]) => {
            const leftOrder = summaryOrder.get(left.toolUseId) ?? Number.MAX_SAFE_INTEGER;
            const rightOrder = summaryOrder.get(right.toolUseId) ?? Number.MAX_SAFE_INTEGER;
            return leftOrder - rightOrder || left.cardAnchor.localeCompare(right.cardAnchor);
          });
        for (const [childHandle, context] of retainedContexts) {
          const refreshed = {
            ...context,
            sessionId: request.sessionId,
            ownership: request.ownership,
          };
          touch(contexts, childHandle, refreshed);
          emitLifecycleChange(refreshed);
        }
        await ensureParentWatcher(request.parentHandle);
        const placements = placeParentSubagentCards(snapshot.projected.subagents, {
          startIndex: snapshot.bounds.start,
          endIndex: snapshot.bounds.end,
          total: snapshot.projected.total,
        });
        const visibleAnchors = new Set(placements.map((placement) => placement.cardAnchor));
        const visibleSummaries = snapshot.projected.subagents.filter((summary) =>
          visibleAnchors.has(summary.cardAnchor));
        const parentEvidence = snapshot.projected.subagents.flatMap((summary) =>
          summary.agentId
            ? [{ parentToolUseId: summary.toolUseId, agentId: summary.agentId }]
            : [],
        );
        // Bounded fan-out: each Agent does synchronous identity checks
        // between its async reads; hundreds finishing together would clump
        // that work into one long event-loop turn.
        await forEachWithConcurrency(visibleSummaries, CC_SUBAGENT_LOCATE_CONCURRENCY, async (summary) => {
          if (!summary.agentId) return;
          const located = await locator.locate({
            parentHandle: request.parentHandle,
            parentToolUseId: summary.toolUseId,
            agentId: summary.agentId,
            parentEvidence,
          });
          if (!located.ok) {
            projectCCSubagentLocatorFailure(summary, located.error);
            return;
          }
          const context: ActiveSubagentContext = {
            sessionId: request.sessionId,
            ownership: request.ownership,
            parentHandle: request.parentHandle,
            childHandle: located.binding.childHandle,
            cardAnchor: summary.cardAnchor,
            toolUseId: summary.toolUseId,
            status: summary.status,
          };
          try {
            const watcher = await ensureWatcher(located.binding.childHandle, context);
            const manifest = watcher.currentManifest();
            summary.childHandle = located.binding.childHandle;
            summary.identityState = "authoritative";
            summary.resetEpoch = manifest.resetEpoch;
            summary.generation = manifest.generation;
            summary.revision = manifest.revision;
            summary.detailAvailable = true;
          } catch {
            projectCCSubagentLocatorFailure(summary, "detail_unavailable");
          }
        });
        return {
          entries: snapshot.entries,
          startIndex: snapshot.bounds.start,
          total: snapshot.projected.total,
          notFound: false,
          subagents: visibleSummaries,
        };
      } catch (error) {
        const code = bridgeRpcErrorCode(error);
        return {
          entries: [],
          startIndex: 0,
          total: 0,
          notFound: true,
          subagents: [],
          error: code === "unknown_parent_handle"
            ? "unknown_parent_handle" as const
            : "parent_identity_conflict" as const,
        };
      } finally {
        leave(activeParents, request.parentHandle);
        await trimParents();
        await trimChildren();
      }
    },

    async readSubagentTranscript(request) {
      if (stopped) throw subagentError("subagent_lane_stopped");
      enter(activeParents, request.parentHandle);
      enter(activeChildren, request.childHandle);
      try {
        const context = await contextForRequest(request);
        const watcher = await ensureWatcher(request.childHandle, context);
        await watcher.poke();
        return watcher.requestTranscript({
          knownResetEpoch: request.knownResetEpoch,
          knownGeneration: request.knownGeneration,
          ...(request.fromIndex !== undefined
            ? { olderBeforeIndex: request.fromIndex }
            : {}),
        });
      } catch (error) {
        return mapBoundChildSourceError(error);
      } finally {
        leave(activeChildren, request.childHandle);
        leave(activeParents, request.parentHandle);
        await trimChildren();
        await trimParents();
      }
    },

    async readSubagentFilePreview(request) {
      if (stopped) throw subagentError("subagent_lane_stopped");
      enter(activeParents, request.parentHandle);
      enter(activeChildren, request.childHandle);
      try {
        const context = await contextForRequest(request);
        const watcher = await ensureWatcher(request.childHandle, context);
        await watcher.poke();
        const core: CCSubagentFilePreviewRequestCore = request;
        return await readCCSubagentFilePreview(core, {
          registry: options.registry,
          manifest: watcher.currentManifest(),
          entryAuthority: watcher.entryAuthority({
            generation: request.generation,
            absoluteIndex: request.absoluteIndex,
            entryIdentity: request.entryIdentity,
          }),
        });
      } catch (error) {
        return mapBoundChildSourceError(error);
      } finally {
        leave(activeChildren, request.childHandle);
        leave(activeParents, request.parentHandle);
        await trimChildren();
        await trimParents();
      }
    },

    reconcileParentLifecycle,

    resourceCounts() {
      return {
        parentWatchers: parentWatchers.size,
        childWatchers: watchers.size,
        watcherStarts: watcherStarts.size,
        contexts: contexts.size,
        parentContexts: parentContexts.size,
        lifecycleLedger: lifecycleLedger.size,
      };
    },

    async stop() {
      if (stopped && watcherStarts.size === 0 && watchers.size === 0) return;
      stopped = true;
      for (const watcher of parentWatchers.values()) watcher.watcher.close();
      parentWatchers.clear();
      const starts = Array.from(watcherStarts.values());
      for (const watcher of watchers.values()) closeChildWatcher(watcher);
      watchers.clear();
      await Promise.allSettled(starts);
      for (const watcher of watchers.values()) closeChildWatcher(watcher);
      watchers.clear();
      watcherStarts.clear();
      parentReconciliations.clear();
      parentContexts.clear();
      lifecycleLedger.clear();
      contexts.clear();
      parentProjectionCache.clear();
      parentProjectionCacheBytes = 0;
      activeParents.clear();
      activeChildren.clear();
    },
  };
}

/** Run `operation` after the previous one for the same session; the map
 * holds only the tail and forgets it once settled. Never replays. */
function serializePerSession<T>(tails: Map<string, Promise<T>>, sessionId: string, operation: () => Promise<T>): Promise<T> {
  const previous = tails.get(sessionId);
  const next = (async () => { await previous; return operation(); })();
  tails.set(sessionId, next);
  void next.finally(() => { if (tails.get(sessionId) === next) tails.delete(sessionId); });
  return next;
}

type HandlerDeps = {
  codexSettings?: (request: CodexSettingsRequest) => Promise<CodexSettingsResult>;
  codexGoal?: (request: CodexGoalRequest) => Promise<CodexGoalResult>;
  send: (msg: unknown) => void;
  /** Current authenticated lane readiness; false suppresses every lane response. */
  subagentLaneEnabled?: () => boolean;
  readTranscript: (sessionId: string) => Promise<TranscriptEntry[] | null>;
  readTranscriptWindow?: (
    sessionId: string,
    opts: CodexTranscriptWindowOptions,
  ) => Promise<CodexTranscriptWindowResult>;
  readParentTranscriptWindow?: (
    request: ParentTranscriptWindowRequest,
  ) => Promise<ParentTranscriptWindowResult>;
  readSubagentTranscript?: (
    request: CCGetSubagentTranscript,
  ) => Promise<CCSubagentWatcherEvent>;
  readSubagentFilePreview?: (
    request: CCGetSubagentFilePreview,
  ) => Promise<CCSubagentFilePreviewPayload>;
  codexChildObservation?: (parentSessionId: string, sessionId: string) => Promise<import("./engine/codex-observation.js").CodexObservation>;
  enrichCodexTranscript?: (
    sessionId: string,
    entries: TranscriptEntry[],
  ) => Promise<TranscriptEntry[]>;
  performCodexPatchAction?: (
    request: CodexPatchActionRequest,
  ) => Promise<CodexPatchActionResult>;
  listDir: (path?: string) => Promise<import("./types.js").DirListing>;
  readFilePreview?: (input: ReadFilePreviewInput) => Promise<FilePreview>;
  streamFilePreview?: (
    input: StreamFilePreviewInput,
  ) => Promise<StreamFilePreviewResult>;
  fileStreamAckTimeoutMs?: number;
  listSkills: (cwd?: string) => Promise<SkillListing>;
  /** Live token-usage snapshot (cc_get_usage). CC fetches the official OAuth
   * usage endpoint; Codex serves the latest stream-derived rate_limit cache. */
  getUsage?: () => Promise<import("./usage-fetch.js").UsageResult>;
  /** Current model+effort and the selectable model list (cc_get_model_info).
   * List is engine-maintained; current is read from the engine config. */
  getModelInfo?: () => Promise<import("./model-info.js").ModelInfo>;
  /** `window` is present only when Cloud relays a phone's Codex window
   * request to a bridge advertising `codexSidebarWindow`. */
  refreshSessions?: (
    requestId: string,
    window?: CodexSidebarWindowRequest,
  ) => Promise<void>;
  renameCcSession?: (input: {
    sessionId: string;
    title: string;
    expectedTitleRevision?: string;
  }) => Promise<SessionTitleMutation>;
  renameCodexSession?: (input: {
    sessionId: string;
    title: string;
    expectedTitleRevision?: string;
  }) => Promise<SessionTitleMutation>;
  mutateCodexSession?: (input: {
    sessionId: string;
    action: import("./protocol.js").CodexSessionMutationAction;
  }) => Promise<void>;
  refreshSessionsAfterMutation?: (requestId: string) => Promise<void>;
  /** A Claude session rename was natively acknowledged. The daemon uses this
   * to apply the manual title to any live local terminal tab (OSC override).
   * CC-only by design: Codex tab titles are out of scope (isolation rule). */
  onSessionRenamed?: (sessionId: string, title: string) => void;
  /** Transcript push (cc_watch / cc_unwatch). Optional so older callers/tests
   * that don't care about watching stay valid. */
  watch?: (sessionId: string) => Promise<void>;
  unwatch?: (sessionId: string) => void;
  /** Pause anonymous list snapshots while this process is serving an open session. */
  foreground?: {
    beginRead(): void;
    endRead(): void;
    watch(sessionId: string): void;
    unwatch(sessionId: string): void;
  };
  /** PTY turn-activity probe: re-emit the latched term_turn state on (re)watch
   * so a phone reopening the chat immediately learns whether the turn is still
   * running. Optional — only the hub daemon has terms to probe. */
  reemitTurn?: (sessionId: string) => void;
  /** Managed Codex live row: re-emit latched activity_status / term_turn when
   * the phone switches watch from `new` onto the canonical thread id. */
  reemitLiveActivity?: (sessionId: string) => void;
  /** Re-push the session's live term prompt (AskUserQuestion / permission) on
   *  (re)subscribe — see the prompt-detector's reemitForSession. */
  reemitPrompt?: (sessionId: string) => void;
  /** Session completion tracking. Optional — only set when the bridge needs to
   * report session completions back to the cloud. */
  onSessionComplete?: (
    sessionId: string,
    result: { output: string },
  ) => Promise<void>;
};

/**
 * A one-row read (`fromIndex=X, limit=1`) is the phones' media fetch: the row
 * the user opened, a media_ready reread, or a retry. Only it uploads an image
 * a tool read mid-turn; every other read ships that row as metadata.
 */
export function toolImagesForWindow(
  opts: CodexTranscriptWindowOptions,
): "load" | "defer" {
  return opts.fromIndex !== undefined && opts.limit === 1 &&
    opts.tail === undefined && opts.tailTurns === undefined
    ? "load"
    : "defer";
}

/**
 * Compute the [from, end) slice for a transcript window request. Shared by the
 * handler fallback and the windowed readers so both apply identical
 * tail / tailTurns / fromIndex / limit semantics — the bounds math itself lives
 * in transcript-window-core.ts (single implementation, parity by construction).
 */
export function computeTranscriptWindow(
  entries: TranscriptEntry[],
  opts: CodexTranscriptWindowOptions,
): { from: number; end: number } {
  const { start, end } = transcriptWindowBounds(entries.length, opts, () => {
    const userIdx: number[] = [];
    for (let i = 0; i < entries.length; i++) {
      if (entries[i]?.kind === "user_text") userIdx.push(i);
    }
    return userIdx;
  });
  return { from: start, end };
}

export function turnFrameEndsExecution(frame: {
  kind?: unknown;
  payload?: unknown;
}): boolean {
  if (frame.kind !== "term_turn") return false;
  const payload = frame.payload as
    { running?: boolean; continued?: boolean } | undefined;
  return payload?.running === false && payload.continued !== true;
}

const SESSION_TITLE_ERROR_CODES = new Set<SessionTitleErrorCode>([
  "invalid_title",
  "session_not_found",
  "native_write_failed",
  "native_timeout",
  "revision_conflict",
]);

function sessionTitleErrorCode(error: unknown): SessionTitleErrorCode {
  if (error instanceof SessionTitleError) return error.code;
  if (!error || typeof error !== "object" || !("code" in error)) {
    return "native_write_failed";
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" &&
    SESSION_TITLE_ERROR_CODES.has(code as SessionTitleErrorCode)
    ? (code as SessionTitleErrorCode)
    : "native_write_failed";
}

/** Dispatch one cloud frame without allowing an async handler failure to become
 * an unhandled rejection that terminates the long-lived bridge process. */
export function dispatchBridgeMessage(
  handler: (
    msg: BridgeInbound | { type: string; [key: string]: unknown },
  ) => Promise<void>,
  msg: BridgeInbound | { type: string; [key: string]: unknown },
  onError: (error: unknown) => void,
): void {
  void handler(msg).catch(onError);
}

type BridgeRpcErrorCode = CCSubagentRpcError | "ambiguous_session";

const BRIDGE_RPC_ERROR_CODES: ReadonlySet<BridgeRpcErrorCode> = new Set([
  "ambiguous_session",
  "unknown_parent_handle",
  "parent_identity_conflict",
  "unknown_child_handle",
  "subagent_identity_conflict",
  "subagent_entry_conflict",
  "entry_path_mismatch",
  "relative_path_context_missing",
  "workspace_removed",
  "file_access_denied",
  "file_not_found",
  "file_changed",
  "unsupported_file_type",
  "subagent_identity_pending",
  "subagent_clone_ambiguous",
  "same_epoch_different_generation",
  "detail_unavailable",
]);

function bridgeRpcErrorCode(error: unknown): BridgeRpcErrorCode {
  const candidate =
    error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : error instanceof Error
        ? error.message
        : undefined;
  return typeof candidate === "string" &&
    BRIDGE_RPC_ERROR_CODES.has(candidate as BridgeRpcErrorCode)
    ? (candidate as BridgeRpcErrorCode)
    : "detail_unavailable";
}

function subagentRpcErrorCode(error: unknown): CCSubagentRpcError {
  const code = bridgeRpcErrorCode(error);
  return code === "ambiguous_session" ? "detail_unavailable" : code;
}

/** Pure-ish message handler: reacts to cloud frames. Unit-tested. */
export function makeBridgeHandler(deps: HandlerDeps) {
  let nativeMutationTail = Promise.resolve();
  type FileStreamState = {
    controller: AbortController;
    pendingAck?: {
      sequence: number;
      resolve: () => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    };
  };
  const fileStreams = new Map<string, FileStreamState>();

  const cancelFileStream = (requestId: string): void => {
    const state = fileStreams.get(requestId);
    if (!state) return;
    state.controller.abort();
    if (state.pendingAck) {
      clearTimeout(state.pendingAck.timer);
      state.pendingAck.reject(
        Object.assign(new Error("cancelled"), { code: "cancelled" }),
      );
    }
    state.pendingAck = undefined;
  };

  const cancelFileStreams = (): void => {
    for (const requestId of fileStreams.keys()) cancelFileStream(requestId);
  };
  const handle = async (
    msg: BridgeInbound | { type: string; [k: string]: unknown },
    serializedNativeMutation = false,
  ): Promise<void> => {
    if (!isNetworkExecutionCurrent(msg)) return;
    const isSubagentLaneRequest =
      msg.type === "cc_get_subagent_transcript" ||
      msg.type === "cc_get_subagent_file_preview" ||
      (msg.type === "cc_get_transcript" &&
        typeof (msg as { parentHandle?: unknown }).parentHandle === "string");
    if (isSubagentLaneRequest && deps.subagentLaneEnabled?.() !== true) {
      return;
    }
    if (
      !serializedNativeMutation &&
      (msg.type === "cc_session_rename" ||
        msg.type === "codex_session_rename" ||
        msg.type === "codex_session_mutation")
    ) {
      const current = nativeMutationTail.then(() => handle(msg, true));
      nativeMutationTail = current.catch(() => undefined);
      return current;
    }
    if (
      msg.type === "cc_session_rename" ||
      msg.type === "codex_session_rename"
    ) {
      const renameMessage = msg as {
        requestId?: unknown;
        sessionId?: unknown;
        title?: unknown;
        expectedTitleRevision?: unknown;
      };
      const requestId = String(renameMessage.requestId ?? "");
      const sessionId = String(renameMessage.sessionId ?? "");
      const resultType =
        msg.type === "cc_session_rename"
          ? "cc_session_rename_result"
          : "codex_session_rename_result";
      const rename =
        msg.type === "cc_session_rename"
          ? deps.renameCcSession
          : deps.renameCodexSession;
      try {
        if (!rename)
          throw new SessionTitleError("native_write_failed", "unsupported");
        if (typeof renameMessage.title !== "string") {
          throw new SessionTitleError("invalid_title");
        }
        const result = await rename({
          sessionId,
          title: renameMessage.title,
          ...(typeof renameMessage.expectedTitleRevision === "string" &&
          renameMessage.expectedTitleRevision
            ? {
                expectedTitleRevision: renameMessage.expectedTitleRevision,
              }
            : {}),
        });
        try {
          if (!deps.refreshSessionsAfterMutation) {
            throw new Error("snapshot_publisher_unavailable");
          }
          await deps.refreshSessionsAfterMutation(requestId);
        } catch {
          deps.send({
            type: resultType,
            requestId,
            ok: false,
            sessionId,
            nativeCommitted: true,
            error: "projection_unavailable",
          });
          return;
        }
        deps.send({
          type: resultType,
          requestId,
          projectionRequestId: requestId,
          ok: true,
          ...result,
        });
        if (msg.type === "cc_session_rename")
          deps.onSessionRenamed?.(sessionId, result.title);
      } catch (error) {
        deps.send({
          type: resultType,
          requestId,
          ok: false,
          sessionId,
          error: sessionTitleErrorCode(error),
        });
      }
      return;
    }
    if (msg.type === "codex_session_mutation") {
      const mutation = msg as {
        requestId?: unknown;
        sessionId?: unknown;
        action?: unknown;
      };
      const requestId = String(mutation.requestId ?? "");
      const sessionId = String(mutation.sessionId ?? "");
      const action = mutation.action;
      const validActions = new Set(["archive", "unarchive", "pin", "unpin"]);
      try {
        if (
          !deps.mutateCodexSession ||
          typeof mutation.requestId !== "string" ||
          typeof mutation.sessionId !== "string" ||
          typeof action !== "string" ||
          !validActions.has(action)
        ) {
          throw new CodexSidebarActionError("invalid_request");
        }
        await deps.mutateCodexSession({
          sessionId,
          action: action as import("./protocol.js").CodexSessionMutationAction,
        });
        try {
          if (!deps.refreshSessionsAfterMutation) {
            throw new Error("snapshot_publisher_unavailable");
          }
          await deps.refreshSessionsAfterMutation(requestId);
        } catch {
          deps.send({
            type: "codex_session_mutation_result",
            requestId,
            sessionId,
            action,
            ok: false,
            nativeCommitted: true,
            error: "projection_unavailable",
          });
          return;
        }
        deps.send({
          type: "codex_session_mutation_result",
          requestId,
          projectionRequestId: requestId,
          sessionId,
          action,
          ok: true,
        });
      } catch (error) {
        deps.send({
          type: "codex_session_mutation_result",
          requestId,
          sessionId,
          action,
          ok: false,
          error:
            error instanceof CodexSidebarActionError
              ? error.code
              : "native_write_failed",
        });
      }
      return;
    }
    if (msg.type === "cc_session_complete") {
      const sessionId = (msg as any).sessionId as string;
      const result = (msg as any).result as { output: string } | undefined;
      if (sessionId && result && deps.onSessionComplete) {
        try {
          await deps.onSessionComplete(sessionId, result);
        } catch (e) {
          // Silently drop completion errors — completion is fire-and-forget.
        }
      }
      return;
    }
    if (msg.type === "codex_settings_request") {
      const request = msg as unknown as CodexSettingsRequest;
      const result = await deps.codexSettings?.(request) ?? { status: "unavailable", settings: null };
      deps.send({ type: "codex_settings_result", requestId: request.requestId,
        sessionId: request.sessionId, action: request.action, result: JSON.stringify(result) });
      return;
    }
    if (msg.type === "codex_goal_request") {
      const request = msg as unknown as CodexGoalRequest;
      const result = await deps.codexGoal?.(request) ?? { status: "unavailable", reason: "not_supported" };
      deps.send({ type: "codex_goal_result", requestId: request.requestId,
        sessionId: request.sessionId, action: request.action, result: JSON.stringify(result) });
      return;
    }
    if (msg.type === "codex_patch_action") {
      const request = msg as unknown as CodexPatchActionRequest;
      const result = deps.performCodexPatchAction
        ? await deps.performCodexPatchAction(request)
        : {
            ...request,
            status: "unavailable" as const,
            paths: [],
            error: "unsupported",
          };
      deps.send({ type: "codex_patch_action_result", ...result });
      return;
    }
    if (msg.type === "cc_get_transcript") {
      const sessionId = (msg as any).sessionId as string;
      const requestId = (msg as any).requestId as string;
      const sendHistoryFrame = (result: Record<string, unknown>) => {
        if (msg.historyFormat === 1 && result.type === "cc_transcript_result" && Array.isArray(result.entries) &&
            Buffer.byteLength(JSON.stringify(result.entries), "utf8") > 768 * 1024) {
          deps.send({ ...result, entries: [], notFound: false, error: "history_record_too_large" });
        } else deps.send(result);
      };
      const parentHandle = (msg as any).parentHandle as string | undefined;
      const ownership = (msg as any).ownership as OwnershipFence | undefined;
      // Receipt is intentionally sent before any disk scan/media hydration.
      // Cloud uses it to distinguish "the bridge is alive but the transcript
      // read is slow" from a half-open WS that accepted send() locally but can
      // never deliver the request.
      sendHistoryFrame({
        type: "cc_transcript_ack",
        requestId,
        sessionId,
        ...(parentHandle ? { parentHandle, ownership } : {}),
      });
      // Windowed slice (keeps the old fromIndex behavior intact):
      //   tail=N (no fromIndex)  → last N: startIndex = max(0, total-N)
      //   fromIndex=X, limit=N   → slice(X, X+N)
      //   fromIndex=X only       → slice(X) (existing reconcile path, unchanged)
      // Returning only a window costs a few KB instead of the whole session —
      // a session full of inline images is tens of MB and blows the request
      // timeout if shipped whole (uplink storms and hung requests).
      const tail = Number.isFinite(Number((msg as any).tail))
        ? Math.max(0, Number((msg as any).tail))
        : undefined;
      const tailTurns = Number.isFinite(Number((msg as any).tailTurns))
        ? Math.max(0, Number((msg as any).tailTurns))
        : undefined;
      const limit = Number.isFinite(Number((msg as any).limit))
        ? Math.max(0, Number((msg as any).limit))
        : undefined;
      const hasFromIndex = (msg as any).fromIndex !== undefined;
      const fromIndex = hasFromIndex
        ? Math.max(0, Number((msg as any).fromIndex) || 0)
        : undefined;
      const maxBytes = typeof msg.maxBytes === "number" ? msg.maxBytes : undefined;
      // Only phones that render async-answer quotes can verify that field.
      const quoteEntries = (entries: TranscriptEntry[]): TranscriptEntry[] =>
        msg.questionReplies === true ? entries : withoutQuestionReplies(entries);
      const preferTail = msg.preferTail === true
        || (!hasFromIndex && (tail !== undefined || tailTurns !== undefined));
      const windowOpts: CodexTranscriptWindowOptions = {};
      if (msg.historyFormat === 1) {
        windowOpts.historyFormat = 1;
        if (typeof msg.expectedSourceEpoch === "string") windowOpts.expectedSourceEpoch = msg.expectedSourceEpoch;
      }
      if (tail !== undefined) windowOpts.tail = tail;
      if (tailTurns !== undefined) windowOpts.tailTurns = tailTurns;
      if (limit !== undefined) windowOpts.limit = limit;
      if (fromIndex !== undefined) windowOpts.fromIndex = fromIndex;
      if (parentHandle) {
        try {
          if (!ownership || !deps.readParentTranscriptWindow) {
            throw Object.assign(new Error("parent_identity_conflict"), {
              code: "parent_identity_conflict",
            });
          }
          const result = await deps.readParentTranscriptWindow({
            sessionId,
            parentHandle,
            ownership,
            ...windowOpts,
          });
          sendHistoryFrame({
            type: "cc_transcript_result",
            requestId,
            sessionId,
            ownership,
            parentHandle,
            entries: result.entries,
            startIndex: result.startIndex,
            total: result.total,
            notFound: result.notFound,
            ...(result.sourceEpoch ? { sourceEpoch: result.sourceEpoch } : {}),
            subagents: result.subagents,
            ...(result.error ? { error: result.error } : {}),
          });
        } catch (error) {
          sendHistoryFrame({
            type: "cc_transcript_result",
            requestId,
            sessionId,
            ownership,
            parentHandle,
            entries: [],
            startIndex: 0,
            total: 0,
            notFound: true,
            subagents: [],
            error: bridgeRpcErrorCode(error),
          });
        }
        return;
      }
      const parentSessionId = typeof (msg as Record<string, unknown>).parentSessionId === "string" ? (msg as Record<string, unknown>).parentSessionId as string : undefined;
      let childObservation: import("./engine/codex-observation.js").CodexObservation | undefined;
      if (parentSessionId) {
        try {
          if (!deps.codexChildObservation) throw new Error("subagent_unavailable");
          childObservation = await deps.codexChildObservation(parentSessionId, sessionId);
        } catch (error) {
          const code = error instanceof Error && error.message === "subagent_not_authorized" ? "subagent_not_authorized" : "subagent_unavailable";
          sendHistoryFrame({ type: "cc_transcript_result", requestId, sessionId, parentSessionId,
            entries: [], startIndex: 0, total: 0, notFound: true, error: code });
          return;
        }
      }
      if (deps.readTranscriptWindow) {
        deps.foreground?.beginRead();
        try {
          const result = await deps.readTranscriptWindow(sessionId, windowOpts);
          const enriched = quoteEntries(deps.enrichCodexTranscript
            ? await deps.enrichCodexTranscript(sessionId, result.entries)
            : result.entries);
          sendHistoryFrame({
            type: "cc_transcript_result",
            requestId,
            sessionId,
            ...(parentSessionId ? { parentSessionId, observation: childObservation } : {}),
            ...byteBoundTranscript(enriched, result.startIndex, maxBytes, preferTail),
            total: result.total,
            notFound: result.notFound,
            ...(result.sourceEpoch ? { sourceEpoch: result.sourceEpoch } : {}),
          });
        } catch (error) {
          sendHistoryFrame({
            type: "cc_transcript_result",
            requestId,
            sessionId,
            ...(parentSessionId ? { parentSessionId, observation: childObservation } : {}),
            entries: [],
            startIndex: 0,
            total: 0,
            notFound: true,
            error: error instanceof Error && error.message === "history_source_changed" ? "history_source_changed" : bridgeRpcErrorCode(error),
          });
        } finally {
          deps.foreground?.endRead();
        }
        return;
      }
      deps.foreground?.beginRead();
      try {
        const entries = await deps.readTranscript(sessionId);
        const total = entries?.length ?? 0;
        let from: number;
        if (tailTurns !== undefined && !hasFromIndex && entries) {
          let seenTurns = 0;
          from = total;
          for (let i = entries.length - 1; i >= 0; i--) {
            if (entries[i]?.kind !== "user_text") continue;
            seenTurns += 1;
            from = i;
            if (seenTurns >= tailTurns) break;
          }
          if (tailTurns === 0) from = total;
        } else if (tail !== undefined && !hasFromIndex) {
          from = Math.max(0, total - tail);
        } else {
          from = Math.min(fromIndex ?? 0, total);
        }
        const end = limit !== undefined ? Math.min(total, from + limit) : total;
        const sliced = entries ? entries.slice(from, end) : [];
        const enriched = quoteEntries(deps.enrichCodexTranscript
          ? await deps.enrichCodexTranscript(sessionId, sliced)
          : sliced);
        sendHistoryFrame({
          type: "cc_transcript_result",
          requestId,
          sessionId,
          ...(parentSessionId ? { parentSessionId, observation: childObservation } : {}),
          ...byteBoundTranscript(enriched, from, maxBytes, preferTail),
          total,
          notFound: entries === null,
        });
      } finally {
        deps.foreground?.endRead();
      }
    }
    if (msg.type === "cc_get_subagent_transcript") {
      const request = msg as CCGetSubagentTranscript;
      deps.send({
        type: "cc_transcript_ack",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ownership: request.ownership,
        parentHandle: request.parentHandle,
        childHandle: request.childHandle,
        cardAnchor: request.cardAnchor,
      });
      try {
        if (!deps.readSubagentTranscript) throw new Error("detail_unavailable");
        const result = await deps.readSubagentTranscript(request);
        deps.send({
          type: "cc_subagent_transcript_result",
          requestId: request.requestId,
          sessionId: request.sessionId,
          ownership: request.ownership,
          parentHandle: request.parentHandle,
          childHandle: request.childHandle,
          cardAnchor: request.cardAnchor,
          toolUseId: request.toolUseId,
          resetEpoch: result.resetEpoch,
          generation: result.generation,
          revision: result.revision,
          authoritativeReset: result.authoritativeReset,
          startIndex: result.startIndex,
          total: result.total,
          entries: result.entries,
        });
      } catch (error) {
        deps.send({
          type: "cc_subagent_transcript_result",
          requestId: request.requestId,
          sessionId: request.sessionId,
          ownership: request.ownership,
          parentHandle: request.parentHandle,
          childHandle: request.childHandle,
          cardAnchor: request.cardAnchor,
          toolUseId: request.toolUseId,
          resetEpoch: request.knownResetEpoch ?? 0,
          generation: request.knownGeneration ?? "pending",
          revision: 0,
          authoritativeReset: false,
          startIndex: 0,
          total: 0,
          entries: [],
          error: subagentRpcErrorCode(error),
        });
      }
      return;
    }
    if (msg.type === "cc_get_subagent_file_preview") {
      const request = msg as CCGetSubagentFilePreview;
      deps.send({
        type: "cc_transcript_ack",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ownership: request.ownership,
        parentHandle: request.parentHandle,
        childHandle: request.childHandle,
        cardAnchor: request.cardAnchor,
      });
      let preview: CCSubagentFilePreviewPayload;
      try {
        if (!deps.readSubagentFilePreview) {
          throw subagentError("detail_unavailable");
        }
        preview = await deps.readSubagentFilePreview(request);
      } catch (error) {
        preview = { ok: false, error: subagentRpcErrorCode(error) };
      }
      deps.send({
        type: "cc_subagent_file_preview_result",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ownership: request.ownership,
        parentHandle: request.parentHandle,
        childHandle: request.childHandle,
        cardAnchor: request.cardAnchor,
        toolUseId: request.toolUseId,
        resetEpoch: request.resetEpoch,
        generation: request.generation,
        absoluteIndex: request.absoluteIndex,
        entryIdentity: request.entryIdentity,
        pathOrdinal: request.pathOrdinal,
        ...preview,
        ...(preview.error ? { routingError: preview.error } : {}),
      });
      return;
    }
    if (msg.type === "cc_list_dir") {
      const requestId = (msg as any).requestId as string;
      const reqPath = (msg as any).path as string | undefined;
      const listing = await deps.listDir(reqPath);
      deps.send({
        type: "cc_dir_result",
        requestId,
        path: listing.path,
        parent: listing.parent,
        entries: listing.entries,
        error: listing.error,
      });
      return;
    }
    if (msg.type === "cc_read_file") {
      const requestId = (msg as any).requestId as string;
      const sessionId = (msg as any).sessionId as string | undefined;
      const reqPath = (msg as any).path as string | undefined;
      const cwd = (msg as any).cwd as string | undefined;
      const maxBytes = Number((msg as any).maxBytes);
      const metadataOnly = (msg as any).metadataOnly === true;
      const preview = reqPath
        ? await (deps.readFilePreview ?? confinedReadFilePreview)({
            path: reqPath,
            cwd,
            maxBytes: Number.isFinite(maxBytes) ? maxBytes : undefined,
            metadataOnly,
          })
        : {
            path: "",
            resolvedPath: "",
            name: "",
            kind: "unsupported" as const,
            mimeType: "application/octet-stream",
            sizeBytes: 0,
            mtimeMs: 0,
            truncated: false,
            error: "missing_path",
          };
      deps.send({
        type: "cc_file_result",
        requestId,
        ...(sessionId ? { sessionId } : {}),
        // An absent field (no line anchor) is omitted: the E2E canonical
        // form has no `undefined`, which used to block every result.
        ...definedFields(preview),
      });
      return;
    }
    if (msg.type === "cc_file_stream_start") {
      const input = msg as Record<string, unknown>;
      const requestId =
        typeof input.requestId === "string" ? input.requestId : "";
      const sessionId =
        typeof input.sessionId === "string" ? input.sessionId : "";
      const reqPath = typeof input.path === "string" ? input.path : "";
      const cwd = typeof input.cwd === "string" ? input.cwd : undefined;
      const sourceFingerprint =
        typeof input.sourceFingerprint === "string"
          ? input.sourceFingerprint
          : "";
      const requestedMaxBytes = Number(input.maxBytes);
      if (!requestId || !sessionId || !reqPath || !sourceFingerprint) {
        if (requestId) {
          deps.send({
            type: "cc_file_stream_error",
            requestId,
            error: "invalid_request",
          });
        }
        return;
      }
      if (fileStreams.has(requestId)) {
        deps.send({
          type: "cc_file_stream_error",
          requestId,
          error: "duplicate_request",
        });
        return;
      }

      const state: FileStreamState = {
        controller: new AbortController(),
      };
      fileStreams.set(requestId, state);
      const run = deps.streamFilePreview ?? confinedStreamFilePreview;
      void run({
        path: reqPath,
        cwd,
        sourceFingerprint,
        maxBytes: Number.isFinite(requestedMaxBytes)
          ? requestedMaxBytes
          : undefined,
        signal: state.controller.signal,
        onBegin: (metadata) => {
          deps.send({
            type: "cc_file_stream_begin",
            requestId,
            sessionId,
            ...metadata,
          });
        },
        onChunk: (sequence, content) =>
          new Promise<void>((resolve, reject) => {
            if (state.controller.signal.aborted) {
              reject(
                Object.assign(new Error("cancelled"), { code: "cancelled" }),
              );
              return;
            }
            const timer = setTimeout(
              () => {
                if (state.pendingAck?.sequence !== sequence) return;
                state.pendingAck = undefined;
                reject(
                  Object.assign(new Error("ack_timeout"), {
                    code: "ack_timeout",
                  }),
                );
              },
              Math.max(1, deps.fileStreamAckTimeoutMs ?? 30_000),
            );
            state.pendingAck = { sequence, resolve, reject, timer };
            deps.send({
              type: "cc_file_stream_chunk",
              requestId,
              sessionId,
              sequence,
              contentBase64: content.toString("base64"),
            });
          }),
      })
        .then(
          (result) => {
            if (!state.controller.signal.aborted) {
              deps.send({
                type: "cc_file_stream_end",
                requestId,
                bytesSent: result.bytesSent,
              });
            }
          },
          (error: unknown) => {
            if (state.controller.signal.aborted) return;
            const code =
              error &&
              typeof error === "object" &&
              "code" in error &&
              typeof (error as { code?: unknown }).code === "string"
                ? (error as { code: string }).code
                : "read_failed";
            deps.send({ type: "cc_file_stream_error", requestId, error: code });
          },
        )
        .finally(() => {
          if (fileStreams.get(requestId) === state)
            fileStreams.delete(requestId);
        });
      return;
    }
    if (msg.type === "cc_file_stream_ack") {
      const requestId = String(
        (msg as Record<string, unknown>).requestId ?? "",
      );
      const sequence = Number((msg as Record<string, unknown>).sequence);
      const state = fileStreams.get(requestId);
      if (state?.pendingAck?.sequence === sequence) {
        const pending = state.pendingAck;
        state.pendingAck = undefined;
        clearTimeout(pending.timer);
        pending.resolve();
      }
      return;
    }
    if (msg.type === "cc_file_stream_cancel") {
      cancelFileStream(
        String((msg as Record<string, unknown>).requestId ?? ""),
      );
      return;
    }
    // cc_watch_start/stop are the cloud's subscription-gate frames (sent on the
    // first/last SSE subscriber) — aliases of the phone's explicit cc_watch /
    // cc_unwatch. Both drive the same watch manager.
    if (msg.type === "cc_watch" || msg.type === "cc_watch_start") {
      const sessionId = (msg as any).sessionId;
      if (typeof sessionId === "string" && sessionId) {
        deps.foreground?.watch(sessionId);
        await deps.watch?.(sessionId);
        deps.reemitTurn?.(sessionId);
        deps.reemitLiveActivity?.(sessionId);
        // The official app shows which local command runs the session. The
        // self-hosted phone has no such view, and the command line is local
        // detail the end-to-end codec refuses to carry: every open was a
        // blocked frame in the computer log. Keep it on the official route.
        if (!claudeSelfhostProfile()) {
          const harness = harnessCommandForSession(sessionId);
          deps.send({
            type: "cc_event",
            sessionId,
            kind: "harness",
            payload: { command: harness },
          });
        }
        // Resurface any live AskUserQuestion / permission card the phone lost by
        // reopening the chat (the cc_term_prompt frame is transient, never
        // replayed) — otherwise it only sees the read-only "Question asked"
        // record and cannot answer.
        deps.reemitPrompt?.(sessionId);
      }
      return;
    }
    if (msg.type === "cc_unwatch" || msg.type === "cc_watch_stop") {
      const sessionId = (msg as any).sessionId;
      if (typeof sessionId === "string" && sessionId) {
        deps.foreground?.unwatch(sessionId);
        deps.unwatch?.(sessionId);
      }
      return;
    }
    if (msg.type === "cc_list_skills") {
      const requestId = (msg as any).requestId as string;
      const cwd = (msg as any).cwd as string | undefined;
      const listing = await deps.listSkills(cwd);
      deps.send({
        type: "cc_skills_result",
        requestId,
        skills: listing.skills,
        commands: listing.commands,
        error: listing.error,
      });
      return;
    }
    if (msg.type === "cc_get_usage") {
      const requestId = (msg as any).requestId as string;
      const usage = (await deps.getUsage?.()) ?? {
        windows: [],
        error: "unsupported",
      };
      deps.send({
        type: "cc_usage_result",
        requestId,
        windows: usage.windows,
        ...(usage.sourceScope ? { sourceScope: usage.sourceScope } : {}),
        ...(usage.error ? { error: usage.error } : {}),
      });
      return;
    }
    if (msg.type === "cc_get_model_info") {
      const requestId = (msg as any).requestId as string;
      const info = (await deps.getModelInfo?.()) ?? {
        current: { model: null, effort: null },
        available: [],
        error: "unsupported",
      };
      deps.send({
        type: "cc_model_info_result",
        requestId,
        current: info.current,
        available: info.available,
        ...((info as any).error ? { error: (info as any).error } : {}),
      });
      return;
    }
    if (msg.type === "cc_refresh_sessions") {
      const requestId = (msg as any).requestId;
      if (typeof requestId === "string" && requestId) {
        const rawWindow = (msg as { codexWindow?: unknown }).codexWindow;
        const window =
          rawWindow === undefined
            ? undefined
            : (parseCodexSidebarWindowRequest(rawWindow) ?? undefined);
        await deps.refreshSessions?.(requestId, window);
      }
      return;
    }
    // heartbeat_ack and anything else: ignore.
  };
  return Object.assign(
    (msg: BridgeInbound | { type: string; [k: string]: unknown }) =>
      handle(msg),
    { cancelFileStreams },
  );
}

// ---- live WS client (verified by the end-to-end run) ----

export { createAdmissionConsumer };

export type BridgeOptions = {
  consumeAdmission?: AttachManagerDeps["consumeAdmission"];
  /** Host-owned live authorization, read again at the native write boundary. */
  getTrustedAdmissionState?: AttachManagerDeps["getTrustedAdmissionState"];
  url: string; // ws(s)://host/cc-bridge/connect
  /** Home whose `.nexting` / `.codex` the bus relay and the legacy-token scrub
   *  use (default os.homedir()); tests inject a temp home. */
  home?: string;
  token: string; // pbt.<payload>.<sig>
  /** Stable per-Mac binding id from config. Sent in cc_hello so the cloud
   * can apply the 1:1 binding decision table. */
  bridgeId?: string;
  /** Canonical Nexting account computer id shared by CC, Codex, and Cursor. */
  accountDeviceId?: string;
  /** Experimental session channels require explicit opt-in; ordinary installs stay on one control connection. */
  sessionNetwork?: boolean;
  /** Called when the cloud signals a TERMINAL binding revocation (a
   * `*_bridge_revoked` frame or a 4012 close). The CLI uses this to clear the
   * local token + bridgeId from config so the next launch does not reconnect.
   * Reconnect backoff is suppressed regardless of whether this is supplied. */
  onTerminalRevoke?: () => void;
  /** Called when the local Hub's managed terminal registry changes. This is
   * consumed by Desktop Bridge health checks and is intentionally kept out of
   * the cloud protocol. */
  onManagedTermsChanged?: (
    terms: Array<{ termId: string; sessionId?: string }>,
  ) => void;
  /** Read-only transport health for a local supervisor. This callback never
   * changes the cloud wire contract and must not be used to send frames. */
  onTransportState?: (state: BridgeTransportState) => void;
  /** In-memory test/embedding seam; never loaded from persisted config. */
  observer?: BridgeObserver;
  /** Test seams; production derives both from this computer's hardware. */
  hardwareDeviceId?: string | null;
  machineFingerprint?: string | null;
  /** Set by startBridge when the stored identity belongs to another computer. */
  identityRefused?: { storedDeviceId: string; hardwareDeviceId: string };
  snapshotIntervalMs?: number;
  /** Minimum gap between snapshots that differ only in churn fields
   * (`snapshotStructureKey`). Default 60 s; 0 disables. */
  snapshotChurnGapMs?: number;
  onLog?: (line: string) => void;
  /** Engine to use for spawning AI sessions. Defaults to "claude". */
  engine?: "claude" | "codex" | "cursor";
  /** Phone-minted Codex thread ledger (~/.nexting/codex-managed-threads.json)
   * + managed state-DB backfill. Production CLI opts in; tests stay off so a
   * bridge under test never reads/writes the developer's real ledger. */
  codexManagedLedger?: boolean;
  /** Synthetic protocol child for isolated tests; never read from runtime config. */
  codexSpawnForTesting?: SpawnFn;
  /** Official Cursor ACP executable. Cursor Desktop commonly installs this as
   * `agent`; identity is still verified during ACP initialize. */
  cursorAgentCommand?: string;
  /** Test fixture only; never populated from persisted config. */
  cursorAgentCommandForTesting?: string;
  cursorAgentArgs?: string[];
  cursorCwd?: string;
  cursorAcpSessionsRoot?: string;
  cursorOperationStorePath?: string;
  cursorAcpClientFactory?: (env?: Record<string, string>) => import("./cursor/acp-client.js").CursorAcpClient;
  cursorDesktopLoginReader?: () => Promise<{ email: string; accessToken: string } | undefined>;
  cursorCliConfigPath?: string;
  /** Test seam: delays between Cursor CLI readiness re-checks (last repeats). */
  cursorAcpReadinessRetryMs?: number[];
  /** Test seam: maps Cursor's planned reconnect delay to the real timer delay. */
  cursorReconnectDelayMs?: (plannedMs: number) => number;
  /** Cursor Desktop is the production runtime. `legacy_acp` is retained only
   * for migration/rollback and must be selected explicitly. */
  cursorRuntimeKind?: import("./cursor/cursor-bridge-contract.js").CursorRuntimeKind;
  cursorDesktopCliPath?: string;
  cursorDesktopDiscoveryRoot?: string;
  cursorDesktopProjectsRoot?: string;
  cursorDesktopRuntimeFactory?: () => import("./cursor/cursor-desktop-runtime.js").CursorDesktopRuntime;
  cursorFetch?: typeof fetch;
  /** When set, this process also hosts a phone-controllable local terminal shell
   * for the given session (the `nexting-cc-bridge run` command). */
  localShell?: { sessionId: string; cwd: string };
  /** When set, this process runs claude in a pty and mirrors it to the phone
   * (the `nexting-cc-bridge mirror` command). */
  mirror?: { command: string; args: string[]; cwd: string };
  /** Notifies the owning CLI lifecycle when the mirror PTY exits naturally. */
  onMirrorExit?: () => void;
  /** When set, this process is the hub daemon: it listens on a local unix socket
   * for shells (wrapped claude ptys) and multiplexes them onto this cloud
   * connection (the `nexting-cc-bridge hub` command). */
  hub?: { socketPath: string };
  /** When set, serve the authenticated same-Mac engine channel from this
   * directory (owner.json + unix socket): local commands in, plaintext frames
   * out. Opt-in so embedded/test runtimes never create sockets. */
  localChannel?: { dir: string; secret?: string };
  /** Claude Code harness registry (`<pid>.json`); defaults to
   * ~/.claude/sessions. Embedded/test runtimes point this elsewhere so they
   * never adopt the host's live terminals. */
  harnessSessionsDir?: string;
  /** Extra wss endpoints to try BEFORE falling back to raw-IP dialing, in order.
   * Lets another ingress for the same service be preferred without code
   * changes — the bridge rotates
   * to the next target on each consecutive connect failure and resets to the
   * first on a successful open. Defaults to `[url]`. */
  endpoints?: string[];
  /** Ordered IPv4 fallbacks for the PRIMARY host, dialed with SNI+Host set to the
   * original hostname when DNS resolution fails (the dominant China outage:
   * `getaddrinfo ENOTFOUND` from a flaky residential resolver). First the
   * last-known-good cached IP, then a pinned default. */
  fallbackIps?: string[];
  /** Legacy compatibility flag. Explicit control proxies are always pinned. */
  proxyOnly?: boolean;
  /** Connection timing overrides — tests only; production uses the defaults.
   * The cloud answers heartbeats only from the SERVING socket, so a fresh
   * connection gets no ack until its hello registration completes: the
   * pre-first-ack grace (default 30s) must be longer than the post-ack
   * starvation timeout (default 10s), or a slow registration turns into a
   * self-sustaining reconnect storm. `replacedStandDownMs`
   * is a reconnect knob, not a heartbeat one: it floors the retry delay after
   * a 4014 replaced_by_newer_generation close. */
  timings?: {
    heartbeatIntervalMs?: number;
    heartbeatAckTimeoutMs?: number;
    networkChangeTimeoutMs?: number;
    firstAckGraceMs?: number;
    replacedStandDownMs?: number;
    replacementProbeMs?: number;
  };
  /** Called with the peer IP on every successful open so the caller can persist
   * the last-known-good IP for the next cold start during a DNS outage. */
  onConnectedIp?: (ip: string) => void;
  /** Called when the cloud pushes an update signal (`cc_update`/`codex_update`)
   * because this bridge reported an older version on `cc_hello`. The CLI wires
   * this to a one-shot self-update + relaunch, so a published release reaches
   * users on their next (re)connect instead of waiting for the periodic check.
   * Fires only at connect time when nothing is attached yet, so relaunch is
   * safe. No-op under NEXTING_NO_SELF_UPDATE. */
  onUpdateSignal?: () => void;
  /** Extra environment for model children only; never configures Cloud traffic. */
  engineEnv?: Record<string, string>;
  /** `"direct"` only after the user explicitly confirmed this engine runs
   * without a proxy (`engine-egress <engine> --direct`); see engine-egress.ts. */
  engineEgress?: unknown;
  /** Test seam: egress resolution for engine children (default: live probe). */
  resolveEngineEgress?: EngineEgressResolver;
  /** Dedicated Cloud routing. Only NEXTING_CC_PROXY is recognized; otherwise
   * the ambient dedicated NEXTING_CC_PROXY is used. A generic-only proxy
   * environment requires explicit selection; model engineEnv is independent.
   * Explicit proxies never race a direct socket. */
  controlPlaneEnv?: Record<string, string | undefined>;
  /** Inject a shared admission owner, primarily for isolated test hosts. */
  networkResourceBudget?: NetworkResourceBudget;
  /** Initial E2E policy before the authenticated Cloud policy is fetched.
   * Omission is secure-by-default (enabled); explicit false is preserved. */
  e2eEnabled?: boolean;
  /** One-time marker for a legacy explicit local false already reconciled with
   * the account policy. */
  e2ePolicyMigrated?: boolean;
  /** True only when raw parsed JSON had its own `e2eEnabled: false` property. */
  legacyExplicitFalse?: boolean;
  /** Persists the one-time legacy-policy migration marker in the CLI config. */
  onE2EPolicyMigrated?: () => void | Promise<void>;
  /** Maximum business frames retained while the exact socket awaits its
   * authoritative WS policy. Overflow drops the newest frame (fail closed). */
  e2ePendingFrameLimit?: number;
  /** HTTP policy preflight timeout. HTTP never unlocks the WS business gate. */
  e2ePolicySyncTimeoutMs?: number;
  /** Deadline for key publication, CEK refresh, and forced snapshot readiness. */
  e2eReadinessTimeoutMs?: number;
  /** Test seam: maps the planned readiness retry delay to the real timer delay
   * (tests observe the backoff without sleeping). Defaults to identity. */
  e2eReadinessRetryDelayMs?: (
    plannedMs: number,
    cause: "storage" | "other",
  ) => number;
  /** Session discovery override used by embedded/test bridge runtimes. */
  e2eDiscoverSessions?: () => Promise<SessionInfo[]>;
  /** Snapshot transport seam; defaults to the exact socket's send callback. */
  e2eSnapshotSender?: (
    socket: WebSocket,
    payload: string,
    complete: (error?: Error) => void,
  ) => void;
  /** Local test/embedded-runtime observer for peer-readiness invalidation. */
  onE2EPeerGenerationChanged?: (generation: number) => void;
  /** Long-term device identity seam. Production defaults to macOS Keychain. */
  e2eIdentityStore?: IdentityStore;
  /** Account/engine/revision CEK persistence seam. */
  e2eSessionKeyPersistence?: SessionKeyPersistence;
  /** App-owned E2E storage key (64 hex, from the launch pipe only) and whether
   *  the shared Claude/Codex items may be sealed. Never reaches engine children. */
  e2eStorage?: { secret: string; sealShared: boolean };
};

const E2E_READINESS_RETRY_MS = 1_000;
const E2E_STORAGE_RETRY_MAX_MS = 60_000;

/** Unreadable E2E storage (sealed identity without the key, locked Keychain)
 * is retried with exponential backoff from 1s, capped at 60s; each retry is
 * a Keychain read. */
export function nextE2EStorageRetryDelayMs(previousMs: number | null): number {
  return previousMs === null
    ? E2E_READINESS_RETRY_MS
    : Math.min(previousMs * 2, E2E_STORAGE_RETRY_MAX_MS);
}

export type BridgeTransportState =
  | { state: "connecting" }
  | { state: "connected"; peerIp?: string }
  // `cause` is set when every dial leg failed before a socket opened.
  | { state: "disconnected"; code?: number; cause?: CloudDialCause }
  // Terminal (4012 / revoke frame). `rejection` is Cloud's reason (I1).
  | { state: "revoked"; rejection?: CloudRejection }
  // Token-level rejection (4003 cc/codex, 4001 cursor, 4401 grok); the
  // bridge keeps its backoff but health must not call this a network loss.
  | { state: "credential_rejected"; rejection: CloudRejection; code: number }
  | { state: "upgrade_required" }
  // Another computer owns the active slot; Cloud holds this socket for approval.
  | { state: "pending_takeover" }
  | { state: "authorization_failed" }
  // Cloud refused: another physical machine is live on this identity.
  | { state: "device_in_use_elsewhere" }
  // The stored identity names another computer (copied config); not dialed.
  | { state: "reenrollment_required" };

class BridgePolicyAuthorizationError extends Error {}

export type BridgeHandle = {
  readonly sessionSnapshotService?: import("./scheduler/index.js").SessionSnapshotPortV2;
  getDispatchSessionCosts?: SessionSnapshotService["getDispatchSessionCosts"];
  triggerSnapshotLiveReconcile?: SessionSnapshotService["triggerSnapshotLiveReconcile"];
  notifySnapshotProcessExited?: SessionSnapshotService["notifySnapshotProcessExited"];
  observation?: () => BridgeObservation;
  stop: () => Promise<void> | void;
  send: (frame: unknown) => void;
  /** True while a phone turn or delivery is in flight; self-update defers
   * its relaunch until this is false. */
  isBusy?: () => boolean;
  listSessions?: () => Promise<SessionInfo[]>;
};

export function shouldRefreshPeerDirectory(
  lastFetchedAt: number,
  now: number,
  refreshMs = 60_000,
): boolean {
  return lastFetchedAt === 0 || now - lastFetchedAt >= refreshMs;
}

function fetchClaudeOrKimiUsage(
  engineEnv?: Record<string, string | undefined>,
): Promise<import("./usage-fetch.js").UsageResult> {
  const plan = claudeUsageFetchPlan({
    engineEnv,
    providerEnv: claudeProviderLaunchForNewSession().extraEnv,
  });
  if (plan.kind === "kimi") {
    return fetchKimiCodeUsage({
      apiKey: plan.apiKey,
      baseUrl: plan.baseUrl,
      proxyUrl: plan.proxyUrl,
    });
  }
  return fetchClaudeUsage(plan.proxyUrl);
}

export function startBridge(opts: BridgeOptions): BridgeHandle {
  // Startup self-check BEFORE normalization: a stored identity naming another
  // physical computer (Migration Assistant / profile copy) must never dial.
  // The old machine may still be live; re-enrollment mints this one's own.
  const hardwareDeviceId = opts.hardwareDeviceId !== undefined
    ? opts.hardwareDeviceId
    : currentHardwareAccountDeviceId();
  const copied = checkCopiedIdentity({ token: opts.token, accountDeviceId: opts.accountDeviceId, hardwareDeviceId });
  opts = {
    ...opts,
    hardwareDeviceId,
    machineFingerprint: opts.machineFingerprint !== undefined
      ? opts.machineFingerprint
      : currentMachineFingerprint(opts.onLog),
    ...(copied.state === "reenrollment_required" ? { identityRefused: copied } : {}),
  };
  // Managed workers bypass the CLI credential reader. Normalize their copied
  // configuration too, before hello, health evidence or Cursor source IDs.
  if (bridgeDistribution() === "nexting-mac-managed") {
    const deviceId = bridgeAccountDeviceId(opts.accountDeviceId, opts.token, currentMacMachineId());
    if (deviceId) opts = { ...opts, accountDeviceId: deviceId };
  }
  if (opts.engine === "cursor") {
    // Without a sink every Cursor handshake/readiness failure was silent: an
    // offline loop left no reason in worker-cursor.log.
    return startCursorBridge({
      ...opts,
      onLog:
        opts.onLog ??
        ((l: string) =>
          console.log(`${new Date().toISOString()} [cursor-bridge] ${l}`)),
      version: VERSION,
    });
  }
  return startClaudeOrCodexBridge(opts);
}

function startClaudeOrCodexBridge(opts: BridgeOptions): BridgeHandle {
  // Prefix every line with an ISO-8601 UTC timestamp so an incident (e.g. a
  // disconnect storm) can be time-aligned against session jsonl / OS logs. The
  // bridge log had no per-line timestamps, which made disconnect incidents
  // hard to pin down.
  const log =
    opts.onLog ??
    ((l: string) =>
      console.log(`${new Date().toISOString()} [cc-bridge] ${l}`));
  const interval =
    opts.snapshotIntervalMs ?? (opts.engine === "codex" ? 60_000 : 15_000);
  let ws: WebSocket | null = null;
  // Same-Mac engine channel (opt-in). Declared before every sender so the
  // publish taps never hit a TDZ; it stays null until the socket is listening.
  let localChannel: LocalChannel | null = null;
  let policyReadySocket: WebSocket | null = null;
  const observerDeliveries = new WeakMap<WebSocket, ReturnType<typeof createCodexObserverDelivery>>();
  const outboundFrameStats = createFrameStats({ log });
  const stopProcessHealth = startProcessHealthMonitor({ log });
  let pendingPolicySocket: WebSocket | null = null;
  let pendingPolicyFrames: unknown[] = [];
  let pendingPolicyOverflowLogged = false;
  const pendingPolicyFrameLimit = Number.isSafeInteger(
    opts.e2ePendingFrameLimit,
  )
    ? Math.max(0, Number(opts.e2ePendingFrameLimit))
    : 256;
  let protectedDeliveryPaused = false;
  let pausedProtectedFrames: unknown[] = [];
  let pausedProtectedOverflowLogged = false;
  const retainedProtectedFrames = new Map<
    string,
    { frame: unknown; expiresAt: number }
  >();
  // E2E transport seam: account policy can change while the bridge is running,
  // so every consumer reads the monotonic policy state instead of capturing a
  // startup boolean. Missing local config starts enabled until Cloud answers.
  const e2ePolicy = new E2EPolicyState(opts.e2eEnabled);
  const e2eMigrationConfig: E2EPolicyConfig = {
    legacyExplicitFalse: opts.legacyExplicitFalse,
    e2ePolicyMigrated: opts.e2ePolicyMigrated,
  };
  // Cursor is dispatched by the public wrapper above; this legacy runtime is
  // intentionally a closed Claude/Codex pair.
  const engine = opts.engine === "codex" ? "codex" : "claude";
  const isCodex = engine === "codex";
  const observation = opts.observer ?? createBridgeObserver({ engine, version: VERSION });
  observation.set("local", isCodex || !opts.hub ? "not_supported" : "starting", opts.hub && !isCodex ? "STARTING" : "UNKNOWN");
  const connectionEvidence = createConnectionEvidence({ engine: isCodex ? "codex" : "cc", token: opts.token, deviceId: opts.accountDeviceId, url: opts.url, runId: observation.runId, onEvent: observation.connection });
  const createObservedSocket = (url: string, config: WebSocket.ClientOptions) => {
    const observed = connectionEvidence.options(url, config);
    const socket = new WebSocket(url, observed.config);
    observed.attach(socket);
    return socket;
  };
  const networkAccountDeviceId = opts.accountDeviceId ?? process.env.NEXTING_ACCOUNT_DEVICE_ID;
  const mediaAccountUid = busTokenAccountUid(opts.token);
  const mediaAccountScope = mediaAccountUid
    ? `uid:${mediaAccountUid}`
    : `device:${networkAccountDeviceId ?? opts.bridgeId ?? "codex-runtime"}`;
  const compatibilityScope = createHash("sha256").update(networkAccountDeviceId ?? opts.bridgeId ?? "local").digest("hex").slice(0, 24);
  const compatibilityJournal = isCodex && !process.env.VITEST
    ? createCodexCompatibilityJournal(path.join(bridgeStateDir(os.homedir()), "codex-compatibility", compatibilityScope)) : undefined;
  let journalWarningAt = 0;
  const stopCompatibilityObserver = compatibilityJournal ? observeCodexFallbacks((item, fingerprint) => {
    void compatibilityJournal.record(item, fingerprint).catch(() => {
      if (Date.now() - journalWarningAt > 60_000) {
        journalWarningAt = Date.now();
        console.warn("[codex-compat] local evidence unavailable; public projection continues");
      }
    });
  }) : undefined;
  // Runtime provenance currently uses Unix ps + PID birth. Do not negotiate
  // a protocol whose discovery would reject every session on Windows.
  const supportsNetworkDiscovery = process.platform === "darwin" || process.platform === "linux";
  const sessionNetworkEnabled = supportsNetworkDiscovery && !isCodex && opts.sessionNetwork === true && !!opts.bridgeId && !!networkAccountDeviceId;
  if (opts.sessionNetwork === true && !sessionNetworkEnabled)
    throw new Error("session_network_requires_supported_Claude_runtime_and_device_identity");
  const discoverSessionNetworks = sessionNetworkEnabled ? createSessionNetworkDiscovery({ sessionsDir: opts.harnessSessionsDir }) : undefined;
  // A dormant paper still has an executable resume recipe. Prepare that local
  // controller once; live process evidence always supersedes it in discovery.
  const preparedNetworkSessions = new Set<string>();
  const resourceBudget = opts.networkResourceBudget ?? createNetworkResourceBudget({ runId: observation.runId });
  observation.resources(resourceBudget);
  const controlPlane = createControlPlaneTransport(opts.controlPlaneEnv, { resourceBudget });
  const defaultNetworkRoute = () => ({ defaultProxy: controlPlane.proxyUrl });
  const bridgeFetch = profileControlFetch(controlPlane.fetch);
  // Codex phone images: re-sign an expired URL of this account's own media
  // with the bridge credential before a queued/retried turn gives up.
  const codexMediaRenew = isCodex
    ? createMediaResignClient({
      signUrl: mediaSignUrlForBridge(opts.url, "codex"),
      token: opts.token,
      fetchImpl: bridgeFetch,
    }).sign
    : undefined;
  const networkSettings = (args: string[]) => args.flatMap((value, index) =>
    value === "--settings" ? [args[index + 1]] :
    value.startsWith("--settings=") ? [value.slice(11)] : [],
  );
  // Claude / Codex children leave this computer through the user's own egress
  // for that agent or not at all (engine-egress.ts). Resolved at each spawn:
  // the user may open the agent / rotate a proxy while the bridge runs.
  const egressPolicy: EngineEgressPolicy = {
    engineEnv: opts.engineEnv,
    engineEgress: opts.engineEgress,
  };
  // Claude resolves per provider: a Kimi / compatibility-proxy launch follows
  // that provider's own exit, never the official `claude` one.
  const resolveAgentEgress = (
    settingsPaths: string[] = [],
    claudeProvider?: ClaudeProviderContext,
  ): EngineEgress =>
    opts.resolveEngineEgress
      ? opts.resolveEngineEgress(isCodex ? "codex" : "claude", egressPolicy, { claudeProvider })
      : isCodex
        ? resolveCodexEngineEgress({ policy: egressPolicy })
        : probeEngineEgress("claude", egressPolicy, {
            claudeSettingsPaths: settingsPaths,
            claudeProvider,
            ...(opts.harnessSessionsDir ? { sessionsDir: opts.harnessSessionsDir } : {}),
          });
  const sessionKeyEngine = isCodex ? "codex" : "cc";
  const e2eIsEnabled = () => e2ePolicy.snapshot().enabled;
  const e2eStorage = resolveE2EStorage(
    opts.e2eStorage?.secret,
    opts.e2eStorage?.sealShared === true,
  );
  const identityStore =
    opts.e2eIdentityStore ??
    keychainIdentityStore(undefined, { storage: e2eStorage });
  const sessionKeyPersistence =
    opts.e2eSessionKeyPersistence ??
    keychainSessionKeyPersistence({ identityStore, storage: e2eStorage });
  const peerSyncPersistence = supportsPeerSyncPersistence(sessionKeyPersistence)
    ? sessionKeyPersistence
    : null;
  const keyStore = new SessionKeyStore(identityStore, {
    accountScope: null,
    engine: sessionKeyEngine,
    persistence: sessionKeyPersistence,
  });
  // Official file floors are unchanged. Standalone floors live atomically in
  // its trusted sealed CEK catalog and never consult this legacy fallback.
  const sessionRevisionFloors = opts.e2eSessionKeyPersistence || selfHostedProfileEnabled()
    ? memorySessionRevisionFloors()
    : fileSessionRevisionFloors(
        path.join(bridgeStateDir(opts.home ?? os.homedir()), `e2e-session-revision-floors-${sessionKeyEngine}.json`),
      );
  // Sessions in the last published snapshot: the phone can see these, so
  // their keys are never pruned.
  let snapshotKeySessionIds = new Set<string>();
  // Assigned once the watch manager exists (it is created later in startup).
  let watchMgrRef: { uiWatchedIds?: () => string[] } | null = null;
  /** A phone wrote to a session whose key this computer no longer holds
   * (pruned) or with an old revision: answer with the retryable receipt, but
   * first restore a fresh key and wrap it to the phones so the receipt can be
   * authenticated and the phone's retry (after refetching keys) succeeds. */
  const replyAfterKeyRevival = (sessionId: string, frame: unknown): void => {
    const scope = activeAccountScope;
    if (!scope || !e2eIsEnabled() || keyStore.currentRevision(sessionId) > 0) {
      sendLiveFrame(frame);
      return;
    }
    try {
      ensureSessionKey(scope, sessionId);
    } catch (error) {
      log(`e2e key revival failed: ${safeE2EDiagnostic(error)}`);
      return;
    }
    requestedSessionWrapSync.add(sessionId);
    void uploadNewSessionCeks([{ sessionId }])
      .then(() => sendLiveFrame(frame))
      .catch((error) => log(`e2e key revival upload failed: ${safeE2EDiagnostic(error)}`));
  };
  /** Get-or-create a session CEK. A session whose keys were pruned restarts
   * above its recorded revision with a fresh random key. */
  const minimumSessionKeyRevision = (accountScope: string, sessionId: string): number => {
    const floor = sessionRevisionFloors.trusted()
      ? sessionRevisionFloors.get(floorKey(accountScope, sessionKeyEngine, sessionId))
      : untrustedFloorRevision();
    return floor > 0 ? floor + 1 : 1;
  };
  const ensureSessionKey = (accountScope: string, sessionId: string): void => {
    if (keyStore.currentRevision(sessionId) === 0) {
      if (selfHostedProfileEnabled()) {
        if (!keyStore.prepareSessions([{ sessionId, minRevision: 1 }])) throw new Error("selfhost_trusted_session_key_batch_required");
        return;
      }
      const minimum = minimumSessionKeyRevision(accountScope, sessionId);
      if (minimum > 1) {
        keyStore.setCek(sessionId, generateCEK(), minimum);
        return;
      }
    }
    keyStore.cekFor(sessionId);
  };
  const e2eBridgeEpoch = randomUUID();
  const codec = new EnvelopeCodec(
    keyStore,
    e2eIsEnabled,
    // Paired bridges send as their bridgeId. Without one the codec falls back
    // to the device public key lazily, so an unreadable sealed identity fails
    // protected frames closed instead of crashing startup.
    opts.bridgeId,
    e2eBridgeEpoch,
  );
  const termSessionIds = new Map<string, string>();
  const selfHostedScope = () => {
    if (!selfHostedProfileEnabled() || !e2eIsEnabled() || !policyReadySocket || protectedDeliveryPaused || !peerDirectoryReady) return null;
    const directory = keyStore.sequenceRecoveryDirectory();
    if (!directory || (directory.engine !== "cc" && directory.engine !== "codex")) return null;
    return { ...directory, engine: directory.engine, bridgeId: opts.bridgeId ?? "", sourceDeviceId: opts.accountDeviceId ?? "", bridgeEpoch: e2eBridgeEpoch };
  };
  const sequenceRecovery = new SelfHostedSequenceRecovery(keyStore, selfHostedScope);
  // Push registration and done/approval signals for the computer launcher.
  const selfHostedPush = selfHostedProfileEnabled() ? new SelfHostedPushEndpoint(keyStore, selfHostedScope, isCodex ? "codex" : "cc") : null;

  async function markE2EPolicyMigrated(): Promise<void> {
    if (e2eMigrationConfig.e2ePolicyMigrated === true) return;
    await opts.onE2EPolicyMigrated?.();
    e2eMigrationConfig.e2ePolicyMigrated = true;
  }

  async function requestE2EPolicy(
    method: "GET" | "PUT",
    enabled?: boolean,
    signal?: AbortSignal,
  ): Promise<{
    enabled: unknown;
    revision: unknown;
    accountScope: unknown;
  }> {
    const url = `${cloudHttpBaseFromWsUrl(opts.url)}/api/v1/e2e/policy`;
    const res = await bridgeFetch(url, {
      method,
      headers: {
        authorization: `Bearer ${opts.token}`,
        ...(opts.bridgeId ? { "x-bridge-id": opts.bridgeId } : {}),
        ...(method === "PUT" ? { "content-type": "application/json" } : {}),
      },
      ...(method === "PUT" ? { body: JSON.stringify({ enabled }) } : {}),
      signal,
    });
    if (!res.ok) {
      const failure: unknown = await res.json().catch(() => null);
      if (
        res.status === 403 &&
        failure !== null &&
        typeof failure === "object" &&
        "error" in failure &&
        failure.error === "bridge_not_active"
      ) {
        throw new BridgePolicyAuthorizationError(
          "Bridge pairing was not accepted by Cloud",
        );
      }
      throw new Error(`policy ${method} failed (${res.status})`);
    }
    const body = (await res.json()) as {
      enabled?: unknown;
      revision?: unknown;
      accountScope?: unknown;
    };
    assertSelfHostedAccountScope(body.accountScope);
    return {
      enabled: body.enabled,
      revision: body.revision,
      accountScope: body.accountScope,
    };
  }

  async function synchronizePolicyBeforeHello(
    signal: AbortSignal,
    sock: WebSocket,
    socketGeneration: number,
    phase: PhaseHandle,
  ): Promise<boolean> {
    const assertCurrentSocket = () => {
      if (
        signal.aborted ||
        stopped ||
        ws !== sock ||
        connectionGeneration !== socketGeneration
      ) {
        throw new Error("E2E policy socket generation changed");
      }
    };
    try {
      const synchronized = await synchronizeE2EPolicy(
        e2ePolicy,
        e2eMigrationConfig,
        {
          getRemote: async () => {
            const remote = await requestE2EPolicy("GET", undefined, signal);
            assertCurrentSocket();
            activateAccountScope(remote.accountScope, socketGeneration);
            return remote;
          },
          putRemote: async (enabled) => {
            const remote = await requestE2EPolicy("PUT", enabled, signal);
            assertCurrentSocket();
            activateAccountScope(remote.accountScope, socketGeneration);
            return remote;
          },
          markMigrated: markE2EPolicyMigrated,
        },
      );
      assertCurrentSocket();
      if (!synchronized) {
        throw new Error("policy response did not contain an applicable state");
      }
      phase.finish("POLICY_READY");
      return true;
    } catch (err) {
      const code = err instanceof BridgePolicyAuthorizationError ? "AUTH_REJECTED"
        : signal.aborted ? "E2E_TIMEOUT"
        : err instanceof Error && err.message === "network_http_budget_exhausted" ? "HTTP_BUDGET_EXHAUSTED" : "E2E_FAILED";
      phase.fail(code);
      if (
        !signal.aborted && !stopped && ws === sock &&
        connectionGeneration === socketGeneration &&
        err instanceof BridgePolicyAuthorizationError
      ) {
        // This is an authoritative authentication rejection, not network loss.
        // Keep local sessions and credentials; only an explicit revoke tears
        // them down. A later accepted handshake can recover on this socket.
        reportTransportState({ state: "authorization_failed" });
      }
      log(
        `e2e policy sync failed: ${
          signal.aborted ? "timed out" : (err as Error).message
        }`,
      );
      return false;
    }
  }

  type E2EPeer = { deviceId: string; publicKey: string };
  type E2EPeerDirectory = { revision: number; peers: E2EPeer[]; sessionKeyBatch?: boolean };
  let connectionGeneration = 0;
  let activeAccountScopeGeneration: number | null = null;
  let peerGeneration = 0;
  let activeAccountScope: string | null = null;
  let snapshots: SessionSnapshotService | undefined;
  let lastSidebarAccountScope: string | undefined;
  const codexSidebarChangedAtMs = new Map<string, number>();
  const snapshotAccount = mediaAccountUid ? mediaAccountScope : createHash("sha256").update(opts.token).digest("hex");
  const ownership = sessionOwnership(engine, process.env.NEXTING_SELF_HOSTED_ACCOUNT_SCOPE || snapshotAccount,
    networkAccountDeviceId ?? opts.bridgeId ?? "local", bridgeStateDir(opts.home));
  const sessionSnapshotService = () => snapshots ??= new SessionSnapshotService({
    dbPath: path.join(bridgeStateDir(opts.home), "snapshots.sqlite"),
    computerId: networkAccountDeviceId ?? opts.bridgeId ?? "local",
    accountScope: () => activeAccountScope ?? snapshotAccount,
    engine: isCodex ? "codex" : "cc",
    indexFiles: ids => isCodex ? indexCodexSessionFiles(ids, sessionsRoot) : indexClaudeSessionFiles(ids, sessionsRoot),
  });
  const triggerSnapshotLiveReconcile: SessionSnapshotService["triggerSnapshotLiveReconcile"] = async (rows, observedAt, runningIds, perSessionObservedAt, catalogIds, listedTimes) => {
    if (fullyStopped) return;
    const running = new Set(runningIds ?? attachMgr.runningIds());
    let managedIds = running;
    if (!isCodex) {
      // Project only confirmed runner activity into the local store. Keep the wire catalog unchanged.
      const workspaces = attachMgr.claudeTurnWorkspaces();
      managedIds = new Set([...running, ...workspaces.keys()]);
      const managed = new Map([...managedIds].map(id => [id.toLowerCase(), id]));
      const projected = rows.map(row => {
        const id = managed.get(row.sessionId.toLowerCase());
        if (!id) return row;
        managed.delete(row.sessionId.toLowerCase());
        return { ...row, controllable: true, status: running.has(id) ? "running" as const : "idle" as const };
      });
      for (const sessionId of managed.values()) {
        if (sessionId === "new" || sessionId.startsWith("new:")) continue;
        projected.push({ sessionId, cwd: workspaces.get(sessionId) ?? "", projectPath: "", source: "claude_code",
          controllable: true, status: running.has(sessionId) ? "running" : "idle", title: null, summary: null,
          lastActiveAt: null, firstMessageAt: null, lastAgentMessageAt: null, recentMessages: [], totalMessages: 0 });
      }
      rows = projected;
    }
    if (rows.length || snapshots || managedIds.size) await sessionSnapshotService().triggerSnapshotLiveReconcile(rows, observedAt, managedIds, perSessionObservedAt, catalogIds, listedTimes);
  };
  const notifySnapshotProcessExited = async (id: string) => {
    if (!fullyStopped) await sessionSnapshotService().notifySnapshotProcessExited(id);
  };
  let cachedPeerDirectory: E2EPeerDirectory | null = null;
  let lastPeerDirectory: E2EPeerDirectory | null = null;
  let peerDirectoryReady = false;
  let minimumPeerDirectoryRevision = 0;
  let pendingRevokeRevision: number | null = null;
  const pendingRevokedDeviceIds = new Set<string>();
  let pendingPeerFrames: unknown[] = [];
  let inboundObservationCount = 0;
  function observeQueues(): void {
    observation.queues(inboundObservationCount, pendingPolicyFrames.length + pendingPeerFrames.length + pausedProtectedFrames.length);
  }
  observeQueues();
  const wrappedPeerKeys = new Set<string>();
  const rotatedDirectoryRevisions = new Set<number>();
  const requestedSessionWrapSync = new Set<string>();
  let peerSyncChain = Promise.resolve();

  function invalidatePeerDirectory(): void {
    peerGeneration += 1;
    cachedPeerDirectory = null;
    peerDirectoryReady = false;
    try {
      opts.onE2EPeerGenerationChanged?.(peerGeneration);
    } catch {
      /* local observation must not affect the security gate */
    }
  }

  function resetPeerGenerationState(): void {
    invalidatePeerDirectory();
    lastPeerDirectory = null;
    minimumPeerDirectoryRevision = 0;
    pendingRevokeRevision = null;
    pendingRevokedDeviceIds.clear();
    pendingPeerFrames = []; observeQueues();
    wrappedPeerKeys.clear();
    rotatedDirectoryRevisions.clear();
    requestedSessionWrapSync.clear();
  }

  function activateAccountScope(
    value: unknown,
    socketGeneration: number,
  ): void {
    if (socketGeneration !== connectionGeneration) {
      throw new Error("E2E policy socket generation changed");
    }
    if (typeof value !== "string" || value.trim().length === 0) {
      activeAccountScope = null;
      activeAccountScopeGeneration = null;
      keyStore.clearContext();
      resetPeerGenerationState();
      throw new Error("policy response is missing accountScope");
    }
    if (
      activeAccountScope !== value ||
      activeAccountScopeGeneration !== socketGeneration
    ) {
      if (lastSidebarAccountScope !== undefined && lastSidebarAccountScope !== value) codexSidebarChangedAtMs.clear();
      lastSidebarAccountScope = value;
      activeAccountScope = value;
      activeAccountScopeGeneration = socketGeneration;
      resetPeerGenerationState();
    }
    keyStore.setContext(value, sessionKeyEngine);
  }

  function wrapTrackerKey(
    sessionId: string,
    keyRevision: number,
    peer: E2EPeer,
  ): string {
    return JSON.stringify([
      sessionId,
      keyRevision,
      peer.deviceId,
      peer.publicKey,
    ]);
  }

  type PeerGenerationGuard = {
    signal?: AbortSignal;
    peerGeneration: number;
    isCurrent?: () => boolean;
  };

  function assertPeerGeneration(guard: PeerGenerationGuard): void {
    if (
      guard.signal?.aborted ||
      guard.peerGeneration !== peerGeneration ||
      (guard.isCurrent && !guard.isCurrent())
    ) {
      throw new Error("E2E peer generation changed");
    }
  }

  async function fetchPeerDirectory(
    guard: PeerGenerationGuard,
  ): Promise<E2EPeerDirectory> {
    assertPeerGeneration(guard);
    if (cachedPeerDirectory) return cachedPeerDirectory;
    const cloudBase = cloudHttpBaseFromWsUrl(opts.url);
    const enginePath = isCodex ? "codex" : "cc";
    const response = await bridgeFetch(
      `${cloudBase}/api/v1/${enginePath}/peer-keys?exclude=${encodeURIComponent(opts.bridgeId ?? "")}`,
      {
        headers: {
          authorization: `Bearer ${opts.token}`,
          ...(opts.bridgeId ? { "x-bridge-id": opts.bridgeId } : {}),
        },
        signal: guard.signal,
      },
    );
    let body: {
      revision?: unknown;
      peers?: unknown;
      sessionKeyBatch?: unknown;
    };
    try {
      assertPeerGeneration(guard);
      if (!response.ok) {
        throw new Error(`peer-keys fetch failed (${response.status})`);
      }
      body = await response.json();
    } finally {
      // Errors and superseded generations must return their HTTP admission too.
      if (!response.bodyUsed) await response.body?.cancel();
    }
    assertPeerGeneration(guard);
    if (body.peers !== undefined && !Array.isArray(body.peers)) {
      throw new Error("peer-keys response is malformed");
    }
    const revision = body.revision ?? 0;
    if (
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision < 0
    ) {
      throw new Error("peer-keys revision is malformed");
    }
    if (revision < minimumPeerDirectoryRevision) {
      throw new Error(
        `peer-keys revision ${revision} is stale (need ${minimumPeerDirectoryRevision})`,
      );
    }
    const listed = (body.peers ?? []) as E2EPeer[];
    if (
      listed.some(
        (peer) =>
          typeof peer?.deviceId !== "string" ||
          !peer.deviceId ||
          typeof peer.publicKey !== "string" ||
          !peer.publicKey,
      )
    ) {
      throw new Error("peer-keys response is malformed");
    }
    // Hosted relay: only phones this computer approved receive session keys.
    const peers = approvedPeers(enginePath, listed, log);
    if (peers.some((peer) => pendingRevokedDeviceIds.has(peer.deviceId))) {
      throw new Error("peer-keys response still contains a revoked device");
    }
    assertPeerGeneration(guard);
    cachedPeerDirectory = { revision, peers, sessionKeyBatch: body.sessionKeyBatch === true };
    minimumPeerDirectoryRevision = 0;
    return cachedPeerDirectory;
  }

  /** Upload wrapped CEKs, optionally refreshing every current session as part
   * of the enablement barrier. Barrier callers receive failures; ordinary
   * snapshots catch and log them at their boundary. */
  async function uploadNewSessionCeksCore(
    sessions: readonly { sessionId: string }[],
    options: PeerGenerationGuard,
    keyPhase: PhaseHandle,
  ): Promise<number> {
    assertPeerGeneration(options);
    if (!e2eIsEnabled()) return 0;
    if (selfHostedProfileEnabled() && (!sessionKeyPersistence.loadSessions || !sessionKeyPersistence.prepareSessions || !sessionKeyPersistence.pruneSessions))
      throw new Error("selfhost_trusted_session_key_batch_required");
    if (!opts.bridgeId) throw new Error("missing bridgeId for E2E key sync");
    const accountScope = activeAccountScope;
    if (!accountScope) {
      throw new Error("E2E account scope is unavailable");
    }
    const sessionIds = Array.from(
      new Set([
        ...sessions.map((session) => session.sessionId),
        ...(peerSyncPersistence?.listSessionIds(
          accountScope,
          sessionKeyEngine,
        ) ?? []),
      ]),
    ).sort();

    const cloudBase = cloudHttpBaseFromWsUrl(opts.url);
    const enginePath = isCodex ? "codex" : "cc";
    const previousDirectory = lastPeerDirectory;
    keyPhase.step("peer_directory");
    const fetchedDirectory = await fetchPeerDirectory(options);
    keyPhase.step("generation");
    assertPeerGeneration(options);
    const peerSyncBegin = peerSyncPersistence?.beginPeerSyncGeneration(
      accountScope,
      sessionKeyEngine,
      fetchedDirectory,
      sessionIds,
    );
    const committedGeneration =
      peerSyncBegin?.disposition === "alreadyCommitted"
        ? peerSyncBegin.committed
        : null;
    const directory = committedGeneration
      ? {
          revision: committedGeneration.revision,
          peers: committedGeneration.peers.map((peer) => ({ ...peer })),
        }
      : fetchedDirectory;
    if (committedGeneration) cachedPeerDirectory = directory;
    const persistedGeneration =
      peerSyncBegin?.disposition === "pending" &&
      peerSyncBegin.state.pending.targetRevision === directory.revision
        ? peerSyncBegin.state.pending
        : null;
    let visitedSessions = 0;
    let completedSessions = committedGeneration ? sessionIds.length : 0;
    if (committedGeneration) {
      keyPhase.step("reload_committed");
      keyPhase.progress({ total: sessionIds.length, completed: completedSessions, pending: false, basis: "durable", generation: directory.revision });
    }
    const refreshed = peerSyncPersistence !== null && keyStore.refreshPersistedSessions(sessionIds);
    if (committedGeneration && !refreshed) {
      for (const sessionId of sessionIds) {
        const keyRevision = peerSyncPersistence!.currentRevision(
          accountScope,
          sessionKeyEngine,
          sessionId,
        );
        if (keyRevision === 0) continue;
        const cek = peerSyncPersistence!.load(
          accountScope,
          sessionKeyEngine,
          sessionId,
          keyRevision,
        );
        if (!cek) {
          throw new Error(`missing persisted CEK revision ${keyRevision}`);
        }
        keyStore.adoptPersistedRevision(sessionId, keyRevision, cek);
        keyPhase.progress({ total: sessionIds.length, completed: completedSessions, visited: ++visitedSessions });
      }
    }
    const persistedWrapReceipts =
      persistedGeneration?.wrapReceipts ??
      committedGeneration?.wrapReceipts ??
      [];
    const receiptPeers = new Map(
      directory.peers.map((peer) => [
        JSON.stringify([
          peer.deviceId,
          peerSyncPublicKeyFingerprint(peer.publicKey),
        ]),
        peer,
      ]),
    );
    for (const receipt of persistedWrapReceipts) {
      const peer = receiptPeers.get(
        JSON.stringify([receipt.deviceId, receipt.publicKeyFingerprint]),
      );
      if (peer) {
        wrappedPeerKeys.add(
          wrapTrackerKey(receipt.sessionId, receipt.keyRevision, peer),
        );
      }
    }
    const currentDeviceIds = new Set(
      directory.peers.map((peer) => peer.deviceId),
    );
    const removedPeer =
      previousDirectory !== null &&
      directory.revision > previousDirectory.revision &&
      previousDirectory.peers.some(
        (peer) => !currentDeviceIds.has(peer.deviceId),
      );
    const revokeNotified =
      pendingRevokeRevision !== null &&
      directory.revision >= pendingRevokeRevision;
    // A returning (pruned) session restarts above its floor BEFORE any
    // rotation, so ensurePeerSyncRotation counts from max(current, floor) + 1
    // and never reuses a revision a removed device may hold.
    if (selfHostedProfileEnabled()) {
      keyStore.prepareSessions(sessionIds
        .filter(sessionId => keyStore.currentRevision(sessionId) === 0)
        .map(sessionId => ({ sessionId, minRevision: 1 })));
    }
    for (const sessionId of sessionIds) {
      if (keyStore.currentRevision(sessionId) === 0) ensureSessionKey(accountScope, sessionId);
      if (persistedGeneration?.sessions[sessionId]?.complete) completedSessions++;
    }
    keyPhase.progress({ total: sessionIds.length, completed: completedSessions, pending: !!persistedGeneration, basis: "durable", generation: directory.revision });
    const persistentRotation =
      persistedGeneration !== null && persistedGeneration.requiresRotation;
    if (persistentRotation) {
      keyPhase.step("rotate");
      assertPeerGeneration(options);
      for (const sessionId of sessionIds) {
        const assignedRevision = persistedGeneration.sessions[sessionId]?.assignedKeyRevision;
        const assignedCek = refreshed && assignedRevision != null
          ? keyStore.cekForRevision(sessionId, assignedRevision)
          : null;
        const assigned = assignedCek && assignedRevision != null
          ? { keyRevision: assignedRevision, cek: assignedCek }
          : peerSyncPersistence!.ensurePeerSyncRotation(
              accountScope,
              sessionKeyEngine,
              directory.revision,
              sessionId,
            );
        keyStore.adoptPersistedRevision(
          sessionId,
          assigned.keyRevision,
          assigned.cek,
        );
      }
    } else if (
      peerSyncPersistence === null &&
      (removedPeer || revokeNotified) &&
      !rotatedDirectoryRevisions.has(directory.revision)
    ) {
      assertPeerGeneration(options);
      rotatedDirectoryRevisions.add(directory.revision);
      for (const sessionId of sessionIds) keyStore.rotate(sessionId);
    }

    keyPhase.step("wrap_keys");
    visitedSessions = 0;
    // Canonical adoption usually adds one session to a warm directory. Avoid
    // one synchronous trusted catalog write for every existing session while
    // native turn ACKs are waiting on this event loop. Official persistence
    // keeps its established per-session progress behavior.
    const completeBatch = selfHostedProfileEnabled() && typeof peerSyncPersistence?.completePeerSyncSessions === "function";
    const wrapBatch = selfHostedProfileEnabled() && persistedGeneration !== null && typeof peerSyncPersistence?.recordPeerSyncWraps === "function";
    const pendingWraps: PeerSyncWrapEntry[] = [];
    const pendingCompletions: string[] = [];
    let checkpointFailed = false;
    const checkpointWraps = (guard = options): void => {
      if (!wrapBatch || pendingWraps.length === 0) return;
      try {
        assertPeerGeneration(guard);
        peerSyncPersistence!.recordPeerSyncWraps!(accountScope, sessionKeyEngine, directory.revision, [...pendingWraps]);
        assertPeerGeneration(guard);
        // Cache admission follows the trusted write. A failed/uncertain write
        // is recovered from persistence on the next attempt, never assumed.
        for (const entry of pendingWraps) for (const peer of entry.recipients)
          wrappedPeerKeys.add(wrapTrackerKey(entry.sessionId, entry.keyRevision, peer));
        pendingWraps.length = 0;
      } catch (error) {
        checkpointFailed = true;
        throw error;
      }
    };
    type KeyUpload = { sessionId: string; keyRevision: number; peerRevision: number; keys: { deviceId: string; wrappedCek: string }[] };
    const uploads: { body: KeyUpload; receipt: PeerSyncWrapEntry }[] = [];
    const flushUploads = async (): Promise<void> => {
      if (!uploads.length) return;
      assertPeerGeneration(options);
      const res = await bridgeFetch(`${cloudBase}/api/v1/${enginePath}/session-keys/batch`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${opts.token}`, ...(opts.bridgeId ? { "x-bridge-id": opts.bridgeId } : {}) },
        body: JSON.stringify({ entries: uploads.map(upload => upload.body) }),
        signal: options.signal,
      });
      try {
        assertPeerGeneration(options);
        if (!res.ok) throw new Error(`session key batch upload failed (${res.status})`);
        for (const upload of uploads) pendingWraps.push(upload.receipt);
        checkpointWraps();
        uploads.length = 0;
      } finally { await res.body?.cancel(); }
    };
    try {
      for (const sessionId of sessionIds) {
        const previouslyCompleted = committedGeneration || persistedGeneration?.sessions[sessionId]?.complete === true;
        ensureSessionKey(accountScope, sessionId);
        const currentRevision = keyStore.currentRevision(sessionId);
        const actualRevisions = selfHostedProfileEnabled() ? keyStore.cachedSessionRevisions(sessionId) : null;
        if (actualRevisions && (!refreshed || !actualRevisions.includes(currentRevision)))
          throw new Error("selfhost_complete_session_key_snapshot_required");
        // A recovered/pruned session can start above a very large revision
        // floor. Enumerate durable keys, never every integer below that floor.
        for (let index = 0; index < (actualRevisions?.length ?? currentRevision); index++) {
          const keyRevision = actualRevisions ? actualRevisions[index]! : index + 1;
          if (!keyStore.cekForRevision(sessionId, keyRevision)) continue;
          const missingPeers = directory.peers.filter(
            (peer) =>
              !wrappedPeerKeys.has(wrapTrackerKey(sessionId, keyRevision, peer)),
          );
          if (missingPeers.length === 0) continue;
          const wrapped = keyStore.wrapForDevices(
            sessionId,
            missingPeers.map((peer) => peer.publicKey),
            keyRevision,
          );
          const pubToDeviceId = new Map(
            missingPeers.map((peer) => [peer.publicKey, peer.deviceId]),
          );
          const keys = wrapped.map((w) => ({
            deviceId: pubToDeviceId.get(w.deviceKey) ?? w.deviceKey,
            wrappedCek: w.wrappedCek,
          }));
          if (wrapBatch && fetchedDirectory.sessionKeyBatch) {
            uploads.push({ body: { sessionId, keyRevision, peerRevision: directory.revision, keys },
              receipt: { sessionId, keyRevision, recipients: missingPeers } });
            // Bound the JSON body even when the grant has many paired phones.
            if (uploads.length >= Math.min(32, Math.max(1, Math.floor(256 / directory.peers.length)))) await flushUploads();
            continue;
          }
          const res = await bridgeFetch(
            `${cloudBase}/api/v1/${enginePath}/session-keys`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${opts.token}`,
                "x-bridge-id": opts.bridgeId,
              },
              body: JSON.stringify({
                sessionId,
                keyRevision,
                peerRevision: directory.revision,
                keys,
              }),
              signal: options.signal,
            },
          );
          try {
            assertPeerGeneration(options);
            if (!res.ok) {
              throw new Error(
                `session-keys upload failed for ${sessionId} revision ${keyRevision} (${res.status})`,
              );
            }
          } finally {
            // Only the status is needed; an unread body holds a scarce HTTP slot.
            await res.body?.cancel();
          }
          assertPeerGeneration(options);
          if (wrapBatch) {
            pendingWraps.push({ sessionId, keyRevision, recipients: missingPeers });
            // The transport admits four new control dials per second. Waiting
            // for a whole catalog before retaining receipts can never finish
            // within a 15s readiness attempt. Bound both loss and write overhead.
            if (pendingWraps.length >= 16) checkpointWraps();
          } else if (persistedGeneration) {
            peerSyncPersistence!.recordPeerSyncWrap(
              accountScope,
              sessionKeyEngine,
              directory.revision,
              sessionId,
              keyRevision,
              missingPeers,
            );
          }
          if (!wrapBatch) for (const peer of missingPeers)
            wrappedPeerKeys.add(wrapTrackerKey(sessionId, keyRevision, peer));
          log(
            `e2e CEK uploaded for session ${sessionId} (${missingPeers.length} peer(s), revision ${keyRevision})`,
          );
        }
        if (persistedGeneration && !persistedGeneration.sessions[sessionId]?.complete) {
          if (completeBatch || wrapBatch) pendingCompletions.push(sessionId);
          else peerSyncPersistence!.completePeerSyncSession(
            accountScope, sessionKeyEngine, directory.revision, sessionId,
          );
        }
        // Deferred batch progress is not durable until its one atomic write.
        if (!previouslyCompleted && !completeBatch && !wrapBatch) completedSessions++;
        keyPhase.progress({ total: sessionIds.length, completed: completedSessions, visited: ++visitedSessions });
        if (!wrapBatch) requestedSessionWrapSync.delete(sessionId);
      }
      await flushUploads();
    } catch (error) {
      // Retain only HTTP successes already checked above, including a short
      // tail on slow networks. A deadline ends network work, not its confirmed
      // receipts. All identity/policy/recipient-generation fences still apply;
      // supersession and shutdown cannot publish or adopt an old checkpoint.
      if (wrapBatch && !checkpointFailed && !stopped && activeAccountScope === accountScope) {
        const receiptGuard = { ...options, signal: undefined };
        let current = true;
        try { assertPeerGeneration(receiptGuard); } catch { current = false; }
        if (current) checkpointWraps(receiptGuard);
      }
      throw error;
    }
    assertPeerGeneration(options);
    // A checkpoint is not generation completion. The full durable receipt set
    // must still pass completion/commit before any snapshot or business ACK.
    checkpointWraps();
    if (pendingCompletions.length > 0) {
      if (completeBatch) peerSyncPersistence!.completePeerSyncSessions!(accountScope, sessionKeyEngine, directory.revision, pendingCompletions);
      else for (const sessionId of pendingCompletions)
        peerSyncPersistence!.completePeerSyncSession(accountScope, sessionKeyEngine, directory.revision, sessionId);
      completedSessions += pendingCompletions.length;
      assertPeerGeneration(options);
      keyPhase.progress({ total: sessionIds.length, completed: completedSessions, visited: visitedSessions });
    }
    if (persistedGeneration) {
      keyPhase.step("commit");
      peerSyncPersistence!.commitPeerSyncGeneration(
        accountScope,
        sessionKeyEngine,
        directory.revision,
      );
    }
    if (wrapBatch) for (const sessionId of sessionIds) requestedSessionWrapSync.delete(sessionId);
    keyPhase.progress({ total: sessionIds.length, completed: completedSessions, pending: false });
    if (revokeNotified) pendingRevokeRevision = null;
    if (revokeNotified) pendingRevokedDeviceIds.clear();
    lastPeerDirectory = directory;
    // Bound the live key set (and with it every future peer-sync and
    // device-removal rekey): drop keys of sessions no snapshot, request or
    // live terminal still needs. Done only after a committed generation.
    if (peerSyncPersistence) {
      const keep = new Set<string>([
        ...sessions.map((session) => session.sessionId),
        ...snapshotKeySessionIds,
        ...requestedSessionWrapSync,
        ...termSessionIds.values(),
        // Conversations a phone has open keep their keys even when they are
        // no longer in the snapshot window.
        ...(watchMgrRef?.uiWatchedIds?.() ?? []),
        // Self-hosted creation still has provisional-routed system_init and
        // receipts after canonical adoption. Keep only actual queued frames
        // and the bounded, unexpired retry window; no permanent alias set.
        ...(selfHostedProfileEnabled() ? [
          ...pendingPeerFrames,
          ...pendingPolicyFrames,
          ...pausedProtectedFrames,
          ...Array.from(retainedProtectedFrames.values())
            .filter((retained) => retained.expiresAt > Date.now())
            .map((retained) => retained.frame),
        ].flatMap(outboundProtectionSessionIds) : []),
      ]);
      const dormant = selectDormantSessionKeys(
        peerSyncPersistence.listSessionIds(accountScope, sessionKeyEngine),
        keep,
      );
      if (dormant.length > 0) {
        if (!selfHostedProfileEnabled()) {
          sessionRevisionFloors.setMany(
            dormant.map((sessionId) => [
              floorKey(accountScope, sessionKeyEngine, sessionId),
              keyStore.currentRevision(sessionId),
            ]),
          );
        }
        keyStore.discardSessions(dormant, { preserveRevisionFloors: selfHostedProfileEnabled() });
        log(`e2e pruned ${dormant.length} dormant session key(s)`);
      }
    }
    return directory.revision;
  }

  function uploadNewSessionCeks(
    sessions: readonly { sessionId: string }[],
    options: {
      signal?: AbortSignal;
      peerGeneration?: number;
      isCurrent?: () => boolean;
    } = {},
  ): Promise<number> {
    const guard: PeerGenerationGuard = {
      signal: options.signal,
      peerGeneration: options.peerGeneration ?? peerGeneration,
      isCurrent: options.isCurrent,
    };
    const operation = peerSyncChain
      .catch(() => undefined)
      .then(async () => {
        const keyPhase = observation.phase("key_sync", "catalog");
        try {
          const revision = await uploadNewSessionCeksCore(sessions, guard, keyPhase);
          keyPhase.finish();
          return revision;
        } catch (error) {
          keyPhase.fail(guard.signal?.aborted ? "E2E_TIMEOUT" : error instanceof E2EStorageError ? "STORAGE_FAILED" : "E2E_FAILED");
          throw error;
        }
      });
    peerSyncChain = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  function isEncryptedContentFrame(frame: unknown): boolean {
    return isProtectedOutboundFrame(frame);
  }

  function routeTerminalSession(frame: unknown): unknown {
    if (frame === null || typeof frame !== "object") return frame;
    const input = frame as Record<string, unknown>;
    const type = input.type;
    const termId = typeof input.termId === "string" ? input.termId : "";
    if (!termId) return frame;
    if (type === "cc_term_hello") {
      if (typeof input.sessionId === "string" && input.sessionId) {
        termSessionIds.set(termId, input.sessionId);
      }
      return frame;
    }
    if (type === "cc_term_bye") {
      termSessionIds.delete(termId);
      return frame;
    }
    if (type !== "cc_term_output" && type !== "cc_term_prompt") return frame;
    const authoritative = termSessionIds.get(termId);
    if (!authoritative) {
      if (e2eIsEnabled()) {
        throw new Error("E2E terminal session is unavailable");
      }
      return frame;
    }
    if (
      typeof input.sessionId === "string" &&
      input.sessionId &&
      input.sessionId !== authoritative
    ) {
      throw new Error("E2E terminal session mismatch");
    }
    return { ...input, sessionId: authoritative };
  }

  function assertInboundTerminalSessionBinding(frame: unknown): void {
    if (!e2eIsEnabled() || frame === null || typeof frame !== "object") return;
    const input = frame as Record<string, unknown>;
    const type = input.type;
    const requiresExistingBinding =
      type === "cc_term_input" ||
      type === "cc_term_interrupt" ||
      type === "cc_term_prompt_answer" ||
      type === "cc_ask_user_answer" ||
      type === "cc_term_resize" ||
      type === "cc_term_refresh" ||
      type === "cc_term_stop";
    if (!requiresExistingBinding && type !== "cc_term_start") return;

    const termId = typeof input.termId === "string" ? input.termId : "";
    const sessionId =
      typeof input.sessionId === "string" ? input.sessionId : "";
    if (!sessionId) throw new Error("E2E sessionId required");
    const authoritative = termId ? termSessionIds.get(termId) : undefined;
    if (type === "cc_term_start" && authoritative === undefined) return;
    if (authoritative === undefined) {
      throw new Error("E2E terminal session is unavailable");
    }
    if (sessionId !== authoritative) {
      throw new Error("E2E terminal session mismatch");
    }
  }

  const protectedRpcRejection = "e2e_protected_session_required";
  function rejectUnsupportedProtectedRpc(frame: unknown): boolean {
    if (!e2eIsEnabled() || frame === null || typeof frame !== "object")
      return false;
    const input = frame as Record<string, unknown>;
    const requestId =
      typeof input.requestId === "string" ? input.requestId : "";
    if (!requestId) return false;
    if (input.type === "cc_list_dir") {
      safeSend({
        type: "cc_dir_result",
        requestId,
        path: "",
        parent: "",
        entries: [],
        error: protectedRpcRejection,
      });
      return true;
    }
    if (input.type === "cc_read_file") {
      if (input.e2eAadVersion === 2 && typeof input.sessionId === "string") {
        return false;
      }
      safeSend({
        type: "cc_file_result",
        requestId,
        path: "",
        resolvedPath: "",
        name: "",
        kind: "unsupported",
        mimeType: "application/octet-stream",
        sizeBytes: 0,
        mtimeMs: 0,
        truncated: false,
        error: protectedRpcRejection,
      });
      return true;
    }
    if (input.type === "cc_list_skills") {
      safeSend({
        type: "cc_skills_result",
        requestId,
        skills: [],
        commands: [],
        error: protectedRpcRejection,
      });
      return true;
    }
    return false;
  }

  function safeE2EDiagnostic(error: unknown): string {
    const message = error instanceof Error ? error.message : "";
    return [
      "E2E sessionId required",
      "E2E terminal session is unavailable",
      "E2E terminal session mismatch",
      "E2E plaintext rejected",
      "E2E AAD v2 required",
      "E2E replay rejected",
      "E2E key revision required",
      "E2E peer revision required",
      "E2E key revision unavailable",
      "E2E stale key revision rejected",
      "E2E authenticated intent mismatch",
      "E2E protected JSON is malformed",
      "E2E protected field required",
      "E2E frame proof required",
      "E2E frame authentication failed",
      "E2E canonical frame is malformed",
      "E2E routing metadata is malformed",
      "E2E metadata schema is malformed",
      "E2E unclassified sensitive frame",
    ].includes(message)
      ? message
      : "E2E frame rejected";
  }

  function routedContentFrame(frame: unknown): unknown {
    if (!e2eIsEnabled() || !isEncryptedContentFrame(frame)) return frame;
    const input = frame as {
      type: "cc_snapshot" | "cc_event";
      sessionId?: string;
      sessions?: SessionInfo[];
    };
    const peerRevision = cachedPeerDirectory?.revision;
    if (peerRevision === undefined) {
      throw new Error("E2E peer directory is unavailable");
    }
    if (input.type === "cc_snapshot") {
      const routed = buildSnapshot(input.sessions ?? [], {
        peerRevision,
        keyRevisionFor: (sessionId) => keyStore.currentRevision(sessionId),
      }) as unknown as Record<string, unknown>;
      return { ...(frame as object), ...routed };
    }
    const sessionIds = outboundProtectionSessionIds(frame);
    if (sessionIds.length !== 1) {
      throw new Error("E2E sessionId required");
    }
    const sessionId = sessionIds[0]!;
    return {
      ...(frame as object),
      sessionId,
      e2eKeyRevision: keyStore.currentRevision(sessionId),
      e2ePeerRevision: peerRevision,
    };
  }

  function sessionWrapsReady(sessionId: string): boolean {
    const directory = cachedPeerDirectory;
    if (!directory) return false;
    const keyRevision = keyStore.currentRevision(sessionId);
    return (
      keyRevision > 0 &&
      directory.peers.every((peer) =>
        wrappedPeerKeys.has(wrapTrackerKey(sessionId, keyRevision, peer)),
      )
    );
  }

  /** Sends the queued frames whose sessions are wrapped for every peer now,
   * in queue order; the rest keep waiting for their own key publication. */
  function releaseWrappedPeerFrames(sock: WebSocket): void {
    if (ws !== sock || sock.readyState !== WebSocket.OPEN || policyReadySocket !== sock || !peerDirectoryReady) return;
    const ready = (frame: unknown) => outboundProtectionSessionIds(frame).every(sessionWrapsReady);
    const release = pendingPeerFrames.filter(ready);
    if (!release.length) return;
    pendingPeerFrames = pendingPeerFrames.filter((frame) => !ready(frame)); observeQueues();
    for (const frame of release) sendBusinessFrame(sock, frame);
  }

  function enqueuePeerFrame(frame: unknown): void {
    if (pendingPeerFrames.length >= pendingPolicyFrameLimit) { observation.set("service", "blocked", "QUEUE_LIMIT"); return; }
    pendingPeerFrames.push(frame); observeQueues();
  }

  function openPeerGate(
    sock: WebSocket,
    expectedPeerGeneration = peerGeneration,
    expectedDirectoryRevision = cachedPeerDirectory?.revision,
  ): boolean {
    if (
      ws !== sock ||
      sock.readyState !== WebSocket.OPEN ||
      expectedPeerGeneration !== peerGeneration ||
      (e2eIsEnabled() &&
        (expectedDirectoryRevision === undefined ||
          cachedPeerDirectory?.revision !== expectedDirectoryRevision))
    ) {
      return false;
    }
    peerDirectoryReady = true;
    const queued = pendingPeerFrames;
    pendingPeerFrames = []; observeQueues();
    for (const frame of queued) sendBusinessFrame(sock, frame);
    observerDeliveries.get(sock)?.resume();
    return true;
  }

  // Single outbound encryption seam: every business frame eventually flows
  // through the codec, which protects classified content and audits intentional
  // metadata-only frames before anything reaches the socket.
  function sendBusinessFrame(sock: WebSocket, frame: unknown): void {
    if (ws !== sock || sock.readyState !== WebSocket.OPEN) return;
    let routedTermFrame: unknown;
    try {
      routedTermFrame = routeTerminalSession(frame);
    } catch (err) {
      log(`e2e outbound blocked: ${(err as Error).message}`);
      return;
    }
    if (e2eIsEnabled() && isEncryptedContentFrame(routedTermFrame)) {
      const protectedSessions = outboundProtectionSessionIds(routedTermFrame);
      if (
        !peerDirectoryReady ||
        protectedSessions.some((sessionId) => !sessionWrapsReady(sessionId))
      ) {
        enqueuePeerFrame(routedTermFrame);
        if (peerDirectoryReady) {
          let requestedNewWrapSync = false;
          for (const sessionId of protectedSessions) {
            if (!requestedSessionWrapSync.has(sessionId)) {
              requestedSessionWrapSync.add(sessionId);
              requestedNewWrapSync = true;
            }
          }
          if (requestedNewWrapSync && policyReadySocket === sock) {
            // Wrap just these sessions and release their frames directly. A
            // whole-catalog publication can be deferred (an open conversation
            // holds anonymous catalogs up to 15 s) or end on its unchanged /
            // churn fast paths without opening the gate, which left a new
            // conversation's terminal hello queued past the phone's wait.
            const targeted = protectedSessions.filter((sessionId) => !sessionWrapsReady(sessionId));
            void uploadNewSessionCeks(targeted.map((sessionId) => ({ sessionId })), {
              isCurrent: () => ws === sock && policyReadySocket === sock,
            }).then(
              () => {
                releaseWrappedPeerFrames(sock);
                // Not wrapped after all: the catalog route retries as before.
                if (!targeted.every(sessionWrapsReady)) void pushSnapshot(true);
              },
              (error) => {
                log(`e2e targeted key sync failed: ${safeE2EDiagnostic(error)}`);
                void pushSnapshot(true);
              },
            );
          }
        }
        return;
      }
    }
    try {
      let routed = routedContentFrame(routedTermFrame);
      if (
        e2eIsEnabled() &&
        routed !== null &&
        typeof routed === "object" &&
        (routed as Record<string, unknown>).type === "cc_event" &&
        (routed as Record<string, unknown>).kind === "transcript_append"
      ) {
        const event = routed as Record<string, unknown>;
        const payload =
          event.payload !== null && typeof event.payload === "object"
            ? (event.payload as Record<string, unknown>)
            : {};
        const entries = Array.isArray(payload.entries) ? payload.entries : [];
        const latest = [...entries].reverse().find((entry) => {
          if (entry === null || typeof entry !== "object") return false;
          const value = entry as Record<string, unknown>;
          return (
            value.kind === "assistant_text" &&
            typeof value.text === "string" &&
            value.text.trim().length > 0
          );
        }) as Record<string, unknown> | undefined;
        const sessionId =
          typeof event.sessionId === "string" ? event.sessionId : "";
        const revision =
          typeof event.e2eKeyRevision === "number"
            ? event.e2eKeyRevision
            : keyStore.currentRevision(sessionId);
        const cek = keyStore.cekForRevision(sessionId, revision);
        if (latest && sessionId && cek) {
          const preview = Array.from(String(latest.text))
            .slice(0, 140)
            .join("");
          routed = {
            ...event,
            encryptedPreview: sealEnvelope(
              preview,
              cek,
              `${sessionId}|0|preview`,
            ),
          };
        }
      }
      const protectedFrame = codec.encryptOutbound(routed) as Record<
        string,
        unknown
      >;
      if (
        e2eIsEnabled() &&
        typeof protectedFrame.e2eFrameId === "string" &&
        protectedFrame.e2eFrameId.length > 0
      ) {
        const now = Date.now();
        for (const [frameId, retained] of retainedProtectedFrames) {
          if (retained.expiresAt <= now)
            retainedProtectedFrames.delete(frameId);
        }
        retainedProtectedFrames.set(protectedFrame.e2eFrameId, {
          frame: routedTermFrame,
          expiresAt: now + 60_000,
        });
        while (retainedProtectedFrames.size > pendingPolicyFrameLimit) {
          const oldest = retainedProtectedFrames.keys().next().value;
          if (typeof oldest !== "string") break;
          retainedProtectedFrames.delete(oldest);
        }
      }
      const observerDelivery = isCodex && isCodexObserverFrame(protectedFrame) ? observerDeliveries.get(sock) : undefined;
      const wire = JSON.stringify(protectedFrame);
      outboundFrameStats.record(protectedFrame, wire.length);
      if (observerDelivery) observerDelivery.enqueue(String(protectedFrame.sessionId), wire);
      else sock.send(wire);
    } catch (err) {
      log(`e2e outbound blocked: ${(err as Error).message}`);
    }
  }

  function enqueuePausedProtectedFrame(frame: unknown): void {
    if (pausedProtectedFrames.length >= pendingPolicyFrameLimit) {
      observation.set("service", "blocked", "QUEUE_LIMIT");
      if (!pausedProtectedOverflowLogged) {
        pausedProtectedOverflowLogged = true;
        log(
          `e2e protected-delivery queue full (${pendingPolicyFrameLimit}); dropping newest business frame`,
        );
      }
      return;
    }
    pausedProtectedFrames.push(frame); observeQueues();
  }

  function resumeProtectedDelivery(): void {
    if (!protectedDeliveryPaused) return;
    protectedDeliveryPaused = false;
    if (ws && policyReadySocket === ws) observation.set("service", "ready", "SERVICE_READY");
    const queued = pausedProtectedFrames;
    pausedProtectedFrames = []; observeQueues();
    pausedProtectedOverflowLogged = false;
    // Already published locally when first sent; Cloud retry only.
    for (const frame of queued) deliverFrame(frame);
    if (ws) observerDeliveries.get(ws)?.resume();
  }

  function closePolicyGate(sock: WebSocket, resetQueue = false): void {
    if (ws !== sock) return;
    policyReadySocket = null;
    observation.set("service", "blocked", "POLICY_PENDING");
    observation.set("e2e", "starting", "E2E_PENDING");
    if (resetQueue || pendingPolicySocket !== sock) {
      pendingPolicySocket = sock;
      pendingPolicyFrames = []; observeQueues();
      pendingPolicyOverflowLogged = false;
    }
  }

  function discardPolicyQueue(sock: WebSocket): void {
    if (policyReadySocket === sock) policyReadySocket = null;
    if (pendingPolicySocket !== sock) return;
    pendingPolicySocket = null;
    pendingPolicyFrames = []; observeQueues();
    pendingPeerFrames = []; observeQueues();
    peerDirectoryReady = false;
    pendingPolicyOverflowLogged = false;
  }

  function unlockPolicyGate(sock: WebSocket): boolean {
    if (
      ws !== sock ||
      sock.readyState !== WebSocket.OPEN ||
      pendingPolicySocket !== sock
    ) {
      return false;
    }
    const queued = pendingPolicyFrames;
    pendingPolicySocket = null;
    pendingPolicyFrames = []; observeQueues();
    pendingPolicyOverflowLogged = false;
    policyReadySocket = sock;
    try {
      for (const frame of queued) sendBusinessFrame(sock, frame);
    } catch (err) {
      policyReadySocket = null;
      log(`e2e policy queue flush failed: ${(err as Error).message}`);
      return false;
    }
    const ready = ws === sock && sock.readyState === WebSocket.OPEN;
    if (!ready) policyReadySocket = null;
    if (ready) {
      observation.set("authentication", "ready", "POLICY_READY");
      observation.set("e2e", e2eIsEnabled() ? "ready" : "not_applicable", "E2E_READY");
      observation.set("service", "ready", "SERVICE_READY");
      observerDeliveries.get(sock)?.resume();
    }
    return ready;
  }

  // Send only on the exact OPEN socket after its authoritative WS policy. While
  // that socket is handshaking, retain a bounded FIFO. The newest frame is
  // dropped on overflow so memory stays bounded and no earlier ordering is
  // disturbed; a close/reconnect discards the whole generation.
  function sendFrame(m: unknown): void {
    // Local subscribers see every plaintext frame, independent of Cloud state.
    localChannel?.publish(m);
    selfHostedPush?.observe(m);
    deliverFrame(m);
  }

  function deliverFrame(m: unknown): void {
    const sock = ws;
    if (isCodex && m && typeof m === "object") {
      const frame = m as { type?: string; kind?: string };
      if (frame.type === "cc_event" && ["send_receipt", "create_turn_receipt", "term_turn"].includes(frame.kind ?? "")) {
        log(`[codex-delivery] ${JSON.stringify({ kind: frame.kind, socketOpen: sock?.readyState === WebSocket.OPEN, policyReady: !!sock && policyReadySocket === sock, paused: protectedDeliveryPaused })}`);
      }
    }
    if (!sock || sock.readyState !== WebSocket.OPEN) return;
    if (protectedDeliveryPaused) {
      enqueuePausedProtectedFrame(m);
      return;
    }
    if (policyReadySocket === sock) {
      sendBusinessFrame(sock, m);
      return;
    }
    if (!helloSent) return;
    if (pendingPolicySocket !== sock) return;
    if (pendingPolicyFrames.length >= pendingPolicyFrameLimit) {
      observation.set("service", "blocked", "QUEUE_LIMIT");
      if (!pendingPolicyOverflowLogged) {
        pendingPolicyOverflowLogged = true;
        log(
          `e2e policy pending queue full (${pendingPolicyFrameLimit}); dropping newest business frame`,
        );
      }
      return;
    }
    pendingPolicyFrames.push(m); observeQueues();
  }
  const safeSend = (m: unknown): void => sendFrame(m);
  const liveEventCoalescer = createOutboundEventCoalescer(sendFrame);
  // Phone-created Codex threads are not in the Desktop catalog until Codex
  // App rescans rollouts; remember their cwd so the sidebar can list them.
  const managedLedgerOn = isCodex && opts.codexManagedLedger === true;
  let managedThreadLedger = managedLedgerOn ? readManagedThreadLedger() : {};
  if (managedLedgerOn) {
    // One-time backfill: threads minted before this ledger existed are only
    // in the managed state DB; list them (with titles) so old phone sessions
    // stay reachable too.
    void readManagedStateDbThreads(
      path.join(bridgeCodexHomeDir(), "state_5.sqlite"),
    )
      .then((rows) => {
        if (rows.length === 0) return;
        let next = managedThreadLedger;
        for (const row of rows) {
          next = rememberManagedThread(
            next,
            row.id,
            row.cwd,
            row.createdAt,
            row.title,
            row.nameSource,
          );
        }
        if (next === managedThreadLedger) return;
        persistManagedThreadLedger(next);
        log(`codex managed-thread backfill: ${rows.length} threads from state DB`);
        void pushSnapshot(true);
      })
      .catch((e) => {
        log(`codex managed-thread backfill failed: ${(e as Error).message}`);
      });
  }
  const persistManagedThreadLedger = (next: typeof managedThreadLedger): void => {
    if (next === managedThreadLedger) return;
    managedThreadLedger = next;
    try {
      writeManagedThreadLedger(next);
    } catch (e) {
      log(`codex managed-thread ledger write failed: ${(e as Error).message}`);
    }
  };
  const noteManagedThread = (m: unknown): void => {
    if (!managedLedgerOn) return;
    const hit = managedThreadFromSystemInit(m);
    if (!hit) return;
    persistManagedThreadLedger(
      rememberManagedThread(managedThreadLedger, hit.threadId, hit.cwd),
    );
  };
  let codexTitleSync: ReturnType<typeof createCodexSessionTitleSync> | null = null;
  const sendLiveFrame = (m: unknown): void => {
    noteManagedThread(m);
    if (isCodex && m && typeof m === "object") {
      const event = m as {
        type?: string;
        kind?: string;
        sessionId?: string;
        payload?: { session_id?: string; running?: boolean };
      };
      if (
        event.type === "cc_event" &&
        (event.kind === "system_init" || event.kind === "term_turn")
      ) {
        const id = event.kind === "system_init" ? event.payload?.session_id : event.sessionId;
        if (id) codexTitleSync?.observe(
          id, event.kind === "term_turn" && event.payload?.running === false,
        );
      }
    }
    const { frame, patch } = splitQuestionReplyAppend(m);
    liveEventCoalescer.send(frame);
    if (patch) liveEventCoalescer.send(patch);
  };
  let snapTimer: NodeJS.Timeout | null = null;
  let snapshotSweepActive = false; // teardown guard for the adaptive sweep
  // Adaptive snapshot backstop: the sweep used to
  // run ps + lsof + head/tail reads of EVERY session file every 15s, forever,
  // even when the Mac had been idle for days. fs.watch is the live channel;
  // the timer is only a safety net. The last-activity timestamp (lastFsPush —
  // fs event or a changed snapshot) backs the net off to 60s when the host has
  // been quiet for 2 minutes — ~4x less idle disk/process I/O.
  let hbTimer: NodeJS.Timeout | null = null;
  // Last time the cloud acked our heartbeat. The watchdog in hbTimer terminates a
  // zombie (half-open) connection when this goes stale — the TCP "close" that
  // would normally trigger reconnect never fires on sleep/wake, NAT/firewall
  // silent drops, or a hung TUN dataplane.
  let lastJson = "";
  let snapshotPublishedSocket: WebSocket | null = null;
  const snapshotChurnLimiter = createSnapshotChurnLimiter(opts.snapshotChurnGapMs ?? 60_000);
  // Declared before use; `stopped` and pushSnapshot are read only when it fires.
  const snapshotChurnFlush = createTrailingFlush({
    run: () => pushSnapshot(),
    log: (line) => log(line),
    isActive: () => !stopped,
    retryMs: 5_000,
  });
  let snapshotReadinessRepair: { socket: WebSocket } | null = null;
  let snapshotSocketAbort = new AbortController();
  const titleRevisionTracker = createTitleRevisionTracker();
  let stopped = false;
  let fullyStopped = false;
  const reportTransportState = (state: BridgeTransportState): void => {
    if (["revoked", "credential_rejected", "authorization_failed"].includes(state.state)) {
      observation.set("authentication", "failed", "AUTH_REJECTED");
      observation.set("service", "blocked", "AUTH_REJECTED");
    }
    try {
      opts.onTransportState?.(state);
    } catch {
      // Health reporting is advisory and must never affect bridge execution.
    }
  };
  // Kills in-flight dial-race legs (set by connect(), called by stop()).
  let abortDial: (() => void) | null = null;
  // Kills the authenticated HTTP policy sync tied to the current exact socket.
  let abortPolicySync: (() => void) | null = null;
  const reconnectBackoff = createReconnectBackoff();
  // Machine identity conflict (Cloud 4409 device_in_use_elsewhere): the
  // socket that received the pre-close rejection frame, and whether the
  // slow identity retry is pending. Cleared once a connection is accepted.
  let identityRejectedSocket: WebSocket | null = null;
  let identityHold = false;
  // A receive-silence budget tolerates transient stalls; business frames and
  // heartbeat replies both prove the current receive direction. Registration
  // retains its own initial deadline. After a 4014 close the loser
  // must NOT redial — that steals serving right back.
  const {
    heartbeatIntervalMs = 5_000,
    heartbeatAckTimeoutMs = BRIDGE_RECEIVE_WAIT_MS,
    networkChangeTimeoutMs = 10_000,
    firstAckGraceMs = 30_000,
    replacedStandDownMs = 30_000,
    replacementProbeMs = BRIDGE_REPLACEMENT_PROBE_MS,
  } = opts.timings ?? {};
  // Whether the CURRENT socket has received at least one heartbeat_ack.
  // Reset on every adopt. A first ACK proves reachability, not stability.
  let connectionAcked = false;
  let probeAfterNetworkChange: (() => void) | undefined;
  let helloSent = false;
  let policySyncActive = false;
  let adoptedAtMs: number | null = null;
  let handshakeWatchdog: ReturnType<typeof setTimeout> | null = null;
  const clearHandshakeWatchdog = () => {
    if (handshakeWatchdog) clearTimeout(handshakeWatchdog);
    handshakeWatchdog = null;
  };
  let shellStarted = false; // local shell is started once, survives reconnects
  let rl: readline.Interface | null = null;
  let mirrorStarted = false; // pty mirror is started once, survives reconnects
  let mirrorRef: import("./pty-mirror.js").Mirror | null = null;
  let mirrorTermId = "";
  // Phone-injected input for the single-mirror pty. Splits "text\r" so the
  // engine TUI's paste detection can't swallow the submitting Enter (a long
  // CJK message + CR in one chunk lands in the composer unsubmitted; see
  // submit-guard.ts). Local keystrokes (mouseGuard) bypass this on purpose.
  const writeMirrorRemoteInput = createSubmitSafeWriter(
    (d) => mirrorRef?.writeInput(d) ?? false,
  );

  // Cloud hub: multiplexes phone-started managed PTYs onto this one cloud
  // connection. When opts.hub is set, it also listens on a local unix socket for
  // wrapped terminal shells.
  let hub: import("./hub.js").Hub | null = null;
  // Stop-proof observers for Nexting ptys (raw base64 cc_term_output).
  const ptyOutputListeners = new Set<(termId: string, dataBase64: string) => void>();
  let hubServer: { close: () => void } | null = null;

  // Engine-aware transcript source: a codex bridge reads/tails rollout files
  // under ~/.codex/sessions (its own line format); claude reads project jsonl.
  // An unreadable sealed identity omits the hello key (E2E unavailable); the
  // bridge keeps serving plaintext-policy sessions. The store logs the code.
  function helloE2EPublicKey(): string | null {
    try {
      return keyStore.publicKeyB64();
    } catch (error) {
      if (error instanceof E2EStorageError) return null;
      throw error;
    }
  }
  let e2eDeviceKeyPublished = false;
  let e2eDeviceKeyPublishInFlight: Promise<void> | null = null;
  function publishE2eDeviceKey(signal?: AbortSignal): Promise<void> {
    if (!e2eIsEnabled() || e2eDeviceKeyPublished) return Promise.resolve();
    if (!opts.bridgeId) {
      return Promise.reject(new Error("missing bridgeId for E2E key publish"));
    }
    if (e2eDeviceKeyPublishInFlight) return e2eDeviceKeyPublishInFlight;
    const cloudBase = cloudHttpBaseFromWsUrl(opts.url);
    const enginePath = isCodex ? "codex" : "cc";
    let task!: Promise<void>;
    task = (async () => {
      // Throws E2EStorageError (logged once by the store) before any request:
      // the readiness barrier stays shut and retries the read later.
      const publicKey = keyStore.publicKeyB64();
      const res = await bridgeFetch(`${cloudBase}/api/v1/${enginePath}/device-keys`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${opts.token}`,
          "x-bridge-id": opts.bridgeId!,
        },
        body: JSON.stringify({
          deviceId: opts.bridgeId,
          deviceKind: "bridge",
          publicKey,
          label: os.hostname(),
        }),
        signal,
      });
      try {
        if (!res.ok) {
          throw new Error(`device-key publish failed (${res.status})`);
        }
      } finally {
        await res.body?.cancel();
      }
      signal?.throwIfAborted();
      e2eDeviceKeyPublished = true;
    })().finally(() => {
      if (e2eDeviceKeyPublishInFlight === task) {
        e2eDeviceKeyPublishInFlight = null;
      }
    });
    e2eDeviceKeyPublishInFlight = task;
    return task;
  }
  if (isCodex) removeAllCodexMcpConfig(opts.home);
  const rawReadTranscriptFn = isCodex
    ? readCodexTranscript
    : readFullTranscript;
  const rawReadTranscriptWindowFn = isCodex
    ? readCodexTranscriptWindow
    : readCcTranscriptWindow;
  // Transcript hydration only needs the session's cwd. Do not call the full
  // Codex session discovery pipeline here: it enriches every recent rollout
  // and, when the managed app-server is unhealthy, can take 15s+ — longer than
  // the cloud transcript RPC timeout — leaving the phone retrying forever.
  const codexCwdCache = new Map<string, string>();
  const resolveCodexCwd = async (sessionId: string): Promise<string | null> => {
    if (!isCodex) return null;
    const cached = codexCwdCache.get(sessionId);
    if (cached) return cached;
    const file = await findCodexSessionFile(sessionId);
    if (!file) return null;
    try {
      const firstLine = await readFirstLine(file);
      const payload = JSON.parse(firstLine)?.payload;
      const cwd = typeof payload?.cwd === "string" ? payload.cwd : null;
      if (cwd) codexCwdCache.set(sessionId, cwd);
      return cwd;
    } catch {
      return null;
    }
  };
  const codexPatchActions = isCodex
    ? createCodexPatchActionService({
        readTranscript: (sessionId) => rawReadTranscriptFn(sessionId),
        resolveCwd: resolveCodexCwd,
      })
    : null;
  // Downloads trusted-media image URLs through the same private transport
  // the uploader uses so a Claude Code phone message's `![](url)`
  // can be rewritten to a local path the agent reads with Read — instead of a
  // curl that blocks on a permission prompt in a default-mode phone PTY.
  // Session routing captures a fresh fetch per operation; only scoped media
  // results are shared so a media_ready reread can fill its original slot.
  const historyMediaUploadCache: TranscriptMediaUploader["cache"] = new Map();
  const createMediaClients = (sessionId: string, allowUnboundControl = false) =>
    createSessionMediaClients({
      sessionId,
      networkEnabled: sessionNetworkEnabled,
      controlFetch: bridgeFetch,
      cache: historyMediaUploadCache,
      allowUnboundControl,
      captureFetch: (id) => sessionNetworkFetch(ws, id) as unknown as typeof fetch | undefined,
      bridgeUrl: opts.url,
      token: opts.token,
      engine,
      get e2eEnabled() { return e2eIsEnabled(); },
      fallbackIps: (opts.fallbackIps ?? []).filter(Boolean),
      cekProvider: (id) => {
        if (!e2eIsEnabled()) return null;
        return keyStore.hasCek(id) ? keyStore.cekFor(id) : null;
      },
    });
  // Default transport reuses its client; session routes capture a separate
  // binding per operation while the scoped upload-result cache is shared.
  const legacyMediaClients = createMediaClients("");
  const mediaForSession = (sessionId: string, allowUnboundControl = false) =>
    sessionNetworkEnabled ? createMediaClients(sessionId, allowUnboundControl) : legacyMediaClients;
  const readTranscriptFn = async (
    sessionId: string,
  ): Promise<TranscriptEntry[] | null> => {
    const { uploader } = mediaForSession(sessionId);
    const entries = await rawReadTranscriptFn(sessionId);
    return entries ? hydrateHistoryMedia(entries, sessionId, uploader) : null;
  };
  const hydrateHistoryMedia = (
    entries: TranscriptEntry[],
    sessionId: string,
    uploader: TranscriptMediaUploader,
    startIndex = 0,
    toolImages: "load" | "defer" = "defer",
  ): Promise<TranscriptEntry[]> => {
    // Text never waits for image uploads: rows carry placeholder metadata and
    // each finished variant wakes its absolute row with media_ready.
    const socket = ws;
    const keyGeneration = () => e2eIsEnabled()
      ? `e2e:${keyStore.currentRevision(sessionId)}`
      : "plaintext";
    const generation = keyGeneration();
    return hydrateTranscriptMedia(entries, uploader, sessionId, {
        waitForUploads: false,
        toolImages,
        uploadTimeoutMs: 30_000,
        maxCacheEntries: 256,
        startIndex,
        onUploadReady: (entryIndex) => {
          if (ws !== socket || socket?.readyState !== WebSocket.OPEN ||
              policyReadySocket !== socket || keyGeneration() !== generation) return;
          // Metadata-only wakeup: clients replace this already-loaded image
          // from a one-entry read; no append, cursor advance, or command replay.
          sendLiveFrame({
            type: "cc_event",
            sessionId,
            kind: "transcript_hint",
            payload: { reason: "media_ready", startIndex: entryIndex },
          });
        },
        cacheScope: {
          // Keys outlive the process (media-upload-store): scope them to the
          // Cloud account, not the device, so a re-paired Mac never reuses
          // another account's mediaId or signed URL.
          accountId: mediaAccountScope,
          sessionId,
          keyGeneration: generation,
        },
        // Claude Code user messages list their phone attachments; images
        // upload only from the dir this session's sends were localized into
        // (a phone-created session keeps its provisional dir).
        phoneAttachmentDirs: () =>
          isCodex ? [] : [sessionMediaDirPath("cc", ccMedia.key(sessionId))],
        // Images older bridges localized into the shared root (before
        // per-session dirs) stay readable within retention.
        ...(isCodex ? {} : { legacyPhoneAttachmentRoot: defaultMediaRoot() }),
      });
  };
  const readTranscriptWindowFn = async (
    sessionId: string,
    window: CodexTranscriptWindowOptions,
  ): Promise<CodexTranscriptWindowResult> => {
    const { uploader } = mediaForSession(sessionId);
    if (rawReadTranscriptWindowFn) {
      // Both engines now have a true byte-windowed reader (CC mirror of the
      // Codex rollout reader): only the lines covering the
      // requested window are read+parsed — opening a 26MB CC session no
      // longer whole-file reads. A CC index inconsistency falls back to the
      // full-read slice below (never silently wrong); Codex errors propagate
      // unchanged (its existing contract).
      try {
        const result = await rawReadTranscriptWindowFn(sessionId, window);
        return {
          ...result,
          entries: result.notFound
            ? []
            : await hydrateHistoryMedia(result.entries, sessionId, uploader, result.startIndex,
              toolImagesForWindow(window)),
        };
      } catch (err) {
        if (isCodex || window.historyFormat === 1) throw err;
        log(
          `cc windowed transcript read failed, falling back to full read: ${(err as Error).message}`,
        );
      }
    }
    // Full-read fallback: slice to the window FIRST, then hydrate media on
    // ONLY that slice. Before the slice-first fix, a CC open base64-hydrated
    // EVERY entry's media before slicing to the tail — so a big session made
    // the phone wait 5–10s just to show the last 2 turns.
    const entries = await rawReadTranscriptFn(sessionId);
    if (entries === null) {
      return { entries: [], startIndex: 0, total: 0, notFound: true };
    }
    const { from, end } = computeTranscriptWindow(entries, window);
    return {
      entries: await hydrateHistoryMedia(entries.slice(from, end), sessionId, uploader, from,
        toolImagesForWindow(window)),
      startIndex: from,
      total: entries.length,
      notFound: false,
    };
  };

  // Codex desktop-drive runtime: when the user's own desktop Codex.app is
  // running (its IPC socket exists + handshake done), phone turns run LIVE in the
  // desktop GUI over the local IPC bus instead of a spawned shadow app-server.
  // null for claude. Availability is re-checked per session at attach time; when
  // the desktop is closed the runtime reports unavailable. Independent execution
  // requires both current account proof and a new or proven CLI session.
  const codexSourceLocale = isCodex ? resolveCodexSourceLocale() : undefined;
  const codexAccountAdmissionMessage = codexSourceLocale === "zh"
    ? CODEX_ACCOUNT_UNVERIFIED_MESSAGE
    : CODEX_ACCOUNT_UNVERIFIED_MESSAGE_EN;
  const appOwnedCodexLink = false;
  // App-link configuration is not runtime availability. Every independent
  // worker must follow the current official login, including link fallback.
  const codexAccountFollower = isCodex ? new CodexAccountFollower({
    ledgerFile: path.join(bridgeCodexHomeDir(), `account-bindings-${compatibilityScope}.json`),
  }) : undefined;
  const readDesktopUnread = codexAccountFollower && createCodexSidebarUnreadReader(
    path.join(os.homedir(), ".codex", ".codex-global-state.json"),
    () => {
      const login = codexAccountFollower.current();
      return login.error ? null : login.account?.desktopReadIdentity ?? null;
    },
  );
  let projectedUnread: ReadonlySet<string> | undefined;
  const codexDesktop: CodexDesktopRuntime | null = isCodex
    ? createCodexDesktopRuntime({
        accountFollower: codexAccountFollower,
        env: opts.engineEnv,
        log,
        sourceLocale: codexSourceLocale,
        // Phone images are downloaded on this Mac and injected as image
        // inputs, same as the managed path.
        mediaFetch: bridgeFetch,
        mediaRenew: codexMediaRenew,
      })
    : null;

  // Codex adapter no longer writes any sidebar-recency state (the toucher is an
  // inert factory now — see codex-state-sync.ts). Kept wired so the adapter and
  // cleanup path (codexRecencyToucher?.stop()) stay symmetric with the rest of
  // the bridge; the factory is a no-op so the desktop's state_5.sqlite is safe.
  const codexRecencyToucher = isCodex
    ? createCodexRecencyToucher({ log })
    : null;
  // External-turn liveness probe: when a thread snapshot
  // reconciles as "active", that turn belongs to the Codex desktop app or a
  // terminal `codex resume` — our app-server child never receives its
  // turn/completed, so the adapter latched active forever and every phone send
  // queued silently. Ground truth is the rollout jsonl: Codex appends every
  // item of a live turn there, so a file untouched for EXTERNAL_TURN_STALE_MS
  // means the external turn ended (or its process died). Long silent tool runs
  // are the false-idle risk, hence the generous window + the adapter's
  // double-confirmation before it heals. "unknown" (no rollout / stat error)
  // never heals — the adapter just keeps polling.
  const EXTERNAL_TURN_STALE_MS = 60_000;
  const rolloutPathCache = new Map<string, string>();
  const codexExternalRuntimeProbe = async (
    threadId: string,
  ): Promise<"running" | "idle" | "unknown"> => {
    try {
      let file = rolloutPathCache.get(threadId) ?? null;
      if (!file) {
        file = await findCodexSessionFile(threadId);
        if (!file) return "unknown";
        rolloutPathCache.set(threadId, file);
      }
      const st = await fs.promises.stat(file);
      return Date.now() - st.mtimeMs >= EXTERNAL_TURN_STALE_MS
        ? "idle"
        : "running";
    } catch {
      // Cached path may have been archived/moved — re-walk next tick.
      rolloutPathCache.delete(threadId);
      return "unknown";
    }
  };
  // One Codex route selection owns BOTH the adapter and child decision. Before
  // this binding, each side probed Desktop independently; a socket flap between
  // those two probes could pair the Desktop line protocol with a managed
  // app-server child. The orchestrator also keeps an existing managed thread on
  // managed until an explicit checked handoff.
  // Phone send uses Desktop IPC when that thread is already hosted.
  // Managed resume requires both creation provenance and current-account proof.
  // A running Desktop turn is queued until the jsonl probe is idle.
  // Do not open -g to make the App catch a turn.
  const legacyClaudeCredentialEnv = isCodex ? {} : readLegacyClaudeCredentialEnv();
  const phoneCreatedCodexThreads = new Set<string>();
  const desktopRouteSnapshot = () =>
    codexDesktop?.routeSnapshot?.() ?? {
      available: codexDesktop?.isAvailable() ?? false,
      runtimeId: "desktop-ipc",
      connectionEpoch: 1,
    };
  const codexRouteSelect = codexDesktop
    ? createCodexEngineSelect({
        isAvailable: () => codexDesktop.isAvailable(),
        // New/resumed work cannot inherit a historical managed account merely
        // because its route is managed. The current official account owns the
        // user's selection; the independent runtime must prove that binding.
        canUseManagedAccount: canUseManagedCodexAccount,
        connectionEpoch: () => desktopRouteSnapshot().connectionEpoch,
        desktopRuntimeId: () => desktopRouteSnapshot().runtimeId,
        ownership,
        isThreadHosted: (threadId) =>
          codexDesktop.isThreadHosted(threadId),
        makeDesktopAdapter: () => codexDesktop.makeAdapter(),
        makeDesktopChild: (cwd) => codexDesktop.makeChild(cwd),
        // engineSpawn is initialized before any SessionRunner invokes this
        // closure. Keeping it lazy avoids moving the daemon/watchdog setup.
        fallbackSpawn: (command, args, o) => engineSpawn(command, args, o),
        fallbackAdapter: (approvalMode, effort, model, _resume, _route, _pref, serviceTier) =>
          createCodexAdapter({
            accountFollower: codexAccountFollower,
            coldStart: !fs.existsSync(resolveCodexStandalonePath()),
            mediaFetch: bridgeFetch,
            mediaRenew: codexMediaRenew,
            recencyToucher: codexRecencyToucher ?? undefined,
            sourceLocale: codexSourceLocale,
            externalRuntimeProbe: codexExternalRuntimeProbe,
            approvalMode,
            effort,
            model,
            serviceTier,
          }),
        onRouteDecision: (threadId, decision) =>
          log(
            `codex route thread=${threadId.slice(0, 8)} route=${decision.route} reason=${decision.reasonCode} lease=${decision.executionLeaseId?.slice(0, 8) ?? "-"}`,
          ),
        log,
      })
    : null;

  const codexObservationSource = createCodexObservationSource(
    sessionId => codexRouteSelect?.orchestrator.getLease(sessionId)?.runtimeKind,
  );

  // Claude Code phone media: every process hosting a session is granted
  // (`--add-dir`) the private dir that session's images are localized into.
  const ccMedia = createCcMediaKeys({
    onError: (error) => log(`cc media dir unavailable: ${error instanceof Error ? error.message : String(error)}`),
    // A phone-created session's provisional dir must survive a bridge restart,
    // or its first-turn images read as unavailable.
    ...(engine === "codex" ? {} : {
      aliasFile: path.join(defaultMediaRoot(), "cc-session-aliases.json"),
      keyDirExists: (key: string) => fs.existsSync(sessionMediaDirPath("cc", key)),
    }),
  });

  const adapterFactory: EngineAdapterFactory =
    engine === "codex"
      ? codexRouteSelect!.adapterFactory
      : (_mode, _effort, _model, resumeSessionId, routeSessionId) =>
          createClaudeAdapter({
            // Every bridge-launched CC process (phone-created turn, terminal
            // input converted to a send, resume) gets its session's dir.
            mediaDirs: (resumeId) => ccMedia.dirsFor(routeSessionId, resumeSessionId, resumeId),
          });

  // PTY turn-activity probe: watches wrapper-run terminals' output for the
  // engine TUI's "running marker" (e.g. "esc to interrupt") and emits
  // cc_event{kind:"term_turn", payload:{running}} transitions. Critically it
  // covers the Esc-before-output abort the session jsonl NEVER records —
  // running:false after 8s of marker silence stops the phone's spinner.
  // term_turn frames route through this indirection so the turn-summary
  // tailer (created after watchMgr below) can hook turn boundaries: on
  // running:false it emits the turn's closing assistant text as a pushOnly
  // transcript_append BEFORE the running:false frame, so the cloud's push
  // coalescer flushes with the preview text in hand. Until the tailer is
  // wired this is a plain passthrough.
  let routeTurnFrame: (m: Record<string, unknown>) => void = (m) =>
    sendLiveFrame(m);
  const turnProbe = createTurnProbe({
    // Do not call the stateful Codex route selector merely to fetch static TUI
    // markers: that would reserve a phantom "new" execution lease.
    markers: isCodex
      ? createCodexAdapter().runningMarkers
      : adapterFactory().runningMarkers,
    emit: (m) => routeTurnFrame(m),
  });
  // Honest delivery: a send_receipt only proves bytes reached the pty. For
  // claude, anchor every receipt-bearing phone input in the session jsonl —
  // no user_text entry within the window → delivery_outcome{stalled} so the
  // phone flips the bubble red instead of lying green. Codex has structured
  // app-server acks upstream; jsonl-watching is claude-only.
  const claudeNotifications = isCodex ? null : createClaudeNotificationTracker({
    findFile: (sessionId) => findSessionFile(sessionId),
    emit: (frame) => sendLiveFrame(frame),
    selfHostedInterruptProof: selfHostedProfileEnabled(),
  });
  const deliveryConfirm = isCodex
    ? null
    : createDeliveryConfirm({
        isRunning: (termId) => turnProbe.isRunning(termId),
        findFile: (sessionId) => findSessionFile(sessionId),
        emit: (m) => routeTurnFrame(m),
      });
  const promptDeliveryVersions = new Map<string, number>();
  const promptDetector = createPromptDetector({
    emit: (m) => {
      const termId = String(m.termId ?? "");
      const version = (promptDeliveryVersions.get(termId) ?? 0) + 1;
      promptDeliveryVersions.set(termId, version);
      const sessionId = typeof m.termId === "string" ? termSessionIds.get(m.termId) : undefined;
      if (m.type === "cc_term_prompt" && sessionId && claudeNotifications) {
        void claudeNotifications.refresh(sessionId).then(active => {
          if (promptDeliveryVersions.get(termId) === version) sendLiveFrame({ ...m, ...(active ?? {}) });
        });
      } else sendLiveFrame(sessionId ? { ...m, sessionId } : m);
    },
    // Lets answerAsk drive multi-step AskUserQuestion menus (multiSelect toggles,
    // `→` to advance, Enter to submit). injectTermInput is hoisted below.
    inject: (termId, data) => injectTermInput(termId, data),
    // Captures a permission box we failed to parse (would otherwise freeze the
    // turn with no phone prompt) so an unrecognized TUI shape is fixable from
    // real evidence.
    log: (m) => log(`[prompt-detector] ${m}`),
  });

  function injectTermInput(termId: string, data: string) {
    if (hub && hub.activeTermIds().includes(termId)) {
      hub.handleCloud({ type: "cc_term_input", termId, data });
      return true;
    } else if (termId === mirrorTermId) {
      return writeMirrorRemoteInput(data);
    }
    return false;
  }

  const answerTermControl = createTermControlResponder({
    sessionForTerm: termId => termSessionIds.get(termId),
    answer: (termId, promptId, index) => promptDetector.answer(termId, promptId, index),
    answerAsk: (termId, promptId, answers) => promptDetector.answerAsk(termId, promptId, answers),
    inject: injectTermInput,
  });

  // Transcript push: followers survive WS reconnects. A frame fired while the
  // link is down is dropped — but the send reports that (returns false) so a
  // transcript_append rolls back its tail state and the next poke re-emits it
  // (transcript-watcher.ts); the phone also self-heals via the per-frame `total`
  // cursor and the watch_ok{entryCount} heartbeat on the next re-watch.
  const watchMgr: ReturnType<typeof createWatchManager> = createWatchManager(
    (m) => {
      if (ws?.readyState === WebSocket.OPEN && policyReadySocket === ws) {
        sendLiveFrame(m);
        return true;
      }
      // Cloud is not ready: the local channel still gets the frame, but keep
      // reporting the drop so the Cloud tail rolls back and re-emits later.
      localChannel?.publish(splitQuestionReplyAppend(m).frame);
      return false;
    },
    {
      log,
      findFile: isCodex ? findCodexSessionFile : undefined,
      parse: isCodex ? parseCodexTranscript : undefined,
      nativeFrames: isCodex ? codexNotificationTerminals : claudeModelFrames,
      watchFrames: isCodex ? undefined : claudeModelFramesFromFile,
      transform: (entries, sessionId, startIndex) =>
        hydrateHistoryMedia(entries, sessionId, mediaForSession(sessionId).uploader, startIndex),
      countEntries: isCodex ? countCodexTranscriptEntries : undefined,
      indexPersistDir: isCodex ? codexProjectionIndexDir() : ccFollowerIndexDir(),
    },
  );
  watchMgrRef = watchMgr;

  // Turn-end summary push: when a turn finishes (term_turn running:false) on a
  // session NOBODY is following, tail the jsonl increment for the closing
  // assistant text and emit it as a pushOnly transcript_append BEFORE the
  // running:false frame — the cloud's push coalescer then flushes the "turn
  // done" APNs with the engine's actual closing words as the preview.
  const turnSummary = createTurnSummaryTailer({
    findFile: (id) =>
      isCodex ? findCodexSessionFile(id) : findSessionFile(id),
    parse: isCodex ? parseCodexTranscript : parseTranscript,
    emit: (frame) => sendLiveFrame(frame),
    isFollowed: (id) => watchMgr.has(id),
    log,
  });
  routeTurnFrame = (m) => {
    if (m.kind !== "term_turn") {
      sendLiveFrame(m);
      return;
    }
    const sessionId = String(m.sessionId ?? "");
    const running = Boolean(
      (m.payload as { running?: boolean } | undefined)?.running,
    );
    if (running) {
      turnSummary.turnStart(sessionId); // idempotent under heartbeat re-emits
      sendLiveFrame(m);
      return;
    }
    // running:false — summary first, turn frame second, ALWAYS both. The
    // ordering is what lets the cloud coalescer see the preview text before
    // the flush trigger; a tailer failure must never eat the turn signal.
    void turnSummary.turnEnd(sessionId).finally(() => {
      sendLiveFrame(m);
      if (turnFrameEndsExecution(m)) {
        watchMgr.releaseExecution(sessionId);
      }
    });
  };

  let handler: ReturnType<typeof makeBridgeHandler>;

  // A binding revocation (a `*_bridge_revoked` frame OR a 4012 close) is
  // TERMINAL — stop reconnecting, print the pinned message, and let the CLI clear
  // the local token + bridgeId. Idempotent (frame and 4012 close often both fire).
  const revokedFrameType =
    engine === "codex" ? "codex_bridge_revoked" : "cc_bridge_revoked";
  const updateFrameType = engine === "codex" ? "codex_update" : "cc_update";
  const pendingFrameType =
    engine === "codex" ? "codex_bridge_pending" : "cc_bridge_pending";
  let terminalRevokeHandled = false;
  function handleTerminalRevoke(rejection: CloudRejection = "binding_revoked"): void {
    if (terminalRevokeHandled) return;
    terminalRevokeHandled = true;
    stopped = true; // suppress reconnect backoff in ws.on("close")
    void controlPlane.close().catch(() => {});
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    reportTransportState({ state: "revoked", rejection });
    void busRelay?.close();
    log(
      "This Mac was removed from your Nexting account. Re-run the installer to reconnect.",
    );
    // TERMINAL teardown: the binding is gone (the user took over on another Mac /
    // logged out), so remote-attached runners must stop here — this is the one
    // place a disconnect legitimately kills them, NOT the transient cleanup path.
    attachMgr.stopRemote();
    try {
      opts.onTerminalRevoke?.();
    } catch {
      /* clearing config is best-effort */
    }
  }

  // v2 remote-control: owns live engine children for attached sessions.
  const bin = engine === "codex" ? resolveCodexBin() : resolveClaudeBin();
  log(`${engine} binary: ${bin}`);
  if (isCodex) {
    log(`codex standalone app-server: ${resolveCodexStandalonePath()}`);
    log(`codex app-server control socket: ${resolveCodexControlSocketPath()}`);
  }
  if (controlPlane.proxyUrl) log("control connection uses its dedicated proxy");
  // Per-session MCP wiring. This distribution has no device-tool server or bus
  // relay (mcp-config.ts / bus-relay.ts return none), so engine children get no
  // extra MCP server; the wiring only feeds the runners' cleanup paths.
  const busRelay = opts.token
    ? createLazyBusRelay({
        cloudUrl: cloudHttpBaseFromWsUrl(opts.url),
        token: opts.token,
        engine: isCodex ? "codex" : "cc",
        log,
        home: opts.home,
      })
    : undefined;
  if (busRelay) {
    const scrubbed = scrubLegacyBusTokenConfigs({ home: opts.home });
    if (scrubbed.removedFiles > 0 || scrubbed.strippedCodexBlocks > 0) {
      log(`scrubbed legacy device-proxy configs files=${scrubbed.removedFiles} codexBlocks=${scrubbed.strippedCodexBlocks}`);
    }
  }
  const mcpWiring = opts.token
    ? {
        cloudUrl: cloudHttpBaseFromWsUrl(opts.url),
        busToken: opts.token,
        ...(opts.home ? { home: opts.home } : {}),
        ...(busRelay ? { relay: busRelay } : {}),
      }
    : undefined;

  // Engine children inherit this process's env PLUS opts.engineEnv (proxy/locale
  // the launchd daemon doesn't have but the user's terminal claude relies on).
  // Daemon liveness guard: the official Codex daemon is pid-backed (dies on
  // reboot / Codex.app update, silently). No patrol timer — liveness is
  // checked only at real moments (cloud connect below; the send/session
  // paths self-heal on their own), never while a managed turn runs, and a
  // check verdict alone never kills a process: a false "dead" costs one
  // idempotent `daemon start` kick and nothing more.
  // attachMgr/turnProbe do not exist yet; the holder stays false until the
  // real check is wired below (bridge startup == no managed turns anyway).
  let managedBusyRef: () => boolean = () => false;
  // An unknown Codex egress refuses every Codex start. Log the transition
  // once (category only); each send's refused stdio child carries the
  // message to the phone / Nexting AI right away instead of a generic error.
  let codexEgressRefused = "";
  const onCodexEgressRefused = (egress: UnknownEngineEgress) => {
    const state = `${egress.evidence}:${egress.reason}`;
    if (state === codexEgressRefused) return;
    codexEgressRefused = state;
    log(`codex starts refused until the user's Codex egress is known: ${describeEngineEgress(egress)}`);
  };
  const codexDaemonGuard = isCodex && !appOwnedCodexLink && !codexAccountFollower
    ? startCodexDaemonWatchdog({
        env: opts.engineEnv,
        log,
        onEgressRefused: onCodexEgressRefused,
        isBusy: () => managedBusyRef(),
        listLeftoverPids: () => listManagedDaemonListenerPids({ socketPath: resolveCodexControlSocketPath() }),
      })
    : undefined;
  const managedNetworkRoutes = new Set<{ sessionId: string }>();
  const engineSpawn: SpawnFn = isCodex
    ? createCodexDaemonSpawn({
        spawn: opts.codexSpawnForTesting,
        externalAuth: Boolean(codexAccountFollower),
        env: opts.engineEnv,
        log,
        onEgressRefused: onCodexEgressRefused,
      })
    : (command, args, o) => {
        const launch = o.env ? null : providerLaunchForResume(o.resumeSessionId);
        const providerEnv = o.env ?? launch!.extraEnv;
        const settingsPaths = networkSettings(args);
        const egress = resolveAgentEgress(settingsPaths, {
          env: providerEnv,
          settingsPath: settingsPaths[0],
          source: launch?.source,
        });
        log(describeEngineEgress(egress));
        if (!egress.ok) return egressRefusedChild(egress);
        const env = applyEngineEgress({
          ...process.env,
          ...(opts.engineEnv ?? {}),
          ...legacyClaudeCredentialEnv,
          ...providerEnv,
        }, egress);
        const routeSessionId = o.routeSessionId ?? o.resumeSessionId;
        let launchRoute = routeSessionId ? discoverSessionNetworks?.routeFor(routeSessionId) : undefined;
        if (routeSessionId && discoverSessionNetworks) {
          launchRoute = discoverSessionNetworks.register(routeSessionId, launchRoute?.runtimeInstanceId ?? randomUUID(), env, { cwd: o.cwd, settingsArgs: networkSettings(args) });
          refreshSessionNetwork(ws);
        }
        const child = spawnEngine(command, args, {
          cwd: o.cwd,
          stdio: ["pipe", "pipe", "pipe"],
          env,
        }) as unknown as ChildLike;
        if (launchRoute && routeSessionId) {
          const launch = launchRoute;
          const forgetOwner = child.pid ? discoverSessionNetworks?.recordOwner(routeSessionId, launch.runtimeInstanceId, child.pid) : undefined;
          const route = { sessionId: routeSessionId };
          managedNetworkRoutes.add(route);
          child.on("exit", () => {
            forgetOwner?.();
            managedNetworkRoutes.delete(route);
          });
          bindNetworkExecutionFence(child, () => {
            if (!sessionNetworkEnabled) return true;
            const current = discoverSessionNetworks?.routeFor(route.sessionId);
            return !!current && !current.unavailable && current.channelId === launch.channelId && current.runtimeInstanceId === launch.runtimeInstanceId;
          });
        }
        return child;
      };
  const codexDesktopStateSpawn = isCodex
    ? createCodexDesktopStateSpawn(opts.engineEnv)
    : null;
  const claudeSessionTitleWriter = isCodex
    ? null
    : createClaudeSessionTitleWriter();
  const codexSessionTitleWriter = isCodex
    ? createCodexThreadTitleWriter({
        spawn: codexDesktopStateSpawn!,
      })
    : null;
  const codexSidebarActionWriter = isCodex
    ? createCodexSidebarActionWriter({
        spawn: codexDesktopStateSpawn!,
        homedir: os.homedir(),
      })
    : null;

  // Egress audit: categories only — never a proxy URL, host or credential.
  // Mixing one account across the user's exit and a different bridge exit is
  // an account-ban risk, so Claude children re-resolve at every spawn and an
  // unknown egress refuses the start (engine-egress.ts).
  if (isCodex) {
    log(
      "engine egress: Codex official app-server owns model traffic (desktop Codex app-server env); Nexting bridge only speaks local app-server JSON-RPC",
    );
  } else {
    log(`${describeEngineEgress(resolveAgentEgress())} (startup check)`);
  }

  // Per-session attach spawn: desktop-aware for codex (a driver-backed child for
  // EXISTING sessions when the desktop is available, else the daemon spawn). NEW
  // sessions always use the daemon spawn — the desktop child can't emit
  // system_init at attach (see shouldDriveDesktop), so a new session driven there
  // 504s on the cloud attach. Must agree with adapterFactory's per-session choice
  // above. Scoped to attach-manager ONLY — the read-only codexThreadSource
  // (thread/list) child below keeps the plain daemon spawn.
  const attachSpawn: SpawnFn = codexRouteSelect?.spawn ?? engineSpawn;

  function recoverWorkspaceRoutingAuth(payload: Record<string, unknown>): void {
    if (!isCodex || appOwnedCodexLink || codexAccountFollower) return;
    const evidence = typeof payload.message === "string" ? payload.message : "";
    if (!/workspace routing discovery unauthorized/i.test(evidence)) return;
    const authRefresh = refreshBridgeOwnedAuthFromDesktopDetailed({
      realCodex: path.join(os.homedir(), ".codex"),
      bridgeHome: bridgeCodexHomeDir(),
    });
    log(
      `[codex-bridge] workspace-routing auth expiry auth_refresh=${authRefresh.reason} same_account=${authRefresh.sameAccount} replaced=${authRefresh.replaced}; applies to future runtimes, existing sessions preserved`,
    );
    // A credential failure in one session gives no authority to restart the
    // shared daemon. Keep other sessions and socket owners alive.
  }

  // Desktop questions/approvals on threads driven at the desk reach the phone
  // here; a phone-started runner forwards its own. All answers come here.
  const codexObservedControls = codexDesktop
    ? createCodexDesktopObservedControls({
      respondToControl: (request) => codexDesktop.respondToControl(request),
      hasRunner: (sessionId) => attachMgr.hasRunner(sessionId),
      currentOwner: (sessionId) => codexDesktop.currentObservation(sessionId).ownerId,
      cwd: (sessionId) => resolveCodexCwd(sessionId),
      send: (frame) => sendLiveFrame(frame),
    })
    : null;
  /** Self-hosted occupancy of Claude sessions by other local processes.
   * Snapshots reuse a result younger than one second; a mutation always
   * re-reads so a just-opened terminal is never missed. */
  let claudeElsewhereCache: { at: number; ids: Set<string> } | null = null;
  function claudeActiveElsewhereNow(maxAgeMs = 0): Set<string> {
    const now = Date.now();
    if (claudeElsewhereCache && now - claudeElsewhereCache.at <= maxAgeMs) return claudeElsewhereCache.ids;
    const ids = claudeSessionsActiveElsewhere({ sessionsDir: opts.harnessSessionsDir });
    claudeElsewhereCache = { at: now, ids };
    return ids;
  }
  // A requested id or a PTY hello is not a creation receipt. Only a new
  // --session-id child reporting that id can establish ownership. A later
  // in-terminal /resume is relay-only and cannot confer rights on another id.
  const pendingCliCreates = new Map<string, string>();
  function reconcileHubPtySessions(): Array<{ termId: string; sessionId?: string }> {
    const current = hub;
    if (!current || isCodex) return [];
    return reconcilePtySessions({
      terms: current.ptyTerms(),
      live: loadLiveHarnessSessions(
        opts.harnessSessionsDir ?? defaultHarnessSessionsDir(),
        isPidAlive,
      ),
      parentOf: processParentLookup(),
      rebind: (termId, sessionId) => {
        const requested = pendingCliCreates.get(termId);
        if (requested) {
          pendingCliCreates.delete(termId);
          if (requested === sessionId && managedTermProcessFences.get(termId)?.()) {
            try { ownership.created(sessionId); }
            catch { log("Could not record CLI creation. Future resume disabled."); }
          }
        }
        if (current.rebindTermSession(termId, sessionId)) {
          log(`pty session moved: ${termId} → ${sessionId.slice(0, 8)}`);
        }
      },
    });
  }

  const onRunnerExit = (id: string) => {
    void notifySnapshotProcessExited(id).catch(() => log("snapshot exit unavailable"));
  };
  const attachMgr = createAttachManager({
    ownership,
    canForward: (id) => codexDesktop?.isThreadHosted(id) === true,
    getTrustedAdmissionState: opts.getTrustedAdmissionState,
    consumeAdmission: opts.consumeAdmission ?? createAdmissionConsumer(bridgeStateDir(opts.home ?? os.homedir())),
    send: (frame) => {
      const event = frame as { type?: string; kind?: string };
      if (event.type === "cc_event" && event.kind === "tui_inject") return;
      sendLiveFrame(frame);
      if (event.type === "cc_event" && event.kind === "term_turn") {
        // The attach manager updates its running set in the same callback.
        queueMicrotask(() => { void pushSnapshot(false, undefined, true); });
      }
    },
    ...(!isCodex ? {
      // Phone/Next sends into a session this hub hosts take the same
      // cc_term_input path (and receipt) as /cc/term/input. hub is created
      // below; both are read lazily per send.
      // Verified against each pty child's own sessions record: an in-TUI
      // /resume or /clear moves the child to another conversation.
      ptyTermsForSession: (sessionId: string) =>
        reconcileHubPtySessions()
          .filter((term) => term.sessionId === sessionId)
          .map((term) => term.termId),
      ptyInputBlocker: (termId: string) =>
        ptyInputBlocker({
          activePrompt: promptDetector.hasActivePrompt(termId),
          rawOutput: promptDetector.rawOutput(termId),
          checkComposer: !managedTerms.has(termId),
        }),
      sendPtyInput: (frame) => hub
        ? hub.inputAndAwaitReceipt(frame)
        : Promise.resolve(undefined),
      interruptPty: (sessionId: string, fenceSource: Record<string, unknown>) =>
        interruptNextingPty({
          terms: () => hub?.ptyTermIdsForSession(sessionId) ?? [],
          writeEscape: (termIds) => hub?.writeKey(termIds, "\x1b", fenceSource),
          probeState: (termId) => turnProbe.latchedState(termId),
          onOutput: (listener) => {
            ptyOutputListeners.add(listener);
            return () => ptyOutputListeners.delete(listener);
          },
        }),
    } : {}),
    ...(isCodex && codexDesktop ? { interruptHosted: async (sessionId: string, expectedTurnId?: string) => {
      if (!codexObservationSource.interruptDesktop(sessionId) || !codexDesktop.isThreadHosted(sessionId)) return false;
      await codexDesktop.interruptTurn(sessionId, expectedTurnId);
      return true;
    } } : {}),
    spawn: attachSpawn,
    adapterFactory,
    engine,
    mcp: mcpWiring,
    allowRemoteAttach: true,
    sessionCreationRequiresReadyAck: e2eIsEnabled(),
    onSessionRekey: isCodex
      ? (oldId, newId) => {
          phoneCreatedCodexThreads.add(newId);
          // An encrypted atomic create starts under `new:<intentId>`. Preserve
          // the phone-originated CEK when Codex assigns the canonical thread id.
          const { runtimeMoved, keyMoved, keyError } = rekeyCodexSession({
            encryptionEnabled: e2eIsEnabled(),
            moveRuntime: () => codexRouteSelect?.rekey(oldId, newId) ?? false,
            moveKey: () => keyStore.rekey(oldId, newId, { retainSource: selfHostedProfileEnabled() }),
          });
          if (!runtimeMoved) {
            log(`codex lease rekey rejected old=${oldId} new=${newId.slice(0, 8)}`);
          }
          codexObservationSource.rekey(oldId, newId);
          void watchMgr
            .rekeyExecution(oldId, newId)
            .catch((error) =>
              log(
                `execution watch rekey failed ${oldId.slice(0, 8)}→${newId.slice(0, 8)}: ${(error as Error).message}`,
              ),
            );
          if (keyError) {
            log(`e2e canonical CEK rekey failed: ${safeE2EDiagnostic(keyError)}`);
          }
          if (keyMoved) {
            // Do not wait for the next 15s snapshot. Persist a phone-wrapped
            // canonical CEK now so an app killed after submit can recover the
            // key from the cloud instead of rendering ciphertext on restart.
            void uploadNewSessionCeks([{ sessionId: newId }]).catch((err) =>
              log(`e2e canonical CEK upload failed: ${(err as Error).message}`),
            );
          }
        }
      : (oldId, newId) => {
          ccMedia.rekey(oldId, newId);
          discoverSessionNetworks?.rekey(oldId, newId);
          for (const route of managedNetworkRoutes) if (route.sessionId === oldId) route.sessionId = newId;
          refreshSessionNetwork(ws);
          keyStore.rekey(oldId, newId);
        },
    assertAccountAdmission: isCodex
      ? (sessionId) => codexRouteSelect?.assertAccountAdmission(sessionId)
      : undefined,
    accountAdmissionMessage: isCodex ? codexAccountAdmissionMessage : undefined,
    appLinkAdmissionMessage: isCodex ? (codexSourceLocale === "zh"
      ? CODEX_APP_LINK_UNAVAILABLE_MESSAGE : CODEX_APP_LINK_UNAVAILABLE_MESSAGE_EN) : undefined,
    onDispatchStarted: (sessionId) => {
      codexRouteSelect?.noteDispatchStarted(sessionId);
      return watchMgr
        .retainExecution(sessionId)
        .catch((error) =>
          log(
            `execution watch retain failed ${sessionId.slice(0, 8)}: ${(error as Error).message}`,
          ),
        );
    },
    onRuntimeFrame: (sessionId, frame) => {
      if (frame.type === "event" && frame.kind === "codex_observation") codexObservationSource.noteManaged(sessionId);
      codexRouteSelect?.noteFrame(sessionId, frame);
      if (frame.type === "event" && frame.kind === "auth_expired") {
        recoverWorkspaceRoutingAuth(frame.payload);
      }
      if (frame.type === "event" && turnFrameEndsExecution(frame)) {
        watchMgr.releaseExecution(sessionId);
      }
    },
    healMuteManagedDaemon: isCodex && !appOwnedCodexLink
      ? async () => {
          // Only the failed new-thread initialization can retry via the already
          // admitted isolated runtime. No PID-file kill, socket unlink or replay
          // of an accepted turn; existing daemon sessions remain untouched.
          log("[codex-bridge] mute managed daemon preserved; new-session retry uses isolated stdio");
          return "stdio";
        }
      : undefined,
    desktopOwnerLost: isCodex
      ? (threadId) => {
          const lost = codexRouteSelect?.desktopOwnerLost(threadId) === true;
          if (lost) log(`codex relay disconnected thread=${threadId.slice(0, 8)} reason=desktop_owner_lost`);
          return lost;
        }
      : undefined,
    ...(codexObservedControls ? { replyObservedControl: codexObservedControls.reply } : {}),
    runtimeRouteEvidence: codexRouteSelect
      ? (sessionId) => {
          const route = codexRouteSelect.routeFor(sessionId);
          if (
            (route.route !== "desktop" && route.route !== "managed") ||
            !route.runtimeId ||
            !route.executionLeaseId
          ) {
            return undefined;
          }
          return {
            runtimeKind: route.route,
            runtimeId: route.runtimeId,
            executionLeaseId: route.executionLeaseId,
            ...(route.connectionEpoch !== undefined
              ? { connectionEpoch: route.connectionEpoch }
              : {}),
          };
        }
      : undefined,
    // A first E2E send cannot wait for a post-turn snapshot: publish the new
    // session's CEK as soon as system_init reveals its canonical id.
    onSessionCreated: (realId) => {
      void retrySessionCekUpload(
        realId,
        (sessionIds) =>
          uploadNewSessionCeks(
            sessionIds.map((sessionId) => ({ sessionId })),
          ).then(() => undefined),
        sessionWrapsReady,
      ).then(
        (ready) => {
          sendLiveFrame({
            type: "cc_event",
            sessionId: realId,
            kind: "e2e_key_ready",
            payload: { ok: ready },
          });
        },
        () => {
          sendLiveFrame({
            type: "cc_event",
            sessionId: realId,
            kind: "e2e_key_ready",
            payload: { ok: false },
          });
        },
      );
    },
    // Phone-created sessions stay on the managed app-server. Sidebar
    // registration is best-effort and must not transfer the send lease:
    // handoffToDesktop made the next send open ChatGPT.app and fail with
    // a sticky "desktop is not hosting" banner.
    onNewSessionReady:
      codexDesktop
        ? (realId) => {
            return registerNewCodexSessionInSidebar(
              realId,
              phoneCreatedCodexThreads,
              (id) => codexDesktop.registerInSidebar(id),
            );
          }
        : undefined,
    // Session data syncs through jsonl + SSE onto the phone paper.
    // Ordinary turn completion never opens the App. Only a newly created
    // task is registered once above, after its first turn has ended.
    onManagedTurnStart: (id, cwd) => {
      if (!fullyStopped) sessionSnapshotService().notifyManagedTurnStarted(id, cwd);
    },
    onManagedSessionRekey: (oldId, newId) => {
      if (!fullyStopped) snapshots?.notifySessionRekey(oldId, newId);
    },
    onManagedTurnComplete: id => {
      if (!fullyStopped) snapshots?.notifyManagedTurnCompleted(id);
    },
    onClaudeRunnerExit: onRunnerExit,
    onCodexRunnerExit: onRunnerExit,
  });

  const managedTerms = new Map<string, ManagedTerm>();
  const managedTermSessions = new Map<string, string>();
  const managedTermProcessFences = new Map<string, () => boolean>();
  // Hard cap on concurrent phone-started PTYs (see the cc_term_start guard).
  const MANAGED_TERMS_MAX = Math.max(
    1,
    Number(process.env.NEXTING_MANAGED_TERMS_MAX) || 32,
  );

  // Manual session-title overrides for LOCAL terminal tabs (Ghostty): a phone
  // rename must rewrite the running claude's OSC auto-titles. Shim terms are
  // routed by the hub, which owns their reg-frame sessionId binding
  // (sendTitleForSession + pendingTitleFor replay on re-register). The mirror
  // term never joins the hub, so its binding is tracked here directly.
  const mirrorTabTitle = createTabTitleFilter();
  let mirrorSessionId: string | undefined;
  const writeMirrorTitle = (title: string) => {
    const seq = mirrorTabTitle.apply(title);
    if (seq) process.stdout.write(seq);
  };
  const bindMirrorSession = (sessionId?: string) => {
    if (!sessionId) return;
    mirrorSessionId = sessionId;
    const title = tabTitleSync.overrideFor(sessionId);
    if (title) writeMirrorTitle(title);
  };
  const adoptedHarnesses = new Map<
    string,
    { termId: string; pid: number; stop: () => void }
  >();
  const hostedFromHub = new Set<string>();
  const isPidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  // Claude Code background-subagent roster for the phone panel (CC only).
  // Liveness is the CLI's own pid registry: a session without a live Claude
  // process cannot have running agents, whatever its jsonl last said.
  const subagentRoster = isCodex
    ? null
    : createCCSubagentRosterTracker({
        send: (m) => sendLiveFrame(m),
        findFile: (id) => findSessionFile(id),
        liveness: (sessionId) => {
          const dir = opts.harnessSessionsDir ?? defaultHarnessSessionsDir();
          if (!fs.existsSync(dir)) return { alive: true };
          const record = loadLiveHarnessSessions(dir, isPidAlive).find(
            (row) => row.sessionId === sessionId,
          );
          return record
            ? { alive: true, processStartedAtMs: record.startedAt }
            : { alive: false };
        },
        log,
      });

  const tabTitleSync = createTabTitleSync({
    applyToSession: (sessionId, title) => {
      hub?.sendTitleForSession(sessionId, title);
      if (mirrorSessionId === sessionId) writeMirrorTitle(title);
    },
  });
  // A hand-renamed Ghostty tab becomes this session's custom-title through
  // the same native writer + ack bookkeeping a phone rename uses.
  const claudeTabRenameWatch = claudeSessionTitleWriter && !claudeSelfhostProfile(opts.engineEnv)
    ? createClaudeTabRenameWatch({
        log,
        surfaceForSession: createClaudeSurfaceResolver({
          sessionsDir: opts.harnessSessionsDir ?? defaultHarnessSessionsDir(),
          isPidAlive,
        }),
        rename: async ({ sessionId, title }) => {
          const result = await claudeSessionTitleWriter.rename({ sessionId, title });
          titleRevisionTracker.remember(result);
          tabTitleSync.applyRename(sessionId, result.title);
          // The write landed; a publish miss is healed by the next snapshot.
          void pushSnapshot(true).catch(() => undefined);
        },
      })
    : null;

  hub = createHub({
    // Guard readyState: a shell can register while the cloud WS is still
    // CONNECTING / mid-reconnect; ws.send() throws if not OPEN. Drop here and
    // rely on resyncToCloud() (on open) to re-announce every term.
    onCloudSend: (m) => {
      // Feed the turn probe BEFORE the readyState guard — probe state must
      // keep tracking pty output even while the cloud link is down.
      if (m.type === "cc_term_hello") {
        const sessionId =
          typeof m.sessionId === "string" ? m.sessionId : undefined;
        turnProbe.noteTermHello(String(m.termId), sessionId);
        promptDetector.noteTermHello(String(m.termId), sessionId);
      } else if (m.type === "cc_term_output") {
        turnProbe.noteOutput(String(m.termId), String(m.data ?? ""));
        promptDetector.noteOutput(String(m.termId), String(m.data ?? ""));
        for (const listener of ptyOutputListeners) listener(String(m.termId), String(m.data ?? ""));
      } else if (m.type === "cc_term_bye") {
        turnProbe.noteTermBye(String(m.termId));
        promptDetector.noteTermBye(String(m.termId));
        deliveryConfirm?.noteTermBye(String(m.termId));
      }
      sendFrame(m);
    },
    onInputConfirmed: (info) => deliveryConfirm?.arm(info),
    onTermsChanged: (terms) => {
      hostedFromHub.clear();
      for (const term of terms) {
        if (term.sessionId) hostedFromHub.add(term.sessionId);
      }
      opts.onManagedTermsChanged?.(terms);
    },
    // A (re-)registering shim may own a session with a known manual title —
    // the hub replays it as a title frame on reg.
    pendingTitleFor: (sessionId) => tabTitleSync.overrideFor(sessionId),
  });
  if (opts.hub) {
    hubServer = startHubServer(hub, opts.hub.socketPath, log, state => {
      observation.set("local", state === "listening" ? "ready" : state === "closed" ? "stopped" : "failed", state === "listening" ? "LOCAL_READY" : "LOCAL_UNAVAILABLE");
    });
  }

  // Codex session lists come from the long-lived read-only thread/list child
  // (origin/openIn/appChat/titles); on any failure it returns null and we fall
  // back to the disk scan so the snapshot never goes dark.
  const codexThreadSource = isCodex
    ? createCodexThreadSource({
        log,
        spawn: codexDesktopStateSpawn!,
        controlSocketPath: controlSocketForCodexSidebarQuery(
          resolveCodexControlSocketPath(),
          bridgeCodexHomeDir(),
        ),
        // Phone turns run in the isolated managed home; read its recency
        // (read-only, never ~/.codex) so phone activity orders the sidebar.
        readManagedRecency: () =>
          readManagedRecency(path.join(bridgeCodexHomeDir(), "state_5.sqlite")),
        isPickerVisibleCwd: isPickerVisibleManagedCwd,
      })
    : null;
  codexTitleSync = codexThreadSource ? createCodexSessionTitleSync({
    read: (id) => codexThreadSource.readTitle(id),
    changed: () => { void pushSnapshot(false, undefined, true); },
  }) : null;
  let latestSessionListHealth: CodexSessionListHealth | undefined;
  let lastGoodCodexSessions: SessionInfo[] | null = null;
  let lastGoodCodexSessionsAtMs: number | null = null;
  let snapshotInFlight = false;
  let snapshotStartedAtMs: number | null = null;
  const sessionsRoot = isCodex
    ? path.join(os.homedir(), ".codex", "sessions")
    : path.join(os.homedir(), ".claude", "projects");
  let ccSubagentRegistry: CCSubagentRegistry | null = null;
  let ccSubagentLaneService: CCSubagentLaneService | null = null;
  let ccSubagentPreflightReady = false;
  const registryManifestPath = ccSubagentRegistryManifestPath();
  const generationManifestDirectory = path.join(bridgeStateDir(os.homedir()),
    "cc-subagent-manifests",
  );
  const ensureCCSubagentLaneReady = (): boolean => {
    if (isCodex) return false;
    if (ccSubagentRegistry && ccSubagentLaneService) {
      return ccSubagentPreflightReady;
    }
    try {
      preflightCCSubagentLane({
        allowedProjectRoot: sessionsRoot,
        registryManifestPath,
        generationManifestDirectory,
      });
      const registry = ccSubagentRegistry ?? defaultCCSubagentRegistry();
      const laneService = createCCSubagentLaneService({
        registry,
        allowedProjectRoot: sessionsRoot,
        manifestDirectory: generationManifestDirectory,
        send: sendFrame,
        isEnabled: e2eIsEnabled,
      });
      ccSubagentRegistry = registry;
      ccSubagentLaneService = laneService;
      ccSubagentPreflightReady = true;
      return true;
    } catch (error) {
      ccSubagentPreflightReady = false;
      log(`subagent lane unavailable: ${(error as Error).message}`);
      return false;
    }
  };
  ensureCCSubagentLaneReady();

  async function discoverForEngine(force = false) {
    const observation = (sessions: SessionInfo[], observedAt = Date.now()) => ({
      sessions, observedAt, listedTimes: codexThreadSource?.observationsFor?.(sessions),
      catalogOnly: codexThreadSource?.catalogOnlyFor?.(sessions),
      rolloutObservedAt: codexThreadSource?.rolloutObservedAtFor?.(sessions) ?? codexThreadSource?.rolloutRunningFor?.(sessions),
    });
    if (engine !== "codex") {
      // Directory traversal may finish after the sampled runner has exited.
      let processObservedAt = Date.now();
      const sessions = opts.e2eDiscoverSessions ? await opts.e2eDiscoverSessions() : await discoverSessions(sessionsRoot, {
        ...(ccSubagentRegistry && { subagentRegistry: ccSubagentRegistry }),
        onProcessSample: at => { processObservedAt = at; },
      });
      return observation(sessions, processObservedAt);
    }
    if (opts.e2eDiscoverSessions) return observation(await opts.e2eDiscoverSessions());
    if (
      shouldSkipCodexListRpc({
        force,
        lastGoodAtMs: lastGoodCodexSessionsAtMs,
        nowMs: Date.now(),
      }) &&
      lastGoodCodexSessions
    ) {
      return observation(lastGoodCodexSessions, lastGoodCodexSessionsAtMs ?? 0);
    }
    const viaRpc = await codexThreadSource?.listSessions();
    const picked = pickCodexSessionList({
      rpc: viaRpc ?? null,
      requireOfficial: force,
      lastGood: lastGoodCodexSessions,
      lastGoodAtMs: lastGoodCodexSessionsAtMs,
      nowMs: Date.now(),
    });
    if (picked.source === "rpc") {
      codexTitleSync?.acceptSnapshot();
      lastGoodCodexSessions = picked.sessions;
      lastGoodCodexSessionsAtMs = Date.now();
      latestSessionListHealth = advanceCodexSessionListHealth(
        latestSessionListHealth,
        true,
        Date.now(),
      );
      // Follow declarations only make Desktop stream state later. An unowned
      // thread takes Desktop 10s to answer no-client-found, so the catalog
      // must not wait for them or every pull-to-refresh misses Cloud's budget.
      void codexDesktop?.syncSidebarFollows?.(
        codexSidebarFollowIds(picked.sessions),
      )?.catch(() => {});
    } else if (picked.source === "empty") {
      latestSessionListHealth = advanceCodexSessionListHealth(
        latestSessionListHealth,
        false,
        Date.now(),
      );
    }
    return observation(picked.sessions, lastGoodCodexSessionsAtMs ?? 0);
  }

  // CC still watches jsonl for list mtime. Codex picker is not a live catalog:
  // transcript writes must not republish hundreds of sidebar rows. Pull-to-refresh
  // and pin/archive state files are the list triggers.
  const FS_DEBOUNCE_MS = 1500;
  const FS_MIN_GAP_MS = 5000;
  let fsWatcher: fs.FSWatcher | null = null;
  let codexStateWatcher: fs.FSWatcher | null = null;
  let fsDebounce: NodeJS.Timeout | null = null;
  let fsDiscoveryPending = false;
  let codexReadStatePending = false;
  let codexStateDebounce: NodeJS.Timeout | null = null;
  // Doubles as the adaptive-sweep activity timestamp: also stamped when a
  // changed snapshot is sent. Starting at now (not 0) just means the first
  // fs-driven push waits at most FS_MIN_GAP_MS — harmless.
  let lastFsPush = Date.now();
  const watchSessionJsonl = !isCodex || shouldWatchCodexJsonlForPicker();
  if (watchSessionJsonl) {
    try {
      fsWatcher = fs.watch(sessionsRoot, { recursive: true }, (_ev, filename) => {
        if (filename && !String(filename).endsWith(".jsonl")) return;
        // A session started outside Nexting (terminal, IDE) is a catalog
        // change, not background churn: it must reach Cloud even while
        // another conversation is open in the foreground.
        if (!isCodex && isNewTopLevelClaudeSession(filename, snapshotKeySessionIds)) {
          fsDiscoveryPending = true;
        }
        if (fsDebounce) clearTimeout(fsDebounce);
        const wait = Math.max(
          FS_DEBOUNCE_MS,
          FS_MIN_GAP_MS - (Date.now() - lastFsPush),
        );
        fsDebounce = setTimeout(() => {
          fsDebounce = null;
          lastFsPush = Date.now();
          const discovered = fsDiscoveryPending;
          fsDiscoveryPending = false;
          void pushSnapshot(false, undefined, discovered);
        }, wait);
      });
      log(`watching ${sessionsRoot} for session changes`);
    } catch (e) {
      // Root missing (engine never run) → the 15s sweep still covers us.
      log(`session-root watch unavailable: ${(e as Error).message}`);
    }
  }
  if (isCodex) {
    try {
      const codexRoot = path.join(os.homedir(), ".codex");
      codexStateWatcher = fs.watch(codexRoot, (_ev, filename) => {
        const name = filename?.toString();
        const readStateChanged = !name || name === ".codex-global-state.json" ||
          name === "auth.json" || name === "config.toml";
        if (!isCodexStateFileChange(filename) && !readStateChanged) return;
        // Desktop archive/rename/pin writes these files: the next official
        // read must not reuse cached deep pages.
        codexThreadSource?.invalidate?.();
        // Once a read-state write is pending, further sqlite WAL churn cannot
        // keep moving its deadline. The queued snapshot can use cached rows.
        if (codexStateDebounce && codexReadStatePending) return;
        codexReadStatePending ||= readStateChanged;
        if (codexStateDebounce) clearTimeout(codexStateDebounce);
        codexStateDebounce = setTimeout(async () => {
          codexStateDebounce = null;
          const refreshUnread = codexReadStatePending;
          codexReadStatePending = false;
          const unreadChanged = refreshUnread && (await readDesktopUnread?.()) !== projectedUnread;
          void pushSnapshot(false, undefined, unreadChanged);
        }, 900);
      });
      log(`watching ${codexRoot} for Codex sidebar state changes`);
    } catch (e) {
      log(`codex-state watch unavailable: ${(e as Error).message}`);
    }
  }

  async function currentSnapshot(force = false, guard?: PeerGenerationGuard): Promise<{
    sessions: SessionInfo[];
    frame: CcSnapshot;
    comparisonKey: string;
  }> {
    // A native rename may commit while the async Desktop scan is in flight.
    // Capture the tracker generation first so stamp() can overlay that newer
    // acknowledged title instead of publishing the stale pre-rename scan.
    const observedTitleGeneration = titleRevisionTracker.captureGeneration();
    const observedAccount = activeAccountScope;
    const { sessions: discovered, observedAt, listedTimes, catalogOnly, rolloutObservedAt } = await discoverForEngine(force);
    if (guard) assertPeerGeneration(guard);
    const laneStamped = isCodex
      ? discovered
      : stampSubagentLaneAvailability(discovered, {
          e2eEnabled: e2eIsEnabled(),
          preflightReady: ccSubagentPreflightReady,
          serviceReady: ccSubagentLaneService !== null,
        });
    const controllableRows = stampControllable(
      laneStamped, new Set(attachMgr.controllableIds()),
    );
    const stamped = isCodex ? controllableRows : titleRevisionTracker.stamp(
      controllableRows, observedTitleGeneration,
    );
    if (managedLedgerOn) {
      // The catalog took over → the ledger forgets those ids.
      persistManagedThreadLedger(
        pruneListedManagedThreads(
          managedThreadLedger,
          stamped.map((s) => s.sessionId),
        ),
      );
    }
    const controllable = new Set(attachMgr.controllableIds());
    const runningIds = attachMgr.runningIds();
    const catalog = isCodex && managedLedgerOn
      ? mergeManagedThreads(stamped, managedThreadLedger, (id, rec) => ({
          ...managedThreadSessionInfo(id, rec), controllable: controllable.has(id),
        }))
      : stamped;
    const perSessionObservedAt = new Map<string, number>();
    const sidebar = isCodex ? overlayCodexSidebarState(catalog, id => {
      const state = codexDesktop?.sidebarStateFor?.(id);
      const changedAt = codexSidebarChangedAtMs.get(id.toLowerCase());
      if (state && changedAt !== undefined) perSessionObservedAt.set(id.toLowerCase(), changedAt);
      return state;
    }) : catalog;
    const projectRunning = (rows: SessionInfo[]) => overlayManagedRunning<SessionInfo>(rows, runningIds, id => managedLedgerOn
      ? managedThreadSessionInfo(id, managedThreadLedger[id] ?? { cwd: "", createdAt: new Date().toISOString() }, "running")
      : { sessionId: id, projectPath: "", cwd: "", status: "running", source: "codex", title: null,
          summary: null, lastActiveAt: new Date().toISOString(), firstMessageAt: null, lastAgentMessageAt: null,
          recentMessages: [], totalMessages: 0 });
    const projectedSessions = isCodex ? projectRunning(sidebar) : decorateEngineTitles("claude", stamped).sessions;
    if (activeAccountScope === observedAccount) {
      const runtimeCatalogIds = isCodex ? new Set(discovered.map(row => row.sessionId.toLowerCase())) : undefined;
      // Suppress only the runtime signal. Keep the original catalog clocks for metadata.
      const local = isCodex ? projectRunning(catalog.map((row, index) => {
        const id = row.sessionId.toLowerCase();
        const changedAt = perSessionObservedAt.get(id);
        const diskAt = rolloutObservedAt?.get(id);
        const desktop = sidebar[index];
        const priority = runtimePriority(desktop);
        const waiting = priority === 2;
        const newerDesktop = (at: number) => changedAt !== undefined &&
          (changedAt > at || (changedAt === at && priority > runtimePriority(row)));
        // A notLoaded catalog refresh dates metadata only. Compare the two runtime sources directly.
        if (diskAt !== undefined) {
          runtimeCatalogIds?.delete(id);
          if ((waiting && changedAt !== undefined) || newerDesktop(diskAt)) return desktop;
          perSessionObservedAt.set(id, diskAt);
          return row;
        }
        // Rollouts can confirm work, but only Desktop can clear its pending approvals.
        if (changedAt !== undefined && catalogOnly?.has(id) && (waiting || runtimePriority(row) === 0)) {
          runtimeCatalogIds?.delete(id);
          return desktop;
        }
        const listedAt = runtimeCatalogIds?.has(id) ? listedTimes?.get(id) ?? observedAt : 0;
        if (newerDesktop(listedAt)) return desktop;
        perSessionObservedAt.delete(id);
        return row;
      })) : projectedSessions;
      void triggerSnapshotLiveReconcile(local, observedAt, runningIds, perSessionObservedAt, runtimeCatalogIds, listedTimes).catch(() => log("snapshot reconcile unavailable"));
    }
    projectedUnread = await readDesktopUnread?.();
    const available = isCodex
      ? stampCodexControlAvailability(
          titleRevisionTracker.stamp(
            projectCodexUnread(
              codexTitleSync?.apply(projectedSessions) ?? projectedSessions,
              projectedUnread,
            ),
            observedTitleGeneration,
          ),
          selfHostedProfileEnabled() || selfHostedProfileEnabled(opts.engineEnv),
          (sessionId) => codexDesktop?.isThreadHosted(sessionId) === true
            || codexRouteSelect?.orchestrator.getLease(sessionId)?.runtimeKind === "desktop",
        )
      : stampClaudeControlAvailability(projectedSessions, claudeSelfhostProfile(opts.engineEnv)
        ? ((elsewhere) => (sessionId: string) => elsewhere.has(sessionId))(claudeActiveElsewhereNow(1_000))
        : null);
    // Self-hosted profiles have no external Desktop control channel. Keep
    // existing live terminals usable, and stop advertising cold takeovers.
    const selfHosted = selfHostedProfileEnabled() || selfHostedProfileEnabled(opts.engineEnv);
    const terminals = new Set(termSessionIds.values());
    const sessions = !selfHosted ? available : available.map((row): SessionInfo => {
      if (row.controlDisabledReason || row.controllable || terminals.has(row.sessionId) ||
          allowCliResume(ownership, row.sessionId)) return row;
      return { ...row, controlDisabledReason: RELAY_UNAVAILABLE };
    });
    if (discoverSessionNetworks) {
      discoverSessionNetworks();
      for (const session of sessions) {
        const sessionId = session.sessionId;
        if (!sessionId || preparedNetworkSessions.has(sessionId)) continue;
        preparedNetworkSessions.add(sessionId);
        if (!discoverSessionNetworks.canPrepare(sessionId)) continue;
        try {
          const provider = providerLaunchForResume(sessionId);
          discoverSessionNetworks.prepare(sessionId, {
            ...process.env,
            ...(opts.engineEnv ?? {}),
            ...legacyClaudeCredentialEnv,
            ...provider.extraEnv,
          }, {
            cwd: resolveSafeCwd(session.cwd || session.projectPath || ""),
            settingsArgs: networkSettings(provider.settingsArgs),
          });
        } catch {
          // An unreadable recipe never becomes a direct route and must not
          // stop other sessions from being listed.
          log("session resume network recipe unavailable");
        }
      }
      refreshSessionNetwork(ws);
    }
    const frame = buildSnapshot(
      slimSessions(
        isCodex
          ? selectSnapshotSessions(
              sessions,
              CODEX_SNAPSHOT_SESSION_LIMIT,
              (session) => codexThreadSource?.isReached?.(session.sessionId) === true,
            )
          : selectSnapshotSessions(sessions),
      ),
      undefined,
      latestSessionListHealth,
    );
    return { sessions, frame, comparisonKey: snapshotComparisonKey(frame) };
  }

  function logSnapshot(sessions: SessionInfo[]): void {
    const running = sessions.filter((s) => s.status === "running").length;
    log(`snapshot pushed: ${sessions.length} sessions (${running} running)`);
  }

  function sendSnapshotWithCompletion(
    sock: WebSocket,
    frame: CcSnapshot,
    signal: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted || ws !== sock || sock.readyState !== WebSocket.OPEN) {
        reject(new Error("E2E readiness snapshot cancelled"));
        return;
      }
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () =>
        finish(new Error("E2E readiness snapshot cancelled"));
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        localChannel?.publish(frame);
        // The readiness catalog bypasses sendFrame: notification titles come from it too.
        selfHostedPush?.observe(frame);
        const payload = JSON.stringify(
          codec.encryptOutbound(routedContentFrame(frame)),
        );
        outboundFrameStats.record(frame, payload.length);
        if (opts.e2eSnapshotSender) {
          opts.e2eSnapshotSender(sock, payload, finish);
        } else {
          sock.send(payload, (error?: Error) => finish(error));
        }
      } catch (err) {
        finish(err as Error);
      }
    });
  }

  function awaitWithAbort<T>(
    work: Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("E2E readiness cancelled"));
        return;
      }
      let settled = false;
      const finish = (error?: unknown, value?: T) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(value as T);
      };
      const onAbort = () => finish(new Error("E2E readiness cancelled"));
      signal.addEventListener("abort", onAbort, { once: true });
      void work.then(
        (value) => finish(undefined, value),
        (error) => finish(error),
      );
    });
  }

  async function prepareEnabledSnapshot(
    sock: WebSocket,
    guard: PeerGenerationGuard,
  ): Promise<void> {
    const snapshotPhase = observation.phase("snapshot", "catalog");
    observation.set("catalog", "starting", "CATALOG_PENDING");
    try {
      const { sessions, frame, comparisonKey } = await awaitWithAbort(
        currentSnapshot(true, guard),
        guard.signal!,
      );
      assertPeerGeneration(guard);
      // Keys for exactly the sessions this snapshot delivers (not the untruncated
      // discovery list).
      snapshotKeySessionIds = new Set(frame.sessions.map((session) => session.sessionId));
      snapshotPhase.progress({ total: frame.sessions.length, completed: 0 });
      const directoryRevision = await uploadNewSessionCeks(frame.sessions, guard);
      assertPeerGeneration(guard);
      if (cachedPeerDirectory?.revision !== directoryRevision) {
        throw new Error("E2E peer directory changed");
      }
      snapshotPhase.step("snapshot_send");
      await sendSnapshotWithCompletion(sock, frame, guard.signal!);
      snapshotChurnLimiter.sent(sock, snapshotStructureKey(frame));
      snapshotPhase.progress({ total: frame.sessions.length, completed: frame.sessions.length });
      publishCodexSidebarWindow(sock);
      assertPeerGeneration(guard);
      if (cachedPeerDirectory?.revision !== directoryRevision) {
        throw new Error("E2E peer directory changed");
      }
      lastJson = comparisonKey;
      logSnapshot(sessions);
      if (!openPeerGate(sock, guard.peerGeneration, directoryRevision)) {
        throw new Error("E2E peer generation changed");
      }
      snapshotPublishedSocket = sock;
      snapshotPhase.finish("CATALOG_READY");
      observation.set("catalog", "ready", "CATALOG_READY");
    } catch (error) {
      snapshotPhase.fail(guard.signal?.aborted ? "E2E_TIMEOUT" : "E2E_FAILED");
      if (snapshotPhase.isCurrent()) observation.set("catalog", "failed", "E2E_FAILED");
      throw error;
    }
  }

  let lastCodexWindowKey: string | null = null;
  let lastCodexWindowSocket: WebSocket | null = null;
  function publishCodexSidebarWindow(sock: WebSocket, requestId?: string): void {
    const window = isCodex ? codexThreadSource?.window?.() : null;
    if (!window) return;
    const key = JSON.stringify(window);
    if (!requestId && lastCodexWindowSocket === sock && lastCodexWindowKey === key) return;
    try {
      sendFrame(buildCodexSidebarWindowFrame(window, requestId));
      lastCodexWindowKey = key;
      lastCodexWindowSocket = sock;
    } catch (error) {
      // Window metadata is advisory; it must never block the snapshot itself.
      log(`codex sidebar window not sent: ${(error as Error).message}`);
    }
  }

  async function publishSnapshot(force = false, requestId?: string, activityChange = false) {
    const sock = ws;
    // The first real catalog is part of this socket's readiness handshake.
    // Cloud can miss a sent baseline (for example, persistence failed). Its
    // required retry also bypasses foreground work and the unchanged digest.
    const requiredBaseline = snapshotReadinessRepair?.socket === sock;
    force ||= requiredBaseline;
    if (!requiredBaseline && !activityChange && snapshotPublishedSocket === sock && contentForeground.shouldDefer(requestId)) {
      contentForeground.noteAnonymousSkipped();
      return;
    }
    if (sock?.readyState !== WebSocket.OPEN || policyReadySocket !== sock) {
      if (requestId) throw new Error("snapshot transport unavailable");
      return;
    }
    const snapshotPeerGeneration = peerGeneration;
    const guard: PeerGenerationGuard = {
      peerGeneration: snapshotPeerGeneration,
      signal: snapshotSocketAbort.signal,
      isCurrent: () => ws === sock && policyReadySocket === sock,
    };
    snapshotInFlight = true;
    snapshotStartedAtMs = Date.now();
    const snapshotPhase = observation.phase("snapshot", "catalog");
    observation.set("catalog", "starting", "CATALOG_PENDING");
    try {
      if (!isCodex && hub) {
        // Before adoption: a pty child that /resumed into another session is
        // still ours, not an official window to adopt.
        reconcileHubPtySessions();
        // A self-hosted bridge never adopts the user's or the official
        // bridge's terminal Claudes; those stay owned by their terminals.
        if (!claudeSelfhostProfile(opts.engineEnv)) syncAdoptedHarnesses({
          hub,
          hostedSessionIds: hostedFromHub,
          adopted: adoptedHarnesses,
          isPidAlive,
          sessionsDir: opts.harnessSessionsDir,
        });
      }
      const snapshot = await awaitWithAbort(currentSnapshot(force, guard), guard.signal!);
      assertPeerGeneration(guard);
      const { sessions, frame } = snapshot;
      snapshotPhase.progress({ total: frame.sessions.length, completed: 0 });
      // Rebuild tab-title overrides from the native scan: sessions here carry
      // LOCAL plaintext titles (E2E encrypts only the outbound frame), so a
      // custom-title found here re-applies a manual name after any restart.
      tabTitleSync.rebuildFromSessions(sessions);
      claudeTabRenameWatch?.observe(sessions);
      // Bounded native lifecycle observation; never uses the token/activity ring
      // or a quiet terminal as proof of completion.
      if (claudeNotifications) for (const row of frame.sessions.slice(0,128)) {
        void claudeNotifications.observe(row.sessionId).catch(() => {});
      }
      // CEK sync covers what the phone can see: the selected snapshot rows.
      const discoveredSessionIds = new Set(
        frame.sessions.map((session) => session.sessionId),
      );
      snapshotKeySessionIds = discoveredSessionIds;
      const wrapSyncSessions = [
        ...frame.sessions,
        ...Array.from(requestedSessionWrapSync)
          .filter((sessionId) => !discoveredSessionIds.has(sessionId))
          .map((sessionId) => ({ sessionId })),
      ];
      if (requestId) frame.requestId = requestId;
      const comparisonKey = requestId
        ? JSON.stringify(frame)
        : snapshot.comparisonKey;
      // Always attempt CEK synchronization before the unchanged fast path. A
      // newly-discovered session must never have its snapshot sent before its
      // wrapped key, and cached JSON must not suppress that work.
      try {
        await uploadNewSessionCeks(wrapSyncSessions, guard);
        assertPeerGeneration(guard);
      } catch (err) {
        log(`e2e CEK sync failed: ${(err as Error).message}`);
        if (e2eIsEnabled()) {
          snapshotPhase.fail("E2E_FAILED"); observation.set("catalog", "blocked", "E2E_FAILED");
          if (requestId) throw err;
          return;
        }
      }
      if (snapshotPublishedSocket === sock && !force && comparisonKey === lastJson) {
        snapshotPhase.finish("CATALOG_READY"); observation.set("catalog", "ready", "CATALOG_READY"); return;
      }
      const structureKey = snapshotStructureKey(frame);
      const churn = snapshotChurnLimiter.decide(
        snapshotPublishedSocket === sock ? sock : null, structureKey, force || !!requestId || activityChange,
      );
      if (!churn.send) {
        // Same sessions, same states: only running conversations moved. Send
        // the latest list once the gap has passed instead of every sweep.
        snapshotChurnFlush.schedule(churn.retryInMs);
        snapshotPhase.finish("CATALOG_READY"); observation.set("catalog", "ready", "CATALOG_READY"); return;
      }
      assertPeerGeneration(guard);
      peerDirectoryReady = true;
      // Window metadata precedes its snapshot so Cloud can answer the same
      // correlated refresh with `sessionWindow` / `includeResult`.
      publishCodexSidebarWindow(sock, requestId);
      snapshotPhase.step("snapshot_send");
      sendFrame(frame);
      snapshotChurnLimiter.sent(sock, structureKey);
      lastFsPush = Date.now();
      if (
        !openPeerGate(
          sock,
          snapshotPeerGeneration,
          cachedPeerDirectory?.revision,
        )
      ) {
        snapshotPhase.fail("E2E_FAILED"); observation.set("catalog", "blocked", "E2E_FAILED");
        if (requestId) throw new Error("snapshot peer gate changed");
        return;
      }
      if (!requestId) lastJson = comparisonKey;
      snapshotPublishedSocket = sock;
      snapshotPhase.progress({ total: frame.sessions.length, completed: frame.sessions.length }); snapshotPhase.finish("CATALOG_READY");
      observation.set("catalog", "ready", "CATALOG_READY");
      logSnapshot(sessions);
    } catch (e) {
      snapshotPhase.fail("E2E_FAILED"); if (snapshotPhase.isCurrent()) observation.set("catalog", "failed", "E2E_FAILED");
      log(`snapshot error: ${(e as Error).message}`);
      if (requestId) throw e;
    } finally {
      if (ws === sock) {
        snapshotInFlight = false;
        snapshotStartedAtMs = null;
      }
    }
  }

  const snapshotPublicationQueue =
    createSnapshotPublicationQueue(publishSnapshot);
  function pushSnapshot(force = false, requestId?: string, activityChange = false): Promise<void> {
    return snapshotPublicationQueue.enqueue(force, requestId, activityChange);
  }
  function repairSnapshotReadiness(sock: WebSocket): void {
    if (snapshotReadinessRepair?.socket === sock) return;
    const repair = { socket: sock };
    snapshotReadinessRepair = repair;
    // Keep one repair queued/in flight. Repeated heartbeats must not restart a
    // slow scan or accumulate another scan behind it. A later heartbeat may
    // retry after completion if Cloud still has not persisted the baseline.
    void pushSnapshot(true)
      .catch((error) => log(`snapshot readiness recovery deferred: ${(error as Error).message}`))
      .finally(() => {
        if (snapshotReadinessRepair === repair) snapshotReadinessRepair = null;
      });
  }
  // Overdue = still foreground-busy past the bound; publish as a change so the
  // gate does not swallow it again.
  const contentForeground = createContentForegroundGate((overdue) => {
    void pushSnapshot(false, undefined, overdue);
  });
  const stopCodexObserver = codexDesktop?.onThreadUpdate?.((update) => {
    if (!codexObservationSource.acceptDesktop(update.conversationId, update.frames)) {
      codexObservedControls?.forget(update.conversationId);
      return;
    }
    codexObservedControls?.observe(update);
    for (const frame of update.frames) {
      if (frame.type !== "event") continue;
      if (frame.kind === "codex_observation" && typeof frame.payload.turnId === "string" && typeof frame.payload.status === "string") attachMgr.observeTurn(update.conversationId, frame.payload.turnId, frame.payload.status);
      const lifecycle = frame.kind === "codex_observation" || frame.kind === "codex_subagent_activity" || frame.kind === "codex_settings" || frame.kind === "codex_goal";
      if (!lifecycle && attachMgr.hasRunner(update.conversationId)) continue;
      const payload = frame.kind === "codex_goal" && typeof frame.payload.goalJson === "string"
        ? { goalJson: JSON.stringify({ ...JSON.parse(frame.payload.goalJson), actionable: attachMgr.canControlGoal(update.conversationId) }) }
        : frame.payload;
      sendLiveFrame({ type: "cc_event", sessionId: update.conversationId, kind: frame.kind, payload });
    }
  });
  // Known-task state changes use the live overlay without a catalog RPC. A new
  // Desktop task needs one metadata discovery; hidden child events must not
  // trigger the same catalog scan on every subsequent update.
  const activityDiscoveredIds = new Set<string>();
  const stopCodexActivitySnapshot = codexDesktop?.onSidebarStateChange?.(({ conversationId, state }) => {
    updateSidebarObservation(codexSidebarChangedAtMs, conversationId, state);
    const known = !!managedThreadLedger[conversationId] || lastGoodCodexSessions?.some(row => row.sessionId === conversationId);
    if (known) codexTitleSync?.observe(conversationId, state?.status === "idle");
    const discover = !known && !activityDiscoveredIds.has(conversationId);
    if (discover) {
      if (activityDiscoveredIds.size >= 2048) activityDiscoveredIds.clear();
      activityDiscoveredIds.add(conversationId);
    }
    void pushSnapshot(discover, undefined, true);
  });
  const requireCCSubagentLaneService = (): CCSubagentLaneService => {
    if (!ccSubagentLaneService) throw subagentError("detail_unavailable");
    return ccSubagentLaneService;
  };
  // Agent 多账号中心: one controller per bridge process, engine-owned. The
  // wait-out-current-turn hook reads the SAME running signals the snapshot
  // overlays use; new sends keep queueing on the engine FIFO meanwhile.
  const anyManagedTurnRunning = (): boolean =>
    attachMgr.runningIds().some(id => !isCodex || codexRouteSelect?.orchestrator.getLease(id)?.runtimeKind !== "desktop") ||
    [...managedTerms.keys()].some((termId) => turnProbe.isRunning(termId));
  // One busy predicate: the daemon watchdog and the self-update relaunch must
  // both stand down while a turn runs or phone input is still being delivered.
  const bridgeBusy = (): boolean =>
    attachMgr.hasPendingWork() || anyManagedTurnRunning() || codexObservedControls?.busy() === true;
  managedBusyRef = bridgeBusy;
  // Serialize at receipt, before catalog I/O, so a read after a lost update reply
  // is a barrier for that same session. Never replay a mutation on reconnect.
  const codexSettingsOperations = new Map<string, Promise<CodexSettingsResult>>();
  // Goal writes are serialized per thread and never replayed after uncertainty.
  const codexGoalOperations = new Map<string, Promise<CodexGoalResult>>();
  // Verified parent→child spawn edges (read-only authority, never execute).
  const codexParentChildIndex = new CodexParentChildIndex();
  handler = makeBridgeHandler({
    send: safeSend,
    ...(isCodex ? {
      codexGoal: (request: CodexGoalRequest) => serializePerSession(codexGoalOperations, request.sessionId, async () => {
        if (!isCodexGoalAction(request.action)) return { status: "invalid" };
        const intent = parseCodexGoalIntent(request.action, request.intent);
        if (!intent) return { status: "invalid" };
        try { return await attachMgr.goalCommand(request.sessionId, request.action, intent); }
        catch { return { status: "unconfirmed" }; }
      }),
    } : {}),
    subagentLaneEnabled: () => e2eIsEnabled() && ccSubagentLaneService !== null,
    foreground: contentForeground,
    readTranscript: (id) => readTranscriptFn(id),
    ...(isCodex && codexDesktop ? {
      codexSettings: (request: CodexSettingsRequest) => serializePerSession(codexSettingsOperations, request.sessionId, async () => {
          try {
            if (request.action === "update") {
              const intent = parseSettingsIntent(request.intent);
              if (!intent) return { status: "invalid", settings: null };
              const { selection } = intent;
              const catalog = await fetchCodexModelInfo();
              const model = catalog.available.filter(option => option.model === selection.model);
              if (!model.length || (selection.effort !== null && !model.some(option => option.effort === selection.effort)) ||
                  (selection.serviceTier !== null && !model.some(option => option.serviceTiers?.some(tier => tier.id === selection.serviceTier))))
                return { status: "invalid", settings: null };
            }
            return await codexDesktop.sessionSettingsRequest(request);
          } catch { return { status: "unavailable", settings: null }; }
        }),
      // Desktop proves parent→child only for threads it hosts. A parent on the
      // managed app-server (or with Desktop closed) is proven from Codex's own
      // rollouts: the parent's spawn record + the child's declared parent.
      codexChildObservation: (parentSessionId: string, sessionId: string) =>
        observeAuthorizedCodexChild(codexDesktop, parentSessionId, sessionId,
          () => uploadNewSessionCeks([{ sessionId }]), codexParentChildIndex,
          async (parent, child) => {
            const [parentFile, childFile] = await Promise.all([
              findCodexSessionFile(parent), findCodexSessionFile(child)]);
            return !!parentFile && !!childFile &&
              await codexRolloutsRecordChild(parentFile, childFile, parent, child);
          }),
    } : {}),
    ...(readTranscriptWindowFn
      ? {
          readTranscriptWindow: (id, window) =>
            readTranscriptWindowFn(id, window),
        }
      : {}),
    ...(!isCodex
      ? {
          readParentTranscriptWindow: async (request: ParentTranscriptWindowRequest) => {
            const result = await requireCCSubagentLaneService().readParentTranscriptWindow(request);
            if (result.notFound || result.entries.length === 0) return result;
            const { uploader } = mediaForSession(request.sessionId);
            return {
              ...result,
              entries: await hydrateHistoryMedia(
                result.entries, request.sessionId, uploader, result.startIndex,
                toolImagesForWindow(request)),
            };
          },
          readSubagentTranscript: (request: CCGetSubagentTranscript) =>
            requireCCSubagentLaneService().readSubagentTranscript(request),
          readSubagentFilePreview: (request: CCGetSubagentFilePreview) =>
            requireCCSubagentLaneService().readSubagentFilePreview(request),
        }
      : {}),
    ...(codexPatchActions
      ? {
          enrichCodexTranscript: async (sessionId, entries) => {
            const activities = codexDesktop?.subagentActivitiesFor(sessionId) ?? [];
            const byId = new Map(activities.map(activity => [activity.id, activity]));
            const annotated = entries.map(entry => {
              const activity = byId.get(entry.uuid ?? entry.toolUseId ?? "");
              return activity ? { ...entry, codexSubagent: activity } : entry;
            });
            const cwd = await resolveCodexCwd(sessionId);
            return cwd
              ? codexPatchActions.annotate(sessionId, cwd, annotated)
              : annotated;
          },
          performCodexPatchAction: (request) =>
            codexPatchActions.perform(request),
        }
      : {}),
    listDir: (p) => listDir(p),
    // Phone file reads are confined to the conversation's workspace (`cwd`).
    readFilePreview: confinedReadFilePreview,
    streamFilePreview: confinedStreamFilePreview,
    // Codex uses the same skills protocol shape: prompts are commands and
    // SKILL.md files are skills, with cwd scoping project-local skills.
    listSkills: (c) =>
      isCodex ? listCodexPrompts(undefined, { cwd: c }) : listSkills(c),
    // Both engines have a query-only usage endpoint now. Route each through its
    // OWN engine proxy: CC = IPRoyal US (Anthropic 403s other IPs); Codex =
    // desktop-same exit (NEVER IPRoyal — mixing exits risks an OpenAI ban).
    getUsage: () => {
      if (isCodex) {
        return fetchCodexUsage(
          opts.engineEnv?.https_proxy ??
            opts.engineEnv?.http_proxy ??
            opts.engineEnv?.all_proxy,
        );
      }
      return fetchClaudeOrKimiUsage(opts.engineEnv);
    },
    getModelInfo: () => {
      if (isCodex) return fetchCodexModelInfo();
      // Claude's list comes from Anthropic's /v1/models → same US proxy as usage.
      const proxy =
        opts.engineEnv?.https_proxy ??
        opts.engineEnv?.http_proxy ??
        opts.engineEnv?.all_proxy;
      return fetchClaudeModelInfo(proxy);
    },
    refreshSessions: (requestId, window) => {
      if (isCodex && window) codexThreadSource?.requestWindow?.(window);
      return pushSnapshot(true, requestId);
    },
    ...(claudeSessionTitleWriter
      ? {
          renameCcSession: async (input) => {
            titleRevisionTracker.assertExpectedRevision(
              input.sessionId,
              input.expectedTitleRevision,
            );
            const result = await claudeSessionTitleWriter.rename(input);
            titleRevisionTracker.remember(result);
            return result;
          },
        }
      : {}),
    ...(codexSessionTitleWriter
      ? {
          renameCodexSession: async (input) => {
            titleRevisionTracker.assertExpectedRevision(
              input.sessionId,
              input.expectedTitleRevision,
            );
            codexTitleSync?.forget(input.sessionId);
            const result = await codexSessionTitleWriter.rename(input);
            titleRevisionTracker.remember(result);
            return result;
          },
        }
      : {}),
    ...(codexSidebarActionWriter
      ? {
          mutateCodexSession: (input: {
            sessionId: string;
            action: import("./protocol.js").CodexSessionMutationAction;
          }) => codexSidebarActionWriter.mutate(input),
        }
      : {}),
    refreshSessionsAfterMutation: (requestId) => {
      // The confirming snapshot must re-read every row the mutation touched,
      // not serve it from the widened-window cache.
      codexThreadSource?.invalidate?.();
      return pushSnapshot(true, requestId);
    },
    onSessionRenamed: (sessionId, title) =>
      tabTitleSync.applyRename(sessionId, title),
    watch: async (id) => {
      codexTitleSync?.observe(id);
      await attachCodexPhoneWatch({
        sessionId: id,
        watchJsonl: (sessionId) => watchMgr.watch(sessionId),
        followThread: codexDesktop?.followThread && codexObservationSource.followDesktop(id)
          ? (sessionId) => codexDesktop.followThread!(sessionId)
          : undefined,
      });
      void subagentRoster?.watch(id);
    },
    unwatch: (id) => {
      watchMgr.unwatch(id);
      subagentRoster?.unwatch(id);
      void codexDesktop?.unfollowThread?.(id);
      attachMgr.stopOfficialTuiWatch(id);
    },
    reemitTurn: (id) => turnProbe.reemitForSession(id),
    reemitLiveActivity: (id) => {
      if (!isCodex || codexObservationSource.replayManaged(id)) attachMgr.reemitLive(id);
    },
    reemitPrompt: (id) => promptDetector.reemitForSession(id),
    onSessionComplete: async (sessionId, result) => {
      // Forward session completion to the cloud via the cloud message path.
      sendLiveFrame({ type: "cc_completion", sessionId, result });
    },
  });

  // All phone content frames share one queue. Downloading and authenticating a
  // large encrypted attachment must not let a later send overtake it.
  let inboundPhoneContentQueue = Promise.resolve();
  const pendingPhoneFiles = new Map<string, Set<AbortController>>();
  // Which session's private media dir a Claude Code content frame targets.
  // Terminal input may carry only a termId; resolve it to the PTY's session
  // so the file lands in the dir that PTY was granted with `--add-dir`.
  function ccMediaSessionKey(msg: Record<string, any>, sessionId: string): string {
    if (sessionId) return sessionId;
    const termId = typeof msg.termId === "string" ? msg.termId : "";
    if (!termId) throw new Error("cc_media_session_unknown");
    const managed = managedTermSessions.get(termId);
    if (managed) return managed;
    for (const [sid, handle] of adoptedHarnesses) {
      if (handle.termId === termId) return sid;
    }
    const hubSession = hub?.sessionIdForTerm(termId);
    if (hubSession) return hubSession;
    if (termId === mirrorTermId && mirrorSessionId) return mirrorSessionId;
    // No session owns this term, so no process holds a dir for it: fail the
    // send visibly rather than write into a folder nothing was granted.
    throw new Error("cc_media_session_unknown");
  }

  function termMediaDirArgs(sessionId: string): string[] {
    const dirs = ccMedia.dirsFor(sessionId);
    return dirs.length ? ["--add-dir", ...dirs] : [];
  }

  function enqueuePhoneContentFrame(msg: Record<string, any>, isCurrent = () => true): void {
    const sourceSessionId = String(msg.type === "cc_create_turn" ? (msg.provisionalSessionId ?? "") : (msg.sessionId ?? ""));
    const fileAbort = new AbortController();
    const sourceSocket = ws;
    // Capture ownership when the authenticated request enters the FIFO. A
    // replacement handle, process, peer directory or connection cannot inherit
    // this Stop while an earlier input is awaiting its own preparation.
    const interruptTarget = msg.type === "cc_term_interrupt" ? managedTerms.get(String(msg.termId)) : undefined;
    const interruptProcess = msg.type === "cc_term_interrupt" ? managedTermProcessFences.get(String(msg.termId)) : undefined;
    const interruptPeerGeneration = peerGeneration;
    const interruptAccountScope = activeAccountScope;
    const fileIsCurrent = () => !stopped && ws === sourceSocket && !fileAbort.signal.aborted && isCurrent();
    if (isCodex && msg.type === "cc_interrupt") {
      for (const pending of pendingPhoneFiles.get(sourceSessionId) ?? []) pending.abort();
    }
    const pendingFiles = pendingPhoneFiles.get(sourceSessionId) ?? new Set<AbortController>();
    const preparesFiles = isCodex && hasCodexPhoneFileAttachments(String(msg.content ?? msg.data ?? ""));
    if (preparesFiles) {
      pendingFiles.add(fileAbort);
      pendingPhoneFiles.set(sourceSessionId, pendingFiles);
    }
    const media = mediaForSession(sourceSessionId,
      msg.type === "cc_create_turn" && !discoverSessionNetworks?.routeFor(sourceSessionId));
    inboundObservationCount++; observeQueues();
    inboundPhoneContentQueue = inboundPhoneContentQueue
      .then(async () => {
        if (msg.type === "cc_term_interrupt") {
          const sessionId = String(msg.sessionId ?? ""), termId = String(msg.termId ?? "");
          const requestId = String(msg.requestId ?? ""), turnId = String(msg.expectedTurnId ?? "");
          const ownsTarget = () => selfHostedProfileEnabled() && !isCodex && !stopped &&
            !!sourceSocket && ws === sourceSocket && sourceSocket.readyState === WebSocket.OPEN &&
            policyReadySocket === sourceSocket && e2eIsEnabled() && !protectedDeliveryPaused && peerDirectoryReady &&
            peerGeneration === interruptPeerGeneration && !!interruptAccountScope && activeAccountScope === interruptAccountScope &&
            isCurrent() && !!interruptTarget && managedTerms.get(termId) === interruptTarget &&
            managedTermProcessFences.get(termId) === interruptProcess && interruptProcess?.() === true &&
            managedTermSessions.get(termId) === sessionId && termSessionIds.get(termId) === sessionId &&
            hub?.sessionIdForTerm(termId) === sessionId;
          let accepted = false;
          try {
            if (ownsTarget()) accepted = await claudeNotifications!.interrupt(sessionId, turnId, requestId, {
              isCurrent: ownsTarget,
              dispatch: (freshNativeTurn, sameNativeTurn) => interruptTarget!.interrupt(
                freshNativeTurn, () => ownsTarget() && sameNativeTurn(),
              ),
            });
          } catch { /* An uncertain writer never authorizes a second dispatch. */ }
          if (ws === sourceSocket && !stopped && isCurrent()) sendLiveFrame({
            type: "cc_event", kind: "interrupt_receipt", sessionId,
            payload: { requestId, turnId, termId, ok: accepted, accepted, state: "unknown",
              ...(accepted ? {} : { error: "exact_native_turn_stop_unavailable" }) },
          });
          return;
        }
        if (!isCurrent() || (isCodex && (stopped || ws !== sourceSocket))) return;
        if (isCodex && fileAbort.signal.aborted) throw new Error("attachment_cancelled");
        const isCreate = msg.type === "cc_create_turn";
        const sessionId = String(
          isCreate ? (msg.provisionalSessionId ?? "") : (msg.sessionId ?? ""),
        );
        const field = msg.type === "cc_term_input" ? "data" : "content";
        const content = String(msg[field] ?? "");
        let prepared = content;
        // Claude Code: every send path (terminal input, official TUI / closed
        // session `/cc/send`, new turn) gets images localized into THIS
        // session's private media dir before CC sees the text — never a raw
        // signed URL (curl permission prompt; dies after its lifetime).
        // Retries and queued turns reuse the already-localized text.
        if (!isCodex) {
          // Privacy mode decrypts into the same session dir CC is granted
          // (`--add-dir`), not the shared e2e-media folder it can't Read
          // without a permission prompt. Failures throw → the catch below
          // fails the send with a visible error.
          prepared = await prepareCcPhoneContent({
            type: String(msg.type),
            content,
            mediaDir: () => ccMedia.dir(ccMediaSessionKey(msg, sessionId)),
            localize: (text, dir) => media.localize(text, dir),
            decrypt: (text, dir) => {
              if (!sessionId || !keyStore.hasCek(sessionId)) {
                throw new Error("E2E key unavailable");
              }
              return materializePhoneMediaReferences(text, {
                sessionId,
                cek: keyStore.cekFor(sessionId),
                engine: "cc",
                outputDir: dir,
                fetchImpl: media.fetchImpl,
              });
            },
          });
        } else if (content.includes("nexting-e2e-media:v1:")) {
          if (!sessionId || !keyStore.hasCek(sessionId)) {
            throw new Error("E2E key unavailable");
          }
          prepared = await materializePhoneMediaReferences(content, {
            sessionId,
            cek: keyStore.cekFor(sessionId),
            fetchImpl: media.fetchImpl,
          });
        }
        if (isCodex) {
          prepared = await localizeCodexPhoneFiles(prepared, {
            accountScope: opts.token,
            sessionId,
            fetchImpl: media.fetchImpl,
            signal: fileAbort.signal,
            isCurrent: fileIsCurrent,
          });
        }
        if (!isCurrent() || (isCodex && !fileIsCurrent())) return;
        const ready: any =
          prepared === content ? msg : { ...msg, [field]: prepared };
        inheritNetworkExecutionFence(msg, ready);

        if (ready.type === "cc_term_input") {
          let sessionIdForSend =
            typeof ready.sessionId === "string" ? ready.sessionId : "";
          if (!sessionIdForSend) {
            for (const [sid, handle] of adoptedHarnesses) {
              if (handle.termId === ready.termId) {
                sessionIdForSend = sid;
                break;
              }
            }
          }
          if (!isCodex && typeof ready.requestId === "string") {
            await claudeNotifications?.prepare(sessionIdForSend, ready.requestId, String(ready.data ?? ""));
          }
          const harness = loadLiveHarnessSessions(
            opts.harnessSessionsDir ?? defaultHarnessSessionsDir(),
            isPidAlive,
          ).find((row) => row.sessionId === sessionIdForSend);
          const send = termInputToSessionSend({
            termId: String(ready.termId ?? ""),
            sessionId: sessionIdForSend,
            data: String(ready.data ?? ""),
            requestId:
              typeof ready.requestId === "string" ? ready.requestId : undefined,
            cwd: harness?.cwd || os.homedir(),
            localOrigin: ready.localOrigin,
          });
          if (send) {
            if (typeof ready.e2eSenderDeviceId === "string" && ready.e2eSenderDeviceId) {
              (send as Record<string, unknown>).e2eSenderDeviceId = ready.e2eSenderDeviceId;
            }
            inheritNetworkExecutionFence(ready, send);
            handler(send);
            attachMgr.handle(send);
            return;
          }
          if (hub) {
            if (!isCodex) reconcileHubPtySessions();
            hub.handleCloud(ready);
            return;
          }
          if (ready.termId === mirrorTermId) {
            const requestId =
              typeof ready.requestId === "string" ? ready.requestId : undefined;
            const receiptSession =
              typeof ready.sessionId === "string" ? ready.sessionId : undefined;
            const inputData = String(ready.data ?? "");
            const ok = await writeMirrorRemoteInput(inputData, () => isNetworkExecutionCurrent(ready));
            if (requestId && receiptSession) {
              safeSend({
                type: "cc_event",
                kind: "send_receipt",
                sessionId: receiptSession,
                payload: {
                  requestId,
                  ok,
                  ...(ok ? {} : { error: "pty_write_failed" }),
                },
              });
              if (ok) {
                turnProbe.noteTermHello(mirrorTermId, receiptSession);
                bindMirrorSession(receiptSession);
                deliveryConfirm?.arm({
                  termId: mirrorTermId,
                  sessionId: receiptSession,
                  requestId,
                  data: inputData,
                });
              }
            }
          }
          return;
        }

        if (!isCodex && ready.type === "cc_send" && typeof ready.requestId === "string") {
          await claudeNotifications?.prepare(String(ready.sessionId ?? ""), ready.requestId, String(ready.content ?? ""));
        }
        handler(ready);
        attachMgr.handle(ready);
      })
      .catch(() => {
        if (!isCurrent() || (isCodex && (stopped || ws !== sourceSocket))) return;
        const encrypted = String(msg.content ?? msg.data ?? "").includes("nexting-e2e-media:v1:");
        const mediaError = fileAbort.signal.aborted ? "attachment_cancelled"
          : encrypted ? "encrypted_media_unavailable" : "attachment_unavailable";
        log(`phone media rejected: ${mediaError}`);
        const sessionId = String(
          msg.type === "cc_create_turn"
            ? (msg.provisionalSessionId ?? "")
            : (msg.sessionId ?? ""),
        );
        if (msg.type === "cc_create_turn" && msg.intentId) {
          sendLiveFrame({
            type: "cc_event",
            sessionId,
            kind: "create_turn_receipt",
            payload: {
              intentId: msg.intentId,
              ok: false,
              error: mediaError,
            },
          });
        } else if (msg.requestId) {
          sendLiveFrame({
            type: "cc_event",
            sessionId,
            kind: "send_receipt",
            payload: {
              requestId: msg.requestId,
              ok: false,
              error: mediaError,
              // Claude Code: refused before any engine handoff, proven unsent
              // (Codex phones settle these by error code).
              ...(isCodex ? {} : { safeToRetry: true }),
            },
          });
        }
        if (sessionId) {
          sendLiveFrame({
            type: "cc_event",
            sessionId,
            kind: "result_error",
            payload: {
              errors: [
                fileAbort.signal.aborted
                  ? "Attachment preparation was cancelled."
                  : encrypted
                    ? "Encrypted attachment could not be prepared. Please retry."
                    : "Attachment could not be prepared. Please retry.",
              ],
              // Binds this reason to the refused send's bubble on the phone.
              ...(typeof msg.requestId === "string" && msg.requestId
                ? { requestId: msg.requestId }
                : {}),
            },
          });
        }
      })
      .finally(() => {
        inboundObservationCount--; observeQueues();
        if (preparesFiles) {
          pendingFiles.delete(fileAbort);
          if (pendingFiles.size === 0) pendingPhoneFiles.delete(sourceSessionId);
        }
      });
  }

  function routeOpenedInbound(opened: Record<string, any>, isCurrent?: () => boolean): void {
    // Same `any` view the ws handler used before this block was named.
    const msg: any = opened;
    if (!isCodex && refuseSelfhostClaudeMutation(msg, sendLiveFrame, {
      env: opts.engineEnv,
      activeElsewhere: claudeActiveElsewhereNow,
    })) return;
    if (
      msg.type === "cc_term_resize" ||
      (msg.type === "cc_term_start" &&
        (msg.cols !== undefined || msg.rows !== undefined))
    ) {
      if (!isRealisticPtyDimensions(msg.cols, msg.rows)) {
        log("terminal frame blocked: invalid dimensions");
        return;
      }
    }
    if (
      msg.type === "cc_send" ||
      msg.type === "cc_create_turn" ||
      msg.type === "cc_term_input" ||
      msg.type === "cc_term_interrupt" ||
      msg.type === "cc_interrupt"
    ) {
      enqueuePhoneContentFrame(msg, isCurrent);
      return;
    }
    // Hub daemon: route terminal down-frames to the right shell.
    if (
      hub &&
      (msg.type === "cc_term_input" ||
        msg.type === "cc_term_resize" ||
        msg.type === "cc_term_refresh" ||
        msg.type === "cc_term_stop")
    ) {
      // cc_term_input never reaches here: it is routed through
      // enqueuePhoneContentFrame above, which localizes images into the
      // session's private media dir (and fails visibly) before the hub sees it.
      hub.handleCloud(msg);
      return;
    }
    if (hub && msg.type === "cc_term_start") {
      const requestedSessionId =
        typeof msg.sessionId === "string" ? msg.sessionId : "";
      const reuseTermId = existingManagedTermId({
        sessionId: requestedSessionId,
        announceAsNew: msg.announceAsNew === true,
        terms: [...managedTermSessions.entries()].map(
          ([existingTermId, existingSessionId]) => ({
            termId: existingTermId,
            sessionId: existingSessionId,
            isCurrentTarget: managedTerms.get(existingTermId)?.isCurrentTarget() ?? false,
          }),
        ),
      });
      if (reuseTermId) {
        safeSend({
          type: "cc_term_hello",
          termId: reuseTermId,
          sessionId: requestedSessionId,
          cwd: expandHomeCwd(
            typeof msg.cwd === "string" && msg.cwd ? msg.cwd : os.homedir(),
          ),
          title: "claude",
          cols: Number(msg.cols) || 80,
          rows: Number(msg.rows) || 24,
        });
        log(
          `reuse existing ${engine} PTY term=${reuseTermId} session=${requestedSessionId}`,
        );
        return;
      }
      const termId =
        typeof msg.termId === "string" && msg.termId
          ? msg.termId
          : `phone-${randomUUID()}`;
      const owned = allowCliResume(ownership, requestedSessionId);
      if (msg.announceAsNew === true
        ? !isCodex && !owned && claudeTranscriptExists(requestedSessionId, projectsDir())
        : !owned || codexDesktop?.isThreadHosted(requestedSessionId)) {
        sendLiveFrame({ type: "cc_event", sessionId: requestedSessionId,
          kind: "result_error", payload: { errors: [RELAY_MESSAGE] } });
        safeSend({ type: "cc_term_bye", termId });
        return;
      }
      // Resource bound: every phone-started
      // term is a live engine PTY on this Mac. managedTerms was unbounded —
      // a retry loop / stuck client could stack PTYs until the host ran out
      // of memory or process handles. Refuse past the cap with an in-band
      // error (same shape as a spawn failure) so the phone shows it instead
      // of spinning.
      if (managedTerms.size >= MANAGED_TERMS_MAX) {
        sendLiveFrame({
          type: "cc_event",
          sessionId:
            typeof msg.sessionId === "string" && msg.sessionId
              ? msg.sessionId
              : "new",
          kind: "result_error",
          payload: {
            errors: [
              `这台 Mac 上同时运行的终端会话已达上限（${MANAGED_TERMS_MAX}）。请关闭不再使用的会话后重试。`,
            ],
          },
        });
        return;
      }
      const sessionId =
        typeof msg.sessionId === "string" && msg.sessionId
          ? msg.sessionId
          : randomUUID();
      const cwd = expandHomeCwd(
        typeof msg.cwd === "string" && msg.cwd ? msg.cwd : os.homedir(),
      );
      const cols = Number(msg.cols) || 80;
      const rows = Number(msg.rows) || 24;
      // Phone-selected startup flags. The phone only sends these on NEW
      // sessions; resumes replay the flags recorded at create time so a
      // session keeps its permission mode / effort / model across resumes
      // (previously a resume silently fell back to CLI defaults). Message
      // fields win over the store so a future phone that DOES send flags on
      // resume behaves as expected.
      const storedFlags =
        isCodex || msg.announceAsNew === true
          ? null
          : lookupSessionFlags(sessionId);
      // Local shell-Agent starts (local engine channel) never choose a mode:
      // the allowlist strips *Mode keys, and a missing mode here means
      // `auto` (--dangerously-skip-permissions). So a local start resumes
      // with the user's own stored mode for that session, else runs Claude's
      // `default` (asks), and never records over a stored mode.
      const localOrigin = msg.localOrigin === "nexting-shell";
      const flagPermissionMode = localOrigin
        ? (storedFlags?.permissionMode ?? "default")
        : typeof msg.permissionMode === "string"
          ? msg.permissionMode
          : storedFlags?.permissionMode;
      const flagEffort =
        typeof msg.effort === "string" ? msg.effort : storedFlags?.effort;
      const flagModel =
        typeof msg.model === "string" ? msg.model : storedFlags?.model;
      // Persist the resolved mode (blank → auto) so a later resume does
      // not fall back to CLI default prompting.
      const recordedPermissionMode =
        typeof flagPermissionMode === "string" && flagPermissionMode.trim()
          ? flagPermissionMode.trim()
          : "auto";
      const recordFlags = localOrigin
        ? !isCodex &&
          msg.announceAsNew === true &&
          lookupSessionFlags(sessionId) === null
        : !isCodex;
      if (recordFlags)
        recordSessionFlags(sessionId, {
          permissionMode: recordedPermissionMode,
          effort: flagEffort,
          model: flagModel,
        });
      // claude resume MUST use `--resume`: `--session-id <existing-id>`
      // makes the CLI print "Error: Session ID … is already in use." and
      // exit instantly (verified on Claude Code v2.1.170) — the phone PTY
      // died with zero output and the injected message went nowhere, while
      // the phone still showed "delivered" (input_ack only means the bytes
      // hit the pty). `--session-id` stays for genuinely NEW sessions,
      // where the id doesn't exist yet.
      const claudeSessionFlag =
        msg.announceAsNew === true ? "--session-id" : "--resume";
      const provider = isCodex
        ? { extraEnv: {}, settingsArgs: [] as string[], source: "none" }
        : msg.announceAsNew === true
          ? claudeProviderLaunchForNewSession()
          : providerLaunchForResume(sessionId);
      // Fail closed before any launch side effect: a Claude / Codex PTY never
      // starts on an egress that may differ from the user's own runs of it.
      const termEgress = resolveAgentEgress(
        !isCodex && provider.settingsArgs[1] ? [provider.settingsArgs[1]] : [],
        isCodex
          ? undefined
          : {
              env: provider.extraEnv,
              settingsPath: provider.settingsArgs[1],
              source: provider.source,
            },
      );
      log(describeEngineEgress(termEgress));
      if (!termEgress.ok) {
        sendLiveFrame({
          type: "cc_event",
          sessionId: msg.announceAsNew === true ? "new" : sessionId,
          kind: "result_error",
          payload: { errors: [termEgress.message], code: ENGINE_EGRESS_CODE },
        });
        safeSend({ type: "cc_term_bye", termId });
        return;
      }
      if (!isCodex && provider.source !== "none") {
        log(
          `phone PTY inherits Claude provider from ${provider.source}` +
            (provider.settingsArgs[1]
              ? ` settings=${provider.settingsArgs[1]}`
              : ""),
        );
        const settingsPath = provider.settingsArgs[1];
        const wrapper =
          (settingsPath &&
            wrapperNameForSettingsPath(settingsPath, readShellRc())) ||
          harnessCommandForSession(sessionId);
        rememberHarnessCommand(sessionId, wrapper);
        // Pin the birth provider for NEW sessions so later resumes stay on
        // it. Resumes need no pin here — the resolver already persists its
        // own live sightings, and a fallback guess must never be persisted
        // over a session's real routing.
        if (msg.announceAsNew === true) {
          rememberProviderLaunch(sessionId, {
            env: provider.extraEnv,
            settingsPath,
          });
        }
      }
      const args = isCodex
        ? msg.announceAsNew === true
          ? []
          : ["resume", sessionId]
        : [
            claudeSessionFlag,
            sessionId,
            // Add the localized-media dir to the workspace so reading a
            // downloaded image (localizeCcMediaInText writes it OUTSIDE the
            // project cwd) is auto-approved — otherwise the Read triggers a
            // permission prompt and the turn freezes (the curl freeze just
            // moves to Read). Applies to every phone CC PTY (new + resume).
            // Only THIS session's private dir (0700) — never the shared
            // root, so one session cannot list another session's images.
            // Privacy-mode decrypted images land in the same dir.
            // The standalone iOS composer sends text only. Giving that PTY an
            // empty media directory opens Claude's additional-directory consent
            // screen before the first message can reach the real composer.
            ...(termId.startsWith("native-")
              ? [] : termMediaDirArgs(sessionId)),
            ...provider.settingsArgs,
            ...ccExtraFlags(
              recordedPermissionMode,
              flagEffort,
              flagModel,
            ),
          ];
      // Device-tool MCP proxy for phone PTY sessions (parity with the
      // attach-manager/session-runner path — before this, PTY-spawned engines
      // had NO device tools at all): claude loads a per-session config file
      // via `--mcp-config`; codex reads its block from ~/.codex/config.toml.
      // PTY claude gets its sessionId upfront (`--session-id`), so no rekey
      // dance is needed — the route id IS the file key.
      const termMcp: McpConfigInput | undefined = mcpWiring
        ? {
            engine: isCodex ? "codex" : "claude",
            sessionId,
            cloudUrl: mcpWiring.cloudUrl,
            busToken: mcpWiring.busToken,
            home: mcpWiring.home,
            relay: mcpWiring.relay ? createRelayLease(mcpWiring.relay) : undefined,
          }
        : undefined;
      if (termMcp) {
        const mcpPath = writeMcpConfig(termMcp);
        if (!isCodex && mcpPath) args.push("--mcp-config", mcpPath);
      }
      let forgetTermOwner: (() => void) | undefined;
      // Once the term exists its onExit owns MCP cleanup; before that, a
      // failed launch must drop the config file and this holder's nonce.
      let termStarted = false;
      try {
        const baseEnv = Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] =>
              typeof entry[1] === "string",
          ),
        );
        const launchEnv: Record<string, string> = {
          ...baseEnv,
          ...(opts.engineEnv ?? {}),
          // Existing Claude token (see engineSpawn above). Spread
          // below provider.extraEnv so provider-routed launches keep theirs.
          ...legacyClaudeCredentialEnv,
          ...provider.extraEnv,
        };
        const env = termStartEnv(
          applyEngineEgress(launchEnv, termEgress),
          msg,
        );
        // The phone's folder pick IS the user's trust grant — record it the
        // way the official CLI would, BEFORE spawn, or an untrusted cwd parks
        // claude on its interactive trust gate: since 2.1.259 that gate
        // deadlocks input behind an unanswered terminal query AND defaults to
        // "No, exit", so the phone's queued first message can never get the
        // session running (idle-reaped 10 min later with zero history). Use
        // the final spawn env so a CLAUDE_CONFIG_DIR override lands the grant
        // in the config the child actually reads.
        if (!isCodex) ensureClaudeWorkspaceTrusted(cwd, { env });
        let launchRoute = discoverSessionNetworks?.routeFor(sessionId);
        if (!isCodex && discoverSessionNetworks) {
          launchRoute = discoverSessionNetworks.register(sessionId, launchRoute?.runtimeInstanceId ?? randomUUID(), env, { cwd, settingsArgs: networkSettings(args) });
          refreshSessionNetwork(ws);
        }
        let isCurrentPtyProcess = () => false;
        const term = startManagedTerm({
          isCurrentTarget: () => {
            if (!sessionNetworkEnabled) return true;
            if (!isCurrentPtyProcess()) return false;
            const current = discoverSessionNetworks?.routeFor(sessionId);
            return !!launchRoute && !!current && !current.unavailable &&
              current.channelId === launchRoute.channelId &&
              current.runtimeInstanceId === launchRoute.runtimeInstanceId;
          },
          hub,
          spawnPty: (spawnOptions) => {
            const handle = realSpawnPtySelfHealing(spawnOptions);
            isCurrentPtyProcess = capturePtyProcessFence(handle);
            if (launchRoute && handle.pid) {
              forgetTermOwner = discoverSessionNetworks?.recordOwner(sessionId, launchRoute.runtimeInstanceId, handle.pid);
            }
            return handle;
          },
          termId,
          sessionId,
          command: engine === "codex" ? resolveCodexBin() : resolveClaudeBin(),
          args,
          cwd,
          cols,
          rows,
          env,
          // Eagerly-created ("new") sessions are reaped if the user never sends
          // into them (abandoned folder-pick). Resumes of existing sessions are
          // never reaped — they already have real history to keep alive.
          idleReapMs: msg.announceAsNew === true ? 10 * 60 * 1000 : undefined,
          onStall: ({ aliveMs }) => {
            // TOTAL silence past the first-frame window = spawn hang or the
            // engine died before its first byte. (A blocking terminal query
            // we don't answer would NOT trip this — its escape bytes are
            // themselves output and cancel the watch.) Loud, not fatal.
            log(
              `phone PTY stalled pre-paint term=${termId} session=${sessionId} after=${aliveMs}ms`,
            );
          },
          onExit: ({ aliveMs, tail }) => {
            void notifySnapshotProcessExited(sessionId).catch(() => log("snapshot exit unavailable"));
            forgetTermOwner?.();
            managedTerms.delete(termId);
            pendingCliCreates.delete(termId);
            managedTermSessions.delete(termId);
            managedTermProcessFences.delete(termId);
            // Remove the per-session MCP config (file for claude, toml block
            // for codex) so ~/.nexting doesn't accumulate dead configs.
            if (termMcp) {
              cleanupMcpConfig(termMcp.engine, sessionId, opts.home);
              releaseMcpRelay(termMcp);
            }
            // An engine that dies right after spawn (e.g. claude refusing a
            // resume) used to vanish silently — its bytes only streamed to
            // the phone viewer. Keep the dying words in the bridge log.
            const lastWords = stripAnsi(tail).trim().slice(-200);
            log(
              `phone PTY exited term=${termId} session=${sessionId} alive=${aliveMs}ms` +
                (lastWords ? ` tail=${JSON.stringify(lastWords)}` : ""),
            );
          },
        });
        termStarted = true;
        managedTerms.set(termId, {
          ...term,
          stop: () => {
            forgetTermOwner?.();
            term.stop();
          },
        });
        if (!isCodex && msg.announceAsNew === true) pendingCliCreates.set(termId, sessionId);
        managedTermSessions.set(termId, sessionId);
        managedTermProcessFences.set(termId, () => isCurrentPtyProcess());
        if (msg.announceAsNew === true) {
          sendLiveFrame({
            type: "cc_event",
            sessionId: "new",
            kind: "system_init",
            payload: { session_id: sessionId, cwd },
          });
        }
        log(
          `phone-started ${engine} PTY term=${termId} session=${sessionId}` +
            (isCodex ? "" : ` permission=${recordedPermissionMode}`),
        );
      } catch (e) {
        forgetTermOwner?.();
        if (termMcp && !termStarted) {
          cleanupMcpConfig(termMcp.engine, sessionId, opts.home);
          releaseMcpRelay(termMcp);
        }
        sendLiveFrame({
          type: "cc_event",
          sessionId: msg.announceAsNew === true ? "new" : sessionId,
          kind: "result_error",
          payload: {
            errors: [
              `无法启动 ${isCodex ? "Codex" : "Claude Code"} PTY 壳：${(e as Error).message}`,
            ],
          },
        });
        safeSend({ type: "cc_term_bye", termId });
      }
      return;
    }
    // Single-mirror process: route down-frames to its pty.
    if (msg.type === "cc_term_input" && msg.termId === mirrorTermId) {
      const requestId = msg.requestId as string | undefined;
      const receiptSession = msg.sessionId as string | undefined;
      const inputData = String(msg.data ?? "");
      void writeMirrorRemoteInput(inputData).then((ok) => {
        if (!requestId || !receiptSession) return;
        safeSend({
          type: "cc_event",
          kind: "send_receipt",
          sessionId: receiptSession,
          payload: {
            requestId,
            ok,
            ...(ok ? {} : { error: "pty_write_failed" }),
          },
        });
        if (ok) {
          // Mirror output never traverses the hub wrapper, so bind the
          // term↔session here (first phone input names the session) — else
          // the delivery confirmer's mid-turn skip (isRunning) stays inert
          // on this path and queued input would false-stall.
          turnProbe.noteTermHello(mirrorTermId, receiptSession);
          bindMirrorSession(receiptSession);
          deliveryConfirm?.arm({
            termId: mirrorTermId,
            sessionId: receiptSession,
            requestId,
            data: inputData,
          });
        }
      });
      return;
    }
    if (msg.type === "cc_term_resize" && msg.termId === mirrorTermId) {
      mirrorRef?.resize(msg.cols, msg.rows);
      return;
    }
    if (msg.type === "cc_term_refresh" && msg.termId === mirrorTermId) {
      mirrorRef?.refresh();
      return;
    }
    if (msg.type === "cc_term_prompt_answer") {
      const termId = String(msg.termId ?? "");
      const promptId = String(msg.promptId ?? "");
      const responseId = typeof msg.responseId === "string" && msg.responseId.length > 0 && msg.responseId.length <= 512 ? msg.responseId : undefined;
      void answerTermControl({ termId, sessionId: msg.sessionId, promptId, responseId,
        optionIndex: msg.optionIndex, ...(Array.isArray(msg.answers) ? { answers: msg.answers } : {}) }).then(receipt => {
        if (responseId) sendLiveFrame({ type: "cc_event", sessionId: msg.sessionId, kind: "control_receipt",
          payload: { controlRequestId: promptId, responseId, ...receipt } });
      }).catch(() => {
        if (responseId) sendLiveFrame({ type: "cc_event", sessionId: msg.sessionId, kind: "control_receipt",
          payload: { controlRequestId: promptId, responseId, ok: false, status: "unconfirmed" } });
      });
      return;
    }
    dispatchBridgeMessage(handler, msg, (error) => {
      log(`bridge handler error: ${(error as Error).message}`);
    });
    attachMgr.handle(msg);
  }

  // Dial resilience on unreliable networks: build the ordered dial-target list
  // and escalate through it
  // on consecutive failures. Hosts first (normal DNS / a CF-proxied ingress),
  // then raw-IP fallbacks for the primary host with SNI+Host pinned so TLS still
  // validates against the real cert. `dialAttempt` advances on each close and
  // resets to 0 on a successful open, so a recovered DNS path is always retried
  // first next cycle.
  const primaryHost = (() => {
    try {
      return new URL(opts.url).hostname;
    } catch {
      return "";
    }
  })();
  const endpoints =
    opts.endpoints && opts.endpoints.length ? opts.endpoints : [opts.url];
  const fallbackIps = (opts.fallbackIps ?? []).filter(Boolean);
  let dialAttempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  function dialTargets(): {
    label: string;
    wsUrl: string;
    wsOpts: WebSocket.ClientOptions & { servername?: string };
  }[] {
    const out: {
      label: string;
      wsUrl: string;
      wsOpts: WebSocket.ClientOptions & { servername?: string };
    }[] = [];
    for (const ep of endpoints) {
      out.push({
        label: ep,
        wsUrl: ep,
        wsOpts: {
          agent: controlPlane.agentFor(ep),
          headers: { Authorization: `Bearer ${opts.token}` },
        },
      });
    }
    for (const ip of controlPlane.proxyUrl ? [] : fallbackIps) {
      let ipUrl = "";
      try {
        const u = new URL(opts.url);
        u.host = ip;
        ipUrl = u.toString();
      } catch {
        continue;
      }
      out.push({
        label: `${ip} (SNI ${primaryHost})`,
        wsUrl: ipUrl,
        // Dial the IP directly but present the real hostname for SNI + Host so the
        // TLS cert validates and the cloud's vhost routing still matches.
        wsOpts: {
          agent: controlPlane.agentFor(opts.url),
          servername: primaryHost,
          headers: {
            Host: primaryHost,
            Authorization: `Bearer ${opts.token}`,
          },
        },
      });
    }
    return out;
  }

  /** Schedule the next connect() with exponential backoff + dial-target
   * escalation. Shared by the pre-open race (all legs failed) and the
   * post-open close handler. */
  const stopNetworkRecoveryWatch = watchNetworkRecovery(() => {
    if (stopped) return;
    // An OPEN TCP socket may still point at the old route. Ask the current
    // peer for fresh evidence; only sustained silence permits reconnect.
    probeAfterNetworkChange?.();
    // A network change is not evidence the other machine left.
    if (!retryTimer || dialWatchdog || identityHold) return;
    clearTimeout(retryTimer); retryTimer = null;
    connect();
  });

  function scheduleRetry(minimumDelayMs = 0) {
    if (stopped) return;
    if (retryTimer || dialWatchdog) return;
    if (reconnectBackoff.stable()) dialAttempt = 0;
    else dialAttempt++;
    const retryDelay = Math.max(minimumDelayMs, reconnectBackoff.nextDelay());
    observation.retry("transport", retryDelay);
    log(`disconnected — retrying in ${retryDelay}ms`);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, retryDelay);
  }

  // Explicit control proxies are pinned: never probe or race a direct route.
  const PROXY_HEAD_START_MS = 0;
  const HANDSHAKE_TIMEOUT_MS = 15_000;
  // Silent stall: a managed worker once sat 31 minutes with NO socket,
  // NO pending retry and zero log lines — some dial path hung outside every
  // existing watchdog (the ws handshakeTimeout does not bound a custom-agent
  // CONNECT that never completes, and any missed scheduleRetry leaves nothing
  // pending). Two guards make "not connected AND no recovery in flight"
  // impossible: a dial watchdog bounding one connect() attempt end-to-end,
  // plus the liveness invariant armed next to the initial connect().
  const DIAL_WATCHDOG_MS = HANDSHAKE_TIMEOUT_MS + PROXY_HEAD_START_MS + 5_000;
  let dialWatchdog: ReturnType<typeof setTimeout> | null = null;
  const clearDialWatchdog = () => {
    if (dialWatchdog) clearTimeout(dialWatchdog);
    dialWatchdog = null;
  };
  type DialTarget = ReturnType<typeof dialTargets>[number];
  function dialVariants(target: DialTarget): DialTarget[] { return [target]; }

  /** `replacing`: dial a replacement for this exact OPEN but receive-silent
   * socket. It stays the current socket until a replacement leg opens; if the
   * dial fails while it is still open, no retry is scheduled for it. */
  function connect(replacing?: WebSocket) {
    if (stopped || dialWatchdog || retryTimer || opts.identityRefused) return;
    if (replacing !== undefined) {
      if (ws !== replacing || replacing.readyState !== WebSocket.OPEN) return;
    } else if (
      ws &&
      (ws.readyState === WebSocket.CONNECTING ||
        ws.readyState === WebSocket.OPEN)
    ) {
      return;
    }
    if (replacing === undefined) observation.dial();
    const retainedOriginal = () =>
      replacing !== undefined &&
      ws === replacing &&
      replacing.readyState === WebSocket.OPEN;
    const retryUnlessRetained = () => {
      if (retainedOriginal()) {
        log("replacement dial failed — keeping the established connection");
        return;
      }
      scheduleRetry();
    };
    abortDial?.();
    const targets = dialTargets();
    const target = targets[Math.min(dialAttempt, targets.length - 1)];
    const variants = dialVariants(target);
    const candidates: WebSocket[] = [];
    let settled = false;
    let failures = 0;
    let nextVariant = 0;
    let dialCause: CloudDialCause = "network_unreachable";
    let headStart: ReturnType<typeof setTimeout> | null = null;

    // Bound the whole dial race: a custom-agent CONNECT that never resolves
    // fires neither open/error/close nor handshakeTimeout, which is exactly
    // how that worker stalled. One timeout per connect() attempt.
    // dialWatchdog !== null doubles as the "dial in flight" signal the
    // liveness invariant checks.
    clearDialWatchdog();
    dialWatchdog = setTimeout(() => {
      dialWatchdog = null;
      if (stopped) return;
      log("dial watchdog: no leg opened in time — aborting and retrying");
      // Mark the race settled BEFORE killing the legs: a leg that opens late
      // must hit the `settled` guard and be terminated, never adopted while
      // the retry below dials a replacement race (double-adopt leaks the
      // first heartbeat interval onto the orphaned socket).
      settled = true;
      abortDial?.();
      if (!retainedOriginal()) { observation.closed(); reportTransportState({ state: "disconnected", cause: dialCause }); }
      retryUnlessRetained();
    }, DIAL_WATCHDOG_MS);
    dialWatchdog.unref?.();

    // stop() must be able to kill in-flight dial legs: a CONNECT black-holed
    // by a dead proxy otherwise keeps a half-open TCP socket alive for up to
    // HANDSHAKE_TIMEOUT_MS after the bridge is told to exit.
    abortDial = () => {
      if (headStart) clearTimeout(headStart);
      headStart = null;
      for (const sock of candidates)
        if (sock.readyState === WebSocket.CONNECTING) {
          // Admission listeners must survive cancellation until physical close.
          sock.once("error", () => {}); // terminate() on CONNECTING emits 'error'
          try {
            sock.terminate();
          } catch {
            /* already dead */
          }
        }
    };

    const onCandidateFail = (label: string, why: string) => {
      failures++;
      if (settled || stopped) return;
      log(`dial ${label} failed: ${why}`);
      // The proxied leg died before the direct racer's head start elapsed —
      // launch the direct leg immediately instead of waiting out the timer.
      if (headStart && nextVariant < variants.length) {
        clearTimeout(headStart);
        headStart = null;
        launch();
        return;
      }
      if (failures >= variants.length) {
        settled = true;
        clearDialWatchdog();
        if (!retainedOriginal()) { observation.closed(); reportTransportState({ state: "disconnected", cause: dialCause }); }
        retryUnlessRetained();
      }
    };

    const launch = () => {
      if (settled || stopped || nextVariant >= variants.length) return;
      const v = variants[nextVariant++];
      let sock: WebSocket;
      try {
        sock = sessionNetworkEnabled && discoverSessionNetworks
          ? createSessionNetworkTransport({
              url: v.wsUrl,
              bridgeId: opts.bridgeId!,
              accountDeviceId: networkAccountDeviceId!,
              protocolVersion: 2,
              resourceBudget,
              discover: discoverSessionNetworks,
              ...defaultNetworkRoute(),
              socketOptions: v.wsOpts,
              createSocket: createObservedSocket,
              log,
            })
          : createBudgetedControlSocket(v.wsUrl, {
              handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
              ...v.wsOpts,
            }, resourceBudget, { proxyUrl: controlPlane.proxyUrl, createSocket: createObservedSocket });
      } catch (e) {
        onCandidateFail(v.label, (e as Error).message);
        return;
      }
      candidates.push(sock);
      let done = false;
      sock.once("open", () => {
        if (done) return;
        done = true;
        if (settled || stopped) {
          connectionEvidence.cancel(sock);
          // Lost the race (or stop() ran while dialing) — drop this leg.
          try {
            sock.terminate();
          } catch {
            /* already dead */
          }
          return;
        }
        settled = true;
        if (headStart) clearTimeout(headStart);
        for (const other of candidates)
          if (other !== sock) {
            connectionEvidence.cancel(other);
            // Physical-close admission listeners must survive cancellation.
            // terminate() on a still-CONNECTING loser emits 'error'
            // ("closed before the connection was established") — keep a
            // swallow-listener attached or it crashes as an unhandled
            // 'error' event.
            other.once("error", () => {});
            try {
              other.terminate();
            } catch {
              /* already dead */
            }
          }
        const original = retainedOriginal() ? replacing! : null;
        if (original) {
          // Same teardown as a close of the current socket, minus the
          // disconnected report and retry: the replacement is already open.
          discardPolicyQueue(original);
          cleanup();
        }
        // A probe leaves the original diagnostic generation intact until a
        // replacement really wins. Fence late work when adopting that winner.
        if (replacing !== undefined) observation.dial();
        adopt(sock, v.label);
        if (original) {
          log("replacement connection opened — retiring the silent connection");
          // ws already points at the replacement, so its close handler is inert.
          original.once("error", () => {});
          try {
            original.terminate();
          } catch {
            /* already dead */
          }
        }
      });
      const failOnce = (why: string) => {
        if (done) return;
        done = true;
        try {
          sock.terminate();
        } catch {
          /* already dead */
        }
        onCandidateFail(v.label, why);
      };
      sock.once("error", (e) => {
        const cause = classifyCloudDialError(e);
        // Interception outranks every other leg's failure; a 5xx outranks silence.
        if (cause === "tls_intercepted" || (cause === "server_unavailable" && dialCause === "network_unreachable"))
          dialCause = cause;
        failOnce((e as Error).message);
      });
      sock.once("close", (code) => failOnce(`close ${code}`));
    };

    launch();
    if (variants.length > 1)
      headStart = setTimeout(() => {
        headStart = null;
        launch();
      }, PROXY_HEAD_START_MS);
  }

  /** Wire the winning (already-open) socket: hello, snapshot/heartbeat timers,
   * message/close handlers. Body unchanged from the old single-path
   * ws.on("open") — it just runs immediately because the race already opened
   * the socket. */
  function adopt(sock: WebSocket, dialLabel: string) {
    observation.connected();
    clearDialWatchdog();
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    const socketGeneration = ++connectionGeneration;
    snapshotSocketAbort.abort();
    snapshotSocketAbort = new AbortController();
    snapshotPublishedSocket = null;
    snapshotReadinessRepair = null;
    lastJson = "";
    snapshotInFlight = false;
    snapshotStartedAtMs = null;
    if (!isCodex) attachMgr.stopTuiOperations({ preserveAcceptedAnswers: true });
    activeAccountScope = null;
    activeAccountScopeGeneration = null;
    keyStore.clearContext();
    resetPeerGenerationState();
    ws = sock;
    const receiveLiveness = createBridgeReceiveLiveness({
      intervalMs: heartbeatIntervalMs,
      // Keep the existing injectable option compatible; it now bounds all
      // receive silence, not just one class of heartbeat reply.
      silenceMs: heartbeatAckTimeoutMs,
      networkChangeMs: networkChangeTimeoutMs,
      firstAckMs: firstAckGraceMs,
      replacementProbeMs,
    });
    closePolicyGate(sock, true);
    const policySyncController = new AbortController();
    let connectionGone = false;
    helloSent = false;
    adoptedAtMs = Date.now();
    reconnectBackoff.opened();
    clearHandshakeWatchdog();
    handshakeWatchdog = setTimeout(() => {
      handshakeWatchdog = null;
      if (stopped || helloSent || ws !== sock || policySyncActive) return;
      log(
        "handshake watchdog: open socket never completed hello — terminating",
      );
      try {
        sock.terminate();
      } catch {
        /* close handler will reconnect */
      }
    }, BRIDGE_CLIENT_HANDSHAKE_BUDGET_MS);
    handshakeWatchdog.unref?.();
    let advertisedE2EEnabled: boolean | null = null;
    let activeEnablementAbort: AbortController | null = null;
    let readinessRetryTimer: ReturnType<typeof setTimeout> | null = null;
    // Per socket, so a new socket starts the storage backoff over at 1s.
    let storageRetry: { delayMs: number; peerGeneration: number } | null = null;
    const clearReadinessRetry = () => {
      if (readinessRetryTimer) {
        clearTimeout(readinessRetryTimer);
        if (ws === sock) observation.cancelRetry("e2e");
      }
      readinessRetryTimer = null;
    };
    const policySyncTimeoutMs =
      typeof opts.e2ePolicySyncTimeoutMs === "number" &&
      Number.isFinite(opts.e2ePolicySyncTimeoutMs) &&
      opts.e2ePolicySyncTimeoutMs >= 0
        ? opts.e2ePolicySyncTimeoutMs
        : 5_000;
    const sessionNetworkResync = createSessionNetworkResync({
      isCurrent: () =>
        !stopped && !connectionGone && ws === sock &&
        sock.readyState === WebSocket.OPEN && policyReadySocket === sock,
      resyncSession: (sessionId) => hub?.resyncToCloud(sessionId),
      publishSnapshot: () => { void pushSnapshot(true); },
    });
    const abortThisPolicySync = () => {
      connectionGone = true;
      sessionNetworkResync.stop();
      policySyncController.abort();
      activeEnablementAbort?.abort();
      clearReadinessRetry();
    };
    abortPolicySync = abortThisPolicySync;
    // An open socket can be stuck before hello (for example a rejected policy
    // credential). Only an exact-serving-socket receipt proves registration.
    let registrationConfirmed = false;
    reportTransportState({ state: "connecting" });
    const sendCurrentHello = (): void => {
      ensureCCSubagentLaneReady();
      const distribution = bridgeDistribution();
      const accountDeviceId =
        opts.accountDeviceId ?? process.env.NEXTING_ACCOUNT_DEVICE_ID;
      advertisedE2EEnabled = e2eIsEnabled();
      const e2ePublicKey = advertisedE2EEnabled ? helloE2EPublicKey() : null;
      sock.send(
        JSON.stringify({
          type: "cc_hello",
          host: os.hostname(),
          machineName: os.hostname(),
          ...(selfHostedProfileEnabled() ? { computerName: selfHostedComputerName() } : {}),
          version: VERSION,
          engine,
          platform: process.platform,
          capabilities: buildBridgeCapabilities({
            isCodex,
            e2eEnabled: advertisedE2EEnabled,
            subagentRegistryReady: ccSubagentRegistry !== null,
            subagentWatcherReady: ccSubagentLaneService !== null,
            distribution,
          }),
          ...(opts.bridgeId ? { bridgeId: opts.bridgeId } : {}),
          ...(accountDeviceId ? { accountDeviceId } : {}),
          ...(opts.machineFingerprint ? { machineFingerprint: opts.machineFingerprint } : {}),
          // Non-secret process identity is unconditional so a phone connected
          // while E2E is disabled can hot-enable and immediately echo it.
          e2eBridgeEpoch,
          ...(selfHostedProfileEnabled() ? { sequenceRecovery: SEQUENCE_RECOVERY, pushRegistration: PUSH_REGISTRATION } : {}),
          e2eCapabilities: buildE2ECapabilities(
            keyStore.sequencePersistenceCapability(),
            {
              encryptedMedia: true,
              encryptedPushPreview: true,
            },
          ),
          ...(e2ePublicKey !== null
            ? {
                e2ePublicKey,
                e2eDeviceId: opts.bridgeId ?? "",
              }
            : {}),
        }),
      );
    };

    const sendHeartbeat = () => {
      if (stopped || ws !== sock || connectionGeneration !== socketGeneration) return;
      try {
        sock.send(JSON.stringify(buildHeartbeatFrame({
          sessionListHealth: latestSessionListHealth,
          activeAsyncControls: isCodex ? codexObservedControls?.activeAsyncControls() : undefined,
          desktopAlive: isCodex ? (codexDesktop?.isReady?.() ?? false) : undefined,
        })));
      } catch { /* receive timeout / close owns recovery */ }
    };
    probeAfterNetworkChange = () => {
      if (stopped || ws !== sock || sock.readyState !== WebSocket.OPEN) return;
      receiveLiveness.networkChanged();
      sendHeartbeat();
    };
    let nextReplacementProbeAtMs = 0;
    void (async () => {
      connectionAcked = false;
      if (hbTimer) clearInterval(hbTimer);
      hbTimer = setInterval(() => {
        if (ws !== sock || connectionGeneration !== socketGeneration) return;
        const heartbeatDeadline = sessionNetworkHeartbeatDeadline(sock);
        if (receiveLiveness.shouldReconnect() &&
            !(heartbeatDeadline !== undefined && Date.now() < heartbeatDeadline)) {
          if (recoverSessionNetworkHeartbeat(sock)) return;
          log(
            "initial heartbeat acknowledgement timed out — reconnecting",
          );
          try {
            ws?.terminate();
          } catch {
            /* close handler will reconnect */
          }
          return;
        }
        // A black-holed established socket never closes on its own until the
        // kernel gives up (minutes), while Cloud already refuses work on it.
        // Dial a replacement and keep this socket until the replacement opens;
        // a failed dial leaves it in place (silence alone never closes it).
        if (
          !isSessionNetworkTransport(sock) &&
          Date.now() >= nextReplacementProbeAtMs &&
          receiveLiveness.shouldProbeReplacement()
        ) {
          nextReplacementProbeAtMs = Date.now() + replacementProbeMs;
          log(
            `no inbound traffic for ${Math.round(replacementProbeMs / 1000)}s on an established connection — dialing a replacement (keeping this one until it opens)`,
          );
          connect(sock);
        }
        sendHeartbeat();
      }, heartbeatIntervalMs);
      const peerIp = (
        (ws as unknown as { _socket?: { remoteAddress?: string } })?._socket
          ?.remoteAddress ?? ""
      ).replace(/^::ffff:/, "");
      if (peerIp) {
        try {
          opts.onConnectedIp?.(peerIp);
        } catch {
          /* persistence is best-effort */
        }
      }
      // HTTP policy can fail while this WS is already open. Retry on this
      // socket — never close 1013 and queue another dial.
      policySyncActive = true;
      let policySynchronized = false;
      try {
        while (true) {
          if (
            stopped ||
            connectionGone ||
            ws !== sock ||
            sock.readyState !== WebSocket.OPEN
          ) {
            break;
          }
          const attempt = new AbortController();
          const policyPhase = observation.phase("readiness", "policy", policySyncTimeoutMs);
          const attemptTimeout = setTimeout(
            () => attempt.abort(),
            policySyncTimeoutMs,
          );
          attemptTimeout.unref?.();
          const abortAttempt = () => attempt.abort();
          policySyncController.signal.addEventListener("abort", abortAttempt);
          try {
            policySynchronized = await synchronizePolicyBeforeHello(
              attempt.signal,
              sock,
              socketGeneration,
              policyPhase,
            );
          } finally {
            clearTimeout(attemptTimeout);
            policySyncController.signal.removeEventListener(
              "abort",
              abortAttempt,
            );
          }
          if (policySynchronized) break;
          closePolicyGate(sock, true);
          const plan = planPolicySyncFailure({
            socketOpen: sock.readyState === WebSocket.OPEN,
            stopped: stopped || connectionGone,
          });
          if (plan.action === "give-up") break;
          observation.retry("e2e", plan.delayMs, "E2E_FAILED");
          log("e2e policy sync failed — retrying on the same socket");
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              policySyncController.signal.removeEventListener("abort", abortWait);
              if (ws === sock) {
                if (!stopped && !connectionGone && sock.readyState === WebSocket.OPEN) observation.retryStarted("e2e");
                else observation.cancelRetry("e2e");
              }
              resolve();
            }, plan.delayMs);
            const abortWait = () => {
              clearTimeout(timer);
              if (ws === sock) observation.cancelRetry("e2e");
              resolve();
            };
            policySyncController.signal.addEventListener("abort", abortWait, {
              once: true,
            });
          });
        }
      } finally {
        policySyncActive = false;
      }
      if (
        stopped ||
        connectionGone ||
        ws !== sock ||
        sock.readyState !== WebSocket.OPEN
      ) {
        return;
      }
      if (!policySynchronized) {
        return;
      }
      log(`connected to ${dialLabel}${peerIp ? ` [${peerIp}]` : ""}`);
      // A fresh cloud link is a real "this Mac is needed" moment: make sure
      // the Codex daemon is warm. No-op when healthy or busy, self-heals
      // when dead, debounced against reconnect flaps.
      codexDaemonGuard?.ensureLive("cloud-connect");
      sendCurrentHello();
      helloSent = true;
      clearHandshakeWatchdog();
      snapshotSweepActive = true;
      const scheduleSnapshotSweep = () => {
        if (!snapshotSweepActive) return; // torn down — never resurrect
        const idleFor = Date.now() - lastFsPush;
        const delay =
          idleFor >= 120_000 ? Math.max(interval * 4, 60_000) : interval;
        snapTimer = setTimeout(() => {
          void Promise.resolve(pushSnapshot())
            .catch(() => {})
            .finally(scheduleSnapshotSweep);
        }, delay);
      };
      if (!isCodex) scheduleSnapshotSweep();
      // Start the phone-controllable local terminal shell once (the `run` command).
      if (opts.localShell && !shellStarted) {
        shellStarted = true;
        try {
          const shell = startLocalShell({
            attachMgr,
            sessionId: opts.localShell.sessionId,
            cwd: opts.localShell.cwd,
            write: (s) => process.stdout.write(s),
          });
          rl = readline.createInterface({ input: process.stdin });
          rl.on("line", (l) => shell.onLine(l));
          log(`local shell attached (session=${opts.localShell.sessionId})`);
          // Refresh only after an actual controllable session exists.
          pushSnapshot(true);
        } catch (error) {
          if (!(error instanceof CodexAccountUnverifiedError)) throw error;
          process.stdout.write(`${codexAccountAdmissionMessage}\n`);
          log("local Codex shell not started: codex_account_unverified");
        }
      }
      // Start the pty terminal mirror once (the `mirror` command).
      if (opts.mirror && !mirrorStarted) {
        mirrorStarted = true;
        if (e2eIsEnabled()) {
          log("mirror rejected: E2E requires an authoritative session binding");
          return;
        }
        // Dynamic import keeps the native node-pty dep out of non-mirror paths.
        const { realSpawnPtySelfHealing } = await import("./pty-spawn.js");
        const { createMirror } = await import("./pty-mirror.js");
        const cwd = opts.mirror.cwd;
        const termId = `${process.pid}-${cwd.replace(/[^a-zA-Z0-9]/g, "-")}`;
        mirrorTermId = termId;
        // Register a PLACEHOLDER with the turn probe now (the session is named
        // on the first phone input): mirror output never traverses the hub
        // wrapper, so without this the probe never sees the term, isRunning
        // stays inert, and a first-ever phone send landing mid-turn would be
        // armed and false-stall while the TUI queues it.
        turnProbe.noteTermHello(termId);
        // If the mirror command already names its session (--resume/--session-id),
        // bind now so a known manual title overrides OSC titles from the start;
        // otherwise the binding lands on the first phone input (below).
        bindMirrorSession(sessionIdFromArgs(opts.mirror.args));
        const cols = process.stdout.columns || 80;
        const rows = process.stdout.rows || 24;
        sendFrame({
          type: "cc_term_hello",
          termId,
          cwd,
          title: opts.mirror.command.split("/").pop() ?? "claude",
          cols,
          rows,
        });
        mirrorRef = createMirror({
          spawnPty: realSpawnPtySelfHealing,
          command: opts.mirror.command,
          args: opts.mirror.args,
          cwd,
          cols,
          rows,
          // The local stream passes through the tab-title filter: while a
          // manual rename override exists it swallows/rewrites the child's
          // OSC 0/2 auto-titles; with no override it is byte-transparent.
          onLocal: (d) => process.stdout.write(mirrorTabTitle.push(d)),
          onOutput: (d) => {
            const data = Buffer.from(d, "utf8").toString("base64");
            promptDetector.noteOutput(termId, data);
            turnProbe.noteOutput(termId, data);
            safeSend({ type: "cc_term_output", termId, data });
          },
          onExit: () => {
            turnProbe.noteTermBye(termId);
            promptDetector.noteTermBye(termId);
            deliveryConfirm?.noteTermBye(termId);
            if (mirrorSessionId) void notifySnapshotProcessExited(mirrorSessionId).catch(() => log("snapshot exit unavailable"));
            mirrorSessionId = undefined;
            mirrorTabTitle.clear();
            safeSend({ type: "cc_term_bye", termId });
            opts.onMirrorExit?.();
          },
        });
        if (process.stdin.isTTY) process.stdin.setRawMode(true);
        // Reassemble SGR mouse sequences split across `data` events under lag,
        // so a scroll-wheel sequence's tail never leaks into claude's composer.
        const { createMouseSeqGuard } = await import("./mouse-seq-guard.js");
        const mouseGuard = createMouseSeqGuard((d) => mirrorRef?.writeInput(d));
        process.stdin.on("data", (b) => mouseGuard.push(b.toString("utf8")));
        process.stdout.on("resize", () =>
          mirrorRef?.resize(
            process.stdout.columns || 80,
            process.stdout.rows || 24,
          ),
        );
        log(`mirror attached (term=${termId})`);
      }
    })();

    let policyFrameSequence = 0;
    let policyFrameChain = Promise.resolve();
    const processPolicyFrame = async (msg: any, sequence: number) => {
      if (
        !helloSent ||
        connectionGone ||
        stopped ||
        ws !== sock ||
        sock.readyState !== WebSocket.OPEN
      ) {
        return;
      }
      // The authenticated HTTP policy response establishes the namespace for
      // every E2E key operation. A WS policy frame is authoritative only after
      // that scope exists; even a disabled frame must not ACK or release
      // plaintext while scope establishment failed closed.
      if (
        !activeAccountScope ||
        activeAccountScopeGeneration !== socketGeneration
      ) {
        return;
      }
      const hasUnmigratedExplicitFalse =
        e2eMigrationConfig.legacyExplicitFalse === true &&
        e2eMigrationConfig.e2ePolicyMigrated !== true;
      if (
        hasUnmigratedExplicitFalse &&
        msg.enabled === true &&
        msg.revision === 0
      ) {
        return;
      }
      if (!e2ePolicy.apply(msg.enabled, msg.revision)) return;
      const applied = e2ePolicy.snapshot();
      if (
        e2eMigrationConfig.legacyExplicitFalse === true &&
        e2eMigrationConfig.e2ePolicyMigrated !== true &&
        applied.revision > 0
      ) {
        try {
          await markE2EPolicyMigrated();
        } catch (err) {
          log(`e2e migration marker failed: ${(err as Error).message}`);
          return;
        }
      }
      let completedPeerGeneration: number | null = null;
      if (applied.enabled) {
        const readinessController = new AbortController();
        activeEnablementAbort = readinessController;
        const readinessTimeoutMs =
          typeof opts.e2eReadinessTimeoutMs === "number" &&
          Number.isFinite(opts.e2eReadinessTimeoutMs) &&
          opts.e2eReadinessTimeoutMs >= 0
            ? opts.e2eReadinessTimeoutMs
            : 15_000;
        const readinessPhase = observation.phase("readiness", "device_key", readinessTimeoutMs);
        observation.set("e2e", "starting", "E2E_PENDING");
        const readinessTimeout = setTimeout(
          () => readinessController.abort(),
          readinessTimeoutMs,
        );
        readinessTimeout.unref?.();
        try {
          while (!readinessController.signal.aborted) {
            const attemptPeerGeneration = peerGeneration;
            const isCurrent = () => {
              const currentPolicy = e2ePolicy.snapshot();
              return (
                !stopped &&
                !connectionGone &&
                ws === sock &&
                sock.readyState === WebSocket.OPEN &&
                connectionGeneration === socketGeneration &&
                activeAccountScopeGeneration === socketGeneration &&
                sequence === policyFrameSequence &&
                currentPolicy.enabled === applied.enabled &&
                currentPolicy.revision === applied.revision
              );
            };
            const guard: PeerGenerationGuard = {
              signal: readinessController.signal,
              peerGeneration: attemptPeerGeneration,
              isCurrent,
            };
            try {
              await publishE2eDeviceKey(readinessController.signal);
              assertPeerGeneration(guard);
              readinessPhase.step("catalog");
              await prepareEnabledSnapshot(sock, guard);
              assertPeerGeneration(guard);
              readinessPhase.finish();
              completedPeerGeneration = attemptPeerGeneration;
              storageRetry = null;
              break;
            } catch (err) {
              if (!isCurrent()) return;
              const failureCode = readinessController.signal.aborted ? "E2E_TIMEOUT" : err instanceof E2EStorageError ? "STORAGE_FAILED" : "E2E_FAILED";
              if (
                !readinessController.signal.aborted &&
                attemptPeerGeneration !== peerGeneration
              ) {
                continue;
              }
              readinessPhase.fail(failureCode);
              observation.set("e2e", "failed", failureCode);
              // E2EStorageError was already logged once by the key store.
              if (!(err instanceof E2EStorageError)) {
                log(
                  readinessController.signal.aborted
                    ? "e2e readiness timed out — retrying on the same socket"
                    : `e2e readiness failed — retrying on the same socket: ${(err as Error).message}`,
                );
              }
              // Heartbeat ACKs keep a handshaking socket alive, and Cloud need
              // not send policy again. Retry only this idempotent readiness
              // barrier, with a fresh bounded budget and the business gate shut.
              let plannedRetryMs = E2E_READINESS_RETRY_MS;
              if (err instanceof E2EStorageError) {
                const previous =
                  storageRetry?.peerGeneration === peerGeneration
                    ? storageRetry.delayMs
                    : null;
                plannedRetryMs = nextE2EStorageRetryDelayMs(previous);
                storageRetry = { delayMs: plannedRetryMs, peerGeneration };
              }
              const retryDelayMs =
                opts.e2eReadinessRetryDelayMs?.(
                  plannedRetryMs,
                  err instanceof E2EStorageError ? "storage" : "other",
                ) ?? plannedRetryMs;
              clearReadinessRetry();
              observation.retry("e2e", retryDelayMs, readinessController.signal.aborted ? "E2E_TIMEOUT" : "E2E_FAILED");
              readinessRetryTimer = setTimeout(() => {
                readinessRetryTimer = null;
                if (!isCurrent() || policyReadySocket === sock) {
                  if (ws === sock) observation.cancelRetry("e2e");
                  return;
                }
                observation.retryStarted("e2e");
                policyFrameChain = policyFrameChain
                  .then(() => {
                    if (isCurrent() && policyReadySocket !== sock) {
                      return processPolicyFrame(msg, sequence);
                    }
                  })
                  .catch((retryError) =>
                    log(`e2e policy retry failed: ${(retryError as Error).message}`),
                  );
              }, retryDelayMs);
              readinessRetryTimer.unref?.();
              return;
            }
          }
        } finally {
          clearTimeout(readinessTimeout);
          if (activeEnablementAbort === readinessController) {
            activeEnablementAbort = null;
          }
        }
        if (completedPeerGeneration === null) return;
      }
      if (
        ws !== sock ||
        sock.readyState !== WebSocket.OPEN ||
        connectionGeneration !== socketGeneration ||
        activeAccountScopeGeneration !== socketGeneration
      ) {
        return;
      }
      // A superseded enablement barrier must never ACK stale readiness. A
      // completed disabled policy may still be ACKed, but only the newest frame
      // can release the business gate below.
      if (
        applied.enabled &&
        (sequence !== policyFrameSequence ||
          completedPeerGeneration !== peerGeneration)
      ) {
        return;
      }
      try {
        // The policy ACK is the only post-hello control allowed to bypass the
        // business gate. Send it first; queued business follows only after it
        // is successfully written on this exact socket.
        sock.send(
          JSON.stringify({
            type: "e2e_policy_ack",
            revision: applied.revision,
          }),
        );
      } catch (err) {
        log(`e2e policy ACK failed: ${(err as Error).message}`);
        return;
      }
      if (
        !isCodex &&
        advertisedE2EEnabled !== null &&
        shouldUpdateSubagentCapabilities(
          advertisedE2EEnabled,
          applied.enabled,
        )
      ) {
        sendCurrentHello();
      }
      if (sequence !== policyFrameSequence) return;
      if (!unlockPolicyGate(sock)) return;
      if (!applied.enabled) void pushSnapshot(true);
      hub?.resyncToCloud();
    };

    sock.on("session_network_ready", (sessionId: unknown) => {
      sessionNetworkResync.ready(sessionId);
    });

    ws.on("message", (data) => {
      if (stopped || connectionGone || ws !== sock || !isCurrentSessionNetworkFrame(sock, data)) return;
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.type !== "string") return;
      if (selfHostedProfileEnabled() && isSequenceType(msg.type)) {
        try { sock.send(JSON.stringify(sequenceRecovery.handle(msg))); }
        catch { log("selfhost sequence recovery rejected"); }
        return;
      }
      if (selfHostedPush && isPushType(msg.type)) {
        selfHostedPush.respond(msg, frame => { if (ws === sock && sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(frame)); }, log);
        return;
      }
      if (isDeviceInUseRejectionFrame(msg)) {
        identityRejectedSocket = sock;
        return;
      }
      if (isCodex && msg.type === "codex_observer_transport" && msg.version === 1) {
        if (!observerDeliveries.has(sock)) {
          const delivery = createCodexObserverDelivery({
            canSend: () => policyReadySocket === sock && !protectedDeliveryPaused
              && (!e2eIsEnabled() || peerDirectoryReady),
            send: wire => {
              if (ws !== sock || sock.readyState !== WebSocket.OPEN) return;
              try { sock.send(wire); }
              catch {
                log("codex observation transport write failed");
                sock.terminate();
              }
            },
            resync: id => {
              if (ws === sock && policyReadySocket === sock) {
                log(`codex observation backlog resync: ${id.slice(0, 8)}`);
                if (codexObservationSource.replayManaged(id)) attachMgr.reemitLive(id);
                else codexDesktop?.reemitObservation?.(id);
              }
            },
          });
          observerDeliveries.set(sock, delivery);
          sock.once("close", () => delivery.dispose());
        }
        return;
      }
      if (isCodex && msg.type === "codex_observer_ack" && typeof msg.id === "string") {
        observerDeliveries.get(sock)?.ack(msg.id);
        return;
      }
      if (msg.type === "e2e_policy") {
        // Every policy frame re-closes the exact-socket gate before validation.
        // Invalid, stale, ignored, or failed processing therefore cannot leave
        // business traffic flowing on a policy we did not successfully accept.
        closePolicyGate(sock);
        activeEnablementAbort?.abort();
        clearReadinessRetry();
        const sequence = ++policyFrameSequence;
        policyFrameChain = policyFrameChain
          .then(() => processPolicyFrame(msg, sequence))
          .catch((err) =>
            log(`e2e policy processing failed: ${(err as Error).message}`),
          );
        return;
      }
      if (msg.type === "e2e_peer_keys_changed") {
        selfHostedPush?.observeControl(msg);
        const shouldRefreshSnapshot = e2eIsEnabled();
        invalidatePeerDirectory();
        if (
          typeof msg.revision === "number" &&
          Number.isSafeInteger(msg.revision) &&
          msg.revision >= 0
        ) {
          minimumPeerDirectoryRevision = Math.max(
            minimumPeerDirectoryRevision,
            msg.revision,
          );
        }
        if (msg.reason === "device_revoked") {
          pendingRevokeRevision =
            typeof msg.revision === "number" &&
            Number.isSafeInteger(msg.revision) &&
            msg.revision >= 0
              ? msg.revision
              : (lastPeerDirectory?.revision ?? 0) + 1;
          if (typeof msg.deviceId === "string" && msg.deviceId) {
            pendingRevokedDeviceIds.add(msg.deviceId);
          }
        }
        if (shouldRefreshSnapshot) void pushSnapshot(true);
        return;
      }
      // Heartbeat liveness: the cloud acks every heartbeat. Recorded here (connect
      // scope) so the zombie-connection watchdog in hbTimer can see it.
      if (msg.type === "heartbeat_ack") {
        receiveLiveness.received(true);
        if (!connectionAcked) {
          // Record reachability; backoff is forgiven only after this ACKed
          // physical connection remains stable for at least one minute.
          connectionAcked = true;
          reconnectBackoff.acked();
        }
        if (msg.e2eProtectedDeliveryPaused === false) {
          resumeProtectedDelivery();
        } else if (msg.e2eProtectedDeliveryPaused === true) {
          protectedDeliveryPaused = true;
          observation.set("service", "blocked", "E2E_PENDING");
        }
        // A healthy transport heartbeat is not a completed business handshake.
        // Rebuild only missing idempotent milestones on this exact generation;
        // never replay an execution frame or reuse an expired encrypted snapshot.
        const readiness = isSessionNetworkTransport(sock)
          ? msg.networkReadiness
          : msg.bridgeReadiness;
        observation.receipts(readiness?.policyAcknowledged, readiness?.snapshotSynchronized);
        if (
          !registrationConfirmed &&
          helloSent &&
          typeof readiness?.policyAcknowledged === "boolean" &&
          typeof readiness?.snapshotSynchronized === "boolean"
        ) {
          identityHold = false;
          registrationConfirmed = true;
          reportTransportState({ state: "connected" });
        }
        if (policyReadySocket === sock) {
          try {
            if (readiness?.policyAcknowledged === false) {
              sock.send(JSON.stringify({
                type: "e2e_policy_ack",
                revision: e2ePolicy.snapshot().revision,
              }));
            }
            if (readiness?.snapshotSynchronized === false) {
              repairSnapshotReadiness(sock);
            }
          } catch {
            log("bridge handshake recovery deferred until the next heartbeat");
          }
        }
        return;
      }
      if (msg.type === "e2e_frame_rejected") {
        if (
          msg.retryable === true &&
          typeof msg.frameId === "string" &&
          retainedProtectedFrames.has(msg.frameId)
        ) {
          const retained = retainedProtectedFrames.get(msg.frameId)!;
          retainedProtectedFrames.delete(msg.frameId);
          protectedDeliveryPaused = true;
          observation.set("service", "blocked", "E2E_PENDING");
          enqueuePausedProtectedFrame(retained.frame);
          log(
            `e2e protected delivery paused; retained frame ${msg.frameId.slice(0, 8)} for retry`,
          );
        }
        return;
      }
      // TERMINAL: a binding-revoked frame stops reconnect + clears config.
      // The cloud follows it with a 4012 close (handled in ws.on("close")).
      if (msg.type === revokedFrameType) {
        handleTerminalRevoke(parseCloudRejection(msg.reason, "binding_revoked"));
        return;
      }
      // Cloud holds this socket until the App approves a takeover from the
      // computer that owns the active slot. Not a network loss.
      if (msg.type === pendingFrameType) {
        reportTransportState({ state: "pending_takeover" });
        return;
      }
      // Cloud push-update signal: this bridge reported an old version on hello.
      // Every reconnect re-sends it — including one after a network blip while
      // a phone task runs — so the updater defers its relaunch until the
      // bridge is idle (BridgeHandle.isBusy).
      if (msg.type === updateFrameType) {
        try {
          opts.onUpdateSignal?.();
        } catch {
          /* self-update is best-effort */
        }
        return;
      }
      // Bind every enabled phone business frame to this live Bridge process
      // before accepting bootstrap material or dispatching an RPC.
      try {
        codec.assertInboundBridgeEpoch(msg);
      } catch (err) {
        log(`e2e inbound blocked: ${safeE2EDiagnostic(err)}`);
        return;
      }
      // Atomic-create bootstrap: establish the provisional session key before
      // the common strict decrypt seam evaluates the first encrypted prompt.
      if (
        (msg.type === "cc_create_turn" || msg.type === "cc_term_start") &&
        msg.e2eBootstrapVersion === 1 &&
        (msg.type === "cc_create_turn"
          ? typeof msg.provisionalSessionId === "string"
          : typeof msg.sessionId === "string")
      ) {
        try {
          if (
            typeof msg.wrappedCek !== "string" ||
            !msg.wrappedCek.startsWith("wrap:v1:")
          ) {
            throw new Error("missing_wrapped_cek");
          }
          // Hosted relay: a new session key only from a phone this computer paired.
          if (!bootstrapAllowed(isCodex ? "codex" : "cc", msg)) {
            throw new Error("unapproved_phone");
          }
          const keyRevision =
            Number.isSafeInteger(msg.keyEpoch) && msg.keyEpoch > 0
              ? Number(msg.keyEpoch)
              : undefined;
          const bootstrapSessionId =
            msg.type === "cc_create_turn"
              ? msg.provisionalSessionId
              : msg.sessionId;
          keyStore.acceptWrapped(
            bootstrapSessionId,
            msg.wrappedCek,
            keyRevision,
          );
        } catch {
          if (
            msg.type === "cc_create_turn" &&
            typeof msg.provisionalSessionId === "string"
          ) {
            sendLiveFrame({
              type: "cc_event",
              sessionId: msg.provisionalSessionId,
              kind: "create_turn_receipt",
              payload: {
                intentId: String(msg.intentId ?? ""),
                ok: false,
                error: "e2e_key_invalid",
                safeToRetry: true,
              },
            });
          }
          log("e2e inbound blocked: invalid atomic-create key bootstrap");
          return;
        }
      }
      // Global filesystem/skills/patch RPCs do not have a session CEK. Under
      // E2E they are rejected immediately with their existing result frame so
      // callers resolve deterministically; no local operation is executed.
      if (rejectUnsupportedProtectedRpc(msg)) return;
      // Every business frame crosses the decrypt/reject seam before any hub,
      // prompt, PTY, handler, or adapter can consume it. Rejection is a dropped
      // frame with a content-free diagnostic; it never crashes the Bridge.
      try {
        msg = codec.decryptInbound(msg);
        assertInboundTerminalSessionBinding(msg);
      } catch (err) {
        if (
          err instanceof E2EReplayRejectedError &&
          msg !== null &&
          typeof msg === "object" &&
          typeof (msg as Record<string, unknown>).sessionId === "string"
        ) {
          safeSend({
            type: "cc_event",
            sessionId: (msg as Record<string, unknown>).sessionId,
            kind: "e2e_sequence_required",
            payload: {
              senderDeviceId: err.senderDeviceId,
              minimumNextSequence: err.minimumNextSequence,
            },
          });
        } else if (
          msg.type === "cc_create_turn" &&
          typeof msg.provisionalSessionId === "string"
        ) {
          sendLiveFrame({
            type: "cc_event",
            sessionId: msg.provisionalSessionId,
            kind: "create_turn_receipt",
            payload: {
              intentId: String(msg.intentId ?? ""),
              ok: false,
              error: "e2e_key_missing",
              safeToRetry: true,
            },
          });
        } else if (
          msg.type === "cc_send" &&
          typeof msg.sessionId === "string"
        ) {
          replyAfterKeyRevival(msg.sessionId, {
            type: "cc_event",
            sessionId: msg.sessionId,
            kind: "send_receipt",
            payload: {
              requestId: String(msg.requestId ?? ""),
              ok: false,
              error: "e2e_key_missing",
              safeToRetry: true,
            },
          });
        } else if (
          (msg.type === "cc_answer" || msg.type === "cc_deny") &&
          typeof msg.sessionId === "string"
        ) {
          replyAfterKeyRevival(msg.sessionId, {
            type: "cc_event",
            sessionId: msg.sessionId,
            kind: "control_receipt",
            payload: {
              controlRequestId: String(msg.controlRequestId ?? ""),
              ...(typeof msg.responseId === "string"
                ? { responseId: msg.responseId }
                : {}),
              ok: false,
              status: "rejected",
              error: "e2e_key_missing",
            },
          });
        } else if (
          (msg.type === "cc_session_rename" ||
            msg.type === "codex_session_rename") &&
          typeof msg.sessionId === "string"
        ) {
          sendFrame({
            type:
              msg.type === "cc_session_rename"
                ? "cc_session_rename_result"
                : "codex_session_rename_result",
            requestId: String(msg.requestId ?? ""),
            sessionId: msg.sessionId,
            ok: false,
            error: "native_write_failed",
          });
        }
        log(`e2e inbound blocked: ${safeE2EDiagnostic(err)}`);
        return;
      }
      const currentNetworkFrame = isSessionNetworkTransport(sock)
        ? () => ws === sock && isCurrentSessionNetworkFrame(sock, data)
        : undefined;
      if (currentNetworkFrame) bindNetworkExecutionFence(msg, currentNetworkFrame);
      // Only the current socket's epoch-checked/decrypted business traffic
      // reaches here. It proves this receive direction without granting any
      // execution or presence authority, and before slow handlers can queue.
      receiveLiveness.received();
      routeOpenedInbound(msg, currentNetworkFrame);
    });

    ws.on("close", (code, reason) => {
      abortThisPolicySync();
      if (ws !== sock) return;
      observation.closed(code);
      discardPolicyQueue(sock);
      const plan = planBridgeReconnect(reconnectCloseCode(code, reason), {
        reason,
        rejectedFrameSeen: identityRejectedSocket === sock,
      });
      // 4012 binding_revoked is TERMINAL — no reconnect, clear config.
      // (4003 invalid-token and transient/network closes still retry below.)
      const cloudClose = classifyCloudClose(isCodex ? "codex" : "cc", code, reason);
      if (cloudClose.kind === "credential_rejected" && cloudClose.terminal)
        handleTerminalRevoke(cloudClose.rejection);
      else if (plan.action === "identity-hold") reportTransportState({ state: "device_in_use_elsewhere" });
      else if (cloudClose.kind === "credential_rejected")
        reportTransportState({ state: "credential_rejected", rejection: cloudClose.rejection, code });
      else if (cloudClose.kind === "upgrade_required") reportTransportState({ state: "upgrade_required" });
      else {
        const cause = closeCause(code, reason);
        reportTransportState({ state: "disconnected", code, ...(cause ? { cause } : {}) });
      }
      cleanup();
      if (stopped) return;
      if (plan.action === "identity-hold") {
        // Another machine is live on this identity. Never fight it and keep
        // the credential: retry slowly so this machine recovers if it leaves.
        identityHold = true;
        log(`device_in_use_elsewhere — another computer holds this identity; retrying in ${plan.delayMs}ms`);
        scheduleRetry(plan.delayMs);
        return;
      }
      if (plan.action === "stop") return;
      if (plan.action === "stand-down") {
        stopped = true;
        void controlPlane.close().catch(() => {});
        log("replaced by a newer generation — not redialing");
        return;
      }
      scheduleRetry();
    });

    ws.on("error", (e) => log(`ws error: ${(e as Error).message}`));
  }

  function cleanup() {
    probeAfterNetworkChange = undefined;
    snapshotSocketAbort.abort();
    if (!isCodex) attachMgr.stopTuiOperations({ preserveAcceptedAnswers: true });
    handler.cancelFileStreams();
    // Disarm the adaptive sweep FIRST so an in-flight pushSnapshot's
    // finally(scheduleSnapshotSweep) cannot re-arm it after we clear it.
    clearHandshakeWatchdog();
    snapshotSweepActive = false;
    if (snapTimer) clearInterval(snapTimer);
    if (hbTimer) clearInterval(hbTimer);
    snapTimer = hbTimer = null;
    snapshotChurnFlush.cancel();
    // DO NOT kill runners on a transient disconnect. The phone is a pure
    // OBSERVER: a task it submitted runs as a local child on this Mac and must
    // survive WS flaps / app-close / session-switch exactly like a terminal
    // `claude` does. Killing here is what made a flaky CN↔cloud link wipe every
    // in-flight phone-driven turn at once (heartbeat-ack-timeout storm → close →
    // stopRemote → child.kill). Frames produced while the link is down are
    // dropped by sendFrame; on reconnect the transcript watcher re-syncs from the
    // jsonl and the phone's watch_ok{entryCount} heartbeat reconciles the gap.
    // Remote runners are torn down ONLY on a TERMINAL event: binding revoke
    // (handleTerminalRevoke → stopRemote) or real bridge exit (stop → stopAll).
  }

  if (opts.identityRefused) {
    log(
      `reenrollment_required — stored identity ${opts.identityRefused.storedDeviceId.slice(0, 17)}… belongs to another computer (this computer is ${opts.identityRefused.hardwareDeviceId.slice(0, 17)}…); not connecting. Pair this computer again to add it as a new computer.`,
    );
    reportTransportState({ state: "reenrollment_required" });
  } else reportTransportState({ state: "connecting" });
  // Liveness invariant: whatever path forgets to schedule a
  // retry — a hung dial, a missed close event, a future regression — "no
  // socket + no dial in flight + no pending retry" must heal itself within
  // one tick instead of sitting dark until the bundle is swapped.
  const livenessTimer = setInterval(() => {
    if (stopped || opts.identityRefused) return;
    const socketState =
      !ws
        ? "none"
        : ws.readyState === WebSocket.CONNECTING
          ? "connecting"
          : ws.readyState === WebSocket.OPEN
            ? "open"
            : ws.readyState === WebSocket.CLOSING
              ? "closing"
              : "closed";
    const action = decideClientLiveness({
      stopped,
      helloSent,
      socketState,
      dialInFlight: dialWatchdog != null,
      retryPending: retryTimer != null,
      adoptedAtMs,
      nowMs: Date.now(),
      policySyncActive,
    });
    if (action === "ok") return;
    if (action === "kill-open-handshake") {
      log(
        "liveness watchdog: open socket never completed hello — terminating",
      );
      try {
        ws?.terminate();
      } catch {
        /* close handler will reconnect */
      }
      return;
    }
    log(
      "liveness watchdog: no socket, dial, or retry pending — forcing reconnect",
    );
    connect();
  }, 5_000);
  // Never let the watchdog itself pin the event loop open — a terminal
  // revoke must still let the CLI exit.
  livenessTimer.unref?.();
  connect();
  if (opts.localChannel) {
    // Local channel failure never touches the Cloud path: setup errors log
    // and leave the channel null; a channel that resolves after stop() closes.
    void startLocalChannel({
      dir: opts.localChannel.dir,
      secret: opts.localChannel.secret,
      engine: isCodex ? "codex" : "cc",
      log,
      onCommand: (raw) => {
        const clean = sanitizeLocalCommand(raw);
        if (!clean.ok) return { ok: false, error: clean.error };
        try {
          routeOpenedInbound(clean.msg);
          return { ok: true };
        } catch (error) {
          log(`local channel route failed: ${(error as Error).message}`);
          return { ok: false, error: "route_failed" };
        }
      },
    }).then(
      (channel) => {
        if (!channel) return;
        if (fullyStopped) { void channel.close().catch(() => {}); return; }
        localChannel = channel;
      },
      (error: unknown) => log(`local channel unavailable: ${(error as Error).message}`),
    );
  }
  return {
    observation: observation.snapshot,
    send: safeSend,
    isBusy: bridgeBusy,
    listSessions: async () => {
      const { sessions } = await discoverForEngine();
      return isCodex && !opts.e2eDiscoverSessions ? overlayCodexSidebarState(sessions, id => codexDesktop?.sidebarStateFor?.(id)) : sessions;
    },
    get sessionSnapshotService() { return fullyStopped ? undefined : sessionSnapshotService(); },
    triggerSnapshotLiveReconcile, notifySnapshotProcessExited,
    getDispatchSessionCosts: (auth, prompt) => fullyStopped ? Promise.resolve([]) : sessionSnapshotService().getDispatchSessionCosts(auth, prompt),
    stop: () => {
      if (ws) connectionEvidence.cancel(ws);
      connectionEvidence.stop();
      observation.stop();
      if (fullyStopped) return;
      fullyStopped = true;
      const snapshotStop = snapshots?.shutdown().catch(() => log("snapshot shutdown unavailable"));
      stopCompatibilityObserver?.();
      stopProcessHealth();
      stopped = true;
      void controlPlane.close().catch(() => {});
      clearInterval(livenessTimer);
      claudeTabRenameWatch?.stop();
      clearHandshakeWatchdog();
      clearDialWatchdog();
      stopNetworkRecoveryWatch();
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      abortDial?.();
      abortPolicySync?.();
      liveEventCoalescer.flushAll();
      // Cleanly deregister the mirror so it doesn't linger as a ghost terminal
      // (covers Ctrl-C / SIGTERM exit, not just the claude child exiting).
      if (mirrorTermId) {
        try {
          sendFrame({ type: "cc_term_bye", termId: mirrorTermId });
        } catch {
          /* ignore */
        }
      }
      mirrorRef?.stop();
      cleanup();
      attachMgr.stopAll(); // full teardown incl. the local shell on real exit
      for (const handle of adoptedHarnesses.values()) handle.stop();
      adoptedHarnesses.clear();
      for (const t of managedTerms.values()) t.stop();
      managedTerms.clear();
      managedTermProcessFences.clear();
      watchMgr.stopAll();
      subagentRoster?.stopAll();
      void ccSubagentLaneService?.stop();
      turnProbe.stop();
      deliveryConfirm?.stop();
      claudeNotifications?.stop();
      turnSummary.stop();
      promptDetector.stop();
      codexTitleSync?.stop();
      codexThreadSource?.stop();
      codexRecencyToucher?.stop();
      stopCodexActivitySnapshot?.();
      stopCodexObserver?.();
      codexDaemonGuard?.stop();
      if (fsDebounce) clearTimeout(fsDebounce);
      if (codexStateDebounce) clearTimeout(codexStateDebounce);
      fsWatcher?.close();
      contentForeground.dispose();
      fsWatcher = null;
      codexStateWatcher?.close();
      codexStateWatcher = null;
      hubServer?.close();
      hubServer = null;
      rl?.close();
      rl = null;
      if (ws) discardPolicyQueue(ws);
      ws?.close();
      void busRelay?.close();
      const channel = localChannel;
      localChannel = null;
      const channelStop = channel?.close().catch((error: unknown) => log(`local channel close failed: ${(error as Error).message}`));
      return snapshotStop ? Promise.all([snapshotStop, channelStop]).then(() => {}) : channelStop;
    },
  };
}

