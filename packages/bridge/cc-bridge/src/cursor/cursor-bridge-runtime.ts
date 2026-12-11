import { approvedPeers, bootstrapAllowed } from "../selfhost/phone-approvals.js";
import { bridgeStateDir, selfHostedComputerName, selfHostedProfileEnabled, assertSelfHostedAccountScope, profileControlFetch } from "../bridge-profile.js";
import { SelfHostedSequenceRecovery } from "../selfhost/sequence-recovery.js";
import { SEQUENCE_RECOVERY, isSequenceType } from "../selfhost/sequence-protocol.js";
import { PUSH_REGISTRATION, isPushType } from "../selfhost/push-protocol.js";
import { SelfHostedPushEndpoint } from "../selfhost/push-endpoint.js";
import { withoutBridgeTokens } from "../bridge-secrets.js";
import { resolveCursorContinuationModel } from "./cursor-continuation-settings.js";
import { createBridgeObserver, type BridgeObserver, type PhaseHandle } from "../bridge-observation.js";
import type { BridgeObservation } from "../observation-schema.js";
import { createConnectionEvidence } from "../connection-evidence.js";
import { watchNetworkRecovery } from "../network-recovery-watch.js";
import { boundBridgeDial } from "../bridge-dial-deadline.js";
import { createReconnectBackoff } from "../bridge-lifecycle-guards.js";
import { createBridgeReceiveLiveness } from "../bridge-receive-liveness.js";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";
import {
  classifyCloudClose,
  classifyCloudDialError,
  closeCause,
  parseCloudRejection,
  reconnectCloseCode,
  type CloudDialCause,
  type CloudRejection,
} from "../bridge-cloud-rejection.js";
import { createCursorAcpClient, type CursorAcpClient } from "./acp-client.js";
import type { CursorCapabilitySnapshot } from "./acp-capabilities.js";
import { createCursorAdapter, type CursorAdapter } from "./cursor-adapter.js";
import {
  CursorOperationStore,
  type CursorExecution,
  type CursorOperation,
  type CursorOperationPhase,
} from "./cursor-operation-store.js";
import { discoverCursorSessions } from "./cursor-catalog.js";
import {
  assertCursorSourceDevice,
  cursorBridgeContract,
  cursorDesktopBlockedReason,
  normalizeCursorBridgeUrl,
  type CursorRuntimeKind,
} from "./cursor-bridge-contract.js";
import {
  CursorDesktopRuntime,
  CURSOR_DESKTOP_CAPABILITY_REVISION,
  type CursorDesktopRuntimeHealth,
} from "./cursor-desktop-runtime.js";
import { readCursorDesktopLogin, watchCursorDesktopSidebarState } from "./cursor-desktop-sidebar.js";
import {
  cursorCatalogRefreshGate,
  cursorDesktopShouldPollCatalog,
  cursorPublishedListFingerprint,
  cursorSidebarMutationReadbackMatches,
  cursorSnapshotShouldPublish,
} from "./cursor-sidebar-sync.js";
import { listOfficialCursorModels } from "./cursor-official-models.js";
import { cursorSettingsForModelSelector, resolveCursorAcpModelId } from "./cursor-model-catalog.js";
import { fetchCursorPeriodUsage } from "./cursor-official-usage.js";
import { EnvelopeCodec, protectedFrameNames } from "../e2e/codec.js";
import {
  SessionKeyStore,
  peerSyncPublicKeyFingerprint,
  type IdentityStore,
  type PeerSyncWrapEntry,
  type SessionKeyPersistence,
} from "../e2e/key-store.js";
import {
  keychainIdentityStore,
  resolveE2EStorage,
  keychainSessionKeyPersistence,
} from "../e2e/keychain-identity.js";
import { E2EStorageError } from "../e2e/storage-seal.js";
import {
  readCursorFilePreview,
  streamCursorFilePreview,
} from "../file-preview.js";
import {
  buildStdioDeviceMcpServers,
  cloudHttpBaseFromWsUrl,
  scrubLegacyBusTokenConfigsAtStart,
} from "../mcp-config.js";
import { createLazyBusRelay, createRelayLease } from "../bus-relay.js";
import { listCursorSkills } from "../cursor-skills.js";
import {
  materializePhoneMediaReferences,
  phoneMediaFailureCode,
} from "../e2e/phone-media.js";
import { createCursorScm } from "./cursor-scm.js";
import {
  applyOpenControls,
  nextCursorCatalogStatus,
  promptingAfterEvent,
} from "./cursor-runtime-status.js";
import {
  cursorHistoryRefreshCanRun,
} from "./cursor-live-ports.js";
import type { CursorDesktopHistoryPage } from "./cursor-desktop-transcript.js";
import type { CursorProtectedEvent } from "./acp-events.js";
import {
  clipCursorPushPreview,
  cursorAssistantTextFromEvent,
  cursorLiveCompletionMeta,
  cursorShouldAnnounceCompletion,
} from "./cursor-push-preview.js";
import { sealEnvelope } from "../e2e/crypto.js";
import { CURSOR_HISTORY_WINDOW_BYTES, CursorHistoryMediaCache, prepareCursorHistoryEvents } from "./cursor-history-media.js";
import {
  createBridgeMediaUploader,
  createMediaDownloader,
  mediaSignUrlForBridge,
} from "../media-hydrator.js";
import { collectPromptImages, PromptImageError } from "../image-refs.js";
import { isTrustedMediaUrl } from "../cc-media-localize.js";
import { canonicalMediaUrl, createMediaResignClient } from "../media-resign-client.js";
import {
  ensureSessionMediaDir,
} from "../session-media-dir.js";
import {
  isDeviceInUseRejectionFrame,
  planBridgeReconnect,
  planPolicySyncFailure,
} from "../bridge-reconnect-policy.js";
import {
  egressGatedSpawn,
  type EngineEgressResolver,
} from "../engine-egress.js";

const CURSOR_IDENTITY_SERVICE = "ai.nexting.cursor.e2e.identity";
const CURSOR_SESSION_KEY_SERVICE = "ai.nexting.cursor.e2e.sessions";
const STREAM_ACK_TIMEOUT_MS = 15_000;
const NETWORK_TIMEOUT_MS = 10_000;

type CursorAuthState = "authenticated" | "login_required" | "unknown";

export type CursorAcpProbeResult = {
  available: boolean;
  cliCompatible: boolean;
  agentName?: string;
  cliVersion?: string;
  authState: CursorAuthState;
  capabilityRevision?: string;
  accountIdentifier?: string;
};

export type CursorBridgeTransportState =
  | { state: "connecting" }
  | { state: "connected"; peerIp?: string }
  // `cause` is set when the dial failed before a socket opened.
  | { state: "disconnected"; code?: number; cause?: CloudDialCause }
  | { state: "revoked"; rejection?: CloudRejection }
  // Token-level rejection (4001): Cloud's answer, not a network loss.
  | { state: "credential_rejected"; rejection: CloudRejection; code: number }
  | { state: "upgrade_required" }
  // Cloud refused: another physical machine is live on this identity.
  | { state: "device_in_use_elsewhere" }
  // The stored identity names another computer (copied config); not dialed.
  | { state: "reenrollment_required" };

export type CursorBridgeRuntimeOptions = {
  url: string;
  token: string;
  bridgeId?: string;
  accountDeviceId?: string;
  /** Non-secret per-host fingerprint (see machine-fingerprint.ts). */
  machineFingerprint?: string | null;
  /** Set by startBridge when the stored identity belongs to another computer. */
  identityRefused?: { storedDeviceId: string; hardwareDeviceId: string };
  snapshotIntervalMs?: number;
  onLog?: (line: string) => void;
  onTransportState?: (state: CursorBridgeTransportState) => void;
  observer?: BridgeObserver;
  onTerminalRevoke?: () => void;
  onUpdateSignal?: () => void;
  e2eEnabled?: boolean;
  e2eIdentityStore?: IdentityStore;
  e2eSessionKeyPersistence?: SessionKeyPersistence;
  /** App E2E storage key. Cursor items are not shared, so they are always
   *  sealable and `sealShared` is ignored. Never reaches cursor-agent. */
  e2eStorage?: { secret: string; sealShared?: boolean };
  /** Test seam: maps the planned reconnect delay to the real timer delay. */
  cursorReconnectDelayMs?: (plannedMs: number) => number;
  engineEnv?: Record<string, string>;
  /** `"direct"` only after an explicit no-proxy confirmation (engine-egress.ts). */
  engineEgress?: unknown;
  /** Test seam for cursor-agent egress resolution (default: live probe). */
  resolveEngineEgress?: EngineEgressResolver;
  cursorAgentCommand?: string;
  /** Test fixture only; persisted cursorAgentCommand is discovered by cli-paths. */
  cursorAgentCommandForTesting?: string;
  cursorAgentArgs?: string[];
  cursorCwd?: string;
  cursorAcpSessionsRoot?: string;
  cursorOperationStorePath?: string;
  /** Embedded/test opt-in; the standalone self-hosted profile enables it automatically. */
  cursorRetainNativeHistory?: boolean;
  /** `env` carries extra spawn variables (the borrowed Desktop login). */
  cursorAcpClientFactory?: (env?: Record<string, string>) => CursorAcpClient;
  /** Tests: the Cursor Desktop login and the CLI config naming its account. */
  cursorDesktopLoginReader?: () => Promise<{ email: string; accessToken: string } | undefined>;
  cursorCliConfigPath?: string;
  /** Test seam: delays between Cursor CLI readiness re-checks (last repeats). */
  cursorAcpReadinessRetryMs?: number[];
  cursorRuntimeKind?: CursorRuntimeKind;
  cursorDesktopCliPath?: string;
  cursorDesktopDiscoveryRoot?: string;
  cursorDesktopProjectsRoot?: string;
  cursorDesktopRuntimeFactory?: () => CursorDesktopRuntime;
  cursorFetch?: typeof fetch;
  endpoints?: string[];
  fallbackIps?: string[];
  proxyOnly?: boolean;
  onConnectedIp?: (ip: string) => void;
  version?: string;
  /** Home holding `.nexting/bus-relay` (default os.homedir()); tests inject. */
  home?: string;
};

export type CursorBridgeRuntimeHandle = {
  observation?: () => BridgeObservation;
  stop(): Promise<void>;
  send(frame: unknown): void;
};

type PolicySnapshot = {
  enabled: boolean;
  revision: number;
  accountScope: string;
};

type CursorSessionState = {
  sessionId: string;
  cwd?: string;
  source: string;
  verified: boolean;
  title?: string;
  updatedAt?: string;
  sourceDeviceId: string;
  status: "running" | "pending" | "idle";
  capabilityRevision: string;
  controllable: boolean;
  runtimeKind: CursorRuntimeKind;
  protocol: "desktop_bridge" | "acp";
  historyKind:
    | "cursor_desktop"
    | "nexting"
    | "verified_acp"
    | "migrated_legacy";
  desktopCanList?: boolean;
  desktopCanSend?: boolean;
  desktopCanCreate?: boolean;
  desktopCanCancel?: boolean;
  desktopCanRespondToPermission?: boolean;
  desktopCanRespondToQuestion?: boolean;
  desktopCanRespondToPlan?: boolean;
  resumeId?: string;
  pinned?: boolean;
  pinnedPosition?: number | null;
  repositoryId?: string;
  repositoryName?: string;
  repositoryPosition?: number;
  snapshotPosition?: number;
  surface?: "desktop" | "terminal";
  archived?: boolean;
};

type ActiveCursorRuntime = {
  runtimeKind: CursorRuntimeKind;
  probe: Promise<CursorAcpProbeResult>;
  sessions(): CursorSessionState[];
  desktopHealth?(): CursorDesktopRuntimeHealth;
};

let activeCursorRuntime: ActiveCursorRuntime | null = null;

function cursorAcpRuntimeCwd(home = os.homedir()): string {
  // ACP session calls carry their own workspace. Keep the long-lived process
  // out of $HOME so an agent's relative discovery command cannot scan the
  // user's iCloud, Photos, Downloads, or other protected folders by default.
  const cwd = path.join(bridgeStateDir(home), "cursor-agent-cwd");
  fsSync.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const metadata = fsSync.lstatSync(cwd);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error("cursor_acp_runtime_cwd_unsafe");
  }
  fsSync.chmodSync(cwd, 0o700);
  return cwd;
}

export function listActiveCursorSessions(): Array<{
  sessionId: string;
  status: "running" | "pending" | "idle";
  controllable: boolean;
}> {
  return (activeCursorRuntime?.sessions() ?? []).map((session) => ({
    sessionId: session.sessionId,
    status: session.status,
    controllable: session.controllable,
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cursorIdentity(capabilities: CursorCapabilitySnapshot): boolean {
  if (capabilities.agentName) {
    return capabilities.agentName.toLowerCase().includes("cursor");
  }
  // The official Cursor Agent intentionally omits agentInfo until the user
  // signs in, but still advertises its Cursor-only authentication method.
  // Treat that exact pre-login shape as Cursor so health can report
  // login_required instead of incorrectly claiming the CLI is incompatible.
  return capabilities.authMethodIds.includes("cursor_login");
}

function authFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bauth(?:entication|orization)?\b|log ?in|sign ?in|unauthori[sz]ed|credential|\btoken (?:has )?(?:expired|invalid|revoked)\b|\b401\b/i.test(message);
}

/** Bounded, single-line failure text for the bridge log. ACP errors carry no
 * credentials; the cap keeps a misbehaving CLI from flooding the log. */
function probeFailureText(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.replace(/\s+/g, " ").slice(0, 240);
}

async function inspectCursorClient(client: CursorAcpClient): Promise<{
  probe: CursorAcpProbeResult;
  capabilities?: CursorCapabilitySnapshot;
  /** Why the CLI is not ready; absent when it is. */
  failure?: string;
  /** initialize itself failed: this client instance cannot recover. */
  clientFailed?: boolean;
}> {
  try {
    const capabilities = await client.initialize();
    if (!capabilities || typeof capabilities !== "object") {
      return {
        probe: {
          available: false,
          cliCompatible: true,
          authState: "unknown",
        },
        failure: "initialize returned no capabilities",
        clientFailed: true,
      };
    }
    if (!cursorIdentity(capabilities)) {
      return {
        probe: {
          available: false,
          cliCompatible: false,
          agentName: capabilities.agentName,
          cliVersion: capabilities.agentVersion,
          authState: "unknown",
          capabilityRevision: capabilities.revision,
        },
        failure: `incompatible agent ${capabilities.agentName ?? "unknown"}`,
      };
    }

    let authState: CursorAuthState = "unknown";
    let failure: string | undefined;
    if (capabilities.supports.list) {
      try {
        await client.listSessions();
        authState = "authenticated";
      } catch (error) {
        authState = authFailure(error) ? "login_required" : "unknown";
        failure = `session/list ${probeFailureText(error)}`;
      }
    } else if (capabilities.authMethodIds.length === 0) {
      authState = "authenticated";
    } else {
      failure = "login state cannot be verified without session/list";
    }
    return {
      probe: {
        available: true,
        cliCompatible: true,
        agentName: capabilities.agentName,
        cliVersion: capabilities.agentVersion,
        authState,
        capabilityRevision: capabilities.revision,
      },
      capabilities,
      ...(failure ? { failure } : {}),
    };
  } catch (error) {
    return {
      probe: {
        available: false,
        cliCompatible: true,
        authState: "unknown",
      },
      failure: `initialize ${probeFailureText(error)}`,
      clientFailed: true,
    };
  }
}

export async function probeCursorAcp(
  options: {
    /** Legacy caller input; machine-local cli-paths now owns production resolution. */
    command?: string;
    commandForTesting?: string;
    args?: string[];
    cwd?: string;
    home?: string;
    env?: NodeJS.ProcessEnv;
    clientFactory?: () => CursorAcpClient;
  } = {},
): Promise<CursorAcpProbeResult> {
  // Cursor's managed ACP transport is single-instance. A live bridge is the
  // strongest possible probe and must be reused instead of spawning `agent
  // acp` again, which would incorrectly report the healthy worker as broken.
  if (activeCursorRuntime) return activeCursorRuntime.probe;
  const client =
    options.clientFactory?.() ??
    createCursorAcpClient({
      commandForTesting: options.commandForTesting,
      args: options.args,
      cwd: options.cwd ?? cursorAcpRuntimeCwd(options.home),
      env: options.env,
    });
  try {
    return (await inspectCursorClient(client)).probe;
  } finally {
    await client.stop("Cursor ACP probe complete").catch(() => undefined);
  }
}

export async function probeCursorDesktop(
  options: {
    sourceDeviceId?: string;
    cursorCliPath?: string;
    discoveryRoot?: string;
    projectsRoot?: string;
  } = {},
): Promise<CursorDesktopRuntimeHealth> {
  if (
    activeCursorRuntime?.runtimeKind === "desktop" &&
    activeCursorRuntime.desktopHealth
  ) {
    // The worker asks for health immediately after starting the relay. Reuse
    // the relay's first scan, but never expose its pre-scan empty snapshot as
    // a false "Desktop Bridge disabled" result.
    await activeCursorRuntime.probe;
    return activeCursorRuntime.desktopHealth();
  }
  const runtime = new CursorDesktopRuntime({
    sourceDeviceId: options.sourceDeviceId ?? "cursor-health-probe",
    cursorCliPath:
      options.cursorCliPath ??
      "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
    discoveryRoot: options.discoveryRoot,
    projectsRoot: options.projectsRoot,
  });
  await runtime.refresh();
  return runtime.capabilitySnapshot();
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 8_192) {
    throw new Error(`cursor_${name}_invalid`);
  }
  return value;
}

function optionalPositiveInt(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) > 0
    ? Number(value)
    : undefined;
}

function optionalCursorModel(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim() && value.length <= 256) {
      return value.trim();
    }
  }
  return undefined;
}

function firstEnvironmentValue(
  configured: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = configured[key] ?? process.env[key];
    if (value) return value;
  }
  return undefined;
}

function hostBypassesProxy(
  targetUrl: string,
  configured: Readonly<Record<string, string | undefined>>,
): boolean {
  const noProxy = firstEnvironmentValue(configured, ["NO_PROXY", "no_proxy"]);
  if (!noProxy) return false;
  const hostname = new URL(targetUrl).hostname.toLowerCase();
  return noProxy.split(",").some((raw) => {
    const entry = raw.trim().toLowerCase().replace(/^\./, "").split(":", 1)[0];
    return (
      entry === "*" ||
      hostname === entry ||
      (entry !== "" && hostname.endsWith(`.${entry}`))
    );
  });
}

function cursorProxyUrl(
  targetUrl: string,
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (hostBypassesProxy(targetUrl, environment)) return undefined;
  return firstEnvironmentValue(environment, [
    "NEXTING_CURSOR_PROXY",
    "NEXTING_CC_PROXY",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
  ]);
}

function cursorProxyAgent(
  targetUrl: string,
  environment: Readonly<Record<string, string | undefined>>,
): HttpsProxyAgent<string> | undefined {
  const proxy = cursorProxyUrl(targetUrl, environment);
  return proxy ? new HttpsProxyAgent(proxy) : undefined;
}

function safeClose(socket: WebSocket | null): void {
  if (!socket) return;
  try {
    socket.close();
  } catch {
    /* close is best-effort */
  }
}

/** Decrypt a Cursor send's `nexting-e2e-media:v1:` references. Never a
 * text-only or partial send: any failure fails the whole prompt before
 * handoff. Only a key/decrypt failure is `encrypted_media_unavailable`; an
 * expired/missing link, a network error or an old Cloud without re-sign is
 * `attachment_unavailable`. */
