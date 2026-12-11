import type { SelfHostedGrokChannel } from "../../selfhost/grok-channel.js";
import { isSequenceType } from "../../selfhost/sequence-protocol.js";
import { isPushType } from "../../selfhost/push-protocol.js";
import { bridgeStateDir, selfHostedProfileEnabled } from "../../bridge-profile.js";
import { createConnectionEvidence } from "../../connection-evidence.js";
import { createBridgeObserver, type BridgeObserver } from "../../bridge-observation.js";
import type { BridgeObservation } from "../../observation-schema.js";
import { watchNetworkRecovery } from "../../network-recovery-watch.js";
import { boundBridgeDial } from "../../bridge-dial-deadline.js";
import { createBridgeReceiveLiveness } from "../../bridge-receive-liveness.js";
import { createReconnectBackoff } from "../../bridge-lifecycle-guards.js";
import { execFileSync, type ChildProcess } from "node:child_process";
import { spawnEngine } from "../../engine-spawn.js";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import WebSocket, { type ClientOptions } from "ws";
import { createGrokAcpClient } from "./acp-client.js";
import { withoutBridgeTokens } from "../../bridge-secrets.js";
import {
  grokPromptEventAccepts,
  grokPromptLooksUnloaded,
  grokPromptReceipt,
} from "./prompt-receipt.js";
import { createGrokPromptFifo } from "./prompt-fifo.js";
import { createPendingSendQueue } from "./pending-send.js";
import { firstNewGrokSessionId } from "./create-watch.js";
import { applyGrokUseLeaderConfig } from "./leader.js";
import { assertGrokSharedLeaderAllowed, grokAcpArgs, grokSelfhostProfile,
  GROK_SESSION_ACTIVE_ELSEWHERE, GROK_SESSION_ACTIVE_ELSEWHERE_MESSAGE } from "./selfhost-policy.js";
import {
  GROK_PERMISSION_SEED,
  grokSessionMeta,
  isGrokPermissionMode,
  type GrokPermissionMode,
} from "./permission.js";
import {
  grokCloudSnapshot,
  grokSessionAction,
  projectGrokSessions,
  uniqueGrokIds,
  type GrokPendingControl,
  type GrokProjectedSession,
} from "./occupancy.js";
import { resolveGrokBin } from "./resolve-bin.js";
import { scanGrokSummaries } from "./session-scan.js";
import {
  grokUnreadSessionIdsFromDisk,
  grokWorkingSessionIdsFromDisk,
} from "./turn-activity.js";
import { startGrokStdioTransport } from "./stdio-transport.js";
import {
  grokSendAad,
  grokTextAad,
  grokTitleAad,
  openGrokField,
  sealGrokField,
  sealGrokTranscriptPayload,
} from "./e2e.js";
import {
  GB_CONTROL_REQUEST,
  GB_DIR_RESULT,
  GB_EVENT,
  GB_GET_USAGE,
  GB_HISTORY,
  GB_LIST_DIR,
  GB_USAGE_RESULT,
} from "./protocol.js";
import {
  fetchGrokCreditsWindow,
  grokAuthAccessToken,
} from "./usage.js";
import { listGrokDir } from "./listdir.js";
import { createGrokFilePreviewRpc } from "./file-preview-rpc.js";
import {
  grokCloudEndpoints,
  grokCloudSocketOptions,
  GROK_HANDSHAKE_TIMEOUT_MS,
  type GrokCloudSocketOptions,
} from "./dial.js";
import { isDeviceInUseRejectionFrame, planBridgeReconnect } from "../../bridge-reconnect-policy.js";
import {
  classifyCloudClose,
  classifyCloudDialError,
  closeCause,
  reconnectCloseCode,
  type CloudDialCause,
  type CloudRejection,
} from "../../bridge-cloud-rejection.js";
import {
  GROK_HEARTBEAT_MS,
  GROK_SNAPSHOT_ARM_MS,
  GROK_SNAPSHOT_MS,
  grokCloudFrameSchedulesSnapshot,
  grokHeartbeatFrame,
  grokHeartbeatShouldRedial,
  grokPlanOpenSends,
  grokPlanSnapshotArmOnOpen,
  grokPlanStaleRecovery,
} from "./keepalive.js";
import {
  classifyGrokActiveTui,
  grokOccupancyInputs,
  pidIsAlive,
  readPidCommand,
  scanGrokActiveSessionRecords,
  scanGrokLeaderClientPids,
} from "./active-sessions.js";
import {
  decorateEngineTitles,
  rememberManualTitle,
} from "../decorate-session-titles.js";
import {
  applyGhosttyTabPins,
  listGhosttyPinnedTabsAsync,
  persistGhosttyTabPins,
} from "../ghostty-tab-pins.js";
import {
  grokTranscriptIndexPersistDir,
  readGrokHistoryWindow,
  resolveGrokHistoryPath,
} from "./history.js";
import { hydrateGrokHistoryMedia } from "./history-media.js";
import {
  collectPromptImages,
  PromptImageError,
  type PromptImageRenew,
} from "../../image-refs.js";
import { createGrokPromptDedupe } from "./prompt-dedupe.js";
import {
  beginGrokHistoryKey,
  finishGrokHistoryWithKey,
  type GrokE2EKeys,
} from "./e2e-keys.js";
import {
  materializePhoneMediaReferences,
  phoneMediaFailureCode,
} from "../../e2e/phone-media.js";
import {
  ensureSessionMediaDir,
} from "../../session-media-dir.js";

const GROK_ENCRYPTED_MEDIA_UNAVAILABLE = "encrypted_media_unavailable";

/** Stable receipt error for a phone image that could not be prepared. */
export function grokMediaErrorCode(error: unknown): string {
  if (error instanceof PromptImageError) return error.code;
  if (error instanceof Error && error.message === GROK_ENCRYPTED_MEDIA_UNAVAILABLE) {
    return GROK_ENCRYPTED_MEDIA_UNAVAILABLE;
  }
  return "attachment_unavailable";
}

/** Phone attachment links are signed for a short time; a send (or its Retry)
 * can reach this computer later. The bridge credential re-signs only this
 * account's own objects (POST /api/v1/grok/media/sign); a
 * fresh link is accepted only for the SAME object on a Nexting media host. */
export function createGrokPhoneMediaRenew(input: {
  bridgeUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}): PromptImageRenew {
  const client = createMediaResignClient({
    signUrl: mediaSignUrlForBridge(input.bridgeUrl, "grok"),
    token: input.token,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  return async (url) => {
    const fresh = await client.sign(url);
    return fresh && isTrustedMediaUrl(fresh) && canonicalMediaUrl(fresh) === canonicalMediaUrl(url)
      ? fresh : null;
  };
}

/** Phone images → ACP image blocks for one Grok send. Privacy mode: the phone
 * sends `nexting-e2e-media:v1:` references (ciphertext on R2); decrypt them
 * with this session's CEK into its private media dir first, like Cursor. Then
 * image-refs.ts downloads only Nexting media and attaches real local images. */
export async function prepareGrokPrompt(input: {
  sessionId: string;
  content: string;
  cek: Buffer | null;
  download: MediaDownloader;
  /** Fresh signed URL for an expired link of this account's own object
   * (POST /api/v1/grok/media/sign); null = gone. A Retry can reach this
   * computer after the phone's signed link has lapsed. */
  renew?: PromptImageRenew;
  /** Test seams. */
  mediaRoot?: string;
  fetchImpl?: typeof fetch;
}): ReturnType<typeof collectPromptImages> {
  let materialized = input.content;
  if (input.content.includes("nexting-e2e-media:v1:")) {
    if (!input.cek) throw new Error(GROK_ENCRYPTED_MEDIA_UNAVAILABLE);
    try {
      materialized = await materializePhoneMediaReferences(input.content, {
        sessionId: input.sessionId,
        cek: input.cek,
        engine: "grok",
        outputDir: ensureSessionMediaDir("grok", input.sessionId, input.mediaRoot),
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        ...(input.renew ? { refreshUrl: input.renew } : {}),
      });
    } catch (error) {
      // Only a key/decrypt failure is "encrypted media unavailable"; an
      // expired/missing link or a network error is an unavailable attachment.
      throw new PromptImageError(phoneMediaFailureCode(error));
    }
  }
  return collectPromptImages(
    materialized,
    input.download,
    input.renew ? { renew: input.renew } : {},
  );
}
import {
  beginGrokUpdatesFollow,
  handleGrokHistoryRequest,
  notifyGrokFollowAfterHistory,
  requestedHistoryFormatV2,
  shouldNotifyGrokFollowAfterHistory,
  type GrokIdentityFollowReady,
} from "./history-rpc.js";
import {
  GB_HISTORY_MEDIA,
  grokHistoryMediaKeyGeneration,
  handleGrokHistoryMediaRequest,
} from "./history-media-rpc.js";
import {
  buildGrokHistoryResult,
  type GrokHistoryMediaV2,
  type GrokSource,
} from "./history-result.js";
import {
  createBridgeMediaUploader,
  createMediaDownloader,
  mediaSignUrlForBridge,
  type MediaDownloader,
} from "../../media-hydrator.js";
import { isTrustedMediaUrl } from "../../cc-media-localize.js";
import { canonicalMediaUrl, createMediaResignClient } from "../../media-resign-client.js";
import { grokEventActivityFromDisk } from "./event-phase.js";
import {
  createGrokPromptTurns,
  grokWorkingTurnIds,
  type GrokPromptTurns,
} from "./turn-lifecycle.js";
import {
  followGrokJsonl,
  freshGrokDiskFollowState,
  grokAcpTranscriptKindFollowedOnDisk,
  grokDiskFollowFrames,
  grokLiveMediaFrames,
  grokFollowsUpdatesJsonl,
  type GrokWatchCursor,
} from "./disk-follow.js";
import type { GrokHistoryTurn } from "./history-record.js";
import { listGrokSkills } from "../../grok-skills.js";
import {
  buildStdioDeviceMcpServers,
  cloudHttpBaseFromWsUrl,
  scrubLegacyBusTokenConfigsAtStart,
} from "../../mcp-config.js";
import { createLazyBusRelay, createRelayLease } from "../../bus-relay.js";
import { E2EStorageError } from "../../e2e/storage-seal.js";
import {
  applyEngineEgress,
  describeEngineEgress,
  ENGINE_EGRESS_CODE,
  EngineEgressUnknownError,
  probeEngineEgress,
  type EngineEgressResolver,
  type UnknownEngineEgress,
} from "../../engine-egress.js";

const LEADER_SOCK = path.join(os.homedir(), ".grok", "leader.sock");
const AUTH_JSON = path.join(os.homedir(), ".grok", "auth.json");
const SEEN_JSON = path.join(bridgeStateDir(os.homedir()), "grok-seen.json");

function readGrokSeenAt(): Record<string, number> {
  try {
    const parsed = JSON.parse(fs.readFileSync(SEEN_JSON, "utf8")) as Record<
      string,
      unknown
    >;
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeGrokSeenAt(seenAt: Record<string, number>): void {
  try {
    fs.mkdirSync(path.dirname(SEEN_JSON), { recursive: true });
    fs.writeFileSync(SEEN_JSON, `${JSON.stringify(seenAt)}\n`);
  } catch {
    /* keep going with the in-memory map */
  }
}

// E2EStorageError (sealed identity unreadable) is logged once by the key
// store; repeating it on every prompt adds nothing.
function logE2ESessionKeysFailure(error: unknown): void {
  if (error instanceof E2EStorageError) return;
  console.error(
    `[grok-bridge] e2e session keys failed: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
}

export type GrokRuntimeOptions = {
  url: string;
  token: string;
  sourceDeviceId?: string;
  /** Non-secret per-host fingerprint (see machine-fingerprint.ts). */
  machineFingerprint?: string | null;
  e2eEnabled?: boolean;
  cekForSession?: (sessionId: string) => Buffer | null;
  e2eKeys?: GrokE2EKeys;
  selfHostedChannel?: SelfHostedGrokChannel;
  sessionRoot?: string;
  /** Explicit egress config from grok-bridge.json (engine-egress.ts). */
  engineEnv?: Record<string, string>;
  engineEgress?: unknown;
  /** Test seam for leader egress resolution (default: live probe). */
  resolveEngineEgress?: EngineEgressResolver;
  connect?: (url: string, options?: GrokCloudSocketOptions) => WebSocket;
  /** Home holding `.nexting/bus-relay` (default os.homedir()); tests inject. */
  home?: string;
  onTransportState?: (state: GrokTransportState) => void;
  observer?: BridgeObserver;
};

export type GrokRuntime = {
  stop: () => void;
  observation?: () => BridgeObservation;
};

/** Read-only Cloud transport health for a local observer (the CLI writes it
 * to the Grok health file). Never changes the wire protocol. */
export type GrokTransportState =
  | { state: "connecting" }
  | { state: "connected" }
  | { state: "disconnected"; code?: number; cause?: CloudDialCause }
  // 4012: Cloud will not accept this credential again; dialing stopped.
  | { state: "revoked"; rejection: CloudRejection }
  // 4401: token-level rejection; dialing continues on backoff.
  | { state: "credential_rejected"; rejection: CloudRejection; code: number }
  | { state: "upgrade_required" }
  | { state: "device_in_use_elsewhere" }
  // 4014: a newer generation of this bridge took over; not a failure.
  | { state: "stood_down" };

function grokAuthAvailable(): boolean {
  if (process.env.XAI_API_KEY) return true;
  try {
    return fs.existsSync(AUTH_JSON) && fs.statSync(AUTH_JSON).size > 2;
  } catch {
    return false;
  }
}

export function grokChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // Grok runs model commands; it never gets the bridge pairing token.
  const env = withoutBridgeTokens(base);
  delete env.GROK_AGENT;
  return env;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function waitForSocket(sock: string, timeoutMs: number): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const probe = net.connect({ path: sock });
      probe.once("connect", () => {
        probe.end();
        resolve();
      });
      probe.once("error", () => {
        if (Date.now() - start > timeoutMs) {
          reject(new Error("grok leader socket not ready"));
          return;
        }
        setTimeout(tick, 80);
      });
    };
    tick();
  });
}

let startingLeader: ChildProcess | null = null;
/** The leader hosts every Grok session (the user's TUI and Nexting's ACP
 * client attach to it), so it owns model traffic. Reusing a live leader keeps
 * whatever egress its owner gave it; spawning one requires a resolved egress
 * (`leaderEnv` throws EngineEgressUnknownError otherwise). */
export async function ensureGrokLeader(
  bin: string,
  leaderEnv: () => NodeJS.ProcessEnv,
): Promise<ChildProcess | null> {
  assertGrokSharedLeaderAllowed();
  if (fs.existsSync(LEADER_SOCK)) return null;
  // A slow startup is not evidence that a live leader should be replaced.
  // Reuse our still-starting child instead of creating a process every retry.
  if (startingLeader && startingLeader.exitCode === null && startingLeader.signalCode === null) {
    await waitForSocket(LEADER_SOCK, 8000);
    return startingLeader;
  }
  const env = leaderEnv();
  const child = spawnEngine(bin, ["agent", "leader", "--no-exit-on-disconnect"], {
    detached: true,
    stdio: "ignore",
    env,
  });
  startingLeader = child;
  child.once("error", () => { if (startingLeader === child) startingLeader = null; });
  child.once("exit", () => { if (startingLeader === child) startingLeader = null; });
  child.unref();
  await waitForSocket(LEADER_SOCK, 8000);
  return child;
}

/** The ACP client is a Grok process Nexting starts too: it gets the same
 * resolved, marked egress env as a leader (`childEnv` throws
 * EngineEgressUnknownError on an unknown egress, before any spawn). */
async function connectGrokAcp(
  bin: string,
  shouldStop: () => boolean,
  childEnv: () => NodeJS.ProcessEnv,
) {
  let last = new Error("acp initialize failed");
  for (let attempt = 0; attempt < 3; attempt++) {
    if (shouldStop()) throw new Error("grok bridge stopped");
    const transport = startGrokStdioTransport({
      bin,
      args: grokAcpArgs(),
      env: childEnv(),
    });
    const client = createGrokAcpClient(transport, { delegateFileSystem: !grokSelfhostProfile() });
    try {
      await withTimeout(client.initialize(), 8000, "acp initialize timeout");
      return { transport, client };
    } catch (error) {
      last = error instanceof Error ? error : new Error(String(error));
      transport.stop();
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  throw last;
}

const GROK_TAB_PIN_MS = 10_000;

const ACTIVE_SESSIONS_JSON = path.join(os.homedir(), ".grok", "active_sessions.json");

function readLeaderClientPids(
  sockPath = LEADER_SOCK,
): number[] {
  try {
    const out = execFileSync("/usr/sbin/lsof", ["-nP", sockPath], {
      encoding: "utf8",
      timeout: 500,
    });
    return scanGrokLeaderClientPids(out);
  } catch {
    return [];
  }
}

function readActiveTuiOccupancy(
  filePath = ACTIVE_SESSIONS_JSON,
  isAlive: (pid: number) => boolean = pidIsAlive,
  commandForPid: (pid: number) => string | null = readPidCommand,
): { leaderAttachedIds: string[]; exclusiveIds: string[] } {
  try {
    return classifyGrokActiveTui(
      scanGrokActiveSessionRecords(fs.readFileSync(filePath, "utf8"), isAlive),
      commandForPid,
      grokSelfhostProfile() ? [] : readLeaderClientPids(),
    );
  } catch {
    return { leaderAttachedIds: [], exclusiveIds: [] };
  }
}

function projectRows(
  sessionRoot: string,
  leaderSessionIds: Iterable<string>,
  promptTurns: GrokPromptTurns,
  pendingControls: Record<string, GrokPendingControl> = {},
  unreadSessionIds: Iterable<string> = [],
  seenAt: Record<string, number> = {},
): GrokProjectedSession[] {
  const tui = readActiveTuiOccupancy();
  const occupancy = grokOccupancyInputs(
    leaderSessionIds,
    tui.leaderAttachedIds,
    tui.exclusiveIds,
  );
  const disk = scanGrokSummaries(sessionRoot);
  const titled = decorateEngineTitles("grok", disk);
  const diskWorkingIds = grokWorkingSessionIdsFromDisk({
    disk,
    sessionRoot,
    onlySessionIds: occupancy.leaderSessionIds,
  });
  const eventState = grokEventActivityFromDisk({
    disk,
    sessionRoot,
    onlySessionIds: occupancy.leaderSessionIds,
  });
  const eventPhases = Object.fromEntries(
    Object.entries(eventState)
      .filter(([, state]) => state.workPhase)
      .map(([id, state]) => [id, state.workPhase!]),
  );
  const eventStarted = Object.fromEntries(
    Object.entries(eventState)
      .filter(([, state]) => state.phaseStartedAt)
      .map(([id, state]) => [id, state.phaseStartedAt!]),
  );
  const eventTuiPhases = Object.fromEntries(
    Object.entries(eventState)
      .filter(([, state]) => state.tuiPhase)
      .map(([id, state]) => [id, state.tuiPhase!]),
  );
  const eventTuiLabels = Object.fromEntries(
    Object.entries(eventState)
      .filter(([, state]) => state.tuiLabel)
      .map(([id, state]) => [id, state.tuiLabel!]),
  );
  const diskUnreadIds = grokUnreadSessionIdsFromDisk({
    disk,
    sessionRoot,
    onlySessionIds: occupancy.leaderSessionIds,
    seenAt,
  });
  return projectGrokSessions({
    disk: titled.sessions,
    leaderSessionIds: occupancy.leaderSessionIds,
    tuiLiveSessionIds: occupancy.tuiLiveSessionIds,
    acpLoadedSessionIds: occupancy.acpLoadedSessionIds,
    foreignPagerSessionIds: occupancy.foreignPagerSessionIds,
    workingSessionIds: grokWorkingTurnIds({
      promptSessionIds: promptTurns.sessionIds(),
      updateSessionIds: diskWorkingIds,
      eventStates: eventState,
    }),
    workPhases: { ...titled.working, ...eventPhases },
    tuiPhases: eventTuiPhases,
    tuiLabels: eventTuiLabels,
    phaseStartedAt: eventStarted,
    pendingControls,
    unreadSessionIds: uniqueGrokIds(unreadSessionIds, diskUnreadIds),
  });
}

function grokControlTitle(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const rec = payload as Record<string, unknown>;
  const tool = rec.toolCall as { title?: unknown } | undefined;
  const title =
    (typeof rec.title === "string" && rec.title) ||
    (typeof tool?.title === "string" && tool.title) ||
    (typeof rec.question === "string" && rec.question) ||
    "";
  const trimmed = title.trim();
  return trimmed || undefined;
}

export async function startGrokRuntime(
  opts: GrokRuntimeOptions,
): Promise<GrokRuntime> {
  if (selfHostedProfileEnabled() && !opts.selfHostedChannel) throw new Error("selfhost_grok_channel_required");
  // Self-hosted: private no-leader agent, no shared config/leader writes.
  const selfhost = grokSelfhostProfile();
  const observation = opts.observer ?? createBridgeObserver({ engine: "grok" });
  observation.resources();
  observation.set("local", "starting", "STARTING");
  // Grok protects individual sessions; it has no global readiness barrier.
  observation.set("service", "not_supported");
  opts.e2eKeys?.observe?.(observation);
  let stopped = false;
  const e2eOn = () => opts.e2eKeys?.enabled() ?? opts.e2eEnabled === true;
  // Self-hosted business content uses one authenticated v2 outer frame. Its
  // session media still uses the existing encrypted-byte pipeline below.
  const fieldE2eOn = () => !opts.selfHostedChannel && e2eOn();
  const cek = (sessionId: string) =>
    opts.e2eKeys?.cekForSession(sessionId) ??
    opts.cekForSession?.(sessionId) ??
    null;
  const nextBinary = () => {
    const bin = resolveGrokBin();
    if (!bin) throw new Error("grok binary not found");
    return bin;
  };
  if (!selfhost) applyGrokUseLeaderConfig();
  // A leader or ACP client Nexting starts must exit through the user's own
  // Grok egress.
  let egressBlock: UnknownEngineEgress | null = null;
  const leaderEnv = (): NodeJS.ProcessEnv => {
    const egress = (opts.resolveEngineEgress ?? probeEngineEgress)("grok", {
      engineEnv: opts.engineEnv,
      engineEgress: opts.engineEgress,
    });
    console.log(`[grok-bridge] ${describeEngineEgress(egress)}`);
    if (!egress.ok) {
      egressBlock = egress;
      throw new EngineEgressUnknownError(egress);
    }
    egressBlock = null;
    return applyEngineEgress(
      grokChildEnv() as Record<string, string | undefined>,
      egress,
    );
  };
  // One resolution per connect attempt, shared by the leader and ACP client.
  const connectEnv = (): (() => NodeJS.ProcessEnv) => {
    let env: NodeJS.ProcessEnv | undefined;
    return () => (env ??= leaderEnv());
  };
  let client: ReturnType<typeof createGrokAcpClient>;
  let transport: { stop: () => void; onClose?: (handler: (error: Error) => void) => void } | null = null;
  // Self-hosted: the private no-leader agent this bridge spawned. Its own
  // active_sessions rows are ours; every other live holder is "elsewhere".
  let ownAgentPid: number | undefined;
  const activeElsewhereIds = (): Set<string> => {
    if (!selfhost) return new Set();
    try {
      // Exclude our own rows before the scan's per-session dedupe, so our row
      // can never hide another holder of the same session.
      return new Set(scanGrokActiveSessionRecords(fs.readFileSync(ACTIVE_SESSIONS_JSON, "utf8"),
        (pid) => pid !== ownAgentPid && pidIsAlive(pid)).map((row) => row.sessionId));
    } catch {
      return new Set();
    }
  };
  try {
    const env = connectEnv();
    const bin = nextBinary();
    if (!selfhost) await ensureGrokLeader(bin, env);
    const connected = await connectGrokAcp(bin, () => stopped, env);
    client = connected.client;
    transport = connected.transport;
    ownAgentPid = connected.transport.child?.pid;
    observation.set("local", "ready", "LOCAL_READY");
  } catch (error) {
    observation.set("local", "failed", error instanceof Error && error.message === "grok binary not found" ? "CLI_MISSING" : "LOCAL_UNAVAILABLE");
    console.error(
      "[grok-bridge] acp unavailable — disk follow continues",
      error instanceof Error ? error.message : error,
    );
    client = createGrokAcpClient({
      send() {},
      onMessage() {},
    });
  }
  const sessionRoot =
    opts.sessionRoot ?? path.join(os.homedir(), ".grok", "sessions");
  const mediaDownloader = createMediaDownloader({});
  // Phone images → ACP image blocks. Privacy mode: the phone sends
  // `nexting-e2e-media:v1:` references (ciphertext on R2); decrypt them with
  // this session's CEK into its private media dir first, like Cursor. Then
  // image-refs.ts downloads only Nexting media and attaches real local images.
  const renewPhoneMedia = createGrokPhoneMediaRenew({ bridgeUrl: opts.url, token: opts.token });
  const prepareGrokPromptImages = (sessionId: string, content: string) =>
    prepareGrokPrompt({
      sessionId,
      content,
      cek: cek(sessionId),
      download: mediaDownloader,
      renew: renewPhoneMedia,
    });
  const loaded = new Set<string>();
  const enqueuePrompt = createGrokPromptFifo();
  const promptDedupe = createGrokPromptDedupe();
  let acpRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let acpRecovery: Promise<{ ok: true } | { ok: false }> | null = null;
  function reconnectAcp(): Promise<{ ok: true } | { ok: false }> {
    if (acpRecovery) return acpRecovery;
    acpRecovery = connectLocalClient().finally(() => { acpRecovery = null; });
    return acpRecovery;
  }
  async function connectLocalClient(): Promise<{ ok: true } | { ok: false }> {
    try {
      transport?.stop();
    } catch {
      /* previous stdio already gone */
    }
    transport = null;
    try {
      const env = connectEnv();
      const bin = nextBinary();
      if (!selfhost) await ensureGrokLeader(bin, env);
      if (stopped) return { ok: false };
      const connected = await connectGrokAcp(bin, () => stopped, env);
      if (stopped) { connected.transport.stop(); return { ok: false }; }
      client = connected.client;
      transport = connected.transport;
      ownAgentPid = connected.transport.child?.pid;
      observation.set("local", "ready", "LOCAL_READY");
      loaded.clear();
      // Permission requests belonged to the previous Grok connection.
      for (const [sessionId, pending] of Object.entries(pendingControls)) {
        delete pendingControls[sessionId];
        if (ws?.readyState === WebSocket.OPEN) {
          sendJson({ type: GB_EVENT, sessionId, kind: "control_resolved",
            payload: { promptId: pending.promptId, ok: true, reason: "expired" } });
        }
      }
      attachAcpFrames();
      if (ws?.readyState === WebSocket.OPEN) pushHello();
      return { ok: true };
    } catch {
      observation.set("local", "failed", "LOCAL_UNAVAILABLE");
      return { ok: false };
    }
  }
  /** Unknown-egress refusal for a new turn/session: retry once (the user may
   * have opened Grok since), then fail with the actionable message. */
  async function egressRefusal(): Promise<string | null> {
    if (transport || !egressBlock) return null;
    await reconnectAcp();
    const blocked: UnknownEngineEgress | null = transport ? null : egressBlock;
    return blocked ? blocked.message : null;
  }
  const pendingCreateReceipts = createPendingSendQueue();
  const createInFlight = new Map<string, Promise<void>>();

  function sessionIdsForCwd(cwd: string): string[] {
    const dir = path.join(sessionRoot, encodeURIComponent(cwd));
    try {
      return fs.readdirSync(dir).filter((name) =>
        fs.existsSync(path.join(dir, name, "summary.json")),
      );
    } catch {
      return [];
    }
  }
  const promptTurns = createGrokPromptTurns();
  const unread = new Set<string>();
  const permissionBySession = new Map<string, string>();
  const effortBySession = new Map<string, string>();
  const seenAt = readGrokSeenAt();
  const pendingControls: Record<string, GrokPendingControl & {
    selfHostedDetail?: { payload: unknown; client: typeof client; transport: NonNullable<typeof transport> };
  }> = {};
  let rows = projectRows(
    sessionRoot,
    loaded,
    promptTurns,
    pendingControls,
    unread,
    seenAt,
  );
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let snapshotTimer: ReturnType<typeof setInterval> | null = null;
  let snapshotArmTimer: ReturnType<typeof setTimeout> | null = null;
  let snapshotArmed = false;
  const historyIndexDir = grokTranscriptIndexPersistDir();
  const historyWatermarks = new Map<string, GrokSource>();
  type GrokRuntimeFollower = {
    loaded: boolean;
    stop: () => void;
    cursor: GrokWatchCursor | null;
    ready: Promise<GrokIdentityFollowReady | undefined>;
  };
  const followers = new Map<string, GrokRuntimeFollower>();
  const reconnectBackoff = createReconnectBackoff();
  // Cloud 4409 device_in_use_elsewhere bookkeeping (see bridge-reconnect-policy).
  let identityRejectedSocket: WebSocket | null = null;
  let identityHold = false;
  let receiveLiveness = createBridgeReceiveLiveness({ intervalMs: GROK_HEARTBEAT_MS });
  let lastCloudRxMs = Date.now();
  let grokCloudAcked = false;
  let ws: WebSocket;
  let tabPinTimer: ReturnType<typeof setInterval> | null = null;
  let tabPinBusy = false;

  async function sampleTabPins() {
    if (tabPinBusy || stopped) return;
    tabPinBusy = true;
    try {
      const tui = readActiveTuiOccupancy();
      const occupancy = grokOccupancyInputs(
        loaded,
        tui.leaderAttachedIds,
        tui.exclusiveIds,
      );
      // A cosmetic title observation must not contact a terminal with no live Grok TUI.
      if (occupancy.tuiLiveSessionIds.length === 0) return;
      const tabs = await listGhosttyPinnedTabsAsync();
      if (tabs.length === 0 || stopped) return;
      const disk = scanGrokSummaries(sessionRoot);
      const { titles } = applyGhosttyTabPins({
        sessions: disk,
        tabs,
        liveIds: occupancy.tuiLiveSessionIds,
      });
      persistGhosttyTabPins(titles);
    } catch {
      /* keep the last display-shell book */
    } finally {
      tabPinBusy = false;
    }
  }

  // Native owner records already identify external sessions. Observing a
  // user's terminal for cosmetic titles belongs to the official bridge.
  if (!selfhost) {
    void sampleTabPins();
    tabPinTimer = setInterval(() => {
      void sampleTabPins();
    }, GROK_TAB_PIN_MS);
  }

  function clearHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (snapshotTimer) {
      clearInterval(snapshotTimer);
      snapshotTimer = null;
    }
    if (snapshotArmTimer) {
      clearTimeout(snapshotArmTimer);
      snapshotArmTimer = null;
    }
    snapshotArmed = false;
  }

  function armSnapshots(socket: WebSocket) {
    if (snapshotArmed || stopped || socket !== ws) return;
    snapshotArmed = true;
    if (snapshotArmTimer) {
      clearTimeout(snapshotArmTimer);
      snapshotArmTimer = null;
    }
    try {
      pushSnapshot();
    } catch (error) {
      console.error(
        `[grok-bridge] snapshot failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    snapshotTimer = setInterval(() => {
      if (stopped || socket !== ws) return;
      pushSnapshot();
    }, GROK_SNAPSHOT_MS);
  }

  function redialHalfOpen(socket: WebSocket, reason: string) {
    const plan = grokPlanStaleRecovery();
    console.log(`[grok-bridge] ${reason} — redial`);
    clearHeartbeat();
    if (plan.terminate) {
      try {
        socket.terminate();
      } catch {
        try {
          socket.close();
        } catch {
          /* redial below */
        }
      }
    }
    if (plan.redial) scheduleReconnect(0);
  }

  function startHeartbeat(socket: WebSocket) {
    clearHeartbeat();
    receiveLiveness = createBridgeReceiveLiveness({ intervalMs: GROK_HEARTBEAT_MS });
    lastCloudRxMs = Date.now();
    grokCloudAcked = false;
    sendJson(grokHeartbeatFrame());
    try {
      socket.ping();
    } catch {
      /* JSON heartbeat still goes */
    }
    heartbeatTimer = setInterval(() => {
      if (stopped || socket !== ws) return;
      if (
        receiveLiveness.shouldReconnect() ||
        grokHeartbeatShouldRedial({
          firstAck: grokCloudAcked,
          lastRxMs: lastCloudRxMs,
          nowMs: Date.now(),
        })
      ) {
        redialHalfOpen(
          socket,
          grokCloudAcked ? "silent half-open" : "initial acknowledgement timeout",
        );
        return;
      }
      sendJson(grokHeartbeatFrame());
      try {
        socket.ping();
      } catch {
        /* JSON heartbeat still goes */
      }
    }, GROK_HEARTBEAT_MS);
    if (grokPlanSnapshotArmOnOpen()) {
      snapshotArmTimer = setTimeout(() => {
        armSnapshots(socket);
      }, GROK_SNAPSHOT_ARM_MS);
    }
  }


  const connectionEvidence = createConnectionEvidence({ engine: "grok", token: opts.token, deviceId: opts.sourceDeviceId, url: opts.url, runId: observation.runId, onEvent: observation.connection });
  // A self-hosted origin is an exact operator-selected authority. Neither
  // official endpoint rewrites nor the model's ambient proxy may reroute it.
  const endpoints = selfHostedProfileEnabled() ? [opts.url] : grokCloudEndpoints(opts.url);
  let endpointIndex = 0;
  let handshakeOpened = false;
  let cancelDialDeadline: (() => void) | undefined;

  function currentUrl(): string {
    return endpoints[Math.min(endpointIndex, endpoints.length - 1)] ?? opts.url;
  }

  function openSocket(): WebSocket {
    observation.dial();
    observation.set("service", "not_supported");
    const url = currentUrl();
    const socketOpts: GrokCloudSocketOptions = selfHostedProfileEnabled()
      ? { handshakeTimeout: GROK_HANDSHAKE_TIMEOUT_MS, agent: false }
      : grokCloudSocketOptions(url);
    console.log(
      `[grok-bridge] dial ${url} agent=${socketOpts.agent === false ? "direct" : "proxy"}`,
    );
    const authOptions: GrokCloudSocketOptions = {
      ...socketOpts,
      headers: {
        ...(socketOpts.headers ?? {}),
        Authorization: `Bearer ${opts.token}`,
        // Cloud registers a Grok socket at upgrade, before gb_hello, so the
        // ownership check needs the fingerprint on the upgrade itself.
        ...(opts.machineFingerprint
          ? { "X-Nexting-Machine-Fingerprint": opts.machineFingerprint }
          : {}),
      },
    };
    if (opts.connect) return opts.connect(url, authOptions);
    const observed = connectionEvidence.options(url, authOptions as ClientOptions);
    const socket = new WebSocket(url, observed.config);
    observed.attach(socket);
    return socket;
  }

  function sendJson(payload: unknown): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    const type = payload && typeof payload === "object" && "type" in payload ? payload.type : null;
    if (selfHostedProfileEnabled() && !["gb_hello", "gb_heartbeat", "gb_heartbeat_ack"].includes(String(type))) {
      try { payload = opts.selfHostedChannel!.encrypt(payload); }
      catch { return false; }
    }
    const target = ws;
    const peerRevision = payload && typeof payload === "object" && "e2ePeerRevision" in payload ? payload.e2ePeerRevision : undefined;
    target.send(JSON.stringify(payload), error => {
      if (!error && type === "gb_snapshot" && opts.selfHostedChannel?.readyForRevision(peerRevision) && target === ws && target.readyState === WebSocket.OPEN) {
        target.send(JSON.stringify({ type: "e2e_policy_ack", enabled: true,
          revision: opts.e2eKeys?.policyRevision?.(), e2ePeerRevision: peerRevision, snapshotSynchronized: true }));
      }
    });
    return true;
  }

  const filePreviewRpc = createGrokFilePreviewRpc({
    send: (payload) => sendJson(payload),
  });
  const historyMediaAccountId = createHash("sha256")
    .update(opts.token)
    .digest("hex")
    .slice(0, 16);
  const historyMediaCache = new Map<string, Promise<GrokHistoryMediaV2>>();
  const mediaUploader = createBridgeMediaUploader({
    bridgeUrl: opts.url,
    token: opts.token,
    engine: "grok",
    get e2eEnabled() {
      return e2eOn();
    },
    cekProvider: (sessionId) => cek(sessionId),
  });

  function sendCreateReceipt(input: {
    requestId: unknown;
    ok: boolean;
    sessionId?: string;
    error?: string;
    code?: string;
    permissionMode?: GrokPermissionMode;
  }) {
    const payload = {
      type: GB_EVENT,
      sessionId: "new",
      kind: "send_receipt",
      payload: {
        requestId: input.requestId,
        ok: input.ok,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.error ? { error: input.error } : {}),
        ...(input.code ? { code: input.code } : {}),
        ...(input.permissionMode === undefined
          ? {}
          : { _meta: grokSessionMeta(input.permissionMode) }),
      },
    };
    if (ws.readyState === WebSocket.OPEN) {
      sendJson(payload);
      return;
    }
    pendingCreateReceipts.enqueue(payload);
  }

  const pushHello = () => {
    sendJson({
      type: "gb_hello",
      ...(opts.selfHostedChannel?.hello() ?? {}),
      sourceDeviceId: opts.sourceDeviceId,
      ...(opts.machineFingerprint ? { machineFingerprint: opts.machineFingerprint } : {}),
      policyAck: true,
      acpInitialized: transport !== null,
      authAvailable: grokAuthAvailable(),
      e2eEnabled: e2eOn(),
    });
  };

  let selfHostedSnapshotWork: Promise<void> | null = null;
  let selfHostedSnapshotAgain = false;
  const pushSnapshot = () => {
    if (!snapshotArmed) return;
    if (opts.selfHostedChannel && selfHostedSnapshotWork) { selfHostedSnapshotAgain = true; return; }
    const phase = observation.phase("snapshot", "catalog");
    observation.set("catalog", "starting", "CATALOG_PENDING");
    try {
      rows = projectRows(
        sessionRoot,
        loaded,
        promptTurns,
        pendingControls,
        unread,
        seenAt,
      );
      if (opts.selfHostedChannel) {
        const socket = ws;
        const peerRevision = opts.e2eKeys?.peerRevision?.();
        const elsewhere = activeElsewhereIds();
        const snapshotRows = grokCloudSnapshot(rows, opts.sourceDeviceId ?? "", maybeSealTitle).map(row => ({ ...row,
          ...(elsewhere.has(row.sessionId) ? { controlDisabledReason: GROK_SESSION_ACTIVE_ELSEWHERE } : {}) }));
        // Capture only controls represented by this catalog. Recheck their
        // identity after key synchronization: native answers/turns can finish
        // or replace a request while that asynchronous work is in flight.
        const controls = snapshotRows.flatMap(row => {
          const pending = pendingControls[row.sessionId];
          return pending?.selfHostedDetail && pending.promptId === row.pendingPromptId
            ? [{ sessionId: row.sessionId, pending }] : [];
        });
        const ids = snapshotRows.map(row => row.sessionId);
        const publish = opts.e2eKeys?.ensureSessions
          ? opts.e2eKeys.ensureSessions(ids)
          : Promise.all(ids.map(id => opts.e2eKeys?.ensureSession(id))).then(() => undefined);
        selfHostedSnapshotWork = publish.then(() => {
          if (stopped || socket !== ws || socket.readyState !== WebSocket.OPEN ||
              !opts.selfHostedChannel!.readyForRevision(peerRevision)) return;
          const sent = sendJson({ type: "gb_snapshot", sessions: snapshotRows.map(row => ({ ...row,
            e2eKeyRevision: opts.e2eKeys?.keyRevision?.(row.sessionId) ?? 1 })) });
          if (!sent) throw new Error("selfhost_snapshot_not_ready");
          for (const { sessionId, pending } of controls) {
            const detail = pending.selfHostedDetail!;
            if (pendingControls[sessionId] !== pending || detail.client !== client || detail.transport !== transport) continue;
            sendJson({ type: GB_EVENT, sessionId, kind: "control_request",
              payload: { promptId: pending.promptId, title: pending.title, payload: detail.payload } });
          }
          syncDiskFollowers();
          phase.progress({ total: snapshotRows.length, completed: snapshotRows.length }); phase.finish("CATALOG_READY");
          observation.set("catalog", "ready", "CATALOG_READY");
        }).catch(() => {
          phase.fail("E2E_FAILED"); observation.set("catalog", "blocked", "E2E_PENDING");
        }).finally(() => {
          selfHostedSnapshotWork = null;
          if (selfHostedSnapshotAgain && !stopped) { selfHostedSnapshotAgain = false; pushSnapshot(); }
        });
        return;
      }
      sendJson({
        type: "gb_snapshot",
        sessions: grokCloudSnapshot(rows, opts.sourceDeviceId ?? "", maybeSealTitle),
      });
      syncDiskFollowers();
      if (ws.readyState === WebSocket.OPEN) {
        phase.progress({ total: rows.length, completed: rows.length }); phase.finish("CATALOG_READY");
        observation.set("catalog", "ready", "CATALOG_READY");
      } else { phase.fail("TRANSPORT_CLOSED"); observation.set("catalog", "blocked", "TRANSPORT_CLOSED"); }
    } catch (error) { phase.fail("E2E_FAILED"); observation.set("catalog", "failed", "E2E_FAILED"); throw error; }
  };

  // A finished native turn owns the lifetime of its permission UI. Cloud
  // connection loss and unqualified idle observations are not terminal proof.
  function closeControlForOutcome(sessionId: string, kind: string, payload: unknown): void {
    if (kind !== "activity_status" || !payload || typeof payload !== "object") return;
    const event = payload as { active?: unknown; outcome?: unknown; requestId?: unknown };
    if (event.active !== false || !["completed", "failed", "cancelled", "interrupted"].includes(String(event.outcome))) return;
    const pending = pendingControls[sessionId];
    if (!pending || (pending.turnRequestId && pending.turnRequestId !== event.requestId)) return;
    delete pendingControls[sessionId];
    sendJson({ type: GB_EVENT, sessionId, kind: "control_resolved",
      payload: { promptId: pending.promptId, ok: true, reason: "turn_ended" } });
    pushSnapshot();
  }

  function emitFollowed(frame: {
    sessionId: string;
    kind: string;
    payload: unknown;
  }) {
    if (!frame.sessionId) return;
    if (frame.kind === "activity_status") {
      if ((frame.payload as { active?: boolean } | undefined)?.active === false) {
        unread.add(frame.sessionId);
      }
      pushSnapshot();
    }
    sendSealedEvent(frame.sessionId, frame.kind, frame.payload);
  }

  function emitHistoryTurns(sessionId: string, turns: GrokHistoryTurn[]) {
    for (const turn of turns) {
      const kind = turn.kind === "unavailable" ? "error" : turn.kind;
      emitFollowed({
        sessionId,
        kind,
        payload: {
          text: turn.text,
          id: turn.id,
          ...(turn.toolTextMode ? { toolTextMode: turn.toolTextMode } : {}),
          content: { text: turn.text },
        },
      });
    }
    // Gap turns may carry images merged on the Mac; announce them with the
    // canonical refs like the live tail does.
    for (const frame of grokLiveMediaFrames(new Map(), turns, sessionId)) {
      emitFollowed(frame);
    }
  }

  function startFollow(
    sessionId: string,
    cwd: string,
    loadedSession: boolean,
  ) {
    const prior = followers.get(sessionId);
    if (prior?.loaded === loadedSession) return;
    prior?.stop();
    const stops: Array<() => void> = [];
    const encoded = encodeURIComponent(cwd);
    const record: GrokRuntimeFollower = {
      loaded: loadedSession,
      cursor: null,
      ready: Promise.resolve(undefined),
      stop: () => {
        for (const stop of stops) stop();
      },
    };
    if (grokFollowsUpdatesJsonl(loadedSession)) {
      const updatesPath = path.join(
        sessionRoot,
        encoded,
        sessionId,
        "updates.jsonl",
      );
      const follow = beginGrokUpdatesFollow({
        sessionId,
        filePath: updatesPath,
        persistDir: historyIndexDir,
        historyMark: historyWatermarks.get(sessionId),
        emitFrames: (frames) => {
          for (const frame of frames) emitFollowed(frame);
        },
        onGapTurns: (turns) => emitHistoryTurns(sessionId, turns),
      });
      stops.push(() => follow.stop());
      record.ready = follow.ready.then(
        (result) => {
          record.cursor = result.cursor;
          return result;
        },
        () => undefined,
      );
    }
    const eventsState = freshGrokDiskFollowState();
    const events = followGrokJsonl({
      filePath: path.join(sessionRoot, encoded, sessionId, "events.jsonl"),
      onChunk: (chunk) => {
        const { frames } = grokDiskFollowFrames(
          eventsState,
          chunk,
          "events",
          sessionId,
        );
        for (const frame of frames) emitFollowed(frame);
      },
    });
    stops.push(() => events.stop());
    followers.set(sessionId, record);
  }

  function syncDiskFollowers() {
    const live = new Set(
      rows
        .filter((row) => row.presence === "live" || row.activity === "working")
        .map((row) => row.sessionId),
    );
    for (const [id, follower] of followers) {
      if (!live.has(id)) {
        follower.stop();
        followers.delete(id);
      }
    }
    for (const row of rows) {
      if (!live.has(row.sessionId)) continue;
      startFollow(row.sessionId, row.cwd, loaded.has(row.sessionId));
    }
  }

  function stopDiskFollowers() {
    for (const follower of followers.values()) follower.stop();
    followers.clear();
  }

  const reportTransport = (state: GrokTransportState): void => {
    if (state.state === "revoked" || state.state === "credential_rejected") observation.set("authentication", "failed", "AUTH_REJECTED");
    try {
      opts.onTransportState?.(state);
    } catch {
      /* health reporting is advisory */
    }
  };

  function bindSocket(socket: WebSocket) {
    let socketOpened = false;
    let socketAcked = false;
    let dialCause: CloudDialCause | undefined;
    reportTransport({ state: "connecting" });
    cancelDialDeadline?.();
    cancelDialDeadline = boundBridgeDial(socket, () => !stopped && socket === ws);
    socket.on("pong", () => {
      if (stopped || socket !== ws) return;
      lastCloudRxMs = Date.now();
      grokCloudAcked = true;
      receiveLiveness.received(true);
    });
    socket.on("open", () => {
      socketOpened = true;
      if (stopped || socket !== ws) return;
      handshakeOpened = true;
      observation.connected();
      reconnectBackoff.opened();
      console.log(`[grok-bridge] open ${currentUrl()}`);
      startHeartbeat(socket);
      const openPlan = grokPlanOpenSends();
      const afterPolicy = () => {
        if (stopped || socket !== ws) return;
        if (openPlan.hello && !opts.selfHostedChannel) pushHello();
        if (openPlan.snapshot) {
          try {
            pushSnapshot();
          } catch (error) {
            console.error(
              `[grok-bridge] snapshot on open failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        pendingCreateReceipts.flush((payload) => {
          if (socket.readyState !== WebSocket.OPEN) return false;
          return sendJson(payload);
        });
      };
      if (opts.selfHostedChannel) {
        // Register before HTTP policy/key synchronization. The service may
        // immediately send its policy or a peer-directory generation change.
        if (openPlan.hello) pushHello();
        void opts.selfHostedChannel.synchronize().then(afterPolicy, error => {
          if (error instanceof Error && error.message === "selfhost_grok_generation_changed") return;
          socket.close(1013, "selfhost_e2e_not_ready");
        });
        return;
      }
      if (opts.e2eKeys) {
        void opts.e2eKeys.syncFromCloud().finally(afterPolicy);
        return;
      }
      afterPolicy();
    });
    socket.on("message", (raw) => {
      if (stopped || socket !== ws) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
      if (isDeviceInUseRejectionFrame(msg)) {
        identityRejectedSocket = socket;
        return;
      }
      let frameType = typeof msg.type === "string" ? msg.type : "";
      if (frameType === "e2e_policy" || frameType === "e2e_peer_keys_changed") {
        if (opts.selfHostedChannel) {
          opts.selfHostedChannel.observeControl(msg);
          opts.selfHostedChannel.pause();
          try { opts.e2eKeys?.handleCloudFrame(msg); }
          catch { socket.close(1008, "selfhost_e2e_required"); return; }
          void opts.selfHostedChannel.synchronize().then(() => {
            if (socket === ws && socket.readyState === WebSocket.OPEN) pushSnapshot();
          }, error => {
            if (error instanceof Error && error.message === "selfhost_grok_generation_changed") return;
            socket.close(1013, "selfhost_e2e_not_ready");
          });
        } else opts.e2eKeys?.handleCloudFrame(msg);
        return;
      }
      if (selfHostedProfileEnabled() && !["gb_heartbeat", "gb_heartbeat_ack"].includes(frameType)) {
        if (isSequenceType(frameType)) {
          try { socket.send(JSON.stringify(opts.selfHostedChannel!.recoverSequence(msg))); }
          catch { console.warn("[grok-bridge] selfhost sequence recovery rejected"); }
          return;
        }
        if (isPushType(frameType)) {
          opts.selfHostedChannel!.registerPush(msg, reply => { if (socket === ws && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(reply)); },
            line => console.warn(`[grok-bridge] ${line}`));
          return;
        }
        try { msg = opts.selfHostedChannel!.decrypt(msg); frameType = String(msg.type); }
        catch { return; }
      }
      if (!frameType.startsWith("gb_")) return;
      lastCloudRxMs = Date.now();
      receiveLiveness.received();
      if (
        grokCloudFrameSchedulesSnapshot(frameType) &&
        !snapshotArmed &&
        !snapshotArmTimer
      ) {
        snapshotArmTimer = setTimeout(() => {
          armSnapshots(socket);
        }, GROK_SNAPSHOT_ARM_MS);
      }
      if (msg.type === "gb_heartbeat" || msg.type === "gb_heartbeat_ack") {
        grokCloudAcked = true;
        receiveLiveness.received(true);
        reconnectBackoff.acked();
        identityHold = false;
        if (!socketAcked) {
          socketAcked = true;
          observation.set("authentication", "ready", "POLICY_READY");
          reportTransport({ state: "connected" });
        }
        return;
      }
      void handleCloud(msg).catch(() => { console.warn("[grok-bridge] command failed"); });
    });
    socket.on("close", (code, reason) => {
      if (socket !== ws) return;
      const closeCode = typeof code === "number" ? code : 0;
      observation.closed(closeCode);
      observation.set("service", "not_supported");
      console.log(`[grok-bridge] close ${currentUrl()} code=${closeCode}`);
      clearHeartbeat();
      const plan = planBridgeReconnect(reconnectCloseCode(closeCode, reason), {
        reason,
        rejectedFrameSeen: identityRejectedSocket === socket,
      });
      const cloudClose = classifyCloudClose("grok", closeCode, reason);
      if (plan.action === "identity-hold") reportTransport({ state: "device_in_use_elsewhere" });
      else if (plan.action === "stand-down") reportTransport({ state: "stood_down" });
      else if (cloudClose.kind === "credential_rejected")
        reportTransport(
          cloudClose.terminal
            ? { state: "revoked", rejection: cloudClose.rejection }
            : { state: "credential_rejected", rejection: cloudClose.rejection, code: closeCode },
        );
      else if (cloudClose.kind === "upgrade_required") reportTransport({ state: "upgrade_required" });
      else {
        const cause = closeCause(closeCode, reason) ?? dialCause;
        reportTransport({ state: "disconnected", code: closeCode, ...(cause ? { cause } : {}) });
      }
      if (plan.action === "identity-hold") {
        // Another machine is live on this computer identity. Keep the
        // credential, never fight it, retry slowly.
        identityHold = true;
        console.log(`[grok-bridge] device_in_use_elsewhere — another computer holds this identity; retrying in ${plan.delayMs}ms`);
        scheduleReconnect(plan.delayMs);
        return;
      }
      if (plan.action === "stop") {
        // 4012: the credential will not be accepted again. Stop dialing and
        // leave the reason in health; a new pairing restarts this service.
        console.log(`[grok-bridge] Cloud rejected this connection (${cloudClose.kind === "credential_rejected" ? cloudClose.rejection : "binding_revoked"}) — not redialing`);
        stopped = true;
        return;
      }
      if (plan.action === "stand-down") {
        console.log("[grok-bridge] replaced by a newer generation — not redialing");
        return;
      }
      scheduleReconnect(plan.delayMs);
    });
    socket.on("error", (error) => {
      if (!socketOpened) dialCause = classifyCloudDialError(error);
      if (socket !== ws) return;
      try {
        socket.close();
      } catch {
        /* close handler reconnects */
      }
    });
  }

  const stopNetworkRecoveryWatch = watchNetworkRecovery(() => {
    if (stopped) return;
    if (ws?.readyState === WebSocket.OPEN) {
      receiveLiveness.networkChanged();
      sendJson(grokHeartbeatFrame());
    }
    // A network change is not evidence the other machine left.
    if (!reconnectTimer || identityHold) return;
    clearTimeout(reconnectTimer); reconnectTimer = null;
    ws = openSocket(); bindSocket(ws);
  });

  function scheduleReconnect(delayMs = 0) {
    if (stopped || reconnectTimer) return;
    if (!handshakeOpened && endpoints.length > 1) {
      endpointIndex = (endpointIndex + 1) % endpoints.length;
    }
    handshakeOpened = false;
    const retryDelay = Math.max(delayMs, reconnectBackoff.nextDelay());
    observation.retry("transport", retryDelay);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (stopped) return;
      ws = openSocket();
      bindSocket(ws);
    }, retryDelay);
  }

  function sendSealedEvent(
    sessionId: string,
    kind: string,
    payload: unknown,
  ) {
    closeControlForOutcome(sessionId, kind, payload);
    let next: unknown;
    try {
      next = opts.selfHostedChannel ? payload : sealGrokTranscriptPayload(payload, sessionId, cek(sessionId), e2eOn());
    } catch {
      console.warn("[grok] transcript withheld: session encryption key unavailable");
      return;
    }
    sendJson({
      type: GB_EVENT,
      sessionId,
      kind,
      payload: next,
    });
  }

  const maybeSealTitle = (sessionId: string, title: string) => {
    if (!fieldE2eOn()) return title;
    try {
      return sealGrokField(title, cek(sessionId), grokTitleAad(sessionId), true);
    } catch {
      return title;
    }
  };

  function attachAcpFrames() {
  const sourceClient = client;
  const sourceTransport = transport;
  if (opts.selfHostedChannel) sourceTransport?.onClose?.(() => {
    if (stopped || sourceTransport !== transport) return;
    // An ACP request dies with its native connection, even before a new
    // client is available. Never restore an actionable box from that cache.
    transport = null;
    // Pipe/reader failure can precede process exit. Release this owned ACP
    // connector as well; detaching first makes stop's close callback inert.
    try { sourceTransport.stop(); } catch { /* continue invalidating its requests */ }
    for (const [sessionId, pending] of Object.entries(pendingControls)) {
      if (pending.selfHostedDetail?.transport !== sourceTransport) continue;
      delete pendingControls[sessionId];
      if (ws?.readyState === WebSocket.OPEN) {
        sendJson({ type: GB_EVENT, sessionId, kind: "control_resolved",
          payload: { promptId: pending.promptId, ok: true, reason: "expired" } });
      }
    }
    observation.set("local", "failed", "LOCAL_UNAVAILABLE");
    pushSnapshot();
  });
  client.onFrame((frame) => {
    if (opts.selfHostedChannel && (stopped || sourceClient !== client || !sourceTransport || sourceTransport !== transport)) return;
    if (frame.type === GB_CONTROL_REQUEST && frame.sessionId) {
      pendingControls[frame.sessionId] = {
        promptId: frame.promptId,
        turnRequestId: frame.turnRequestId,
        title: grokControlTitle(frame.payload),
        ...(opts.selfHostedChannel && sourceTransport
          ? { selfHostedDetail: { payload: frame.payload, client: sourceClient, transport: sourceTransport } } : {}),
      };
      unread.delete(frame.sessionId);
      pushSnapshot();
      sendJson({
        type: GB_EVENT,
        sessionId: frame.sessionId,
        kind: "control_request",
        payload: {
          promptId: frame.promptId,
          title: pendingControls[frame.sessionId]?.title,
          payload: frame.payload,
        },
      });
      return;
    }
    if (frame.type === GB_EVENT && frame.sessionId) {
      if (grokAcpTranscriptKindFollowedOnDisk(frame.kind)) {
        // The disk owns rendered transcript text. Preserve the live prompt's
        // authoritative failure and dispatch correlation as metadata only.
        const payload = frame.payload as Record<string, unknown> | undefined;
        if (frame.kind === "error" && typeof payload?.requestId === "string") {
          sendSealedEvent(frame.sessionId, "activity_status", { active: false, outcome: "failed", requestId: payload.requestId });
        }
        return;
      }
    }
    if (frame.type !== GB_EVENT) {
      sendJson(frame);
      return;
    }
    sendSealedEvent(frame.sessionId, frame.kind, frame.payload);
  });
  }
  attachAcpFrames();

  // darwin: device-tool proxies reach Cloud through a local relay holding the
  // token; the ACP env carries only a per-session nonce.
  const busRelay = createLazyBusRelay({
    cloudUrl: cloudHttpBaseFromWsUrl(opts.url),
    token: opts.token,
    engine: "grok",
    log: (line) => console.log(`[grok-bridge] ${line}`),
    home: opts.home,
  });
  if (busRelay) {
    scrubLegacyBusTokenConfigsAtStart({
      home: opts.home,
      log: (line) => console.log(`[grok-bridge] ${line}`),
    });
  }
  // The runtime is the holder: one nonce per session, all revoked on stop.
  const busLease = busRelay ? createRelayLease(busRelay) : undefined;
  function deviceMcp(sessionId: string) {
    return buildStdioDeviceMcpServers({
      engine: "grok",
      sessionId,
      cloudUrl: cloudHttpBaseFromWsUrl(opts.url),
      busToken: opts.token,
      relay: busLease,
    });
  }

  async function handleCloud(msg: Record<string, unknown>) {
    // Refuse before decrypting media, claiming a prompt receipt, granting trust,
    // creating an MCP lease or contacting any native session. History remains
    // available through the same authenticated channel and source identities.
    const targetSessionId = String(msg.sessionId ?? "");
    if (selfhost && targetSessionId && ["gb_prompt", "gb_session_cancel", "gb_control_response", "gb_session_rename"].includes(String(msg.type)) &&
        activeElsewhereIds().has(targetSessionId)) {
      const failure = { ok: false, error: GROK_SESSION_ACTIVE_ELSEWHERE_MESSAGE, code: GROK_SESSION_ACTIVE_ELSEWHERE };
      if (msg.type === "gb_prompt" || msg.type === "gb_session_cancel") {
        sendJson({ type: GB_EVENT, sessionId: String(msg.sessionId ?? ""), kind: "send_receipt",
          payload: { requestId: String(msg.requestId ?? ""), ...failure } });
        return;
      }
      if (msg.type === "gb_control_response") {
        sendJson({ type: GB_EVENT, sessionId: String(msg.sessionId ?? ""), kind: "control_resolved",
          payload: { promptId: String(msg.promptId ?? ""), ...failure, reason: GROK_SESSION_ACTIVE_ELSEWHERE } });
        return;
      }
      if (msg.type === "gb_session_rename") {
        sendJson({ type: "gb_session_rename_result", requestId: msg.requestId, ...failure });
        return;
      }
    }
    if (await filePreviewRpc.handle(msg)) {
      return;
    }
    if (msg.type === "gb_list_skills") {
      const listing = await listGrokSkills({
        cwd: typeof msg.cwd === "string" ? msg.cwd : undefined,
      });
      sendJson({
        type: "gb_skills_result",
        requestId: msg.requestId,
        skills: listing.skills,
        commands: listing.commands,
        error: listing.error,
      });
      return;
    }
    if (msg.type === "gb_session_rename") {
      const sessionId = String(msg.sessionId ?? "");
      const requestId = String(msg.requestId ?? "");
      let title = String(msg.title ?? "");
      try {
        if (!opts.selfHostedChannel) title = openGrokField(
          title,
          cek(sessionId),
          grokTitleAad(sessionId),
          e2eOn(),
        );
      } catch {
        /* keep plaintext when the field is not sealed */
      }
      title = title.trim();
      if (!sessionId || !title) {
        sendJson({
          type: "gb_session_rename_result",
          requestId,
          ok: false,
          error: "invalid_title",
        });
        return;
      }
      rememberManualTitle("grok", sessionId, title);
      try {
        await client.sessionRename(sessionId, title);
      } catch {
        /* sidecar is the Nexting display source if ACP rename is unavailable */
      }
      pushSnapshot();
      sendJson({
        type: "gb_session_rename_result",
        requestId,
        ok: true,
        sessionId,
        title,
      });
      return;
    }
    if (msg.type === GB_GET_USAGE) {
      const requestId = String(msg.requestId ?? "");
      let token: string | null = null;
      try {
        token = grokAuthAccessToken(fs.readFileSync(AUTH_JSON, "utf8"));
      } catch {
        token = null;
      }
      try {
        const result = await fetchGrokCreditsWindow({ token });
        sendJson({
          type: GB_USAGE_RESULT,
          requestId,
          window: result.window,
          error: result.error,
        });
      } catch (error) {
        sendJson({
          type: GB_USAGE_RESULT,
          requestId,
          window: null,
          error: error instanceof Error ? error.message : "fetch_failed",
        });
      }
      return;
    }
    if (msg.type === GB_LIST_DIR) {
      const requestId = String(msg.requestId ?? "");
      const reqPath =
        typeof msg.path === "string" && msg.path.trim() ? msg.path : undefined;
      const listing = await listGrokDir(reqPath);
      sendJson({
        type: GB_DIR_RESULT,
        requestId,
        path: listing.path,
        parent: listing.parent,
        entries: listing.entries,
        error: listing.error,
      });
      return;
    }
    if (msg.type === "gb_session_new") {
      const cwd = String(msg.cwd ?? "");
      const requestId = msg.requestId;
      // Only omission inherits the existing native seed. Invalid wire values
      // must neither elevate permissions nor reach session/new; the rejection
      // receipt intentionally has no permission metadata to map a second time.
      const permissionMode = msg.permissionMode === undefined
        ? GROK_PERMISSION_SEED
        : msg.permissionMode;
      if (typeof permissionMode !== "string" || !isGrokPermissionMode(permissionMode)) {
        sendCreateReceipt({
          requestId,
          ok: false,
          error: "invalid_permission_mode",
          code: "INVALID_GROK_PERMISSION_MODE",
        });
        return;
      }
      const refused = await egressRefusal();
      if (refused) {
        sendCreateReceipt({
          requestId,
          ok: false,
          error: refused,
          code: ENGINE_EGRESS_CODE,
          permissionMode,
        });
        return;
      }
      const existing = sessionIdsForCwd(cwd);
      let published = "";
      let settleCreate = () => {};
      const createDone = new Promise<void>((resolve) => {
        settleCreate = resolve;
      });
      const publish = (sessionId: string) => {
        if (!sessionId || published) return;
        published = sessionId;
        loaded.add(sessionId);
        permissionBySession.set(sessionId, permissionMode);
        if (typeof msg.effort === "string" && msg.effort) {
          effortBySession.set(sessionId, msg.effort);
        }
        createInFlight.set(sessionId, createDone);
        sendCreateReceipt({
          requestId,
          ok: true,
          sessionId,
          permissionMode,
        });
      };
      const poll = setInterval(() => {
        const next = firstNewGrokSessionId(existing, sessionIdsForCwd(cwd));
        if (next) publish(next);
      }, 250);
      try {
        const result = (await client.sessionNew({
          cwd,
          permissionMode,
          mcpServers: deviceMcp("new"),
          ...(typeof msg.model === "string" && msg.model
            ? { model: msg.model }
            : {}),
          ...(typeof msg.effort === "string" && msg.effort
            ? { effort: msg.effort }
            : {}),
        })) as { sessionId?: string };
        publish(String(result.sessionId ?? ""));
        if (!published) {
          sendCreateReceipt({
            requestId,
            ok: false,
            permissionMode,
          });
        }
      } catch (error) {
        if (!published) {
          sendCreateReceipt({
            requestId,
            ok: false,
            error: error instanceof Error ? error.message : "create_failed",
            permissionMode,
          });
        }
        return;
      } finally {
        clearInterval(poll);
        settleCreate();
        if (published) createInFlight.delete(published);
      }
      pushSnapshot();
      return;
    }
    if (msg.type === "gb_prompt") {
      const sessionId = String(msg.sessionId ?? "");
      const requestId = String(msg.requestId ?? "");
      const creating = createInFlight.get(sessionId);
      if (creating) await creating;
      if (sessionId && opts.e2eKeys) {
        try {
          await opts.e2eKeys.ensureSession(sessionId);
        } catch (error) {
          logE2ESessionKeysFailure(error);
        }
      }
      const sendReceipt = (ok: boolean, error?: string) => {
        sendJson({
          type: GB_EVENT,
          sessionId,
          kind: "send_receipt",
          payload: {
            requestId,
            ok,
            ...(error ? { error } : {}),
          },
        });
      };
      // A phone resend of a prompt that already reached Grok (lost response)
      // gets the same receipt instead of a second run.
      const claim = await promptDedupe.claim(sessionId, requestId);
      if (claim.kind === "replay") {
        sendReceipt(true);
        return;
      }
      let settled = false;
      await enqueuePrompt(sessionId, async () => {
        const action = grokSessionAction(sessionId, rows);
        const emitReceipt = (ok: boolean, error?: string) => {
          if (!settled) {
            settled = true;
            claim.settle(ok);
          }
          sendReceipt(ok, error);
        };
        if (!action.send) {
          emitReceipt(false, action.reason);
          return;
        }
        const refused = await egressRefusal();
        if (refused) {
          emitReceipt(false, refused);
          return;
        }
        const loadOnce = async () => {
          const row = rows.find((item) => item.sessionId === sessionId);
          await client.sessionLoad(
            sessionId,
            row?.cwd ?? process.cwd(),
            rows,
            deviceMcp(sessionId),
          );
          loaded.add(sessionId);
          pushSnapshot();
        };
        if (!loaded.has(sessionId)) {
          try {
            await loadOnce();
          } catch (error) {
            emitReceipt(
              false,
              error instanceof Error ? error.message : "load_failed",
            );
            return;
          }
        }
        let content = String(msg.content ?? "");
        try {
          if (!opts.selfHostedChannel) content = openGrokField(
            content,
            cek(sessionId),
            grokSendAad(sessionId),
            e2eOn(),
          );
        } catch (error) {
          emitReceipt(false, error instanceof Error ? error.message : "e2e");
          return;
        }
        let promptParts: Awaited<ReturnType<typeof collectPromptImages>>;
        try {
          promptParts = await prepareGrokPromptImages(sessionId, content);
        } catch (error) {
          emitReceipt(false, grokMediaErrorCode(error));
          return;
        }
        unread.delete(sessionId);
        content = promptParts.text;
        const promptToken = promptTurns.begin(sessionId);
        pushSnapshot();
        let accepted = false;
        let receiptSent = false;
        const emitOkOnce = () => {
          if (receiptSent) return;
          receiptSent = true;
          emitReceipt(true);
        };
        const stopListen = client.onFrame((frame) => {
          if (
            frame.type === GB_EVENT &&
            frame.sessionId === sessionId &&
            grokPromptEventAccepts(frame.kind)
          ) {
            accepted = true;
            emitOkOnce();
          }
        });
        try {
          try {
            await client.sessionPrompt(
              sessionId,
              content,
              requestId,
              promptParts.images,
            );
          } catch (error) {
            const message =
              error instanceof Error ? error.message : "prompt_failed";
            if (!accepted && grokPromptLooksUnloaded(message)) {
              loaded.delete(sessionId);
              await loadOnce();
              await client.sessionPrompt(
                sessionId,
                content,
                requestId,
                promptParts.images,
              );
            } else {
              const decision = grokPromptReceipt({ accepted, error: message });
              if (decision.ok) {
                if (decision.turnError) {
                  sendSealedEvent(sessionId, "error", {
                    text: decision.turnError,
                    error: decision.turnError,
                    sessionUpdate: "retry_state",
                    type: "failed",
                    content: { text: decision.turnError },
                  });
                }
              } else {
                emitReceipt(false, decision.error);
                return;
              }
            }
          }
          emitOkOnce();
        } catch (error) {
          if (!receiptSent) {
            emitReceipt(
              false,
              error instanceof Error ? error.message : "prompt_failed",
            );
          }
        } finally {
          stopListen();
          if (promptTurns.finish(sessionId, promptToken)) {
            unread.add(sessionId);
            pushSnapshot();
          }
        }
      }).finally(() => {
        // Never leave a duplicate waiting on an attempt that ended unanswered.
        if (!settled) claim.settle(false);
      });
      return;
    }
    if (msg.type === "gb_session_seen") {
      const sessionId = String(msg.sessionId ?? "");
      if (!sessionId) return;
      unread.delete(sessionId);
      seenAt[sessionId] = Date.now() / 1000;
      writeGrokSeenAt(seenAt);
      pushSnapshot();
      return;
    }
    if (msg.type === GB_HISTORY) {
      const sessionId = String(msg.sessionId ?? "");
      const row = rows.find((item) => item.sessionId === sessionId);
      // Do not call cek() first: that mints, and a session that already has
      // a CEK must start the file read without another key publish.
      const gate =
        sessionId && opts.e2eKeys && e2eOn()
          ? beginGrokHistoryKey(opts.e2eKeys, sessionId)
          : {
              cek: sessionId ? cek(sessionId) : null,
              blockingPublish: null,
            };
      const sessionCek = gate.cek;
      const follow = followers.get(sessionId);
      const watchCursor = follow?.cursor ?? null;
      const read = handleGrokHistoryRequest(msg, {
        selfHosted: Boolean(opts.selfHostedChannel),
        persistDir: historyIndexDir,
        e2eEnabled: fieldE2eOn(),
        cek: sessionCek,
        resolvePath: () =>
          resolveGrokHistoryPath(sessionRoot, sessionId, row?.cwd),
        readWindow: (file, windowOpts) =>
          readGrokHistoryWindow(file, windowOpts, historyIndexDir),
        watch: watchCursor ? { cursor: watchCursor } : undefined,
        hydrateMedia: requestedHistoryFormatV2(msg)
          ? undefined
          : (page, sid) =>
              hydrateGrokHistoryMedia(page, mediaUploader, sid, {
                cacheScope: {
                  accountId: historyMediaAccountId,
                  sessionId: sid,
                  keyGeneration: grokHistoryMediaKeyGeneration(
                    sessionCek,
                    e2eOn(),
                  ),
                },
              }),
      });
      const payload = await finishGrokHistoryWithKey({
        gate,
        read,
        whenUnpublished: () => {
          logE2ESessionKeysFailure(new Error("grok_history_key_unpublished"));
          return buildGrokHistoryResult({
            requestId: String(msg.requestId ?? ""),
            sessionId,
            failure: {
              code: "protected_content_unavailable",
              retryable: true,
            },
          });
        },
      });
      if (payload.source) {
        historyWatermarks.set(sessionId, payload.source);
      }
      sendJson({
        type: GB_EVENT,
        sessionId,
        kind: "history_snapshot",
        payload,
      });
      if (
        follow?.cursor &&
        payload.source &&
        follow.cursor.epoch !== payload.source.epoch
      ) {
        follow.stop();
        followers.delete(sessionId);
        if (row) startFollow(sessionId, row.cwd, loaded.has(sessionId));
      }
      if (payload.source) {
        const cursor = followers.get(sessionId)?.cursor ?? null;
        const file = resolveGrokHistoryPath(sessionRoot, sessionId, row?.cwd);
        if (
          file &&
          shouldNotifyGrokFollowAfterHistory({
            watchPassed: Boolean(watchCursor),
            historyRevision: payload.source.revision,
            followCursor: cursor,
          })
        ) {
          try {
            const { gapTurns } = await notifyGrokFollowAfterHistory({
              filePath: file,
              persistDir: historyIndexDir,
              history: payload.source,
              followCursor: cursor,
            });
            if (gapTurns.length) emitHistoryTurns(sessionId, gapTurns);
          } catch {
            /* snapshot already sent */
          }
        }
      }
      return;
    }
    if (msg.type === GB_HISTORY_MEDIA) {
      const sessionId = String(msg.sessionId ?? "");
      const row = rows.find((item) => item.sessionId === sessionId);
      const sessionCek = sessionId ? cek(sessionId) : null;
      const payload = await handleGrokHistoryMediaRequest(msg, {
        accountId: historyMediaAccountId,
        persistDir: historyIndexDir,
        e2eEnabled: e2eOn(),
        cek: sessionCek,
        keyGeneration: grokHistoryMediaKeyGeneration(
          sessionCek,
          e2eOn(),
        ),
        cache: historyMediaCache,
        uploader: mediaUploader,
        resolvePath: () =>
          resolveGrokHistoryPath(sessionRoot, sessionId, row?.cwd),
        readWindow: (file, windowOpts) =>
          readGrokHistoryWindow(file, windowOpts, historyIndexDir),
      });
      sendJson({
        type: GB_EVENT,
        sessionId,
        kind: "history_media",
        payload,
      });
      return;
    }
    if (msg.type === "gb_session_cancel") {
      const sessionId = String(msg.sessionId ?? "");
      const requestId = String(msg.requestId ?? "");
      try {
        await withTimeout(
          client.sessionCancel(sessionId),
          7_000,
          "cancel timeout",
        );
        sendJson({
          type: GB_EVENT,
          sessionId,
          kind: "send_receipt",
          payload: { requestId, ok: true },
        });
      } catch {
        sendJson({
          type: GB_EVENT,
          sessionId,
          kind: "send_receipt",
          payload: {
            requestId,
            ok: false,
            error: "cancel_failed",
          },
        });
      }
      return;
    }
    if (msg.type === "gb_control_response") {
      const sessionId = String(msg.sessionId ?? "");
      const promptId = String(msg.promptId ?? "");
      // The phone may submit from a stale replay or after another surface
      // handled the request. Never forward an answer to an obsolete prompt.
      if (pendingControls[sessionId]?.promptId !== promptId) {
        sendJson({ type: GB_EVENT, sessionId, kind: "control_resolved",
          payload: { promptId, ok: true, reason: "stale" } });
        return;
      }
      const result = client.answerPermission({
        sessionId,
        promptId,
        allow: msg.allow === true,
        payload: msg.payload,
      });
      // No offered option matches: Grok is still waiting, keep the box.
      if (result === "no_option") {
        sendJson({ type: GB_EVENT, sessionId, kind: "control_resolved",
          payload: { promptId, ok: false, reason: "no_matching_option" } });
        return;
      }
      delete pendingControls[sessionId];
      sendJson({
        type: GB_EVENT,
        sessionId,
        kind: "control_resolved",
        payload: {
          promptId,
          ok: true,
          alreadyAnswered: result === "already_answered",
          // Grok no longer holds this request (connection restarted).
          ...(result === "unknown" ? { reason: "expired" } : {}),
        },
      });
      pushSnapshot();
    }
  }

  ws = openSocket();
  bindSocket(ws);
  // Local execution startup recovers independently of cloud connectivity.
  // A network close never invokes this path and never stops the leader.
  const scheduleAcpRecovery = (): void => {
    if (stopped) return;
    acpRecoveryTimer = setTimeout(() => {
      acpRecoveryTimer = null;
      if (stopped) return;
      const attempt = transport ? Promise.resolve() : reconnectAcp();
      void attempt.finally(scheduleAcpRecovery);
    }, 30_000);
    acpRecoveryTimer.unref?.();
  };
  scheduleAcpRecovery();

  return {
    observation: observation.snapshot,
    stop() {
      connectionEvidence.cancel(ws);
      connectionEvidence.stop();
      observation.stop();
      stopped = true;
      stopNetworkRecoveryWatch();
      cancelDialDeadline?.();
      if (acpRecoveryTimer) clearTimeout(acpRecoveryTimer);
      acpRecoveryTimer = null;
      clearHeartbeat();
      stopDiskFollowers();
      if (tabPinTimer) {
        clearInterval(tabPinTimer);
        tabPinTimer = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      transport?.stop();
      void busRelay?.close();
    },
  };
}

export function randomGrokSecret(): string {
  return randomBytes(24).toString("hex");
}