export function materializeCursorPhoneMedia(
  content: string,
  opts: {
    sessionId: string;
    cek: Buffer;
    outputDir: string;
    fetchImpl: typeof fetch;
    refreshUrl?: (url: string) => Promise<string | null>;
  },
): Promise<string> {
  return materializePhoneMediaReferences(content, {
    ...opts,
    engine: "cursor",
  }).catch((error: unknown) => {
    throw new PromptImageError(phoneMediaFailureCode(error));
  });
}

export function startCursorBridge(
  options: CursorBridgeRuntimeOptions,
): CursorBridgeRuntimeHandle {
  const localRecovery = selfHostedProfileEnabled() || options.cursorRetainNativeHistory === true;
  const recoveryProtocol = "cursor-local-v1";
  let recoveryNegotiated = false;
  const spoolInFlight = new Set<string>();
  const spoolEncoded = new Set<string>();
  let spoolTimer: ReturnType<typeof setTimeout> | undefined;
  let nextSpoolDrainAt = 0;
  let recoveryCursor = 0;
  let recoveryOperationsDone = true;
  let recoveryControls: Array<{ sessionId: string; adapter: CursorAdapter; requestId: string }> = [];
  let fillingRecovery = false;
  if (activeCursorRuntime) {
    throw new Error("cursor_runtime_already_active");
  }
  const runtimeKind = options.cursorRuntimeKind ?? "desktop";
  const log = options.onLog ?? (() => {});
  const accountDeviceId = options.accountDeviceId?.trim() ?? "";
  const bridgeId = options.bridgeId?.trim() ?? "";
  if (!accountDeviceId || accountDeviceId.length > 256) {
    throw new Error("cursor_account_device_required");
  }
  if (!bridgeId || bridgeId.length > 256) {
    throw new Error("cursor_bridge_id_required");
  }
  if (!options.token || options.token.length > 16_384) {
    throw new Error("cursor_bridge_token_required");
  }
  const normalizedBridgeUrl = normalizeCursorBridgeUrl(options.url);
  const observation = options.observer ?? createBridgeObserver({ engine: "cursor", version: options.version });
  observation.resources();
  observation.set("local", "starting", "STARTING");
  const connectionEvidence = createConnectionEvidence({ engine: "cursor", token: options.token, deviceId: accountDeviceId, url: normalizedBridgeUrl, runId: observation.runId, onEvent: observation.connection });
  const mediaUploader = createBridgeMediaUploader({
    bridgeUrl: normalizedBridgeUrl,
    token: options.token,
    engine: "cursor",
    get e2eEnabled() {
      return policy?.enabled === true;
    },
    cekProvider: (sessionId) =>
      keyStore.hasCek(sessionId) ? keyStore.cekFor(sessionId) : null,
  });
  const mediaDownloader = createMediaDownloader({ fetchImpl: options.cursorFetch });
  // darwin: device-tool proxies reach Cloud through a local relay holding the
  // token; the ACP env carries only a per-session nonce.
  const busRelay = createLazyBusRelay({
    cloudUrl: cloudHttpBaseFromWsUrl(options.url),
    token: options.token,
    engine: "cursor",
    log,
    home: options.home,
  });
  if (busRelay) scrubLegacyBusTokenConfigsAtStart({ home: options.home, log });
  // The runtime is the holder: one nonce per session, all revoked on stop.
  const busLease = busRelay ? createRelayLease(busRelay) : undefined;
  const deviceMcp = (sessionId: string) =>
    buildStdioDeviceMcpServers({
      engine: "cursor",
      sessionId,
      cloudUrl: cloudHttpBaseFromWsUrl(options.url),
      busToken: options.token,
      relay: busLease,
    });
  const normalizedEndpoints = (
    options.endpoints?.length ? options.endpoints : [options.url]
  ).map(normalizeCursorBridgeUrl);

  let stopped = false;
  let stopPromise: Promise<void> | null = null;
  let revoked = false;
  let terminalRevokeHandled = false;
  let updateHandled = false;
  let socket: WebSocket | null = null;
  let cancelDialDeadline: (() => void) | undefined;
  const reconnectBackoff = createReconnectBackoff();
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  // Cloud 4409 device_in_use_elsewhere bookkeeping (see bridge-reconnect-policy).
  let identityRejectedSocket: WebSocket | null = null;
  let identityHold = false;
  let closeReason: { reason?: string | Buffer; rejectedFrameSeen?: boolean } = {};
  let dialAttempt = 0;
  let snapshotTimer: ReturnType<typeof setInterval> | null = null;
  let lastSidebarFingerprint = "";
  let lastSidebarAuthority = "";
  let verifiedSidebarRevision = 0;
  let verifiedSidebarFingerprint = "";
  let lastPublishedFingerprint = "";
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let probeAfterNetworkChange: (() => void) | undefined;
  let policy: PolicySnapshot | null = null;
  let policyReady = false;
  let readinessGeneration = 0;
  let peerRevision = 0;
  let minimumPeerRevision = 0;
  const pendingRevokedDeviceIds = new Set<string>();
  let keySyncChain = Promise.resolve();
  let capabilities: CursorCapabilitySnapshot | null = null;
  let acpCapabilities: CursorCapabilitySnapshot | null = null;
  let acpAuthState: CursorAuthState = "unknown";
  let catalogHealth: "ready" | "degraded" = "ready";
  let pendingBusinessFrames: Record<string, unknown>[] = [];
  const sessions = new Map<string, CursorSessionState>();
  const adapters = new Map<string, CursorAdapter>();
  const streamControllers = new Map<string, AbortController>();
  const mergeChallenges = new Map<
    string,
    {
      workspace: string;
      number: number;
      expectedHeadSha: string;
      expiresAt: number;
    }
  >();
  const respondedControls = new Set<string>();
  const pendingHistoryRefreshes = new Map<string, Set<string>>();
  const historyRefreshesInFlight = new Set<string>();
  const cursorEventSequences = new Map<string, number>();
  let operationStore: CursorOperationStore | null = null;
  let operationAccountScope: string | null = null;
  const writeChains = new Map<string, Promise<void>>();
  const streamAcks = new Map<
    string,
    {
      sequence: number;
      resolve: () => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const fetchImpl = profileControlFetch(options.cursorFetch ?? fetch);
  // Phone attachment links are signed for a short time; a send (or its Retry)
  // can reach this computer later. The bridge credential re-signs only this
  // account's own objects (POST /api/v1/cursor/media/sign).
  const mediaResign = createMediaResignClient({
    signUrl: mediaSignUrlForBridge(normalizedBridgeUrl, "cursor"),
    token: options.token,
    fetchImpl,
  });
  const renewPhoneMedia = async (url: string): Promise<string | null> => {
    const fresh = await mediaResign.sign(url);
    return fresh && isTrustedMediaUrl(fresh) && canonicalMediaUrl(fresh) === canonicalMediaUrl(url)
      ? fresh : null;
  };
  // Every cursor-agent child the bridge starts uses the user's own Cursor
  // egress or does not start (engine-egress.ts).
  const cursorEgressPolicy = {
    engineEnv: options.engineEnv,
    engineEgress: options.engineEgress,
  };
  const cursorAgentSpawn = egressGatedSpawn("cursor", cursorEgressPolicy, {
    resolve: options.resolveEngineEgress,
    log,
  });
  const desktopRuntime =
    runtimeKind === "desktop"
      ? (options.cursorDesktopRuntimeFactory?.() ??
        new CursorDesktopRuntime({
          sourceDeviceId: accountDeviceId,
          cursorCliPath:
            options.cursorDesktopCliPath ??
            "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
          discoveryRoot: options.cursorDesktopDiscoveryRoot,
          projectsRoot: options.cursorDesktopProjectsRoot,
          egress: {
            policy: cursorEgressPolicy,
            resolve: options.resolveEngineEgress,
          },
        }))
      : null;
  const desktopCapabilityRevision = () =>
    desktopRuntime?.capabilitySnapshot().capabilityRevision ??
    CURSOR_DESKTOP_CAPABILITY_REVISION;
  let stopSidebarWatch: (() => void) | null = null;
  const createAcpClient = (loginEnv?: Record<string, string>): CursorAcpClient =>
    options.cursorAcpClientFactory?.(loginEnv) ??
    createCursorAcpClient({
      parameterizedModelPicker: true,
      commandForTesting: options.cursorAgentCommandForTesting,
      args: options.cursorAgentArgs,
      cwd:
        options.cursorCwd ??
        (runtimeKind === "legacy_acp" ? cursorAcpRuntimeCwd() : process.cwd()),
      // cursor-agent runs model commands; it never gets a bridge pairing token.
      env: { ...withoutBridgeTokens(process.env), ...options.engineEnv, ...loginEnv },
      spawn: cursorAgentSpawn,
      onDiagnostic: (message) => log(`cursor ACP: ${message}`),
    });
  // Replaced only by the readiness loop after this instance failed initialize
  // (timeout, crash, spawn error); an ACP client never restarts itself.
  let client = createAcpClient();
  // Cursor CLI readiness is live state, not a startup snapshot: a failed first
  // check (not yet logged in, slow network, CLI crash) is retried until it
  // passes, and every change is re-announced to Cloud, which gates sends on
  // the announced value. See refreshAcpReadiness().
  const acpReadinessRetryMs = options.cursorAcpReadinessRetryMs?.length
    ? options.cursorAcpReadinessRetryMs
    : [5_000, 15_000, 30_000, 60_000];
  let acpReadinessTimer: ReturnType<typeof setTimeout> | null = null;
  let acpReadinessAttempt = 0;
  let acpReadinessCheck: Promise<boolean> | null = null;
  let desktopLoginOutcome: "used" | "other_account" | "unavailable" | null = null;
  let acpReadinessCheckedAt = 0;
  let acpLastFailure = "";
  /** acpReady() as carried by the current socket's hello; null when none. */
  let advertisedAcpReady: boolean | null = null;
  let readvertiseRequested = false;
  let dialStarted = false;
  const e2eStorage = resolveE2EStorage(options.e2eStorage?.secret, true);
  const identityStore =
    options.e2eIdentityStore ??
    keychainIdentityStore(CURSOR_IDENTITY_SERVICE, { storage: e2eStorage });
  const keyPersistence =
    options.e2eSessionKeyPersistence ??
    keychainSessionKeyPersistence({
      service: CURSOR_SESSION_KEY_SERVICE,
      identityStore,
      storage: e2eStorage,
    });
  const keyStore = new SessionKeyStore(identityStore, {
    accountScope: null,
    engine: "cursor",
    persistence: keyPersistence,
  });
  const codec = new EnvelopeCodec(
    keyStore,
    () => policy?.enabled === true,
    bridgeId,
  );
  const selfHostedScope = () => {
    if (!selfHostedProfileEnabled() || !policyReady) return null;
    const directory = keyStore.sequenceRecoveryDirectory();
    return directory?.engine === "cursor" ? { ...directory, engine: directory.engine, bridgeId, sourceDeviceId: accountDeviceId, bridgeEpoch: codec.bridgeEpoch() } : null;
  };
  const sequenceRecovery = new SelfHostedSequenceRecovery(keyStore, selfHostedScope);
  // Push registration and done/approval signals for the computer launcher.
  const selfHostedPush = selfHostedProfileEnabled() ? new SelfHostedPushEndpoint(keyStore, selfHostedScope, "cursor") : null;

  function restoreExecution(execution: CursorExecution): void {
    if (sessions.has(execution.sessionId)) return;
    sessions.set(execution.sessionId, {
      sessionId: execution.sessionId,
      cwd: execution.cwd,
      source: "acp-list",
      verified: true,
      sourceDeviceId: accountDeviceId,
      status: "idle",
      capabilityRevision: execution.capabilityRevision,
      controllable: true,
      runtimeKind: "legacy_acp",
      protocol: "acp",
      historyKind: "nexting",
    });
  }

  function initializeOperationStore(scope: string): void {
    if (operationStore) {
      if (operationAccountScope !== scope)
        throw new Error("cursor_operation_account_changed");
      return;
    }
    // The journal key derives from the device identity, so this needs it even
    // with E2E off. An unreadable sealed identity (E2EStorageError) fails the
    // handshake closed; the next handshake retries the read.
    const identity = keyStore.deviceIdentity();
    const namespace = createHash("sha256")
      .update(JSON.stringify([scope, accountDeviceId]))
      .digest("hex");
    const filename =
      options.cursorOperationStorePath ??
      path.join(bridgeStateDir(os.homedir()),
        "cursor",
        "operations",
        namespace,
        "journal.sqlite",
      );
    operationStore = new CursorOperationStore(filename, identity.privateKeyB64,
      localRecovery);
    operationAccountScope = scope;
    const quarantined = operationStore.quarantined;
    if (quarantined) {
      log(
        `cursor operation journal unreadable with this device identity; archived to ${path.basename(quarantined.path)} ` +
          `(operations ${JSON.stringify(quarantined.operationPhases)}, executions ${quarantined.executions}, outbox ${quarantined.outbox})`,
      );
    }
    for (const execution of operationStore.executions())
      restoreExecution(execution);
  }

  async function beforePrompt(intentId: string): Promise<void> {
    const operation = operationStore?.get(intentId);
    if (
      !operation ||
      !operation.canonicalSessionId ||
      operation.phase !== "queued"
    )
      throw new Error("cursor_operation_not_queued");
    if (operationStore!.hasUnresolved(operation.canonicalSessionId, intentId))
      throw new Error("cursor_previous_delivery_unknown");
    const authored = isRecord(operation.payload.opened)
      ? operation.payload.opened
      : {};
    const requestedModel = optionalCursorModel(authored.model);
    if (requestedModel) {
      if (!client.setConfigOption)
        throw new Error("cursor_model_selection_unsupported");
      const next = client.setModelSettings
        ? await client.setModelSettings(operation.canonicalSessionId, cursorSettingsForModelSelector(requestedModel), { allowAbsentFastOff: true })
        : await client.setConfigOption(operation.canonicalSessionId, "model",
            resolveCursorAcpModelId(requestedModel, (await client.initialize()).modelIds));
      const session = sessions.get(operation.canonicalSessionId);
      if (session) session.capabilityRevision = next.revision;
      acpCapabilities = next;
      publishSnapshot();
    }
    operationStore!.beginPromptDispatch(intentId);
  }

  function desktopSidebarSnapshot():
    | { authority: "verified"; fingerprint: string }
    | { authority: "cached" | "unavailable" } {
    if (
      !desktopRuntime ||
      typeof desktopRuntime.sidebarSnapshot !== "function"
    ) {
      return { authority: "unavailable" };
    }
    const snapshot = desktopRuntime.sidebarSnapshot();
    return snapshot.authority === "verified"
      ? { authority: "verified", fingerprint: snapshot.fingerprint }
      : { authority: snapshot.authority };
  }

  function sidebarSnapshotForPublication():
    | { authority: "verified"; fingerprint: string; revision: number }
    | { authority: "cached" | "unavailable" }
    | undefined {
    if (runtimeKind !== "desktop") return undefined;
    const snapshot = desktopSidebarSnapshot();
    if (snapshot.authority !== "verified") {
      lastSidebarAuthority = snapshot.authority;
      return snapshot;
    }
    if (
      lastSidebarAuthority !== "verified" ||
      verifiedSidebarFingerprint !== snapshot.fingerprint
    ) {
      verifiedSidebarRevision += 1;
      verifiedSidebarFingerprint = snapshot.fingerprint;
    }
    lastSidebarAuthority = "verified";
    return { ...snapshot, revision: verifiedSidebarRevision };
  }

  async function refreshCatalogIfSidebarChanged(
    force = false,
  ): Promise<boolean> {
    await refreshCatalog();
    if (runtimeKind === "desktop") {
      const fingerprint = JSON.stringify(desktopSidebarSnapshot());
      if (!force && fingerprint === lastSidebarFingerprint) return false;
      lastSidebarFingerprint = fingerprint;
    }
    return true;
  }

  const refreshDesktopCatalog = cursorCatalogRefreshGate(async () => {
    if (!desktopRuntime) return;
    const catalog = await desktopRuntime.refresh();
    const observed = new Set<string>();
    for (const entry of catalog) {
      observed.add(entry.sessionId);
      sessions.set(entry.sessionId, {
        sessionId: entry.sessionId,
        source: entry.source,
        verified: true,
        title: entry.title,
        updatedAt: new Date(entry.updatedAt).toISOString(),
        sourceDeviceId: accountDeviceId,
        status: entry.status === "running" ? "running" : "idle",
        capabilityRevision: desktopCapabilityRevision(),
        controllable: entry.desktopCanSend || entry.desktopCanList,
        runtimeKind: "desktop",
        protocol: "desktop_bridge",
        historyKind: "cursor_desktop",
        desktopCanList: entry.desktopCanList,
        desktopCanSend:
          acpReady() && Boolean(entry.cwd),
        desktopCanCreate: acpReady(),
        desktopCanCancel: acpReady(),
        desktopCanRespondToPermission: entry.desktopCanRespondToPermission,
        desktopCanRespondToQuestion: entry.desktopCanRespondToQuestion,
        desktopCanRespondToPlan: entry.desktopCanRespondToPlan,
        resumeId: entry.nativeThreadId,
        ...(entry.cwd ? { cwd: entry.cwd } : {}),
        pinned: entry.pinned,
        pinnedPosition: entry.pinnedPosition,
        repositoryId: entry.repositoryId,
        repositoryName: entry.repositoryName,
        repositoryPosition: entry.repositoryPosition,
        snapshotPosition: entry.snapshotPosition,
        surface: entry.surface,
        archived: entry.archived === true,
      });
    }
    for (const [sessionId, session] of sessions) {
      if (session.runtimeKind === "desktop" && !observed.has(sessionId)) {
        sessions.delete(sessionId);
      }
    }
  });

  async function refreshCatalog(): Promise<void> {
    if (runtimeKind === "desktop") {
      if (!desktopRuntime) return;
      try {
        await refreshDesktopCatalog();
        catalogHealth = "ready";
      } catch (error) {
        catalogHealth = "degraded";
        log(
          `cursor desktop catalog unavailable: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      return;
    }
    if (!capabilities) return;
    try {
      const catalog = await discoverCursorSessions({
        client,
        capabilities,
        acpSessionsRoot:
          options.cursorAcpSessionsRoot ??
          path.join(os.homedir(), ".cursor", "acp-sessions"),
      });
      const observed = new Set<string>();
      for (const entry of catalog) {
        observed.add(entry.sessionId);
        const current = sessions.get(entry.sessionId);
        sessions.set(entry.sessionId, {
          ...entry,
          sourceDeviceId: accountDeviceId,
          status: current?.status ?? "idle",
          capabilityRevision: capabilities.revision,
          controllable: Boolean(entry.cwd),
          runtimeKind: "legacy_acp",
          protocol: "acp",
          historyKind:
            entry.source === "acp-list" ? "verified_acp" : "migrated_legacy",
        });
      }
      for (const sessionId of sessions.keys()) {
        if (!observed.has(sessionId) && !adapters.has(sessionId)) {
          sessions.delete(sessionId);
        }
      }
      catalogHealth = "ready";
    } catch (error) {
      catalogHealth = "degraded";
      log(
        `cursor catalog unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const probePromise =
    runtimeKind === "desktop"
      ? (async (): Promise<CursorAcpProbeResult> => {
          // Cloud gates v1 writes on the hello's execution evidence. Waiting
          // until the first prompt to probe ACP deadlocks Desktop continuation.
          recordInspection(await inspectWithRecovery(), "startup");
          capabilities = {
            protocolVersion: 1,
            agentName: "Cursor Desktop",
            agentVersion: desktopRuntime?.capabilitySnapshot().desktopVersion,
            authMethodIds: [],
            modeIds: [],
            modelIds: [],
            supports: {
              list: true,
              resume: false,
              load: false,
              close: false,
              cancel: false,
              images: false,
              sessionInfoUpdate: false,
              worktree: false,
            },
            revision: desktopCapabilityRevision(),
          };
          await refreshCatalog();
          const desktop = desktopRuntime?.capabilitySnapshot();
          return {
            available: true,
            cliCompatible: true,
            agentName: "Cursor Desktop",
            ...(desktop?.desktopVersion
              ? { cliVersion: desktop.desktopVersion }
              : {}),
            authState: acpAuthState,
            capabilityRevision: desktopCapabilityRevision(),
          };
        })()
      : inspectWithRecovery().then(async (inspection) => {
          recordInspection(inspection, "startup");
          if (capabilities) await refreshCatalog();
          return inspection.probe;
        });
  let latestProbe = probePromise;
  const active: ActiveCursorRuntime = {
    runtimeKind,
    get probe() {
      return latestProbe;
    },
    sessions: () =>
      Array.from(sessions.values()).map((session) => ({ ...session })),
    ...(desktopRuntime
      ? { desktopHealth: () => {
          const desktop = desktopRuntime.capabilitySnapshot();
          const acpExecutionReady = acpReady();
          return { ...desktop, acpExecutionReady, canSend: acpExecutionReady, canCreate: acpExecutionReady };
        } }
      : {}),
  };
  activeCursorRuntime = active;

  function reportTransport(state: CursorBridgeTransportState): void {
    if (state.state === "disconnected") observation.closed(state.code);
    else if (state.state === "revoked" || state.state === "credential_rejected") {
      observation.set("authentication", "failed", "AUTH_REJECTED");
      observation.set("service", "blocked", "AUTH_REJECTED");
    }
    try {
      options.onTransportState?.(state);
    } catch {
      /* an observer cannot affect the transport */
    }
  }

  function rawSend(frame: unknown): boolean {
    if (!socket || socket.readyState !== WebSocket.OPEN || !policyReady)
      return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  function sendProtected(frame: unknown): boolean {
    if (!isRecord(frame) || typeof frame.type !== "string") return false;
    if (!frame.type.startsWith("cursor_")) return false;
    try {
      let outbound = frame;
      if (frame.type === "cursor_event" && operationStore) {
        outbound = operationStore.stampEvent(frame);
        const payload = isRecord(frame.payload) ? frame.payload : {};
        const delivery =
          frame.kind === "delivery" &&
          typeof payload.intentId === "string" &&
          typeof payload.state === "string"
            ? {
                intentId: payload.intentId,
                phase: payload.state as CursorOperationPhase,
              }
            : frame.kind === "content" &&
                payload.logicalUserEcho === true &&
                typeof payload.intentId === "string"
              ? {
                  intentId: payload.intentId,
                  phase: "acceptedByACP" as const,
                  userEcho: true,
                }
              : undefined;
        // Persist the logical event and delivery transition atomically before
        // key lookup/encryption. A missing key can delay transport, never erase
        // engine evidence or convert it to a plaintext outgoing message.
        operationStore.enqueueEvent(
          { ...outbound, e2ePending: true },
          outbound,
          delivery,
        );
        if (!policyReady || !policy) return false;
      } else if (
        policy?.enabled !== true &&
        (frame.type === "cursor_event" || frame.type === "cursor_scm_result") &&
        typeof frame.sessionId === "string" &&
        frame.sessionId
      ) {
        const sequence = (cursorEventSequences.get(frame.sessionId) ?? 0) + 1;
        cursorEventSequences.set(frame.sessionId, sequence);
        outbound = {
          ...frame,
          cursorStreamEpoch: codec.bridgeEpoch(),
          cursorStreamSequence: sequence,
        };
      }
      const encoded = codec.encryptOutbound(outbound) as Record<
        string,
        unknown
      >;
      if (frame.type === "cursor_event" && operationStore) {
        operationStore.replaceEncodedEvent(encoded, outbound);
        if (localRecovery) { drainSelfHostedSpool(); return true; }
      }
      return rawSend(encoded);
    } catch (error) {
      log(
        `cursor outbound rejected: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  function sessionRows(): Array<
    Record<string, unknown> & { sessionId: string }
  > {
    return Array.from(sessions.values())
      .filter(session => operationStore?.execution(session.sessionId)?.continuationPreparation?.ready !== false)
      .sort(
        (left, right) =>
          (left.snapshotPosition ?? Number.MAX_SAFE_INTEGER) -
            (right.snapshotPosition ?? Number.MAX_SAFE_INTEGER) ||
          (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "") ||
          left.sessionId.localeCompare(right.sessionId),
      )
      .map((session, snapshotPosition) => ({
        sessionId: session.sessionId,
        sourceDeviceId: session.sourceDeviceId,
        ...(operationStore?.execution(session.sessionId)?.originSessionId
          ? {
              originSessionId: operationStore.execution(session.sessionId)!
                .originSessionId,
              contextCheckpoint: operationStore.execution(session.sessionId)!
                .contextCheckpoint,
            }
          : {}),
        ...(session.cwd ? { cwd: session.cwd } : {}),
        ...(session.title ? { title: session.title } : {}),
        status: session.status,
        ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}),
        capabilityRevision: session.capabilityRevision,
        controllable: session.controllable,
        source: session.source,
        runtimeKind: session.runtimeKind,
        protocol: session.protocol,
        historyKind: session.historyKind,
        ...(session.runtimeKind === "desktop"
          ? {
              desktopCanList: session.desktopCanList === true,
              desktopCanSend: session.desktopCanSend === true,
              desktopCanCreate: session.desktopCanCreate === true,
              desktopCanCancel: session.desktopCanCancel === true,
              desktopCanRespondToPermission: false,
              desktopCanRespondToQuestion: false,
              desktopCanRespondToPlan: false,
            }
          : {}),
        pinned: session.pinned === true,
        pinnedPosition: session.pinnedPosition ?? null,
        repositoryId: session.repositoryId ?? "",
        repositoryName: session.repositoryName ?? "",
        repositoryPosition: session.repositoryPosition ?? 0,
        snapshotPosition: session.snapshotPosition ?? snapshotPosition,
        surface:
          session.surface ??
          (session.runtimeKind === "desktop" ? "desktop" : "terminal"),
        archived: session.archived === true,
      }));
  }

  function publishSnapshot(requestId?: string, force = false): void {
    const rows = sessionRows();
    const sidebarSnapshot = sidebarSnapshotForPublication();
    const fingerprint = cursorPublishedListFingerprint(rows, sidebarSnapshot);
    if (
      !cursorSnapshotShouldPublish({
        previousFingerprint: lastPublishedFingerprint || undefined,
        nextFingerprint: fingerprint,
        requestId,
        force,
      })
    ) {
      return;
    }
    lastPublishedFingerprint = fingerprint;
    if (policy?.enabled) {
      for (const row of rows) keyStore.cekFor(String(row.sessionId));
    }
    selfHostedPush?.observe({ type: "cursor_snapshot", sessions: rows });
    const snapshotPhase = observation.phase("snapshot", "snapshot_send");
    snapshotPhase.progress({ total: rows.length, completed: 0 });
    const sent = sendProtected({
      type: cursorBridgeContract.snapshotType,
      sessions: rows,
      ...(requestId ? { requestId } : {}),
      ...(sidebarSnapshot ? { sidebarSnapshot } : {}),
      catalogHealth,
      e2ePeerRevision: peerRevision,
    });
    if (sent) {
      snapshotPhase.progress({ total: rows.length, completed: rows.length }); snapshotPhase.finish("CATALOG_READY");
      observation.set("catalog", "ready", "CATALOG_READY");
    } else { snapshotPhase.fail("CATALOG_PENDING"); observation.set("catalog", "blocked", "CATALOG_PENDING"); }
  }

  function publishCursorEvent(
    sessionId: string,
    kind: string,
    payload: unknown,
    options: { live?: boolean } = {},
  ): void {
    if (
      !sessions.has(sessionId) &&
      policy?.enabled &&
      !keyStore.hasCek(sessionId)
    ) {
      return;
    }
    const live = options.live !== false;
    selfHostedPush?.observe({ type: "cursor_event", kind, sessionId, payload, live });
    const metadata: Record<string, unknown> = {};
    if (isRecord(payload)) {
      // Execution evidence is independent of whether a notification has preview
      // text. History reads must never manufacture a live task boundary.
      if (live && kind === "activity" && typeof payload.intentId === "string" &&
          ["working", "running", "completed", "failed", "cancelled", "canceled"].includes(String(payload.state))) {
        metadata.intentId = payload.intentId;
        metadata.activityState = payload.state;
      }
      if (kind === "content") {
        const text = cursorAssistantTextFromEvent(payload);
        if (text) lastAssistantPreview.set(sessionId, text);
      }
      const completion = cursorLiveCompletionMeta(kind, payload, live);
      const preview = lastAssistantPreview.get(sessionId) ?? "";
      if (completion.activityState || completion.deliveryCompleted) {
        lastAssistantPreview.delete(sessionId);
      }
      if (cursorShouldAnnounceCompletion(completion, preview)) {
        if (completion.activityState)
          metadata.activityState = completion.activityState;
        if (policy?.enabled && keyStore.hasCek(sessionId)) {
          metadata.encryptedPreview = sealEnvelope(
            clipCursorPushPreview(preview),
            keyStore.cekFor(sessionId),
            `${sessionId}|0|preview`,
          );
        }
      }
      if (
        (kind === "permission" || kind === "question" || kind === "plan") &&
        typeof payload.requestId === "string"
      ) {
        metadata.requestId = payload.requestId;
        metadata.controlKind = kind;
        metadata.capabilityRevision =
          sessions.get(sessionId)?.capabilityRevision;
        metadata.expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
        if (typeof payload.intentId === "string")
          metadata.intentId = payload.intentId;
      }
      if (kind === "delivery") {
        if (typeof payload.intentId === "string")
          metadata.intentId = payload.intentId;
        if (typeof payload.state === "string")
          metadata.deliveryState = payload.state;
        if (typeof payload.code === "string")
          metadata.deliveryCode = payload.code;
      }
      if (
        kind === "create_turn_receipt" &&
        typeof payload.intentId === "string"
      ) {
        metadata.intentId = payload.intentId;
        metadata.ok = payload.ok === true;
        if (payload.ok === true) {
          metadata.capabilityRevision = payload.capabilityRevision;
          metadata.runtimeKind = "legacy_acp";
          metadata.protocol = "acp";
          if (typeof payload.originSessionId === "string")
            metadata.originSessionId = payload.originSessionId;
          if (isRecord(payload.contextCheckpoint))
            metadata.contextCheckpoint = payload.contextCheckpoint;
        }
      }
      if (kind === "content" && typeof payload.intentId === "string")
        metadata.intentId = payload.intentId;
      if (
        (kind === "request_error" || kind === "create_turn_receipt") &&
        payload.ok === false
      ) {
        if (typeof payload.intentId === "string")
          metadata.intentId = payload.intentId;
        if (typeof payload.state === "string")
          metadata.deliveryState = payload.state;
        if (typeof payload.error === "string")
          metadata.deliveryCode = payload.error;
      }
      if (
        (kind === "cancel_result" || kind === "history_refresh_result") &&
        typeof payload.requestId === "string"
      ) {
        metadata.requestId = payload.requestId;
      }
      if (kind === "control_receipt") {
        if (typeof payload.requestId === "string")
          metadata.requestId = payload.requestId;
        if (typeof payload.responseId === "string")
          metadata.responseId = payload.responseId;
      }
    }
    sendProtected({
      type: cursorBridgeContract.eventType,
      sessionId,
      sourceDeviceId: accountDeviceId,
      kind,
      payload,
      ...metadata,
      e2ePeerRevision: peerRevision,
    });
  }


  const openControls = new Map<string, Set<string>>();
  const promptingSessions = new Set<string>();
  const lastAssistantPreview = new Map<string, string>();

  function applyRuntimeStatus(
    sessionId: string,
    eventKind: string,
    eventState?: string,
    requestId = "",
  ): void {
    const state = sessions.get(sessionId);
    if (!state) return;
    const open = applyOpenControls(
      openControls.get(sessionId) ?? new Set(),
      eventKind,
      requestId,
    );
    openControls.set(sessionId, open);
    const prompting = promptingAfterEvent(
      promptingSessions.has(sessionId),
      eventKind,
      eventState,
    );
    if (prompting) promptingSessions.add(sessionId);
    else promptingSessions.delete(sessionId);
    const next = nextCursorCatalogStatus({
      current: state.status,
      eventKind,
      eventState,
      openControlCount: open.size,
      prompting,
    });
    if (next === state.status) return;
    state.status = next;
    state.updatedAt = new Date().toISOString();
    publishSnapshot();
    if (next === "idle" && !adapters.has(sessionId))
      void flushHistoryRefresh(sessionId);
  }

  function handleAdapterEvent(
    sessionId: string,
    event: Record<string, unknown>,
  ): void {
    try { handleAdapterEventUnsafe(sessionId, event); }
    catch (error) { operationStore?.failHistoryCapture(); throw error; }
  }

  function handleAdapterEventUnsafe(sessionId: string, event: Record<string, unknown>): void {
    if ((event.kind === "delivery" && (event.state === "completed" || event.state === "failedBeforeHandoff")) ||
        (event.kind === "activity" && (event.state === "completed" || event.state === "failed"))) {
    }
    if (
      event.kind === "delivery" &&
      typeof event.intentId === "string" &&
      ["acceptedByACP", "completed"].includes(String(event.state))
    ) {
      const operation = operationStore?.get(event.intentId);
      if (
        operation &&
        !operation.userEchoPublished &&
        isRecord(operation.payload.opened)
      ) {
        // Paint the authored current request after engine evidence. Never paint
        // the frozen origin transcript as a second, giant user message.
        publishCursorEvent(sessionId, "content", {
          v: 1,
          kind: "content",
          sessionId,
          intentId: event.intentId,
          logicalUserEcho: true,
          block: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: operation.payload.opened.content },
          },
        });
      }
    }
    if (event.kind === "content" && operationStore?.execution(sessionId)) {
      // Managed history is restored from the durable event inbox. Native load
      // emits the entire transcript again, without intent identities.
      if (typeof event.intentId !== "string") return;
      if (
        isRecord(event.block) &&
        event.block.sessionUpdate === "user_message_chunk"
      )
        return;
    }
    const state = sessions.get(sessionId);
    const kind = String(event.kind ?? "");
    const requestId =
      typeof event.requestId === "string" ? event.requestId : "";
    const eventState =
      typeof event.state === "string" ? event.state : undefined;
    if (localRecovery && (kind === "delivery" || kind === "activity") &&
      ["idle", "completed", "failedBeforeHandoff", "failed", "cancelled", "canceled", "unknown"].includes(eventState ?? "")) {
      const pending = adapters.get(sessionId)?.pendingControls() ?? [];
      const remaining = new Set(pending.flatMap(control => "requestId" in control ? [control.requestId] : []));
      for (const id of openControls.get(sessionId) ?? []) if (!remaining.has(id)) {
        publishCursorEvent(sessionId, "control_resolved", { promptId: id, requestId: id, reason: "native_terminal" });
      }
      openControls.set(sessionId, remaining);
    }
    applyRuntimeStatus(sessionId, kind, eventState, requestId);
    if (state && event.kind === "session_info" && isRecord(event.payload)) {
      if (
        typeof event.payload.title === "string" &&
        event.payload.title.trim()
      ) {
        state.title = event.payload.title.slice(0, 1_024);
      }
      state.updatedAt = new Date().toISOString();
    }
    publishCursorEvent(sessionId, String(event.kind ?? "update"), event);
    // A read queued while ACP is producing a reply can outlive the client
    // that sent it. Wake the reader after the terminal event is journalled,
    // even when the same adapter remains attached for the next prompt.
    if (localRecovery && pendingHistoryRefreshes.has(sessionId) &&
        (kind === "delivery" || kind === "activity") &&
        ["idle", "completed", "failedBeforeHandoff", "failed", "cancelled", "canceled"].includes(eventState ?? "")) {
      void flushHistoryRefresh(sessionId);
    }
  }

  async function fetchWithTimeout(
    input: string | URL,
    init: RequestInit = {},
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);
    timeout.unref?.();
    try {
      return await fetchImpl(input, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  }

  async function preparePromptContent(
    sessionId: string,
    content: string,
  ): Promise<string> {
    if (!content.includes("nexting-e2e-media:v1:")) return content;
    if (!policy?.enabled || !keyStore.hasCek(sessionId)) {
      throw new Error("cursor_encrypted_media_key_unavailable");
    }
    return materializeCursorPhoneMedia(content, {
      sessionId,
      cek: keyStore.cekFor(sessionId),
      outputDir: ensureSessionMediaDir("cursor", sessionId),
      fetchImpl,
      refreshUrl: renewPhoneMedia,
    });
  }

  async function preparePromptParts(
    sessionId: string,
    content: string,
    cwd: string | undefined,
  ): Promise<{
    text: string;
    images: Array<{ data: string; mimeType: string }>;
  }> {
    const materialized = await preparePromptContent(sessionId, content);
    // Media rule: download only Nexting media; a Nexting image that
    // cannot be prepared throws → request_error to the phone.
    return collectPromptImages(materialized, mediaDownloader, { renew: renewPhoneMedia });
  }

  async function fetchPolicy(): Promise<PolicySnapshot> {
    const sourceSocket = socket;
    while (true) {
      const phase = !stopped && socket === sourceSocket ? observation.phase("readiness", "policy", NETWORK_TIMEOUT_MS) : undefined;
      let response: Response | null = null;
      try {
        response = await fetchWithTimeout(
          `${cloudHttpBaseFromWsUrl(normalizedBridgeUrl)}/api/v1/e2e/policy`,
          {
            headers: {
              authorization: `Bearer ${options.token}`,
              "x-bridge-id": bridgeId,
            },
          },
        );
      } catch (error) {
        phase?.fail("E2E_FAILED");
        const plan = planPolicySyncFailure({
          socketOpen: socket?.readyState === WebSocket.OPEN,
          stopped,
        });
        if (plan.action === "give-up") {
          throw error instanceof Error
            ? error
            : new Error("cursor_policy_fetch_failed");
        }
        if (phase?.isCurrent()) observation.retry("e2e", plan.delayMs, "E2E_FAILED");
        await new Promise<void>((resolve) => setTimeout(resolve, plan.delayMs));
        continue;
      }
      if (response.ok) {
        const body = (await response.json()) as Record<string, unknown>;
        if (
          (selfHostedProfileEnabled() && body.enabled !== true) ||
          typeof body.enabled !== "boolean" ||
          !Number.isSafeInteger(body.revision) ||
          Number(body.revision) < 0 ||
          typeof body.accountScope !== "string" ||
          !body.accountScope.trim()
        ) {
          phase?.fail("E2E_FAILED");
          const plan = planPolicySyncFailure({
            socketOpen: socket?.readyState === WebSocket.OPEN,
            stopped,
          });
          if (plan.action === "give-up") {
            throw new Error("cursor_policy_response_invalid");
          }
          if (phase?.isCurrent()) observation.retry("e2e", plan.delayMs, "E2E_FAILED");
          await new Promise<void>((resolve) =>
            setTimeout(resolve, plan.delayMs),
          );
          continue;
        }
        assertSelfHostedAccountScope(body.accountScope);
        phase?.finish("POLICY_READY");
        return {
          enabled: body.enabled,
          revision: Number(body.revision),
          accountScope: body.accountScope.trim(),
        };
      }
      if (response.body) {
        await response.body.cancel().catch(() => undefined);
      }
      phase?.fail(response.status === 401 ? "AUTH_REJECTED" : "E2E_FAILED");
      if (response.status === 401) {
        if (phase?.isCurrent()) observation.set("authentication", "failed", "AUTH_REJECTED");
        throw new Error(`cursor_policy_fetch_failed_${response.status}`);
      }
      const plan = planPolicySyncFailure({
        socketOpen: socket?.readyState === WebSocket.OPEN,
        stopped,
      });
      if (plan.action === "give-up") {
        throw new Error(`cursor_policy_fetch_failed_${response.status}`);
      }
      if (phase?.isCurrent()) observation.retry("e2e", plan.delayMs, "E2E_FAILED");
      await new Promise<void>((resolve) => setTimeout(resolve, plan.delayMs));
    }
  }

  async function synchronizeKeysCore(
    sessionIds: readonly string[],
    keyPhase: PhaseHandle,
  ): Promise<void> {
    if (!policy?.enabled) {
      peerRevision = 0;
      return;
    }
    const batchSync = selfHostedProfileEnabled();
    const accountScope = policy.accountScope;
    const generation = readinessGeneration;
    const syncSocket = socket;
    const assertCurrent = (): void => {
      if (batchSync && (stopped || socket !== syncSocket ||
          syncSocket?.readyState !== WebSocket.OPEN || generation !== readinessGeneration ||
          !policy?.enabled || policy.accountScope !== accountScope))
        throw new Error("cursor_key_sync_superseded");
    };
    assertCurrent();
    if (batchSync && (!keyPersistence.loadSessions || !keyPersistence.prepareSessions ||
        !keyPersistence.beginPeerSyncGeneration || !keyPersistence.ensurePeerSyncRotation ||
        !keyPersistence.recordPeerSyncWraps || !keyPersistence.completePeerSyncSessions ||
        !keyPersistence.commitPeerSyncGeneration))
      throw new Error("selfhost_trusted_session_key_batch_required");
    const cloudBase = cloudHttpBaseFromWsUrl(normalizedBridgeUrl);
    const headers = {
      authorization: `Bearer ${options.token}`,
      "x-bridge-id": bridgeId,
    };
    // Throws E2EStorageError (logged once by the store) before any request,
    // so key sync fails closed and the next sync retries the read.
    const publicKey = keyStore.publicKeyB64();
    const publish = await fetchWithTimeout(
      `${cloudBase}/api/v1/cursor/device-keys`,
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          deviceId: bridgeId,
          deviceKind: "bridge",
          publicKey,
          label: os.hostname(),
        }),
      },
    );
    if (!publish.ok)
      throw new Error(`cursor_device_key_publish_failed_${publish.status}`);
    if (batchSync) await publish.body?.cancel();
    assertCurrent();

    keyPhase.step("peer_directory");
    const directoryResponse = await fetchWithTimeout(
      `${cloudBase}/api/v1/cursor/peer-keys?exclude=${encodeURIComponent(bridgeId)}`,
      { headers },
    );
    if (!directoryResponse.ok) {
      throw new Error(
        `cursor_peer_keys_fetch_failed_${directoryResponse.status}`,
      );
    }
    const directory = (await directoryResponse.json()) as Record<
      string,
      unknown
    >;
    assertCurrent();
    if (
      !Number.isSafeInteger(directory.revision) ||
      Number(directory.revision) < 0 ||
      !Array.isArray(directory.peers)
    ) {
      throw new Error("cursor_peer_keys_response_invalid");
    }
    const listed = directory.peers.map((candidate) => {
      if (
        !isRecord(candidate) ||
        typeof candidate.deviceId !== "string" ||
        !candidate.deviceId ||
        typeof candidate.publicKey !== "string" ||
        !candidate.publicKey ||
        candidate.deviceId === bridgeId
      ) {
        throw new Error("cursor_peer_keys_response_invalid");
      }
      return { deviceId: candidate.deviceId, publicKey: candidate.publicKey };
    });
    // Hosted relay: only phones this computer approved receive session keys.
    const peers = approvedPeers("cursor", listed);
    const fetchedPeerRevision = Number(directory.revision);
    if (fetchedPeerRevision < minimumPeerRevision) {
      throw new Error("cursor_peer_keys_revision_stale");
    }
    if (peers.some((peer) => pendingRevokedDeviceIds.has(peer.deviceId))) {
      throw new Error("cursor_peer_keys_still_contains_revoked_device");
    }
    peerRevision = fetchedPeerRevision;
    const allSessionIds = Array.from(
      new Set([
        ...sessionIds,
        ...(keyPersistence.listSessionIds?.(policy.accountScope, "cursor") ??
          []),
      ]),
    ).sort();
    keyPhase.step("generation");
    const peerSync =
      keyPersistence.beginPeerSyncGeneration &&
      keyPersistence.ensurePeerSyncRotation &&
      (batchSync || (keyPersistence.recordPeerSyncWrap && keyPersistence.completePeerSyncSession)) &&
      keyPersistence.commitPeerSyncGeneration
        ? keyPersistence.beginPeerSyncGeneration(
            policy.accountScope,
            "cursor",
            { revision: peerRevision, peers },
            allSessionIds,
          )
        : null;
    // One fresh trusted read per attempt, including a committed generation.
    // Never reuse a cached catalog across retries or bypass its root checks.
    if (batchSync) keyStore.refreshPersistedSessions(allSessionIds);
    if (peerSync?.disposition === "alreadyCommitted") {
      keyPhase.progress({ total: allSessionIds.length, completed: allSessionIds.length, pending: false, generation: peerRevision });
      minimumPeerRevision = 0;
      pendingRevokedDeviceIds.clear();
      return;
    }
    const pending =
      peerSync?.disposition === "pending" ? peerSync.state.pending : null;

    const receipted = new Set((pending?.wrapReceipts ?? []).map((receipt) =>
      JSON.stringify([receipt.sessionId, receipt.keyRevision, receipt.deviceId, receipt.publicKeyFingerprint])));
    if (batchSync) keyStore.prepareSessions(allSessionIds
      .filter(sessionId => keyStore.currentRevision(sessionId) === 0)
      .map(sessionId => ({ sessionId, minRevision: 1 })));
    // On revocation, reserve the next key in the trusted generation before
    // distributing it. One catalog transaction can reserve multiple sessions.
    const reserved = new Map<string, { keyRevision: number; cek: Buffer }>();
    if (batchSync && pending?.requiresRotation && keyPersistence.ensurePeerSyncRotations) {
      const missing = allSessionIds.filter(id => pending.sessions[id]?.assignedKeyRevision == null);
      for (let i = 0; i < missing.length; i += 64) {
        assertCurrent();
        for (const key of keyPersistence.ensurePeerSyncRotations(accountScope, "cursor", fetchedPeerRevision, missing.slice(i, i + 64)))
          reserved.set(key.sessionId, key);
      }
    }
    const pendingWraps: PeerSyncWrapEntry[] = [];
    const pendingCompletions: string[] = [];
    let checkpointFailed = false;
    const checkpointWraps = (): void => {
      if (!batchSync || pendingWraps.length === 0) return;
      try {
        assertCurrent();
        keyPersistence.recordPeerSyncWraps!(accountScope, "cursor", fetchedPeerRevision, [...pendingWraps]);
        pendingWraps.length = 0;
      } catch (error) {
        checkpointFailed = true;
        throw error;
      }
    };
    type KeyUpload = { sessionId: string; keyRevision: number; peerRevision: number; keys: { deviceId: string; wrappedCek: string }[] };
    const uploads: { body: KeyUpload; receipt: PeerSyncWrapEntry }[] = [];
    let uploadBytes = 0;
    async function flushUploads(): Promise<void> {
      if (!uploads.length) return;
      assertCurrent();
      const response = await fetchWithTimeout(cloudBase + "/api/v1/cursor/session-keys/batch", {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ entries: uploads.map(upload => upload.body) }),
      });
      try {
        assertCurrent();
        if (!response.ok) throw new Error(`cursor_session_keys_publish_failed_${response.status}`);
        pendingWraps.push(...uploads.map(upload => upload.receipt));
        checkpointWraps();
        uploads.length = 0;
        uploadBytes = 0;
      } finally { await response.body?.cancel(); }
    }
    let visited = 0;
    keyPhase.progress({ total: allSessionIds.length, completed: 0, pending: !!pending, basis: "attempt", generation: peerRevision });
    try {
      for (const sessionId of allSessionIds) {
        assertCurrent();
        keyPhase.step(pending?.requiresRotation ? "rotate" : "wrap_keys");
        if (pending?.requiresRotation) {
          const assignedRevision = pending.sessions[sessionId]?.assignedKeyRevision;
          const assignedCek = batchSync && assignedRevision != null
            ? keyStore.cekForRevision(sessionId, assignedRevision) : null;
          const assigned = reserved.get(sessionId) ?? (assignedCek && assignedRevision != null
            ? { keyRevision: assignedRevision, cek: assignedCek }
            : keyPersistence.ensurePeerSyncRotation!(
                policy.accountScope,
                "cursor",
                peerRevision,
                sessionId,
              ));
          keyStore.adoptPersistedRevision(
            sessionId,
            assigned.keyRevision,
            assigned.cek,
          );
        }
        const currentRevision =
          keyStore.currentRevision(sessionId) ||
          keyStore.rotate(sessionId).keyRevision;
        // Floors can be sparse and old revisions still protect history. Wrap
        // exactly the keys proven by this attempt's complete durable snapshot.
        const revisions = batchSync ? keyStore.cachedSessionRevisions(sessionId) : [currentRevision];
        if (!revisions.includes(currentRevision)) throw new Error("selfhost_complete_session_key_snapshot_required");
        for (const cekRevision of revisions) {
          // Durable wrap receipts already cover peers this generation delivered.
          // Adding one new session to a warm catalog must not re-upload every
          // existing session's key (one rate-limited request each) before its
          // first prompt.
          const missingPeers = peers.filter((peer) => !receipted.has(
            JSON.stringify([sessionId, cekRevision, peer.deviceId, peerSyncPublicKeyFingerprint(peer.publicKey)])));
          const wrapped = missingPeers.length === 0 ? [] : keyStore.wrapForDevices(
            sessionId,
            missingPeers.map((peer) => peer.publicKey),
            cekRevision,
          );
          const deviceByKey = new Map(
            missingPeers.map((peer) => [peer.publicKey, peer.deviceId]),
          );
          if (wrapped.length > 0) {
            const body = { sessionId, keyRevision: cekRevision, peerRevision, keys: wrapped.map(item => ({
              deviceId: deviceByKey.get(item.deviceKey)!, wrappedCek: item.wrappedCek,
            })) };
            if (batchSync && pending && directory.sessionKeyBatch === true) {
              // The service commits this batch atomically. Persist wrap receipts
              // only after its response and a fresh socket/generation check.
              const bytes = Buffer.byteLength(JSON.stringify(body)) + 1;
              if (uploads.length === 32 || uploadBytes + bytes > 224 * 1024) await flushUploads();
              uploads.push({ body, receipt: { sessionId, keyRevision: cekRevision, recipients: missingPeers } });
              uploadBytes += bytes;
              continue;
            }
            const response = await fetchWithTimeout(cloudBase + "/api/v1/cursor/session-keys", {
              method: "POST", headers: { ...headers, "content-type": "application/json" },
              body: JSON.stringify(body),
            });
            if (!response.ok) {
              throw new Error(
                `cursor_session_keys_publish_failed_${response.status}`,
              );
            }
            if (batchSync) await response.body?.cancel();
            assertCurrent();
            if (pending) {
              if (batchSync) {
                pendingWraps.push({ sessionId, keyRevision: cekRevision, recipients: missingPeers });
                if (pendingWraps.length >= 16) checkpointWraps();
              } else keyPersistence.recordPeerSyncWrap!(
                policy.accountScope,
                "cursor",
                peerRevision,
                sessionId,
                cekRevision,
                missingPeers,
              );
            }
          }
        }
        if (pending) {
          if (batchSync) {
            if (!pending.sessions[sessionId]?.complete) pendingCompletions.push(sessionId);
          } else keyPersistence.completePeerSyncSession!(
            policy.accountScope,
            "cursor",
            peerRevision,
            sessionId,
          );
        }
        keyPhase.progress({ total: allSessionIds.length, completed: ++visited, visited });
      }
      await flushUploads();
    } catch (error) {
      // Keep the confirmed HTTP tail on a transient failure, but never adopt
      // an uncertain trusted write or cross a socket/account/policy change.
      if (batchSync && !checkpointFailed) {
        let current = true;
        try { assertCurrent(); } catch { current = false; }
        if (current) checkpointWraps();
      }
      throw error;
    }
    assertCurrent();
    checkpointWraps();
    if (pendingCompletions.length > 0)
      keyPersistence.completePeerSyncSessions!(accountScope, "cursor", fetchedPeerRevision, pendingCompletions);
    keyPhase.step("commit");
    if (pending) {
      keyPersistence.commitPeerSyncGeneration!(
        policy.accountScope,
        "cursor",
        peerRevision,
      );
    }
    keyPhase.progress({ total: allSessionIds.length, completed: allSessionIds.length, pending: false });
    minimumPeerRevision = 0;
    pendingRevokedDeviceIds.clear();
  }

  function synchronizeKeys(sessionIds: readonly string[]): Promise<void> {
    const operation = keySyncChain
      .catch(() => undefined)
      .then(async () => {
        const phase = observation.phase("key_sync", "device_key");
        observation.set("e2e", "starting", "E2E_PENDING");
        try {
          await synchronizeKeysCore(sessionIds, phase); phase.finish();
          if (phase.isCurrent()) observation.set("e2e", policy?.enabled ? "ready" : "not_applicable", "E2E_READY");
        } catch (error) {
          phase.fail(error instanceof E2EStorageError ? "STORAGE_FAILED" : "E2E_FAILED");
          if (phase.isCurrent()) observation.set("e2e", "failed", "E2E_FAILED"); throw error;
        }
      });
    keySyncChain = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  async function ensureAdapter(sessionId: string): Promise<CursorAdapter> {
    const existing = adapters.get(sessionId);
    if (existing) return existing;
    if (!(await ensureAcpReady())) throw acpNotReadyError();
    const initializedDuringProbe = adapters.get(sessionId);
    if (initializedDuringProbe) return initializedDuringProbe;
    const session = sessions.get(sessionId);
    if (!session?.cwd) throw new Error("cursor_session_workspace_unavailable");
    const adapter = createCursorAdapter({
      client,
      cwd: session.cwd,
      sessionId,
      preferLoad: (acpCapabilities ?? capabilities)?.supports.load === true,
      beforePrompt,
      preserveQueuedOnStop: true,
      ...(localRecovery ? { retainPendingControls: true } : {}),
      ownsClient: false,
      mcpServers: deviceMcp(sessionId),
    });
    adapter.setEventSink((frame) => {
      if (frame.type !== "event" || frame.kind !== "cursor_update") return;
      handleAdapterEvent(sessionId, frame.payload);
    });
    adapters.set(sessionId, adapter);
    try {
      const ready = await adapter.ready();
      const revisionChanged =
        session.capabilityRevision !== ready.capabilities.revision;
      session.capabilityRevision = ready.capabilities.revision;
      if (revisionChanged) publishSnapshot();
      return adapter;
    } catch (error) {
      if (adapters.get(sessionId) === adapter) adapters.delete(sessionId);
      await adapter.stop("Cursor session load failed").catch(() => undefined);
      throw error;
    }
  }

  function queueHistoryRefresh(sessionId: string, requestId: string): void {
    const requests =
      pendingHistoryRefreshes.get(sessionId) ?? new Set<string>();
    requests.add(requestId);
    pendingHistoryRefreshes.set(sessionId, requests);
    void flushHistoryRefresh(sessionId);
  }

  const historyMediaControllers = new Map<string, AbortController>();
  const historyMediaWork = new Map<string, Promise<void>>();
  // Survives window changes and refreshes: readable thumbnails are never
  // demoted and an image is uploaded once per block.
  const historyMediaCaches = new Map<string, CursorHistoryMediaCache>();

  function historyMediaCache(sessionId: string): CursorHistoryMediaCache {
    let cache = historyMediaCaches.get(sessionId);
    if (!cache) {
      cache = new CursorHistoryMediaCache();
      historyMediaCaches.set(sessionId, cache);
    }
    return cache;
  }

  function cancelHistoryMedia(sessionId: string): void {
    historyMediaControllers.get(sessionId)?.abort();
    historyMediaControllers.delete(sessionId);
    historyMediaWork.delete(sessionId);
  }

  function queueHistoryMedia(sessionId: string, prepared: ReturnType<typeof prepareCursorHistoryEvents>) {
    let controller = historyMediaControllers.get(sessionId);
    if (!controller) {
      controller = new AbortController();
      historyMediaControllers.set(sessionId, controller);
    }
    const signal = controller.signal;
    const work = (historyMediaWork.get(sessionId) ?? Promise.resolve()).then(async () => {
      if (signal.aborted) return;
      await prepared.loadMedia(mediaUploader, sessionId, signal, (event) => {
        if (!signal.aborted) publishCursorEvent(sessionId, event.kind, event, { live: false });
      });
    }).catch(() => { /* Text remains readable if the thumbnail worker fails. */ });
    historyMediaWork.set(sessionId, work);
    void work.finally(() => {
      if (historyMediaWork.get(sessionId) === work) historyMediaWork.delete(sessionId);
    });
  }

  function publishDesktopPage(
    sessionId: string,
    page: CursorDesktopHistoryPage,
    live: boolean,
  ): void {
    if (page.reset) {
      cancelHistoryMedia(sessionId);
      publishCursorEvent(sessionId, "history_reset", {}, { live: false });
      publishCursorEvent(sessionId, "history_window", {
        before: page.windowStart && page.windowStart.offset > 0 ? page.windowStart : null,
      }, { live: false });
    }
    const mediaCache = historyMediaCache(sessionId);
    const prepared = prepareCursorHistoryEvents(page.events, mediaCache);
    if (page.reset) mediaCache.retainWindow(prepared.keys, true);
    else mediaCache.addWindowKeys(prepared.keys);
    const events = prepared.events;
    let sawContent = false;
    let terminal: string | undefined;
    for (const event of events) {
      publishCursorEvent(sessionId, event.kind, event, { live });
      if (event.kind === "content") sawContent = true;
      if (event.kind === "activity") terminal = event.state;
      applyRuntimeStatus(
        sessionId,
        event.kind,
        event.kind === "activity" ? event.state : undefined,
      );
    }
    if (live && sawContent && terminal !== "completed" && terminal !== "failed") {
      applyRuntimeStatus(sessionId, "activity", "working");
      publishCursorEvent(
        sessionId,
        "activity",
        {
          v: 1,
          kind: "activity",
          sessionId,
          state: "working",
        } satisfies CursorProtectedEvent,
        { live: false },
      );
    }
    queueHistoryMedia(sessionId, prepared);
  }

  async function startDesktopLive(sessionId: string, refresh: boolean, requestIds?: string[]): Promise<void> {
    if (!desktopRuntime) throw new Error("cursor_desktop_runtime_unavailable");
    if (!refresh && desktopRuntime.hasFollow(sessionId)) return;
    // Read first. A failed read must not erase the phone's reducer or cancel a
    // working observation. This snapshot and its receipt describe history only.
    const snapshot = await desktopRuntime.readHistorySnapshot(sessionId);
    const mediaCache = historyMediaCache(sessionId);
    // Opening or refreshing is the explicit retry for thumbnails that failed.
    mediaCache.retryFailures();
    const prepared = prepareCursorHistoryEvents(snapshot.events.filter(event => event.kind === "content"), mediaCache);
    if (Buffer.byteLength(JSON.stringify(prepared.events)) > CURSOR_HISTORY_WINDOW_BYTES) throw new Error("cursor_desktop_history_too_large");
    publishCursorEvent(sessionId, "history_reconcile", {
      events: prepared.events, before: snapshot.before, ...(localRecovery && requestIds ? { requestIds } : {}),
    }, { live: false });
    cancelHistoryMedia(sessionId);
    mediaCache.retainWindow(prepared.keys);
    queueHistoryMedia(sessionId, prepared);
    desktopRuntime.stopFollow(sessionId);
    const follow = desktopRuntime.startFollow(
      sessionId,
      (page) => {
        if (page.historyError) {
          publishCursorEvent(sessionId, "request_error", { error: page.historyErrorCode ?? "cursor_desktop_history_unavailable" }, { live: false });
          return;
        }
        if (page.reconcile) {
          const prepared = prepareCursorHistoryEvents(page.events, mediaCache);
          // Snapshots are already bounded to their newest window; a window that
          // still exceeds the limit is reported, never thrown into the poll loop.
          if (Buffer.byteLength(JSON.stringify(prepared.events)) > CURSOR_HISTORY_WINDOW_BYTES) {
            publishCursorEvent(sessionId, "request_error", { error: "cursor_desktop_history_too_large" }, { live: false });
            return;
          }
          publishCursorEvent(sessionId, "history_reconcile", { events: prepared.events, before: page.reconcile.before }, { live: false });
          // Blocks that left the window drop their queued uploads.
          mediaCache.retainWindow(prepared.keys);
          queueHistoryMedia(sessionId, prepared);
          return;
        }
        // JSONL/native bubbles are complete records, not ACP text deltas.
        const events = page.events.map(event => event.kind === "content" && isRecord(event.block)
          ? { ...event, block: { ...event.block, replace: true, historical: true } } : event);
        publishDesktopPage(sessionId, { ...page, events }, false);
      },
      {
        trigger: "follow",
        initialCursor: snapshot.cursor,
        publishedSnapshot: { events: snapshot.events, before: snapshot.before },
      },
    );
    await follow.ready;
  }

  async function flushHistoryRefresh(sessionId: string): Promise<void> {
    const session = sessions.get(sessionId);
    const requests = pendingHistoryRefreshes.get(sessionId);
    if (
      !session ||
      !requests?.size ||
      historyRefreshesInFlight.has(sessionId) ||
      !cursorHistoryRefreshCanRun({
        runtimeKind: session.runtimeKind,
        status: session.status,
        // The self-hosted journal is read atomically and never touches ACP,
        // so it answers a running turn too. Waiting for the turn to end left
        // the phone's read unanswered ("尚未收到历史记录") on every turn
        // longer than its 20 s wait, and a new conversation's paper loading.
        journal: localRecovery && Boolean(operationStore?.execution(sessionId)),
      })
    ) {
      return;
    }
    historyRefreshesInFlight.add(sessionId);
    pendingHistoryRefreshes.delete(sessionId);
    const requestIds = Array.from(requests);
    try {
      if (session.runtimeKind === "desktop") {
        await startDesktopLive(sessionId, true, requestIds);
        for (const requestId of requestIds) {
          publishCursorEvent(sessionId, "history_refresh_result", {
            requestId,
            ok: true,
          });
        }
        publishSnapshot();
        return;
      }
      if (operationStore?.execution(sessionId)) {
        if (localRecovery) {
          // Read the computer's encrypted native event journal atomically. Do
          // not call ACP load/resume: those replay metadata and pending controls
          // through the live adapter and can alter its continuation context.
          const page = operationStore.nativeHistoryPage(sessionId);
          publishCursorEvent(sessionId, "history_reconcile", {
            requestIds, events: page.events, before: page.before, source: "bridge_native_events",
          }, { live: false });
        }
        // Cloud hydrates this exact execution's persisted event stream. Loading
        // ACP here would duplicate full native history and its context block.
        for (const requestId of requestIds)
          publishCursorEvent(sessionId, "history_refresh_result", {
            requestId,
            ok: true,
          });
        return;
      }
      // A self-hosted read must never start/resume ACP merely to manufacture
      // history coverage. Only the retained journal or Desktop reader above
      // can supply an authoritative read-only transcript for this profile.
      if (localRecovery) throw new Error("cursor_selfhost_history_unavailable");
      const cwd = session.cwd;
      if (!cwd) throw new Error("cursor_session_workspace_unavailable");
      // This boundary tells every subscribed endpoint to replace its current
      // reducer/cache generation before ACP emits a full durable transcript.
      publishCursorEvent(sessionId, "history_reset", { requestIds });
      const mcpServers = deviceMcp(sessionId);
      if (adapters.has(sessionId)) {
        if ((acpCapabilities ?? capabilities)?.supports.load) {
          await client.loadSession({ sessionId, cwd, mcpServers });
        } else if ((acpCapabilities ?? capabilities)?.supports.resume) {
          await client.resumeSession({ sessionId, cwd, mcpServers });
        } else {
          throw new Error("cursor_history_refresh_unsupported");
        }
      } else {
        await ensureAdapter(sessionId);
      }
      for (const requestId of requestIds) {
        publishCursorEvent(sessionId, "history_refresh_result", {
          requestId,
          ok: true,
        });
      }
      publishSnapshot();
    } catch (error) {
      for (const requestId of requestIds) {
        publishCursorEvent(sessionId, "history_refresh_result", {
          requestId,
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "cursor_history_refresh_failed",
        });
      }
    } finally {
      historyRefreshesInFlight.delete(sessionId);
      if (pendingHistoryRefreshes.has(sessionId))
        void flushHistoryRefresh(sessionId);
    }
  }

  function rejectRequest(sessionId: string, kind: string, error: string, requestId?: unknown): void {
    // The phone binds a failure reason only to its own active request; a
    // replayed error without one never relabels a later read.
    publishCursorEvent(sessionId, kind, {
      ok: false, error, ...(typeof requestId === "string" && requestId ? { requestId } : {}),
    });
  }

  function acpReady(): boolean {
    return acpAuthState === "authenticated" && acpCapabilities !== null && client.isAvailable?.() !== false;
  }

  /** Receipt code after the on-the-spot re-check still failed. */
  function acpNotReadyError(): Error {
    return new Error(acpAuthState === "login_required" ? "cursor_login_required" : "cursor_acp_not_ready");
  }

  async function ensureAcpReady(): Promise<boolean> {
    return acpReady() || refreshAcpReadiness("send");
  }

  function recordInspection(
    inspection: Awaited<ReturnType<typeof inspectCursorClient>>,
    trigger: string,
  ): void {
    const usable = inspection.probe.available && inspection.probe.cliCompatible;
    if (usable && inspection.capabilities) {
      acpCapabilities = inspection.capabilities;
      acpAuthState = inspection.probe.authState;
      if (runtimeKind === "legacy_acp") capabilities = inspection.capabilities;
    } else if (inspection.capabilities) {
      // A non-Cursor agent answered: never execute through it.
      acpCapabilities = null;
      acpAuthState = "unknown";
    }
    if (runtimeKind === "legacy_acp") {
      latestProbe = Promise.resolve(inspection.probe);
    }
    const ready = acpReady();
    observation.set("local", ready ? "ready" : "failed", ready ? "LOCAL_READY" : inspection.probe.authState === "login_required" ? "LOGIN_REQUIRED" : !inspection.probe.available ? "CLI_MISSING" : "LOCAL_UNAVAILABLE");
    if (ready) {
      // Non-startup checks only run while not ready: this line is a recovery.
      if (trigger !== "startup") log(`cursor ACP ready (${trigger})`);
      acpLastFailure = "";
    } else {
      const failure = `auth=${acpAuthState} ${inspection.failure ?? "client unavailable"}`;
      // One line per distinct cause: a retry loop must not flood the log.
      if (failure !== acpLastFailure) log(`cursor ACP not ready (${trigger}): ${failure}`);
      acpLastFailure = failure;
    }
  }

  function replaceFailedAcpClient(loginEnv?: Record<string, string>): void {
    const failed = client;
    client = createAcpClient(loginEnv);
    // Adapters are bound to the failed process; their sessions resume on the
    // replacement the next time a prompt needs them.
    const stale = Array.from(adapters.values());
    adapters.clear();
    for (const adapter of stale) void adapter.stop("Cursor ACP restarted").catch(() => undefined);
    void failed.stop("Cursor ACP replaced after failure").catch(() => undefined);
    // A missing CLI fails every retry; recordInspection already reports why once.
    if (!acpLastFailure && !loginEnv) log("cursor ACP client restarted after initialize failure");
  }

  /** The account the CLI was last signed in to, from its own config. */
  async function cursorCliAccountEmail(): Promise<string | undefined> {
    const file = options.cursorCliConfigPath ?? path.join(os.homedir(), ".cursor", "cli-config.json");
    try {
      const config = JSON.parse(await fs.readFile(file, "utf8")) as { authInfo?: { email?: unknown } };
      const email = config.authInfo?.email;
      return typeof email === "string" && email.trim() ? email.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  /** The Cursor Desktop app's login, when the CLI may use it: the CLI and the
   * app keep separate logins, and only the app's is normally kept fresh. Never
   * used for a CLI last signed in to a different account. */
  async function desktopLoginEnv(): Promise<Record<string, string> | undefined> {
    const desktop = await (options.cursorDesktopLoginReader ?? (() => readCursorDesktopLogin()))()
      .catch(() => undefined);
    const cliEmail = desktop ? await cursorCliAccountEmail() : undefined;
    const outcome = !desktop
      ? "unavailable"
      : cliEmail && cliEmail.toLowerCase() !== desktop.email.toLowerCase()
        ? "other_account"
        : "used";
    if (outcome !== desktopLoginOutcome) {
      log(outcome === "used"
        ? "cursor ACP: CLI signed out; trying the Cursor Desktop login"
        : outcome === "other_account"
          ? "cursor ACP: CLI signed out; Cursor Desktop is signed in to a different account, not used"
          : "cursor ACP: CLI signed out and no Cursor Desktop login is available");
    }
    desktopLoginOutcome = outcome;
    // The CLI saves a login passed this way as its own (a valid CLI login is
    // never overwritten: this runs only after a fresh CLI reported signed out).
    return outcome === "used" ? { CURSOR_AUTH_TOKEN: desktop!.accessToken } : undefined;
  }

  /** Inspects the CLI, replacing an instance that cannot initialize, then
   * falling back to the Desktop login when the CLI itself is signed out. */
  async function inspectWithRecovery(): Promise<Awaited<ReturnType<typeof inspectCursorClient>>> {
    let inspection = await inspectCursorClient(client);
    if (inspection.clientFailed && !stopped) {
      replaceFailedAcpClient();
      inspection = await inspectCursorClient(client);
    }
    // Selfhost must not migrate the Desktop login into shared native CLI state.
    if (!stopped && !selfHostedProfileEnabled() && !selfHostedProfileEnabled(options.engineEnv) && inspection.probe.authState === "login_required") {
      const loginEnv = await desktopLoginEnv();
      if (loginEnv && !stopped) {
        replaceFailedAcpClient(loginEnv);
        inspection = await inspectCursorClient(client);
      }
    }
    return inspection;
  }

  /** Re-checks the Cursor CLI. Concurrent callers share one check. Not ready
   * schedules the next retry; any change is re-announced to Cloud. */
  async function refreshAcpReadiness(trigger: string): Promise<boolean> {
    if (stopped) return false;
    if (!acpReadinessCheck) {
      acpReadinessCheck = (async () => {
        // Cursor's ACP process fixes its login state at spawn and never
        // re-reads it, so a login made on this Mac since then is only
        // visible to a fresh process.
        if (acpAuthState === "login_required") replaceFailedAcpClient();
        const inspection = await inspectWithRecovery();
        if (stopped) return false;
        recordInspection(inspection, trigger);
        if (runtimeKind === "legacy_acp" && acpReady()) await refreshCatalog();
        return acpReady();
      })().finally(() => {
        acpReadinessCheck = null;
        acpReadinessCheckedAt = Date.now();
      });
    }
    const ready = await acpReadinessCheck;
    settleAcpReadiness();
    return ready;
  }

  function settleAcpReadiness(): void {
    if (stopped) return;
    const ready = acpReady();
    if (ready) {
      acpReadinessAttempt = 0;
      if (acpReadinessTimer) clearTimeout(acpReadinessTimer);
      acpReadinessTimer = null;
    } else if (!acpReadinessTimer) {
      const delay = acpReadinessRetryMs[
        Math.min(acpReadinessAttempt, acpReadinessRetryMs.length - 1)
      ]!;
      acpReadinessAttempt += 1;
      observation.retry("local", delay);
      acpReadinessTimer = setTimeout(() => {
        acpReadinessTimer = null;
        void refreshAcpReadiness("retry");
      }, delay);
      acpReadinessTimer.unref?.();
    }
    if (runtimeKind === "legacy_acp" && !dialStarted && capabilities) {
      connect();
      return;
    }
    readvertiseAcpReadiness();
  }

  /** Cloud reads execution readiness only from the hello, so a change is
   * announced by re-registering. The pre-change hello would otherwise keep
   * Cloud rejecting every send (or forwarding to a dead CLI). */
  function readvertiseAcpReadiness(): void {
    const current = socket;
    if (
      advertisedAcpReady === null ||
      advertisedAcpReady === acpReady() ||
      readvertiseRequested ||
      !current ||
      current.readyState !== WebSocket.OPEN
    )
      return;
    readvertiseRequested = true;
    void (async () => {
      // A write rejected by this very change publishes its "not sent" receipt
      // from its write chain. Closing first would let Cloud's disconnect turn
      // that receipt into "unknown", so let writes finish and Cloud ack them.
      await Promise.allSettled(Array.from(writeChains.values()));
      const deadline = Date.now() + 10_000;
      while (
        Date.now() < deadline &&
        (operationStore?.pendingOutboxCount() ?? 0) > 0 &&
        current === socket &&
        current.readyState === WebSocket.OPEN
      )
        await new Promise((resolve) => setTimeout(resolve, 200));
      // A close in the meantime already redials with a fresh hello.
      if (stopped || current !== socket || current.readyState !== WebSocket.OPEN) return;
      log(`cursor ACP readiness changed to ${acpReady() ? "ready" : "not ready"}; re-registering with Cloud`);
      current.close(1000, "cursor_capabilities_changed");
    })();
  }

  /** Cloud asks after rejecting a send for stale readiness. Bounded so phone
   * retries cannot turn into a CLI probe storm. */
  function onCloudReadinessCheck(): void {
    if (acpReady() || acpReadinessCheck || Date.now() - acpReadinessCheckedAt < 3_000) return;
    if (acpReadinessTimer) clearTimeout(acpReadinessTimer);
    acpReadinessTimer = null;
    void refreshAcpReadiness("cloud");
  }

  function requestIdentity(
    frame: Record<string, unknown>,
  ): Record<string, unknown> {
    // Delivery routing may assign a new requestId; the authored command and its
    // protected bytes remain immutable. Keep every other field in the fence.
    return Object.fromEntries(
      Object.entries(frame)
        .filter(([key]) => key !== "requestId")
        .sort(([a], [b]) => a.localeCompare(b)),
    );
  }

  function openPromptFrame(
    frame: Record<string, unknown>,
  ): Record<string, unknown> {
    const prior =
      typeof frame.intentId === "string"
        ? operationStore?.get(frame.intentId)
        : null;
    if (prior) {
      if (
        JSON.stringify(prior.payload.request) !==
        JSON.stringify(requestIdentity(frame))
      )
        throw new Error("cursor_intent_payload_conflict");
      // An exact, durably authenticated retry need not decrypt/reconsume an
      // already-used E2E sequence. No changed ciphertext can take this path.
      return prior.payload.opened as Record<string, unknown>;
    }
    return codec.decryptInbound(frame) as Record<string, unknown>;
  }

  function publishOperation(
    operation: CursorOperation,
    replayed = false,
  ): void {
    const execution = operation.canonicalSessionId
      ? operationStore?.execution(operation.canonicalSessionId)
      : null;
    const preparing = isRecord(operation.payload.opened) && operation.payload.opened.prepareOnly === true;
    if (execution && operation.submittedSessionId !== execution.sessionId && (!preparing || operation.phase === "completed")) {
      publishCursorEvent(execution.sessionId, "create_turn_receipt", {
        ok: true,
        intentId: operation.intentId,
        provisionalSessionId: operation.submittedSessionId,
        canonicalSessionId: execution.sessionId,
        capabilityRevision: execution.capabilityRevision,
        ...(execution.originSessionId
          ? { originSessionId: execution.originSessionId }
          : {}),
        ...(execution.contextCheckpoint
          ? { contextCheckpoint: execution.contextCheckpoint }
          : {}),
        replayed,
      });
    }
    const phase = ["prepared", "creating", "dispatching"].includes(
      operation.phase,
    )
      ? "queued"
      : operation.phase;
    publishCursorEvent(
      preparing && operation.phase !== "completed" ? operation.submittedSessionId : operation.canonicalSessionId ?? operation.submittedSessionId,
      "delivery",
      {
        intentId: operation.intentId,
        state: phase,
        canonicalSessionId: operation.canonicalSessionId,
        ...(operation.failureCode ? { code: operation.failureCode } : {}),
      },
    );
  }

  async function queueOperation(
    operation: CursorOperation,
    adapter?: CursorAdapter,
  ): Promise<void> {
    if (!operation.canonicalSessionId || !operation.preparedPrompt)
      throw new Error("cursor_operation_not_prepared");
    if (
      operationStore!.hasUnresolved(
        operation.canonicalSessionId,
        operation.intentId,
      )
    )
      throw new Error("cursor_previous_delivery_unknown");
    const writer =
      adapter ?? (await ensureAdapter(operation.canonicalSessionId));
    const ready = await writer.ready();
    operationStore!.transition(operation.intentId, "queued");
    publishOperation(operationStore!.get(operation.intentId)!);
    publishCursorEvent(operation.canonicalSessionId, "session_ready", {
      v: 1,
      kind: "session_ready",
      sessionId: operation.canonicalSessionId,
      capabilities: ready.capabilities,
    });
    const prompt = operation.preparedPrompt;
    if (
      !writer.send(
        prompt.text,
        operation.intentId,
        ready.capabilities.revision,
        prompt.images,
        prompt.context,
        prompt.contextImages,
      )
    )
      throw new Error("cursor_prompt_rejected");
    applyRuntimeStatus(operation.canonicalSessionId, "prompt");
  }

  async function executeReliablePrompt(
    frame: Record<string, unknown>,
    opened: Record<string, unknown>,
    submittedSessionId: string,
    origin?: CursorSessionState,
  ): Promise<void> {
    if (!operationStore) throw new Error("cursor_operation_store_unavailable");
    const intentId = requireString(opened.intentId, "intent_id");
    const prepared = operationStore.prepare(intentId, submittedSessionId, {
      request: requestIdentity(frame),
      opened,
    });
    if (
      !prepared.inserted &&
      !["prepared", "failedBeforeHandoff"].includes(prepared.operation.phase)
    ) {
      publishOperation(prepared.operation, true);
      return;
    }
    const prepareOnly = opened.prepareOnly === true;
    if (prepareOnly && (opened.content !== undefined || opened.model !== undefined))
      throw new Error("cursor_prepare_invalid");
    if (prepareOnly && origin?.runtimeKind !== "desktop") throw new Error("cursor_continuation_source_invalid");
    if (!(await ensureAcpReady())) throw acpNotReadyError();
    const requestedCapability = requireString(
      opened.capabilityRevision,
      "capability_revision",
    );
    if (
      requestedCapability !==
        (origin?.capabilityRevision ?? acpCapabilities?.revision) &&
      requestedCapability !== desktopCapabilityRevision()
    )
      throw new Error("cursor_capability_revision_stale");
    if (operationStore.hasUnresolved(submittedSessionId, intentId))
      throw new Error("cursor_previous_delivery_unknown");
    // New-session retries still carry the phone's provisional ID. Once bound,
    // resolve the saved native identity rather than allocating another session.
    let execution = operationStore.execution(
      prepared.operation.canonicalSessionId ?? submittedSessionId,
    );
    if (prepared.operation.canonicalSessionId && !execution)
      throw new Error("cursor_binding_unavailable");
    let adapter: CursorAdapter | undefined;
    if (origin?.protocol === "acp" && !execution) {
      if (!origin.cwd) throw new Error("cursor_session_workspace_unavailable");
      execution = {
        sessionId: origin.sessionId,
        originSessionId: null,
        cwd: origin.cwd,
        capabilityRevision: origin.capabilityRevision,
      };
    }
    if (execution) {
      operationStore.bind(intentId, execution);
      restoreExecution(execution);
    }
    if (prepareOnly && execution?.continuationPreparation && !execution.continuationPreparation.ready) {
      try {
        adapter = await ensureAdapter(execution.sessionId);
        await adapter.ready();
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "cursor_acp_session_not_found") throw error;
        // session/new can be memory-only until the first prompt. No public
        // binding or user turn exists here; keep the frozen source, retire only
        // this proven missing preparation, and let normal creation journal the
        // replacement. Unknown/completed/user-prompt operations forbid recovery.
        operationStore.recoverMissingPreparation(intentId, execution.sessionId);
        adapters.delete(execution.sessionId);
        sessions.delete(execution.sessionId);
        execution = null;
        adapter = undefined;
      }
    }
    if (!operationStore.get(intentId)?.preparedPrompt) {
      const contextStartedAt = performance.now();
      const prompt = prepareOnly ? { text: "", images: [] } : await preparePromptParts(
        submittedSessionId,
        requireString(opened.content, "content"),
        execution?.cwd ?? origin?.cwd ??
          (typeof opened.cwd === "string" && opened.cwd ? opened.cwd : undefined),
      );
      const sourceSettings = prepareOnly && !execution
        ? await desktopRuntime!.readContinuationSettings(origin!.sessionId) : undefined;
      const context =
        !execution && origin?.runtimeKind === "desktop"
          ? await desktopRuntime!.readContinuationContext(origin.sessionId)
          : undefined;
      if (sourceSettings) {
        const current = await desktopRuntime!.readContinuationSettings(origin!.sessionId);
        if (JSON.stringify(current) !== JSON.stringify(sourceSettings))
          throw new Error("cursor_context_source_changed");
      }
      log(`cursor preparation ${intentId}: context ready in ${Math.round(performance.now() - contextStartedAt)}ms`);
      operationStore.setPreparedPrompt(intentId, {
        ...prompt,
        ...(sourceSettings ? { sourceSettings } : {}),
        ...(context
          ? {
              context: context.context,
              contextCheckpoint: context.checkpoint,
              ...(context.images?.length
                ? { contextImages: context.images }
                : {}),
            }
          : {}),
      });
    }
    if (!execution) {
      const checkpoint =
        operationStore.get(intentId)?.preparedPrompt?.contextCheckpoint;
      const cwd = await fs.realpath(
        origin?.cwd ?? requireString(opened.cwd, "cwd"),
      );
      if (!(await fs.stat(cwd)).isDirectory())
        throw new Error("cursor_cwd_invalid");
      adapter = createCursorAdapter({
        client,
        cwd,
        ownsClient: false,
        beforePrompt,
        preserveQueuedOnStop: true,
        ...(localRecovery ? { retainPendingControls: true } : {}),
      });
      operationStore.transition(intentId, "creating");
      const ready = await adapter.ready();
      execution = {
        sessionId: ready.sessionId,
        originSessionId: origin?.sessionId ?? null,
        writeQueueId: submittedSessionId,
        cwd,
        capabilityRevision: ready.capabilities.revision,
        ...(checkpoint ? { contextCheckpoint: checkpoint } : {}),
        ...(prepareOnly ? { continuationPreparation: { intentId,
          settings: operationStore.get(intentId)!.preparedPrompt!.sourceSettings!, ready: false } } : {}),
      };
      // Once this commits no failure path may discard the canonical identity.
      operationStore.bind(intentId, execution);
      restoreExecution(execution);
      adapters.set(execution.sessionId, adapter);
      const canonical = execution.sessionId;
      adapter.setEventSink((translated) => {
        if (translated.type === "event" && translated.kind === "cursor_update")
          handleAdapterEvent(canonical, translated.payload);
      });
      if (policy?.enabled) {
        if (!origin && !keyStore.rekey(submittedSessionId, canonical))
          throw new Error("cursor_session_rekey_failed");
        keyStore.cekFor(canonical);
      }
      // A new session's key sync is serialized behind any catalog sync in
      // flight; record the wait so first-prompt latency is attributable.
      const keysStartedAt = performance.now();
      await synchronizeKeys([canonical]);
      log(`cursor preparation ${intentId}: session keys synchronized in ${Math.round(performance.now() - keysStartedAt)}ms`);
      publishSnapshot();
    }
    if (!execution) {
      // Recovery before session/new is safe; a process which entered creation
      // was changed to unknown by the store and cannot reach this branch.
      throw new Error("cursor_binding_unavailable");
    }
    if (prepareOnly) {
      const preparation = execution.continuationPreparation;
      if (preparation && !preparation.ready) {
        if (!client.setConfigOption) throw new Error("cursor_model_selection_unsupported");
        const ready = await (adapter ?? await ensureAdapter(execution.sessionId)).ready();
        // ACP advertises model variants in session/new/load, not necessarily initialize.
        const capabilities = client.setModelSettings
          ? await client.setModelSettings(execution.sessionId, preparation.settings)
          : await client.setConfigOption(execution.sessionId, "model",
              resolveCursorContinuationModel(preparation.settings, ready.capabilities.modelIds));
        acpCapabilities = capabilities;
        execution = { ...execution, capabilityRevision: capabilities.revision,
          continuationPreparation: { ...preparation, ready: true } };
        operationStore.bind(intentId, execution);
        restoreExecution(execution);
        const session = sessions.get(execution.sessionId);
        if (session) session.capabilityRevision = capabilities.revision;
      }
      operationStore.transition(intentId, "completed");
      publishOperation(operationStore.get(intentId)!);
      publishSnapshot();
      return;
    }
    const preparation = execution.continuationPreparation;
    if (preparation?.firstPromptIntent && preparation.firstPromptIntent !== intentId &&
        operationStore.get(intentId)?.preparedPrompt?.context)
      throw new Error("cursor_continuation_context_already_claimed");
    if (preparation && (!preparation.firstPromptIntent || preparation.firstPromptIntent === intentId ||
        operationStore.get(preparation.firstPromptIntent)?.phase === "failedBeforeHandoff")) {
      if (!preparation.ready) throw new Error("cursor_continuation_not_ready");
      const captured = operationStore.get(preparation.intentId)?.preparedPrompt;
      if (!captured?.context) throw new Error("cursor_context_unavailable");
      operationStore.setPreparedPrompt(intentId, { ...operationStore.get(intentId)!.preparedPrompt!,
        context: captured.context, contextImages: captured.contextImages,
        contextCheckpoint: captured.contextCheckpoint });
      operationStore.bind(intentId, { ...execution,
        continuationPreparation: { ...preparation, firstPromptIntent: intentId } });
    }
    await queueOperation(operationStore.get(intentId)!, adapter);
  }

  async function handleCreate(frame: Record<string, unknown>): Promise<void> {
    const provisionalSessionId = requireString(
      frame.provisionalSessionId,
      "provisional_session_id",
    );
    assertCursorSourceDevice(
      requireString(frame.preferredMachineId, "preferred_machine_id"),
      accountDeviceId,
    );
    if (policy?.enabled && !operationStore?.get(String(frame.intentId))) {
      if (
        frame.e2eBootstrapVersion !== 1 ||
        !Number.isSafeInteger(frame.keyEpoch) ||
        Number(frame.keyEpoch) <= 0 ||
        typeof frame.wrappedCek !== "string" ||
        !frame.wrappedCek
      )
        throw new Error("cursor_e2e_bootstrap_invalid");
      if (!bootstrapAllowed("cursor", frame)) throw new Error("cursor_e2e_bootstrap_unapproved_phone");
      if (!keyStore.hasCek(provisionalSessionId))
        keyStore.acceptWrapped(
          provisionalSessionId,
          frame.wrappedCek,
          optionalPositiveInt(frame.keyEpoch),
        );
    }
    await executeReliablePrompt(
      frame,
      openPromptFrame(frame),
      provisionalSessionId,
    );
  }

  function streamKey(sessionId: string, requestId: string): string {
    return JSON.stringify([sessionId, requestId]);
  }

  async function waitForStreamAck(
    sessionId: string,
    requestId: string,
    sequence: number,
  ): Promise<void> {
    const key = streamKey(sessionId, requestId);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        streamAcks.delete(key);
        reject(new Error("cursor_file_stream_ack_timeout"));
      }, STREAM_ACK_TIMEOUT_MS);
      streamAcks.set(key, { sequence, resolve, reject, timer });
    });
  }

  async function handleBusinessFrame(
    frame: Record<string, unknown>,
    accepted?: () => void,
  ): Promise<void> {
    if (frame.type === "cursor_create_turn") {
      await handleCreate(frame);
      accepted?.();
      return;
    }
    if (frame.type === "cursor_list_models") {
      accepted?.();
      const models = await listOfficialCursorModels();
      rawSend({
        type: "cursor_models_result",
        requestId: frame.requestId,
        models,
      });
      return;
    }
    if (frame.type === "cursor_get_usage") {
      accepted?.();
      const result = await fetchCursorPeriodUsage({});
      rawSend({
        type: "cursor_usage_result",
        requestId: frame.requestId,
        window: result.window,
        error: result.error,
      });
      return;
    }
    if (frame.type === "cursor_list_skills") {
      accepted?.();
      const listing = await listCursorSkills({
        cwd: typeof frame.cwd === "string" ? frame.cwd : undefined,
      });
      rawSend({
        type: "cursor_skills_result",
        requestId: frame.requestId,
        skills: listing.skills,
        commands: listing.commands,
        error: listing.error,
      });
      return;
    }
    if (frame.type === "cursor_refresh_sessions") {
      accepted?.();
      await refreshCatalog();
      publishSnapshot(
        typeof frame.requestId === "string" ? frame.requestId : undefined,
      );
      return;
    }
    if (frame.type === "cursor_refresh_session_history") {
      accepted?.();
      const sessionId = requireString(frame.sessionId, "session_id");
      assertCursorSourceDevice(
        requireString(frame.sourceDeviceId, "source_device_id"),
        accountDeviceId,
      );
      if (!sessions.has(sessionId)) throw new Error("cursor_session_not_found");
      queueHistoryRefresh(
        sessionId,
        requireString(frame.requestId, "request_id"),
      );
      return;
    }
    if (frame.type === "cursor_follow_session") {
      accepted?.();
      const sessionId = requireString(frame.sessionId, "session_id");
      assertCursorSourceDevice(
        requireString(frame.sourceDeviceId, "source_device_id"),
        accountDeviceId,
      );
      if (!sessions.has(sessionId)) throw new Error("cursor_session_not_found");
      if (sessions.get(sessionId)?.runtimeKind === "desktop") {
        await startDesktopLive(sessionId, false);
      } else {
        queueHistoryRefresh(
          sessionId,
          requireString(frame.requestId, "request_id"),
        );
      }
      return;
    }
    const opened =
      frame.type === "cursor_send"
        ? openPromptFrame(frame)
        : (codec.decryptInbound(frame) as Record<string, unknown>);
    accepted?.();
    const sessionId = requireString(opened.sessionId, "session_id");
    assertCursorSourceDevice(
      requireString(opened.sourceDeviceId, "source_device_id"),
      accountDeviceId,
    );
    const session = sessions.get(sessionId);
    if (!session) throw new Error("cursor_session_not_found");

    if (
      opened.type === "cursor_set_pin" ||
      opened.type === "cursor_set_archive"
    ) {
      if (session.runtimeKind !== "desktop" || !desktopRuntime) {
        throw new Error("cursor_sidebar_desktop_only");
      }
      // Pin/archive rewrite Cursor.app's own state database, which the user's
      // app and the official bridge share. A self-hosted bridge never does.
      if (selfHostedProfileEnabled()) throw new Error("cursor_sidebar_write_unavailable_for_selfhost");
      if (
        opened.type === "cursor_set_pin" &&
        typeof opened.pinned !== "boolean"
      ) {
        throw new Error("cursor_pin_invalid");
      }
      if (
        opened.type === "cursor_set_archive" &&
        typeof opened.archived !== "boolean"
      ) {
        throw new Error("cursor_archive_invalid");
      }
      const nativeThreadId = session.resumeId;
      if (!nativeThreadId) throw new Error("cursor_sidebar_thread_missing");
      const change =
        opened.type === "cursor_set_pin"
          ? { pinned: opened.pinned === true }
          : { archived: opened.archived === true };
      const result = await desktopRuntime.mutateSidebar(nativeThreadId, change);
      if (!result.ok) throw new Error(result.code);
      await refreshCatalog();
      const refreshed = sessions.get(sessionId);
      const expected =
        opened.type === "cursor_set_pin"
          ? opened.pinned === true
          : opened.archived === true;
      const actual = refreshed
        ? opened.type === "cursor_set_pin"
          ? refreshed.pinned === true
          : refreshed.archived === true
        : undefined;
      if (
        !cursorSidebarMutationReadbackMatches({
          authority: desktopSidebarSnapshot().authority,
          expected,
          actual,
        })
      ) {
        throw new Error("cursor_sidebar_readback_unverified");
      }
      publishSnapshot();
      sendProtected({
        type:
          opened.type === "cursor_set_pin"
            ? "cursor_pin_result"
            : "cursor_archive_result",
        requestId: requireString(opened.requestId, "request_id"),
        sessionId,
        sourceDeviceId: accountDeviceId,
        ok: true,
        ...(opened.type === "cursor_set_pin"
          ? { pinned: opened.pinned === true }
          : { archived: opened.archived === true }),
      });
      return;
    }
    if (opened.type === "cursor_file_stream_ack") {
      const requestId = requireString(opened.requestId, "request_id");
      const sequence = Number(opened.sequence);
      const key = streamKey(sessionId, requestId);
      const pending = streamAcks.get(key);
      if (pending && pending.sequence === sequence) {
        clearTimeout(pending.timer);
        streamAcks.delete(key);
        pending.resolve();
      }
      return;
    }
    if (opened.type === "cursor_file_stream_cancel") {
      const requestId = requireString(opened.requestId, "request_id");
      const key = streamKey(sessionId, requestId);
      streamControllers.get(key)?.abort();
      const pending = streamAcks.get(key);
      if (pending) {
        clearTimeout(pending.timer);
        streamAcks.delete(key);
        pending.reject(new Error("cancelled"));
      }
      return;
    }

    if (opened.type === "cursor_send") {
      await executeReliablePrompt(frame, opened, sessionId, session);
      return;
    }
    if (opened.type === "cursor_load_history") {
      const requestId = requireString(opened.requestId, "request_id");
      if (opened.historyBefore !== undefined) {
        if (localRecovery && operationStore?.execution(sessionId) && isRecord(opened.historyBefore) && opened.historyBefore.kind === "native-v1") {
          try {
            const page = operationStore.nativeHistoryPage(sessionId, opened.historyBefore as Parameters<CursorOperationStore["nativeHistoryPage"]>[1]);
            publishCursorEvent(sessionId, "history_page", { requestId, requestedBefore: opened.historyBefore, ...page, source: "bridge_native_events" }, { live: false });
          } catch (error) {
            rejectRequest(sessionId, "request_error", error instanceof Error ? error.message : "cursor_selfhost_history_unavailable", requestId);
          }
          return;
        }
        if (!desktopRuntime || session.runtimeKind !== "desktop" || !isRecord(opened.historyBefore)) {
          throw new Error("cursor_desktop_history_cursor_invalid");
        }
        const before = opened.historyBefore;
        if (typeof before.inode !== "string" || !/^(?:\d+:\d+|sqlite:[0-9a-f]{64})$/.test(before.inode) ||
            !Number.isSafeInteger(before.offset) || Number(before.offset) <= 0) {
          throw new Error("cursor_desktop_history_cursor_invalid");
        }
        const generation = historyMediaControllers.get(sessionId);
        let page: Awaited<ReturnType<CursorDesktopRuntime["readOlderHistory"]>>;
        try {
          page = await desktopRuntime.readOlderHistory(sessionId, {
            inode: before.inode, offset: Number(before.offset),
          });
        } catch (error) {
          // Every older-page request gets an answer bound to its own requestId
          // (E2E frames carry it only inside the protected body).
          rejectRequest(sessionId, "request_error",
            error instanceof Error ? error.message : "cursor_desktop_history_unavailable", requestId);
          return;
        }
        // A newer window replaced the boundary this page was read against.
        // Answer explicitly so the phone re-anchors instead of timing out.
        if (generation !== historyMediaControllers.get(sessionId)) {
          rejectRequest(sessionId, "request_error", "cursor_desktop_history_cursor_stale", requestId);
          return;
        }
        const mediaCache = historyMediaCache(sessionId);
        const prepared = prepareCursorHistoryEvents(page.events, mediaCache);
        mediaCache.addPageKeys(prepared.keys);
        publishCursorEvent(sessionId, "history_page", {
          requestId, requestedBefore: before, before: page.before, events: prepared.events,
        }, { live: false });
        queueHistoryMedia(sessionId, prepared);
      } else {
        queueHistoryRefresh(sessionId, requestId);
      }
      return;
    }
    if (opened.type === "cursor_cancel") {
      const execution = operationStore?.execution(sessionId);
      const targetId = execution?.sessionId ?? sessionId;
      const adapter =
        adapters.get(targetId) ??
        adapters.get(sessionId) ??
        (execution
          ? await ensureAdapter(execution.sessionId).catch(() => undefined)
          : session.runtimeKind === "legacy_acp"
            ? await ensureAdapter(sessionId)
            : undefined);
      if (adapter && !adapter.cancel()) {
        throw new Error("cursor_cancel_rejected");
      }
      if (!adapter && session.runtimeKind === "legacy_acp") {
        throw new Error("cursor_cancel_rejected");
      }
      publishCursorEvent(sessionId, "cancel_result", {
        requestId: requireString(opened.requestId, "request_id"),
        ok: true,
        requested: true,
      });
      return;
    }
    if (session.runtimeKind === "desktop") {
      throw new Error(
        cursorDesktopBlockedReason(String(opened.type)) ??
          "cursor_desktop_operation_unsupported",
      );
    }
    if (opened.type === "cursor_control_response") {
      const requestId = requireString(opened.requestId, "request_id");
      const responseId = requireString(opened.responseId, "response_id");
      const responseKey = JSON.stringify([sessionId, requestId, responseId]);
      if (respondedControls.has(responseKey)) {
        publishCursorEvent(sessionId, "control_receipt", {
          requestId,
          responseId,
          state: "responded",
        });
        applyRuntimeStatus(
          sessionId,
          "control_receipt",
          "responded",
          requestId,
        );
        return;
      }
      const adapter = await ensureAdapter(sessionId);
      if (
        !adapter.respondRequest(
          requestId,
          opened.result,
          responseId,
          requireString(opened.capabilityRevision, "capability_revision"),
        )
      ) {
        throw new Error("cursor_control_response_rejected");
      }
      respondedControls.add(responseKey);
      if (respondedControls.size > 2_000) {
        respondedControls.delete(respondedControls.values().next().value!);
      }
      publishCursorEvent(sessionId, "control_receipt", {
        requestId,
        responseId,
        state: "responded",
      });
      applyRuntimeStatus(sessionId, "control_receipt", "responded", requestId);
      return;
    }
    if (opened.type === "cursor_close") {
      const requestId = requireString(opened.requestId, "request_id");
      if (!(acpCapabilities ?? capabilities)?.supports.close) {
        throw new Error("cursor_close_unsupported");
      }
      pendingHistoryRefreshes.delete(sessionId);
      const adapter = adapters.get(sessionId);
      if (adapter) await adapter.stop("Cursor session closed from Nexting");
      await client.closeSession(sessionId);
      sendProtected({
        type: "cursor_close_result",
        requestId,
        sessionId,
        sourceDeviceId: accountDeviceId,
        result: { ok: true },
        e2ePeerRevision: peerRevision,
      });
      adapters.delete(sessionId);
      sessions.delete(sessionId);
      keyPersistence.removeSession?.(
        policy?.accountScope ?? "",
        "cursor",
        sessionId,
      );
      publishSnapshot();
      return;
    }
    if (opened.type === "cursor_set_config") {
      const requestId = requireString(opened.requestId, "request_id");
      const capabilityRevision = requireString(
        opened.capabilityRevision,
        "capability_revision",
      );
      if (capabilityRevision !== session.capabilityRevision) {
        throw new Error("cursor_capability_revision_stale");
      }
      if (!client.setConfigOption) throw new Error("cursor_config_unsupported");
      const nextCapabilities = await client.setConfigOption(
        sessionId,
        requireString(opened.configId, "config_id"),
        opened.value,
      );
      session.capabilityRevision = nextCapabilities.revision;
      capabilities = nextCapabilities;
      sendProtected({
        type: "cursor_config_result",
        requestId,
        sessionId,
        sourceDeviceId: accountDeviceId,
        result: { ok: true, capabilities: nextCapabilities },
        e2ePeerRevision: peerRevision,
      });
      publishSnapshot();
      return;
    }
    if (opened.type === "cursor_scm_request") {
      if (!session.cwd) throw new Error("cursor_session_workspace_unavailable");
      const requestId = requireString(opened.requestId, "request_id");
      const operation = requireString(opened.operation, "operation");
      const input = isRecord(opened.input) ? opened.input : {};
      const scm = createCursorScm({
        allowedWorkspaceRoots: [session.cwd],
        consumeConfirmation: async (claim) => {
          const expected = mergeChallenges.get(claim.token);
          if (
            !expected ||
            expected.workspace !== claim.workspace ||
            expected.number !== claim.number ||
            expected.expectedHeadSha.toLowerCase() !==
              claim.expectedHeadSha.toLowerCase() ||
            expected.expiresAt <= Date.now()
          )
            return false;
          mergeChallenges.delete(claim.token);
          return true;
        },
      });
      let result: unknown;
      if (operation === "status") result = await scm.status(session.cwd);
      else if (operation === "diff") {
        result = await scm.diff(
          session.cwd,
          typeof input.path === "string" ? input.path : undefined,
        );
      } else if (operation === "pull_request") {
        result = await scm.pullRequest(session.cwd);
      } else if (operation === "review") {
        const [status, diff, pullRequest] = await Promise.all([
          scm.status(session.cwd),
          scm.diff(session.cwd),
          scm.pullRequest(session.cwd),
        ]);
        let mergeConfirmationToken: string | undefined;
        if (pullRequest?.state.toUpperCase() === "OPEN") {
          mergeConfirmationToken = randomUUID();
          mergeChallenges.set(mergeConfirmationToken, {
            workspace: await fs.realpath(session.cwd),
            number: pullRequest.number,
            expectedHeadSha: pullRequest.headRefOid,
            expiresAt: Date.now() + 10 * 60_000,
          });
          if (mergeChallenges.size > 256) {
            mergeChallenges.delete(mergeChallenges.keys().next().value!);
          }
        }
        result = { status, diff, pullRequest, mergeConfirmationToken };
      } else if (operation === "merge") {
        result = await scm.mergePullRequest({
          workspace: session.cwd,
          number: Number(input.number),
          expectedHeadSha: requireString(
            input.expectedHeadSha,
            "expected_head_sha",
          ),
          strategy: "squash",
          confirmationToken: requireString(
            input.confirmationToken,
            "confirmation_token",
          ),
        });
      } else {
        throw new Error("cursor_scm_operation_unsupported");
      }
      sendProtected({
        type: "cursor_scm_result",
        requestId,
        sessionId,
        sourceDeviceId: accountDeviceId,
        result,
        e2ePeerRevision: peerRevision,
      });
      return;
    }
    if (opened.type === "cursor_get_file") {
      if (!session.cwd) throw new Error("cursor_session_workspace_unavailable");
      const requestId = requireString(opened.requestId, "request_id");
      const preview = await readCursorFilePreview({
        workspaceRoot: session.cwd,
        path: requireString(opened.path, "path"),
        maxBytes: optionalPositiveInt(opened.maxBytes),
        metadataOnly: opened.metadataOnly === true,
      });
      sendProtected({
        type: "cursor_file_result",
        requestId,
        sessionId,
        sourceDeviceId: accountDeviceId,
        preview,
        e2ePeerRevision: peerRevision,
      });
      return;
    }
    if (opened.type === "cursor_file_stream_start") {
      if (!session.cwd) throw new Error("cursor_session_workspace_unavailable");
      const requestId = requireString(opened.requestId, "request_id");
      const key = streamKey(sessionId, requestId);
      const controller = new AbortController();
      streamControllers.set(key, controller);
      try {
        const result = await streamCursorFilePreview({
          workspaceRoot: session.cwd,
          path: requireString(opened.path, "path"),
          sourceFingerprint: requireString(
            opened.sourceFingerprint,
            "source_fingerprint",
          ),
          maxBytes: optionalPositiveInt(opened.maxBytes),
          signal: controller.signal,
          onBegin: (metadata) => {
            sendProtected({
              type: "cursor_file_stream_begin",
              requestId,
              sessionId,
              sourceDeviceId: accountDeviceId,
              e2ePeerRevision: peerRevision,
              ...metadata,
            });
          },
          onChunk: async (sequence, content) => {
            if (
              !sendProtected({
                type: "cursor_file_stream_chunk",
                requestId,
                sessionId,
                sourceDeviceId: accountDeviceId,
                sequence,
                contentBase64: content.toString("base64"),
                e2ePeerRevision: peerRevision,
              })
            ) {
              throw new Error("cursor_file_stream_disconnected");
            }
            await waitForStreamAck(sessionId, requestId, sequence);
          },
        });
        sendProtected({
          type: "cursor_file_stream_end",
          requestId,
          sessionId,
          sourceDeviceId: accountDeviceId,
          bytesSent: result.bytesSent,
          e2ePeerRevision: peerRevision,
        });
      } catch (error) {
        sendProtected({
          type: "cursor_file_stream_error",
          requestId,
          sessionId,
          sourceDeviceId: accountDeviceId,
          error:
            error instanceof Error
              ? error.message
              : "cursor_file_stream_failed",
          e2ePeerRevision: peerRevision,
        });
      } finally {
        streamControllers.delete(key);
      }
    }
  }

  const stopNetworkRecoveryWatch = watchNetworkRecovery(() => {
    if (stopped || revoked) return;
    probeAfterNetworkChange?.();
    // A network change is not evidence the other machine left.
    if (!reconnectTimer || identityHold) return;
    clearTimeout(reconnectTimer); reconnectTimer = null;
    connect();
  });

  function scheduleReconnect(closeCode = 1006): void {
    if (stopped || revoked || reconnectTimer) return;
    const plan = planBridgeReconnect(closeCode, closeReason);
    closeReason = {};
    if (plan.action === "stop") {
      handleTerminalRevoke();
      return;
    }
    if (plan.action === "stand-down") {
      log("replaced by a newer generation — not redialing");
      return;
    }
    if (plan.action === "identity-hold") {
      // Cloud 4409: another machine is live on this computer identity. Keep
      // the credential, never fight it, retry slowly.
      identityHold = true;
      reportTransport({ state: "device_in_use_elsewhere" });
      log(`device_in_use_elsewhere — another computer holds this identity; retrying in ${plan.delayMs}ms`);
    }
    const plannedDelayMs = Math.max(
      plan.action === "identity-hold" ? plan.delayMs : 0,
      reconnectBackoff.nextDelay(),
    );
    const retryDelay = options.cursorReconnectDelayMs?.(plannedDelayMs) ?? plannedDelayMs;
    observation.retry("transport", retryDelay);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, retryDelay);
  }

  function clearConnectionTimers(): void {
    if (snapshotTimer) clearInterval(snapshotTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    snapshotTimer = null;
    heartbeatTimer = null;
  }

  function handleTerminalRevoke(rejection: CloudRejection = "binding_revoked"): void {
    revoked = true;
    policyReady = false;
    if (!terminalRevokeHandled) {
      terminalRevokeHandled = true;
      reportTransport({ state: "revoked", rejection });
      options.onTerminalRevoke?.();
    }
    safeClose(socket);
  }

  function dialTargets(): Array<{
    label: string;
    url: string;
    options: WebSocket.ClientOptions & { servername?: string };
  }> {
    const configuredEnvironment = options.engineEnv ?? {};
    const endpoints = normalizedEndpoints;
    const targets: Array<{
      label: string;
      url: string;
      options: WebSocket.ClientOptions & { servername?: string };
    }> = [];
    for (const endpoint of endpoints) {
      const url = endpoint;
      const authHeaders = { Authorization: `Bearer ${options.token}` };
      const proxyAgent = cursorProxyAgent(url, configuredEnvironment);
      if (proxyAgent) {
        targets.push({
          label: "Cursor endpoint via proxy",
          url,
          options: { agent: proxyAgent, headers: authHeaders },
        });
      }
      if (!options.proxyOnly) {
        targets.push({ label: "Cursor endpoint direct", url, options: { headers: authHeaders } });
      }
    }
    const primary = new URL(normalizedBridgeUrl);
    for (const ip of options.fallbackIps ?? []) {
      if (isIP(ip) === 0) continue;
      const fallback = new URL(primary);
      fallback.hostname = ip;
      const url = fallback.toString();
      const proxyAgent = cursorProxyAgent(url, configuredEnvironment);
      if (options.proxyOnly && !proxyAgent) continue;
      targets.push({
        label: "Cursor fallback IP",
        url,
        options: {
          servername: primary.hostname,
          headers: { Host: primary.host, Authorization: `Bearer ${options.token}` },
          ...(options.proxyOnly && proxyAgent ? { agent: proxyAgent } : {}),
        },
      });
    }
    return targets;
  }

  function dispatchBusinessFrame(frame: Record<string, unknown>, accepted?: () => void): void {
    const isWrite =
      frame.type === "cursor_send" || frame.type === "cursor_create_turn";
    const submitted = String(
      frame.sessionId ?? frame.provisionalSessionId ?? "",
    );
    const key = operationStore?.writeQueueKey(submitted) ?? submitted;
    const perform = async () => {
      if (stopped) return;
      try {
        await handleBusinessFrame(frame, accepted);
      } catch (error) {
        const intentId =
          typeof frame.intentId === "string" ? frame.intentId : undefined;
        let operation = intentId ? operationStore?.get(intentId) : null;
        const message =
          error instanceof Error ? error.message : "cursor_request_failed";
        if (isWrite && intentId) {
          const ambiguous =
            operationStore?.isQuarantinedIntent(intentId) ||
            message === "cursor_previous_delivery_unknown" ||
            operation &&
            [
              "creating",
              "dispatching",
              "handedOff",
              "acceptedByACP",
              "unknown",
            ].includes(operation.phase);
          const state = ambiguous ? "unknown" : "failedBeforeHandoff";
          if (operation) {
            operationStore!.transition(intentId, state, message);
            operation = operationStore!.get(intentId);
          }
          // Until preparation succeeds Cloud intentionally has no canonical
          // binding. Failures must address the Desktop receipt it does know.
          const preparing = isRecord(operation?.payload.opened) && operation.payload.opened.prepareOnly === true;
          const target = preparing && operation?.phase !== "completed"
            ? submitted : operation?.canonicalSessionId ?? submitted;
          let retryKeyPublication = false;
          if (localRecovery && policy?.enabled && operation && keyStore.hasCek(target)) {
            try { await synchronizeKeys([target]); }
            catch {
              // Keep the encrypted logical receipt in the local spool, but do
              // not relay a provisional ID before peers can obtain its CEK.
              policyReady = false;
              retryKeyPublication = true;
            }
          }
          if (operation?.canonicalSessionId) publishOperation(operation, true);
          publishCursorEvent(
            target,
            frame.type === "cursor_create_turn"
              ? "create_turn_receipt"
              : "request_error",
            {
              ok: false,
              intentId,
              state: operation?.phase === "completed" ? "completed" : state,
              error: message,
            },
          );
          publishCursorEvent(target, "delivery", {
            intentId,
            state: operation?.phase === "completed" ? "completed" : state,
            code: message,
          });
          if (retryKeyPublication) socket?.close(1013, "cursor_selfhost_receipt_key_pending");
        } else if (submitted) {
          rejectRequest(submitted, "request_error", message, frame.requestId);
        }
        log(`cursor inbound rejected: ${message}`);
      }
    };
    if (!isWrite) {
      void perform();
      return;
    }
    const next = (writeChains.get(key) ?? Promise.resolve()).then(perform);
    writeChains.set(key, next);
    void next.finally(() => {
      if (writeChains.get(key) === next) writeChains.delete(key);
    });
  }

  function replayOutbox(): void {
    if (!operationStore) return;
    if (localRecovery) { drainSelfHostedSpool(); return; }
    for (const record of operationStore.pendingReplayRecords()) {
      let encoded = record.frame;
      if (
        record.original &&
        (encoded.e2ePending === true ||
          encoded.e2ePeerRevision !== peerRevision ||
          (encoded.e2eAadVersion === 2) !== (policy?.enabled === true))
      ) {
        try {
          const original = {
            ...record.original,
            e2ePeerRevision: peerRevision,
          };
          encoded = codec.encryptOutbound(original) as Record<string, unknown>;
          operationStore.replaceEncodedEvent(encoded, original);
        } catch {
          log("cursor journal replay waiting for current session keys");
          continue;
        }
      }
      rawSend(encoded);
    }
  }

  function drainSelfHostedSpool(): void {
    try { drainSelfHostedSpoolUnsafe(); }
    catch { policyReady = false; socket?.close(1013, "cursor_selfhost_spool_unavailable"); }
  }

  function drainSelfHostedSpoolUnsafe(): void {
    if (!localRecovery || !recoveryNegotiated || !policyReady || stopped || !operationStore || socket?.readyState !== WebSocket.OPEN || fillingRecovery) return;
    if (performance.now() < nextSpoolDrainAt) {
      if (!spoolTimer) { spoolTimer = setTimeout(() => { spoolTimer = undefined; drainSelfHostedSpool(); }, nextSpoolDrainAt - performance.now()); spoolTimer.unref?.(); }
      return;
    }
    // Start the next interval after the batch's synchronous encryption/SQLite
    // work, not before it. A slow batch must never borrow the next interval.
    nextSpoolDrainAt = Number.POSITIVE_INFINITY;
    try {
      // Receipt history can be much larger than the transport spool. Rebuild it
      // in bounded pages only as ACKs free capacity, never in one reconnect burst.
      if (operationStore.pendingOutboxCount() < 16) {
        fillingRecovery = true;
        try {
          for (const pending of recoveryControls.splice(0, 8)) {
            if (adapters.get(pending.sessionId) !== pending.adapter) continue;
            const current = pending.adapter.pendingControls().find(event => "requestId" in event && event.requestId === pending.requestId);
            if (current) publishCursorEvent(pending.sessionId, current.kind, current);
          }
          if (!recoveryControls.length && !recoveryOperationsDone) {
            const batch = operationStore.recoveryOperations(recoveryCursor);
            recoveryCursor = batch.cursor;
            recoveryOperationsDone = batch.operations.length < 4;
            for (const operation of batch.operations) publishOperation(operation, true);
          }
        } finally { fillingRecovery = false; }
      }
      let sent = 0;
      const records = operationStore.pendingReplayRecords();
      for (const record of records) {
        if (sent >= 8 || spoolInFlight.size >= 32) break;
        const eventId = String(record.frame.eventId);
        if (spoolInFlight.has(eventId)) continue;
        try {
          if (!record.original) throw new Error("cursor_selfhost_spool_original_missing");
          let encoded = record.frame;
          if (!spoolEncoded.has(eventId)) {
            const original = { ...record.original, e2ePeerRevision: peerRevision };
            encoded = codec.encryptOutbound(original) as Record<string, unknown>;
            operationStore.replaceEncodedEvent(encoded, original);
            spoolEncoded.add(eventId);
          }
          if (!rawSend(encoded)) break;
          spoolInFlight.add(eventId); sent++;
        } catch { log("cursor selfhost spool waiting for current keys or storage"); break; }
      }
      if ((records.some(record => !spoolInFlight.has(String(record.frame.eventId))) || recoveryControls.length || !recoveryOperationsDone) && spoolInFlight.size < 32) {
        if (!spoolTimer) { spoolTimer = setTimeout(() => { spoolTimer = undefined; drainSelfHostedSpool(); }, 200); spoolTimer.unref?.(); }
      }
    } finally { nextSpoolDrainAt = performance.now() + 200; }
  }

  function recoverSelfHostedTransport(): void {
    if (!localRecovery || !operationStore) return;
    spoolInFlight.clear(); spoolEncoded.clear();
    if (spoolTimer) clearTimeout(spoolTimer); spoolTimer = undefined;
    recoveryCursor = 0;
    recoveryOperationsDone = false;
    recoveryControls = [];
    // Old read replies have obsolete request IDs. Controls are recovered only
    // from the actual live adapter, never from a previous process's spool.
    const transient = new Set(["permission", "question", "plan", "history_reset", "history_reconcile", "history_page", "history_refresh_result", "control_receipt", "control_resolved", "cancel_result", "request_error"]);
    for (const record of operationStore.pendingReplayRecords()) if (transient.has(String(record.original?.kind ?? record.frame.kind))) {
      operationStore.acknowledge(String(record.frame.eventId), String(record.frame.sessionId));
    }
    const current = socket;
    queueMicrotask(() => {
      if (stopped || socket !== current || !policyReady || !recoveryNegotiated) return;
      for (const [sessionId, adapter] of adapters) for (const event of adapter.pendingControls()) {
        if ("requestId" in event) recoveryControls.push({ sessionId, adapter, requestId: event.requestId });
      }
      drainSelfHostedSpool();
    });
  }

  function unlockBusinessFrames(): void {
    const wasReady = policyReady;
    policyReady = true;
    observation.set("authentication", "ready", "POLICY_READY");
    observation.set("service", "ready", "SERVICE_READY");
    if (localRecovery) recoverSelfHostedTransport(); else replayOutbox();
    if (!wasReady && operationStore) {
      for (const operation of operationStore.operations()) {
        if (operation.phase === "unknown" && !localRecovery) publishOperation(operation, true);
        if (
          operation.phase === "prepared" &&
          isRecord(operation.payload.request)
        ) {
          dispatchBusinessFrame(operation.payload.request);
        }
        if (
          operation.phase === "queued" &&
          operation.canonicalSessionId &&
          !adapters.has(operation.canonicalSessionId)
        ) {
          const key = operationStore.writeQueueKey(
            operation.canonicalSessionId,
          );
          const recovery = (writeChains.get(key) ?? Promise.resolve()).then(
            async () => {
              if (
                stopped ||
                operationStore?.get(operation.intentId)?.phase !== "queued"
              )
                return;
              try {
                await queueOperation(operation);
              } catch {
                log(
                  "cursor queued operation recovery waiting for execution session",
                );
              }
            },
          );
          writeChains.set(key, recovery);
          void recovery.finally(() => {
            if (writeChains.get(key) === recovery) writeChains.delete(key);
          });
        }
      }
    }
    const pending = pendingBusinessFrames;
    pendingBusinessFrames = [];
    observation.queues(0, null);
    for (const frame of pending) dispatchBusinessFrame(frame);
  }

  function connect(): void {
    if (stopped || revoked || options.identityRefused) return;
    observation.dial();
    dialStarted = true;
    policy = null;
    policyReady = false;
    reportTransport({ state: "connecting" });
    let candidate: WebSocket;
    const targets = dialTargets();
    if (targets.length === 0) {
      log("cursor dial blocked: proxy-only mode has no configured proxy");
      reportTransport({ state: "disconnected" });
      scheduleReconnect();
      return;
    }
    const target = targets[dialAttempt % targets.length]!;
    try {
      const observed = connectionEvidence.options(target.url, {
        handshakeTimeout: NETWORK_TIMEOUT_MS,
        maxPayload: 8 * 1024 * 1024,
        ...target.options,
      });
      candidate = new WebSocket(target.url, observed.config);
      observed.attach(candidate);
    } catch (error) {
      log(
        `cursor dial failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      scheduleReconnect();
      return;
    }
    socket = candidate;
    if (localRecovery) recoveryNegotiated = false;
    let opened = false;
    let dialCause: CloudDialCause | undefined;
    candidate.once("open", () => { opened = true; });
    cancelDialDeadline?.();
    cancelDialDeadline = boundBridgeDial(candidate, () => !stopped && !revoked && socket === candidate);
    const liveness = createBridgeReceiveLiveness();
    const sendHeartbeat = (): void => {
      if (stopped || revoked || candidate !== socket || candidate.readyState !== WebSocket.OPEN) return;
      try {
        candidate.send(JSON.stringify({ type: "heartbeat", engine: "cursor", accountDeviceId, sessionCount: sessions.size }));
      } catch { /* close handler owns transport recovery */ }
    };
    probeAfterNetworkChange = () => {
      if (stopped || revoked || candidate !== socket || candidate.readyState !== WebSocket.OPEN) return;
      liveness.networkChanged();
      sendHeartbeat();
    };
    const reportConnected = (): void => {
      const peerIp = (
        (candidate as unknown as { _socket?: { remoteAddress?: string } })
          ._socket?.remoteAddress ?? ""
      ).replace(/^::ffff:/, "");
      identityHold = false;
      reportTransport({ state: "connected", ...(peerIp ? { peerIp } : {}) });
    };
    const startHeartbeat = (): void => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (stopped || candidate !== socket || candidate.readyState !== WebSocket.OPEN) return;
        if (liveness.shouldReconnect()) {
          log("cursor initial acknowledgement timeout — reconnecting transport; keeping runtime and tasks");
          candidate.terminate();
          return;
        }
        sendHeartbeat();
        // The CLI can die after the hello (crash, request timeout). Start
        // recovery and re-announce instead of forwarding sends to a dead CLI.
        if (advertisedAcpReady === true && !acpReady() && !acpReadinessCheck && !acpReadinessTimer)
          void refreshAcpReadiness("drift");
      }, 5_000);
    };
    let deferredPolicyFrame: Record<string, unknown> | null = null;
    const keySyncIsObsolete = (generation: number): boolean =>
      selfHostedProfileEnabled() && (stopped || candidate !== socket ||
        candidate.readyState !== WebSocket.OPEN || generation !== readinessGeneration);
    const processPolicyFrame = (frame: Record<string, unknown>): void => {
      const readinessPhase = observation.phase("readiness", "policy");
      observation.set("service", "blocked", "POLICY_PENDING");
      policyReady = false;
      const generation = ++readinessGeneration;
      reportTransport({ state: "connecting" });
      void (async () => {
        if (
          !policy ||
          frame.enabled !== policy.enabled ||
          frame.revision !== policy.revision ||
          (frame.accountScope !== undefined &&
            frame.accountScope !== policy.accountScope)
        ) {
          throw new Error("cursor_policy_socket_mismatch");
        }
        if (localRecovery && frame.selfhostRecovery !== recoveryProtocol) throw new Error("cursor_selfhost_recovery_not_supported");
        if (localRecovery) recoveryNegotiated = true;
        await synchronizeKeys(Array.from(sessions.keys()));
        if (
          generation !== readinessGeneration ||
          candidate !== socket ||
          candidate.readyState !== WebSocket.OPEN
        ) {
          return;
        }
        candidate.send(
          JSON.stringify({ type: "e2e_policy_ack", revision: policy.revision }),
        );
        clearConnectionTimers();
        unlockBusinessFrames();
        // Cloud gates sends on the first snapshot of THIS socket: force the
        // publish even when the catalog fingerprint is unchanged from the
        // previous generation (same idiom as the CC bridge's pushSnapshot(true)).
        publishSnapshot(undefined, true);
        readinessPhase.finish();
        reportConnected();
        if (cursorDesktopShouldPollCatalog(runtimeKind)) {
          snapshotTimer = setInterval(
            () => {
              void refreshCatalog().finally(() => publishSnapshot());
            },
            Math.max(5_000, options.snapshotIntervalMs ?? 15_000),
          );
        }
        if (runtimeKind === "desktop" && !stopSidebarWatch) {
          stopSidebarWatch = watchCursorDesktopSidebarState(() => {
            if (stopped) return;
            void refreshCatalogIfSidebarChanged().then((changed) => {
              if (
                changed &&
                socket?.readyState === WebSocket.OPEN &&
                policyReady
              ) {
                publishSnapshot();
              }
            });
          });
        }
        startHeartbeat();
      })().catch((error) => {
        // A later policy/peer generation owns this socket. Retiring the old
        // sync must not report failure or close its successor's connection.
        if (keySyncIsObsolete(generation)) return;
        readinessPhase.fail(error instanceof E2EStorageError ? "STORAGE_FAILED" : "E2E_FAILED");
        // E2EStorageError was already logged once by the key store.
        if (!(error instanceof E2EStorageError)) {
          log(
            `cursor E2E readiness failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        candidate.close(1013, "cursor_e2e_readiness_failed");
      });
    };
    candidate.once("open", () => {
      if (stopped || candidate !== socket) return;
      observation.connected();
      liveness.received();
      reconnectBackoff.opened();
      startHeartbeat();
      void (async () => {
        await probePromise;
        if (runtimeKind === "legacy_acp" && !capabilities) {
          throw new Error("cursor_acp_not_ready");
        }
        const desktopHealth = desktopRuntime?.capabilitySnapshot();
        const capabilityRevision =
          runtimeKind === "desktop"
            ? desktopCapabilityRevision()
            : capabilities!.revision;
        const advertisedCapabilities =
          runtimeKind === "desktop"
            ? {
                desktop: {
                  protocolVersion: 1,
                  supported: desktopHealth?.supported === true,
                  configured: desktopHealth?.configured === true,
                  connected: desktopHealth?.connected === true,
                  canList: desktopHealth?.canList === true,
                  canSend: acpReady(),
                  canCreate: acpReady(),
                  canCancel: acpReady(),
                  canRespondToPermission: false,
                  canRespondToQuestion: false,
                  canRespondToPlan: false,
                  ...(desktopHealth?.desktopVersion
                    ? { version: desktopHealth.desktopVersion }
                    : {}),
                  revision: capabilityRevision,
                },
                protectedFrames: protectedFrameNames().filter((name) =>
                  name.startsWith("cursor_"),
                ),
                sourceDeviceBinding: true,
                codexQueue: false,
                codexDesktop: false,
                legacyAcp: false,
                acpExecution: acpReady(),
                reliableFlowVersion: 2,
                ...(acpCapabilities ? { acp: acpCapabilities } : {}),
              }
            : {
                acp: capabilities!,
                protectedFrames: protectedFrameNames().filter((name) =>
                  name.startsWith("cursor_"),
                ),
                sourceDeviceBinding: true,
                codexQueue: false,
                codexDesktop: false,
                legacyAcp: true,
                reliableFlowVersion: 2,
              };
        // The operation journal key derives from the device identity. Read it
        // before the hello: an unreadable sealed identity (E2EStorageError)
        // then fails this handshake without announcing the bridge, so Cursor
        // stays offline instead of flapping online/offline on every attempt.
        keyStore.deviceIdentity();
        advertisedAcpReady = acpReady();
        candidate.send(
          JSON.stringify({
            type: cursorBridgeContract.helloType,
            engine: cursorBridgeContract.engine,
            host: os.hostname(),
          ...(selfHostedProfileEnabled() ? { computerName: selfHostedComputerName() } : {}),
            version: options.version ?? "0.0.0",
            bridgeId,
            accountDeviceId,
            ...(options.machineFingerprint ? { machineFingerprint: options.machineFingerprint } : {}),
            agentName:
              runtimeKind === "desktop"
                ? "Cursor Desktop"
                : capabilities!.agentName,
            agentVersion:
              runtimeKind === "desktop"
                ? desktopHealth?.desktopVersion
                : capabilities!.agentVersion,
            authState: acpAuthState,
            capabilityRevision,
            e2eBridgeEpoch: codec.bridgeEpoch(),
            ...(selfHostedProfileEnabled() ? { sequenceRecovery: SEQUENCE_RECOVERY, pushRegistration: PUSH_REGISTRATION } : {}),
            ...(localRecovery ? { selfhostRecovery: recoveryProtocol } : {}),
            capabilities: advertisedCapabilities,
          }),
        );
        const fetchedPolicy = await fetchPolicy();
        if (
          stopped ||
          candidate !== socket ||
          candidate.readyState !== WebSocket.OPEN
        ) {
          return;
        }
        policy = fetchedPolicy;
        keyStore.setContext(fetchedPolicy.accountScope, "cursor");
        initializeOperationStore(fetchedPolicy.accountScope);
        if (reconnectBackoff.stable()) dialAttempt = 0;
        const peerIp = (
          (candidate as unknown as { _socket?: { remoteAddress?: string } })
            ._socket?.remoteAddress ?? ""
        ).replace(/^::ffff:/, "");
        if (peerIp) {
          try {
            options.onConnectedIp?.(peerIp);
          } catch {
            /* local persistence observation is best-effort */
          }
        }
        if (deferredPolicyFrame) {
          const frame = deferredPolicyFrame;
          deferredPolicyFrame = null;
          processPolicyFrame(frame);
        }
      })().catch((error) => {
        // E2EStorageError is logged once (by code) by the key store.
        if (!(error instanceof E2EStorageError)) {
          log(
            `cursor handshake failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (stopped || candidate !== socket || candidate.readyState !== WebSocket.OPEN) return;
        candidate.close(1013, "cursor_handshake_failed");
      });
    });
    candidate.on("message", (data) => {
      if (stopped || candidate !== socket) return;
      let frame: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(data.toString());
        if (!isRecord(parsed)) return;
        frame = parsed;
      } catch {
        return;
      }
      if (isDeviceInUseRejectionFrame(frame)) {
        identityRejectedSocket = candidate;
        return;
      }
      if (selfHostedProfileEnabled() && isSequenceType(frame.type)) {
        try { candidate.send(JSON.stringify(sequenceRecovery.handle(frame))); }
        catch { log("selfhost sequence recovery rejected"); }
        return;
      }
      if (selfHostedPush && isPushType(frame.type)) {
        selfHostedPush.respond(frame, reply => { if (candidate.readyState === WebSocket.OPEN) candidate.send(JSON.stringify(reply)); }, log);
        return;
      }
      if (frame.type === "e2e_policy") {
        liveness.received();
        if (!policy) {
          deferredPolicyFrame = frame;
          return;
        }
        processPolicyFrame(frame);
        return;
      }
      if (frame.type === "heartbeat_ack") {
        liveness.received(true);
        reconnectBackoff.acked();
        return;
      }
      if (frame.type === "e2e_frame_rejected") {
        log(
          `cursor cloud rejected protected frame: ${String(frame.error ?? "unknown")}`,
        );
        candidate.close(1013, "cursor_e2e_frame_rejected");
        return;
      }
      if (frame.type === "e2e_peer_keys_changed") {
        selfHostedPush?.observeControl(frame);
        if (!policy?.enabled) return;
        if (
          typeof frame.revision === "number" &&
          Number.isSafeInteger(frame.revision) &&
          frame.revision >= 0
        ) {
          minimumPeerRevision = Math.max(minimumPeerRevision, frame.revision);
        }
        if (
          frame.reason === "device_revoked" &&
          typeof frame.deviceId === "string" &&
          frame.deviceId
        ) {
          pendingRevokedDeviceIds.add(frame.deviceId);
        }
        policyReady = false;
        reportTransport({ state: "connecting" });
        const generation = ++readinessGeneration;
        void synchronizeKeys(Array.from(sessions.keys()))
          .then(() => {
            if (
              generation !== readinessGeneration ||
              candidate !== socket ||
              candidate.readyState !== WebSocket.OPEN
            ) {
              return;
            }
            unlockBusinessFrames();
            // Self-hosted admission closes on every peer generation. Even an
            // unchanged/empty catalog must prove its newly wrapped snapshot.
            publishSnapshot(undefined, localRecovery);
            reportConnected();
          })
          .catch((error) => {
            if (keySyncIsObsolete(generation)) return;
            if (!(error instanceof E2EStorageError)) {
              log(
                `cursor peer-key refresh failed: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
            candidate.close(1013, "cursor_peer_key_refresh_failed");
          });
        return;
      }
      if (frame.type === "cursor_event_ack") {
        liveness.received();
        if (localRecovery && (!recoveryNegotiated || frame.selfhostRecovery !== recoveryProtocol || frame.e2eBridgeEpoch !== codec.bridgeEpoch() ||
          typeof frame.eventId !== "string" || !spoolInFlight.has(frame.eventId))) return;
        if (
          frame.sourceDeviceId === accountDeviceId &&
          typeof frame.eventId === "string" &&
          typeof frame.sessionId === "string"
        )
        {
          const removed = operationStore?.acknowledge(frame.eventId, frame.sessionId);
          if (localRecovery && removed) { spoolInFlight.delete(frame.eventId); spoolEncoded.delete(frame.eventId); drainSelfHostedSpool(); }
        }
        return;
      }
      if (frame.type === cursorBridgeContract.revokedType) {
        handleTerminalRevoke(parseCloudRejection(frame.reason, "binding_revoked"));
        return;
      }
      if (frame.type === cursorBridgeContract.updateType) {
        if (!updateHandled) {
          updateHandled = true;
          options.onUpdateSignal?.();
        }
        return;
      }
      if (frame.type === "readiness_check") {
        onCloudReadinessCheck();
        return;
      }
      if (!String(frame.type ?? "").startsWith("cursor_")) return;
      if (!policyReady) {
        if (pendingBusinessFrames.length >= 256) {
          observation.set("service", "blocked", "QUEUE_LIMIT");
          candidate.close(1013, "cursor_policy_queue_overflow");
          return;
        }
        pendingBusinessFrames.push(frame);
        observation.queues(pendingBusinessFrames.length, null);
        return;
      }
      dispatchBusinessFrame(frame, () => {
        if (candidate === socket && !stopped) liveness.received();
      });
    });
    candidate.once("close", (code, reason) => {
      if (candidate !== socket) return;
      closeReason = { reason, rejectedFrameSeen: identityRejectedSocket === candidate };
      const cloudClose = classifyCloudClose("cursor", code, reason);
      readinessGeneration += 1;
      advertisedAcpReady = null;
      const readvertising = readvertiseRequested;
      readvertiseRequested = false;
      if (socket === candidate) socket = null;
      policyReady = false;
      clearConnectionTimers();
      for (const controller of streamControllers.values()) controller.abort();
      streamControllers.clear();
      for (const pending of streamAcks.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("cursor_file_stream_disconnected"));
      }
      streamAcks.clear();
      pendingBusinessFrames = [];
      if (cloudClose.kind === "credential_rejected" && cloudClose.terminal && !stopped) {
        handleTerminalRevoke(cloudClose.rejection);
      } else if (readvertising && !stopped && !revoked) {
        // Self-initiated to carry new readiness: redial now, not on backoff.
        reportTransport({ state: "connecting" });
        connect();
      } else if (!stopped && !revoked) {
        dialAttempt += 1;
        if (cloudClose.kind === "credential_rejected")
          reportTransport({ state: "credential_rejected", rejection: cloudClose.rejection, code });
        else if (cloudClose.kind === "upgrade_required") reportTransport({ state: "upgrade_required" });
        else {
          const cause = closeCause(code, reason) ?? dialCause;
          reportTransport({ state: "disconnected", code, ...(cause ? { cause } : {}) });
        }
        scheduleReconnect(reconnectCloseCode(code, reason));
      }
    });
    candidate.once("error", (error) => {
      // Before the socket opened this is a dial failure: name interception
      // apart from an unreachable network for the local supervisor.
      if (!opened) dialCause = classifyCloudDialError(error);
      log(`cursor socket error: ${error.message}`);
    });
  }

  if (options.identityRefused) {
    // Startup self-check: the stored identity names another physical computer
    // (copied config). Never dial with it; re-enrollment mints this one's own.
    log("reenrollment_required — stored identity belongs to another computer; not connecting");
    reportTransport({ state: "reenrollment_required" });
  }
  void probePromise.then(() => {
    if (stopped) return;
    // Desktop relays its sidebar without the CLI; legacy needs a usable CLI.
    // Either way an unready CLI keeps being re-checked from here on.
    if (runtimeKind === "desktop") connect();
    settleAcpReadiness();
  });

  return {
    observation: observation.snapshot,
    async stop() {
      if (socket) connectionEvidence.cancel(socket);
      connectionEvidence.stop();
      observation.stop();
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        if (stopped) return;
        stopped = true;
        if (spoolTimer) clearTimeout(spoolTimer); spoolTimer = undefined;
        void busRelay?.close();
        stopNetworkRecoveryWatch();
        cancelDialDeadline?.();
        policyReady = false;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        if (acpReadinessTimer) clearTimeout(acpReadinessTimer);
        acpReadinessTimer = null;
        clearConnectionTimers();
        stopSidebarWatch?.();
        stopSidebarWatch = null;
        for (const controller of historyMediaControllers.values()) controller.abort();
        historyMediaControllers.clear();
        for (const cache of historyMediaCaches.values()) cache.stop();
        historyMediaCaches.clear();
        historyMediaWork.clear();
        desktopRuntime?.stopAllFollows?.();
        for (const controller of streamControllers.values()) controller.abort();
        streamControllers.clear();
        for (const pending of streamAcks.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error("cancelled"));
        }
        streamAcks.clear();
        safeClose(socket);
        socket = null;
        const adapterStops = Array.from(adapters.values(), (adapter) =>
          adapter.stop("Cursor bridge stopped"),
        );
        adapters.clear();
        await Promise.allSettled(adapterStops);
        await client.stop("Cursor bridge stopped").catch(() => undefined);
        await Promise.allSettled(Array.from(writeChains.values()));
        operationStore?.close();
        operationStore = null;
        if (activeCursorRuntime === active) activeCursorRuntime = null;
      })();
      return stopPromise;
    },
    send(frame) {
      sendProtected(frame);
    },
  };
}
