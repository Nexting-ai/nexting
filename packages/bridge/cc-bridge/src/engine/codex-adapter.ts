import { bridgeStateDir, selfHostedProfileEnabled } from "../bridge-profile.js";
import { CODEX_CLIENT_NAME } from "../scanner.js";
import { codexMcpAdmissionOverride } from "../selfhost/codex-mcp-isolation.js";
import { projectedItemFrames } from "./codex-item-projection.js";
import { CodexRuntimeAccount } from "./codex-runtime-account.js";
import { CODEX_ACCOUNT_FAILURES, codexAccountMessage, type CodexAccountFollower, type CodexAccountFailure } from "./codex-account-follow.js";
import { customCliPath, resolveCliForLaunch } from "../cli-paths.js";
// Verified against codex 0.138.0/0.142.2/0.145.0 app-server protocol
// (generate-json-schema).

import { codexAssistantText, codexUserMessageText } from "../codex-user-message.js";
import os from "node:os";
import { createManagedWorkDisplay } from "./codex-work-display.js";
import { createCodexOwnedStop } from "./codex-owned-stop.js";
import { activeAsyncQuestions, asyncAnsweredQuestionIds, codexItemText, asyncQuestionFrame, asyncQuestionReply, defaultAsyncQuestionStore, type AsyncQuestionOutcome, type AsyncQuestionStore, type AsyncQuestionControl } from "./codex-async-questions.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import type { EngineAdapter, AdapterIO } from "./adapter.js";
import type { TranslatedFrame } from "../stream-translate.js";
import { expandCodexPrompt } from "../codex-prompts.js";
import { normalizeFileChanges } from "../codex-transcript.js";
import type { CodexRecencyToucher } from "../codex-state-sync.js";
import {
  createCodexControlRegistry,
  type CodexServerRequest,
} from "./codex-control.js";
import {
  officialReasoningSummaries,
  reasoningSummaryFrame,
  reasoningSummaryKey,
} from "./codex-reasoning-summary.js";
import {
  mapOfficialCodexItem,
  officialItemActivity,
} from "./codex-official-items.js";
import {
  deriveCommandActivity,
  nextActivityFrame,
  type CodexActivity,
} from "./codex-activity.js";
import { windowsFromCodexRateLimits } from "../usage-fetch.js";
import {
  codexAuthExpiryFromTurn,
  isCodexAuthExpiryText,
} from "./codex-auth-expiry.js";
import { CODEX_MACOS_CLI_BINS } from "../codex-binary-layout.js";
import { canonicalMediaUrl, type MediaResignClient } from "../media-resign-client.js";
import { isTrustedMediaUrl } from "../cc-media-localize.js";
import {
  codexGoalFrame, codexGoalRpc, parseCodexThreadGoal, supportsCodexGoalProvenance, sameCodexGoalContent, matchesCodexGoalIntent,
  type CodexGoalAction, type CodexGoalCommand, type CodexGoalIntent, type CodexGoalResult, type CodexThreadGoal,
} from "./codex-thread-goal.js";

const CODEX_DESKTOP_SIDEBAR_THREAD_SOURCE = "user";

/** Resolve the cwd a phone-created thread should be started in. The desktop
 * Codex sidebar groups threads by cwd, so a thread started in "/" (the launchd
 * managed daemon's own process cwd) lands in a bucket the user never opened and
 * stays invisible in the Codex App. Expand `~`, and fall back to the home
 * directory for "/", empty, or a path that isn't an existing directory — the
 * one thing we must never send to thread/start is "/". */
function resolveThreadCwd(cwd?: string): string {
  let c = (cwd ?? "").trim();
  if (c === "~" || c.startsWith("~/")) c = path.join(os.homedir(), c.slice(1));
  try {
    if (c && c !== "/" && fs.statSync(c).isDirectory()) return c;
  } catch {
    /* missing / not a directory → fall back */
  }
  return os.homedir();
}

// ---------------------------------------------------------------------------
// Approval policy helper
// ---------------------------------------------------------------------------

type CodexApprovalPolicy = "untrusted" | "on-request" | "never";

type CodexThreadPolicyParams = {
  approvalPolicy: CodexApprovalPolicy;
  sandbox: "workspace-write" | "danger-full-access";
};

type CodexTurnPolicyParams = {
  approvalPolicy: CodexApprovalPolicy;
  sandboxPolicy?: { type: "dangerFullAccess" };
};

/**
 * Map a phone-selected approval mode to the params object spread into
 * thread/start and thread/resume.
 *
 * Approval and sandbox are independent controls in the official protocol.
 * "Full access" therefore requires BOTH approvalPolicy:"never" and
 * sandbox:"danger-full-access"; approvalPolicy alone only suppresses prompts
 * inside whatever (often workspace-only) sandbox happens to be active.
 *
 * The phone still sends its legacy "on-failure" value. Current Codex calls the
 * equivalent approval policy "untrusted", so normalize it at this boundary.
 * Undefined/unknown values keep the product's existing full-access default.
 */
export function codexThreadPolicy(
  approvalMode?: string,
): CodexThreadPolicyParams {
  switch (approvalMode) {
    case "on-request":
      return {
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
      };
    case "on-failure":
      return {
        approvalPolicy: "untrusted",
        sandbox: "workspace-write",
      };
    case "never":
    default:
      return {
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      };
  }
}

/** TurnStartParams uses a structured sandboxPolicy instead of SandboxMode.
 * Workspace-constrained modes inherit the workspace sandbox established by
 * thread/start; full access must be restated explicitly so the effective
 * permission pair persists when Codex Desktop later adopts the rollout. */
function codexTurnPolicy(approvalMode?: string): CodexTurnPolicyParams {
  const threadPolicy = codexThreadPolicy(approvalMode);
  return {
    approvalPolicy: threadPolicy.approvalPolicy,
    ...(threadPolicy.sandbox === "danger-full-access"
      ? { sandboxPolicy: { type: "dangerFullAccess" as const } }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// RPC classifier
// ---------------------------------------------------------------------------

export type RpcKind =
  "response" | "server_request" | "notification" | "unknown";

/** Classify a parsed JSON-RPC "lite" object (no jsonrpc field). */
export function classifyRpc(o: unknown): RpcKind {
  if (!o || typeof o !== "object") return "unknown";
  const r = o as Record<string, unknown>;
  if ("id" in r && ("result" in r || "error" in r)) return "response";
  if ("id" in r && "method" in r) return "server_request";
  if ("method" in r && !("id" in r)) return "notification";
  return "unknown";
}

/**
 * True only for a canonical 36-char UUID (8-4-4-4-12 hex). A Codex thread id
 * arrives back from the phone on resume; a transit glitch has been seen to drop
 * a single hex digit at a stream-chunk seam (`…b54e6c6081cc` → `…b54e6c081cc`),
 * yielding a malformed id that `thread/resume` can only answer with an opaque
 * "thread not found". Validate before resuming so the phone gets a precise,
 * self-healing error instead of a doomed resume + dead spinner.
 */
export function isCanonicalUuid(s: unknown): boolean {
  return (
    typeof s === "string" &&
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
      s,
    )
  );
}

// ---------------------------------------------------------------------------
// Binary resolver
// ---------------------------------------------------------------------------

/** Resolve the `codex` binary by absolute path (launchd PATH is minimal). On
 * Windows the npm-installed binary is a `.cmd` shim under %APPDATA%\npm —
 * spawned through engine-spawn's shell path (Node refuses bare .cmd spawns). */
type BinaryResolverEnv = Record<string, string | undefined>;

// Newer releases ship the codex desktop inside ChatGPT.app; keep the old
// Codex.app path as a fallback for machines that haven't migrated.
const CODEX_APP_BINS = [...CODEX_MACOS_CLI_BINS];

function firstExisting(candidates: string[], exists: (p: string) => boolean) {
  for (const c of candidates) {
    try {
      if (exists(c)) return c;
    } catch {
      /* keep looking */
    }
  }
  return "codex";
}

function platformJoin(platform: NodeJS.Platform, ...parts: string[]): string {
  return (platform === "win32" ? path.win32 : path.posix).join(...parts);
}

function codexCliFallbackCandidates(
  home: string,
  env: BinaryResolverEnv,
  platform: NodeJS.Platform,
): string[] {
  if (platform === "win32") {
    return [
      env.APPDATA && platformJoin(platform, env.APPDATA, "npm", "codex.cmd"),
      platformJoin(platform, home, "AppData", "Roaming", "npm", "codex.cmd"),
      platformJoin(platform, home, ".local", "bin", "codex.cmd"),
      // Official install.ps1 drop location (native .exe, no shell needed).
      platformJoin(platform, home, ".codex", "bin", "codex.exe"),
    ].filter((p): p is string => !!p);
  }
  return [
    platformJoin(platform, home, ".npm-global", "bin", "codex"),
    platformJoin(platform, home, ".local", "bin", "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ];
}

function codexStandaloneCandidates(
  home: string,
  env: BinaryResolverEnv,
  platform: NodeJS.Platform,
): string[] {
  return [
    env.NEXTING_CODEX_STANDALONE_BIN,
    platformJoin(
      platform,
      home,
      ".codex",
      "packages",
      "standalone",
      "current",
      platform === "win32" ? "codex.exe" : "codex",
    ),
  ].filter((p): p is string => !!p);
}

/** The Codex desktop app binary is macOS-only; never a candidate on win32. */
function codexAppBinCandidates(platform: NodeJS.Platform): string[] {
  return platform === "win32" ? [] : CODEX_APP_BINS;
}

function codexRunnerCandidates(
  home: string,
  env: BinaryResolverEnv,
  platform: NodeJS.Platform,
): string[] {
  return [
    env.NEXTING_CODEX_BIN,
    ...codexAppBinCandidates(platform),
    ...codexCliFallbackCandidates(home, env, platform),
  ].filter((p): p is string => !!p);
}

export function resolveCodexQueryBinFrom(opts: {
  home: string;
  env?: BinaryResolverEnv;
  exists?: (p: string) => boolean;
  platform?: NodeJS.Platform;
}): string {
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? fs.existsSync;
  const platform = opts.platform ?? process.platform;
  return firstExisting(
    [
      env.NEXTING_CODEX_QUERY_BIN,
      ...codexStandaloneCandidates(opts.home, env, platform),
      ...codexAppBinCandidates(platform),
      env.NEXTING_CODEX_BIN,
      ...codexCliFallbackCandidates(opts.home, env, platform),
    ].filter((p): p is string => !!p),
    exists,
  );
}

export function resolveCodexBinFrom(opts: {
  home: string;
  env?: BinaryResolverEnv;
  exists?: (p: string) => boolean;
  platform?: NodeJS.Platform;
}): string {
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? fs.existsSync;
  const platform = opts.platform ?? process.platform;
  return firstExisting(codexRunnerCandidates(opts.home, env, platform), exists);
}

export function resolveCodexBin(): string {
  return resolveCliForLaunch("codex");
}

export function resolveCodexQueryBin(): string {
  if (customCliPath("codex")) return resolveCliForLaunch("codex");
  return resolveCodexQueryBinFrom({ home: os.homedir() });
}

// ---------------------------------------------------------------------------
// Adapter factory
// ---------------------------------------------------------------------------

/** TUI substrings the Codex CLI prints while a turn is running (best-effort —
 * casing has varied across codex versions; the probe matches case-insensitively,
 * so these collapse, but both observed spellings are kept for documentation). */
export const CODEX_RUNNING_MARKERS = ["esc to interrupt", "Esc to interrupt"];

// See the stall-red-card comment inside createCodexAdapter.
export const CODEX_STALL_RED_CARD =
  "消息未能递交给 Codex（会话未就绪）。请重试。";

type QueuedFollowUp = {
  id: string;
  text: string;
  clientUserMessageId?: string;
  createdAt: string;
  accountEpoch?: string;
  blockedReason?: CodexAccountFailure;
};

type RuntimeState = "unknown" | "idle" | "starting" | "active";

export type CodexUserInput =
  | { type: "text"; text: string; text_elements: [] }
  | { type: "image"; url: string }
  | { type: "localImage"; path: string };


export type CodexAdapterOpts = {
  accountFollower?: CodexAccountFollower;
  /** A newly spawned official app-server must initialize its MCP clients. */
  coldStart?: boolean;
  asyncQuestionStore?: AsyncQuestionStore;
  /** Bridge-owned Cloud attachment HTTP; never the model provider transport. */
  mediaFetch?: typeof fetch;
  /** Re-signs an expired phone media URL with the bridge credential
   * (media-resign-client.ts). Omitted → expired URLs fail as before. */
  mediaRenew?: MediaResignClient["sign"];
  /** Test seam: folder of bridge-decrypted Advanced Privacy phone media. */
  e2eMediaDir?: string;
  recencyToucher?: CodexRecencyToucher;
  /** Normalized UI language of the controlling Codex Desktop app. */
  sourceLocale?: string;
  /** Liveness probe for an active turn OWNED BY ANOTHER PROCESS (Codex desktop
   * app / a terminal `codex resume` on the same thread). Our app-server child
   * never receives that process's turn/completed, so without this probe a
   * thread reconciled as externally-active latches "active" forever and every
   * phone send black-holes in queuedFollowUps (sends receipted
   * "ok=true queued" while the snapshot showed 0 running; no turn/start was
   * ever submitted). Returns "running" while the external turn demonstrably
   * lives, "idle" once it is over, "unknown" when it cannot tell. */
  externalRuntimeProbe?: (
    threadId: string,
  ) => Promise<"running" | "idle" | "unknown">;
  /** Poll cadence for `externalRuntimeProbe` (test hook; default 5s). */
  externalProbeIntervalMs?: number;
  /** Phone-selected approval mode for tool execution.
   *  - "on-request": Codex asks when it wants to leave the workspace sandbox
   *  - "on-failure": legacy phone value, normalized to Codex "untrusted"
   *  - "never" (default): full-access, no interruptions
   *  Omitted on a new thread → full-access product default.
   *  Omitted on resume → preserve that thread's persisted permissions. */
  approvalMode?: string;
  /** Phone-selected reasoning effort applied at the first turn (and subsequent
   *  turns until overridden by cc_set_model). Official Sol levels include
   *  xhigh / max / ultra; unknown values are ignored. */
  effort?: string;
  /** Phone-selected model applied at the first turn (and subsequent turns until
   *  overridden by cc_set_model). Forwarded as TurnStartParams.model; Codex
   *  validates the value — any non-empty string is forwarded unchanged. Only
   *  applies to new-session attach (the spawn path); ignored on resume. */
  model?: string;
  /** Official Fast mode. "priority" = Fast, "default" = Standard. */
  serviceTier?: string;
};

const MARKDOWN_IMAGE_RE =
  /!\[[^\]\n]*(?:\\.[^\]\n]*)*\]\((https?:\/\/[^\s)]+)\)/g;
// Phone images in Markdown: trusted Cloud media (plaintext mode) or the
// protected local copy the bridge materialized for Advanced Privacy Mode.
const MARKDOWN_TURN_IMAGE_RE =
  /!\[[^\]\n]*(?:\\.[^\]\n]*)*\]\(((?:https?|file):\/\/[^\s)]+)\)/g;
/** Where `materializePhoneMediaReferences` writes decrypted phone media. */
export const CODEX_E2E_MEDIA_DIR = path.join(bridgeStateDir(os.homedir()), "e2e-media");

/** A bridge-materialized E2E phone image: only a direct child of the
 * protected media directory, never an arbitrary path from message text. */
function e2eLocalImagePath(value: string, dir: string): string | null {
  if (!value.startsWith("file://")) return null;
  let filePath: string;
  try { filePath = fileURLToPath(value); } catch { return null; }
  const resolved = path.resolve(filePath);
  return path.dirname(resolved) === path.resolve(dir) ? resolved : null;
}

function textInput(text: string): CodexUserInput {
  return { type: "text", text, text_elements: [] };
}

// codex app-server REJECTS remote image URLs in turn input ("remote image
// URLs are not supported; use an inline data URL instead"), which failed the
// WHOLE turn whenever the phone sent a photo (message stuck at "Not
// delivered"). Trusted media URLs are therefore downloaded up-front
// (prefetchTurnMedia, awaited by the session-runner send chain BEFORE
// encodeUserTurn buffers/queues the content) and swapped to data URLs at
// line-build time. Module-scoped so buffered turns, queued follow-ups and
// retries — which rebuild lines long after the send — hit the same cache.
const MEDIA_DATA_URL_CACHE = new Map<string, string>();
const MEDIA_CACHE_MAX = 16;
// Per-image cap. codex app-server takes images as inline data URLs inside one
// JSON-RPC line (Desktop forwards the same line over its IPC bus); a larger
// image is refused with `media_too_large` so the phone can say why instead of
// reading it as a download failure. Phones send photos as ≤1600px JPEG.
export const CODEX_MEDIA_MAX_BYTES = 5 * 1024 * 1024;
const MEDIA_FETCH_TIMEOUT_MS = 15_000;

/** Why a phone image could not be handed to Codex: the `send_receipt` error
 * (→ Cloud intent `failureCode` → the phone's reason line). Both are proven
 * unsent. `attachment_unavailable` is the code every Mac Agent bridge uses for
 * an image it could not read, so phones already explain it. */
export type CodexMediaFailureCode = "attachment_unavailable" | "media_too_large";

// Last fetch failure per canonical key, per cache (a failed image is absent
// from the cache itself). Cleared when the same object later downloads.
const MEDIA_FAILURES = new WeakMap<Map<string, string>, Map<string, CodexMediaFailureCode>>();

function mediaFailures(cache: Map<string, string>): Map<string, CodexMediaFailureCode> {
  let failures = MEDIA_FAILURES.get(cache);
  if (!failures) {
    failures = new Map();
    MEDIA_FAILURES.set(cache, failures);
  }
  return failures;
}

// Entries are keyed by the object's canonical URL (only `sig`/`exp` removed;
// variant params such as `dim=` stay, so a thumbnail never answers for the
// full image), so a re-signed URL for the same object — a phone retry, or a
// bridge renewal — hits the bytes already downloaded.
function canonicalMediaKey(url: string): string {
  return canonicalMediaUrl(url) ?? url;
}

function cachedMediaDataUrl(cache: Map<string, string>, url: string): string | undefined {
  return cache.get(canonicalMediaKey(url)) ?? cache.get(url);
}

/** Pinned keys belong to turns still buffered/queued in an adapter: evicting
 * them would fail that turn when it is rebuilt after its signature expired. */
export type CodexMediaPin = (canonicalKey: string) => boolean;

function cacheMediaDataUrl(
  url: string,
  dataUrl: string,
  cache = MEDIA_DATA_URL_CACHE,
  isPinned?: CodexMediaPin,
) {
  const key = canonicalMediaKey(url);
  cache.delete(key);
  if (cache.size >= MEDIA_CACHE_MAX) {
    for (const candidate of cache.keys()) {
      if (isPinned?.(candidate)) continue;
      cache.delete(candidate);
      break;
    }
  }
  cache.set(key, dataUrl);
  mediaFailures(cache).delete(key);
}

/** Canonical keys of every trusted media image in `content`. */
export function codexContentMediaKeys(content: string): string[] {
  const keys: string[] = [];
  for (const match of content.matchAll(MARKDOWN_IMAGE_RE)) {
    if (isTrustedMediaUrl(match[1])) keys.push(canonicalMediaKey(match[1]));
  }
  return keys;
}

/** The bridge's control HTTP budget refuses a request instead of queueing it
 * (`network_http_budget_exhausted`). That is a momentary admission refusal,
 * not a failed download: wait for a slot within the same deadline. */
const MEDIA_BUDGET_RETRY_MS = 250;

type MediaFetchOutcome = { dataUrl: string } | { failure: CodexMediaFailureCode };

async function fetchMediaAsDataUrl(url: string, fetchImpl: typeof fetch): Promise<MediaFetchOutcome> {
  const deadline = Date.now() + MEDIA_FETCH_TIMEOUT_MS;
  for (;;) {
    try {
      return await fetchMediaOnce(url, fetchImpl, deadline);
    } catch (error) {
      const refused = error instanceof Error && error.message === "network_http_budget_exhausted";
      if (!refused || Date.now() + MEDIA_BUDGET_RETRY_MS >= deadline) {
        return { failure: "attachment_unavailable" };
      }
      await new Promise((resolve) => setTimeout(resolve, MEDIA_BUDGET_RETRY_MS));
    }
  }
}

async function fetchMediaOnce(url: string, fetchImpl: typeof fetch, deadline: number): Promise<MediaFetchOutcome> {
  const res = await fetchImpl(url, {
    signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
  });
  if (!res.ok) {
    await res.body?.cancel();
    return { failure: "attachment_unavailable" };
  }
  const mime = (res.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!mime.startsWith("image/")) {
    await res.body?.cancel();
    return { failure: "attachment_unavailable" };
  }
  if (Number(res.headers.get("content-length")) > CODEX_MEDIA_MAX_BYTES) {
    await res.body?.cancel();
    return { failure: "media_too_large" };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength === 0) return { failure: "attachment_unavailable" };
  if (buf.byteLength > CODEX_MEDIA_MAX_BYTES) return { failure: "media_too_large" };
  return { dataUrl: `data:${mime};base64,${buf.toString("base64")}` };
}

/** Download every trusted media image referenced by `content` into the data-URL
 * cache. Never throws; failed downloads remain uncached with their failure
 * code (`codexContentMediaFailure`). Private-transport
 * adapters reject unresolved media with a failed receipt at dispatch; legacy
 * direct callers retain their original text fallback. */
export async function prefetchCodexTurnMedia(
  content: string,
  fetchImpl: typeof fetch = fetch,
  cache = MEDIA_DATA_URL_CACHE,
  opts: {
    /** Fresh signature for an expired phone URL (bridge credential). */
    renew?: MediaResignClient["sign"];
    /** Keys of turns still waiting in the adapter (never evicted). */
    isPinned?: CodexMediaPin;
  } = {},
): Promise<void> {
  const pending = new Map<string, string>();
  for (const match of content.matchAll(MARKDOWN_IMAGE_RE)) {
    const url = match[1];
    const key = canonicalMediaKey(url);
    if (isTrustedMediaUrl(url) && !cachedMediaDataUrl(cache, url) && !pending.has(key)) {
      pending.set(key, url);
    }
  }
  const thisTurn = new Set(codexContentMediaKeys(content));
  const isPinned: CodexMediaPin = (key) => thisTurn.has(key) || (opts.isPinned?.(key) ?? false);
  // One download at a time: the bridge's control HTTP budget is two slots,
  // shared with heartbeats and control calls. Parallel downloads of three
  // photos refused the third and failed the whole message.
  for (const [key, url] of pending) {
    let outcome = await fetchMediaAsDataUrl(url, fetchImpl);
    if ("failure" in outcome && outcome.failure !== "media_too_large" && opts.renew) {
      // A retried / re-queued turn can carry a signature that expired while
      // it waited. Re-sign the same object with the bridge credential.
      // Only a fresh signature for the SAME object on a Nexting host is used.
      const fresh = await opts.renew(url).catch(() => null);
      if (fresh && fresh !== url && isTrustedMediaUrl(fresh) && canonicalMediaKey(fresh) === key) {
        outcome = await fetchMediaAsDataUrl(fresh, fetchImpl);
      }
    }
    if ("dataUrl" in outcome) cacheMediaDataUrl(url, outcome.dataUrl, cache, isPinned);
    else mediaFailures(cache).set(key, outcome.failure);
  }
}

/** Test hook: seed/clear the media cache without network. */
export function _setCachedMediaDataUrl(url: string, dataUrl: string | null) {
  if (dataUrl === null) MEDIA_DATA_URL_CACHE.delete(canonicalMediaKey(url));
  else cacheMediaDataUrl(url, dataUrl);
}

/** The receipt code for the first phone image in `content` that cannot be
 * handed to Codex, or null when every image is ready. `media_too_large` wins
 * when any image was proven over `CODEX_MEDIA_MAX_BYTES`; every other miss
 * (download failed, expired link, decrypted copy gone) is
 * `attachment_unavailable`. Such a turn must fail, never send the URL. */
export function codexContentMediaFailure(
  content: string,
  cache: Map<string, string>,
  e2eDir = CODEX_E2E_MEDIA_DIR,
): CodexMediaFailureCode | null {
  let failure: CodexMediaFailureCode | null = null;
  for (const match of content.matchAll(MARKDOWN_TURN_IMAGE_RE)) {
    let code: CodexMediaFailureCode | null = null;
    if (isTrustedMediaUrl(match[1])) {
      if (!cachedMediaDataUrl(cache, match[1])) {
        code = MEDIA_FAILURES.get(cache)?.get(canonicalMediaKey(match[1])) ?? "attachment_unavailable";
      }
    } else {
      const local = e2eLocalImagePath(match[1], e2eDir);
      if (local !== null && !fs.existsSync(local)) code = "attachment_unavailable";
    }
    if (code === "media_too_large") return code;
    failure = code ?? failure;
  }
  return failure;
}

/** True when `content` references trusted private media that is not in `cache`
 * (download failed / too large). Such a turn must fail, never send the URL. */
export function codexContentHasUnresolvedMedia(
  content: string,
  cache: Map<string, string>,
  e2eDir = CODEX_E2E_MEDIA_DIR,
): boolean {
  return codexContentMediaFailure(content, cache, e2eDir) !== null;
}

export function codexInputFromContent(
  content: string,
  cache = MEDIA_DATA_URL_CACHE,
  e2eDir = CODEX_E2E_MEDIA_DIR,
): CodexUserInput[] {
  const inputs: CodexUserInput[] = [];
  let cursor = 0;

  for (const match of content.matchAll(MARKDOWN_TURN_IMAGE_RE)) {
    let image: CodexUserInput | null = null;
    if (isTrustedMediaUrl(match[1])) {
      // Only a cached data URL may become an image input — a remote URL would
      // error the whole turn. Uncached (download failed / >5MB / edited-in after
      // prefetch): leave the markdown in the surrounding text instead.
      const dataUrl = cachedMediaDataUrl(cache, match[1]);
      if (dataUrl) image = { type: "image", url: dataUrl };
    } else {
      // Same shape the Codex Desktop composer uses for a local picture.
      const local = e2eLocalImagePath(match[1], e2eDir);
      if (local && fs.existsSync(local)) image = { type: "localImage", path: local };
    }
    if (!image) continue;
    const index = match.index ?? 0;
    const before = content.slice(cursor, index).trim();
    if (before) inputs.push(textInput(before));
    inputs.push(image);
    cursor = index + match[0].length;
  }

  const rest = content.slice(cursor).trim();
  if (rest) inputs.push(textInput(rest));
  return inputs.length > 0 ? inputs : [textInput(content)];
}

/** Per-session stateful adapter for `codex app-server` JSON-RPC over stdio. */
export function createCodexAdapter(opts: CodexAdapterOpts = {}): EngineAdapter {
  const mediaCache = opts.mediaFetch ? new Map<string, string>() : MEDIA_DATA_URL_CACHE;
  const controlRegistry = createCodexControlRegistry();
  const asyncQuestionStore = opts.asyncQuestionStore ?? defaultAsyncQuestionStore();
  const asyncOutcomes = new Map<string, AsyncQuestionOutcome>();
  const asyncOutcome = (controlId: string) => asyncOutcomes.get(controlId) ?? asyncQuestionStore.get(controlId);
  function persistAsyncOutcome(controlId: string, outcome: AsyncQuestionOutcome): boolean {
    // Retain process-local truth even if the journal cannot be flushed. A
    // failed pre-dispatch journal write must never permit a native write.
    asyncOutcomes.set(controlId, outcome);
    try { asyncQuestionStore.set(controlId, outcome); return true; }
    catch { return false; }
  }
  function reopenAsyncOutcome(controlId: string): boolean {
    try { asyncQuestionStore.reopen(controlId); asyncOutcomes.delete(controlId); return true; }
    catch { asyncOutcomes.set(controlId, "unconfirmed"); return false; }
  }
  const asyncControls = new Map<string, AsyncQuestionControl>();
  const asyncItems = new Map<string, Record<string, unknown>>();
  // Native item identity is shared with canonical history. Publish cumulative
  // snapshots, as Desktop does, so stream replay cannot append the same ink twice.
  const liveAgentMessages = new Map<string, string>();
  const liveItemPositions = new Map<string, number>();
  let asyncBatch: AsyncQuestionControl[] = [];
  let asyncBatchKey: string | null = null;
  let asyncRuntimeRevision = 0;
  const settledAsyncRpcIds = new Set<number>();
  const asyncReplies = new Map<number, { controlId: string; threadId: string; turnId: string | null; kind: "start" | "steer"; revision: number; responseId?: string; timer: ReturnType<typeof setTimeout> }>();
  // Thread goal mirror. `undefined` means
  // no runtime answer yet; goal requests never reach the generic error path.
  type GoalReply =
    | { kind: "seed" }
    | { kind: "autoClear"; revision: number }
    | { kind: "action"; revision: number; action: CodexGoalAction; target: CodexThreadGoal; objective?: string; settle: (result: CodexGoalResult) => void; timer: ReturnType<typeof setTimeout> };
  const goalReplies = new Map<number, GoalReply>();
  let goal: CodexThreadGoal | null | undefined;
  let goalContentRevision = 0;
  let completedGoal: CodexThreadGoal | null = null;
  let goalSupported = true;
  let goalProvenance = false;

  const selectedThreadPolicy = codexThreadPolicy(opts.approvalMode);
  const selectedTurnPolicy = codexTurnPolicy(opts.approvalMode);
  const hasExplicitApprovalMode =
    opts.approvalMode === "on-request" ||
    opts.approvalMode === "on-failure" ||
    opts.approvalMode === "never";
  // New threads get the product default (完全访问) when the phone omits a
  // mode. Managed resume must restate that pair: omitting approvalPolicy
  // does NOT inherit Desktop's never+danger-full-access — Codex falls
  // through to on-request / workspace-write and the phone shows 需要确认.
  let activeThreadPolicy: Partial<CodexThreadPolicyParams> =
    selectedThreadPolicy;
  let activeTurnPolicy: Partial<CodexTurnPolicyParams> = selectedTurnPolicy;
  let threadId: string | null = null;
  let resumeId: string | undefined;
  // thread/start (no resume) may snapshot a running task with no user input.
  // That is not an external writer — create-turn must still flush as this
  // thread's first turn instead of waiting on the idle probe.
  let startedAsNew = false;
  // Phone-provided cwd for a NEW thread, captured in command() and passed into
  // thread/start so the desktop Codex sidebar groups the session under the real
  // project (it groups by cwd). Without it the daemon's own "/" cwd is used and
  // the phone-created session never shows up in the Codex App.
  let startCwd: string | undefined;
  let nextId = 0;
  let nextQueueId = 0;
  let eventSink: ((frame: TranslatedFrame) => void) | null = null;
  // Fix 1: guard against re-firing handshake on any future response with userAgent
  let handshakeDone = false;
  let initializeRequestId: number | null = null;
  let threadRequest: { id: number; resumeId?: string } | null = null;
  let isolatedRuntime = false;
  type ConfigAdmission = { id: number; kind: "thread/read" | "config/read"; cwd?: string; timer: ReturnType<typeof setTimeout> };
  let configAdmission: ConfigAdmission | null = null;
  let configAdmissionFailed = false;
  const settledConfigAdmissions = new Set<number>();
  // Fix 2: buffer user turns sent before threadId is known
  let io: AdapterIO | null = null;
  type BufferedTurn = {
    content: string;
    requestId?: string;
    timer: ReturnType<typeof setTimeout> | null;
    accountEpoch?: string;
  };
  const pendingTurns: BufferedTurn[] = [];
  // Send-receipt tracking: every phone send that carries a requestId must
  // resolve to exactly one `send_receipt` event — ok on the engine's
  // turn/start ACK, ok+queued when parked in the follow-up queue, failed on
  // engine error or timeout. Without this, a send that dies between "bridge
  // received it" and "engine accepted it" is a silent black hole while the
  // phone shows 已发送.
  const SEND_ACK_TIMEOUT_MS = 15_000;
  // The warm daemon has a short recovery budget. A fresh official app-server
  // also initializes MCP clients, so its first thread can legitimately take
  // longer. Cloud may mark the receipt unconfirmed meanwhile; the same intent
  // settles on the eventual ACK, without a second dispatch.
  // The spawn site reports a fresh stdio app-server (`noteColdStart`) even when
  // the standalone package exists, e.g. after the daemon could not be restored.
  let newSessionReadyTimeoutMs = opts.coldStart ? 60_000 : 6_000;
  // An existing thread is not ready until thread/resume ACKs. Large rollouts
  // (90MB+) legitimately take longer than the 15s turn ACK budget to load.
  // The timer only ever produces a retryable failure receipt — it never
  // declares the thread ready.
  const RESUME_READY_TIMEOUT_MS = 60_000;
  type InflightSend = {
    requestId: string;
    timer: ReturnType<typeof setTimeout>;
  };
  // At most ONE send is ever awaiting its ACK: submitting a turn flips
  // runtimeState to "starting", so every subsequent send diverts to
  // queuedFollowUps (receipted as queued) until this resolves.
  let inflightSend: InflightSend | null = null;
  // Per-thread runtime truth. `active` is set only by app-server turn events or
  // turn/start ACKs; `starting` is the bridge-owned guard after we submit
  // turn/start and before app-server returns a turn id. A resumed thread begins
  // as `unknown`, so phone input waits for thread/resume/read data instead of
  // starting a second turn against an already-running desktop session.
  let runtimeState: RuntimeState = "unknown";
  // Hold thread/resume while an external Desktop/CLI turn is still running.
  // Sending is always this managed app-server; a second writer mid-turn
  // forks JSONL. Queue on the bridge, resume only after the probe is idle.
  // `released`: probe/watch cleared, thread/resume about to be written.
  // `resuming`: thread/resume written, waiting for ITS response — the only
  // authoritative proof this app-server adopted the thread. A jsonl-probe idle
  // is not that proof (turn/start → engine_error, user line lost).
  // `failed`: thread/resume was rejected; the next phone send re-resumes.
  type ResumeHold =
    | "none"
    | "checking"
    | "held"
    | "released"
    | "resuming"
    | "failed";
  let resumeHold: ResumeHold = "none";
  let activeTurnId: string | null = null;
  let activeNotificationRequestId: string | undefined;
  const observationGenerationId = randomUUID();
  const observation = (turnId: string | null, status: string): TranslatedFrame => ({ type: "event", kind: "codex_observation", payload: { observationState: "observing", generationId: observationGenerationId, connectionEpoch: 0, status, ...(turnId ? { turnId, ...(status === "running" ? { activeTurnId: turnId } : {}) } : {}) } });
  // Phone-selected model / reasoning effort (official /model semantics). Codex
  // has no live "set model" wire call: TurnStartParams carries top-level `model`
  // and `effort` overrides that persist "for this turn and subsequent turns"
  // (verified against codex 0.142 app-server generate-json-schema —
  // TurnStartParams.model / .effort). We stash them here and stamp every
  // turn/start until the phone changes them.
  // model: seeded from opts.model on new-session attach; effort is validated.
  const VALID_EFFORTS = new Set([
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
  ]);
  const VALID_SERVICE_TIERS = new Set(["default", "priority"]);
  let pendingModel: string | undefined =
    opts.model && typeof opts.model === "string" && opts.model.trim()
      ? opts.model.trim()
      : undefined;
  let pendingEffort: string | undefined =
    opts.effort && VALID_EFFORTS.has(opts.effort) ? opts.effort : undefined;
  let pendingServiceTier: string | undefined =
    opts.serviceTier && VALID_SERVICE_TIERS.has(opts.serviceTier)
      ? opts.serviceTier
      : undefined;
  const queuedFollowUps: QueuedFollowUp[] = [];
  let systemInitThreadId: string | null = null;
  // Codex-owned "current activity" latch that drives the phone's state bar
  // (`activity_status` → iOS `CodexSessionModel.activityState`). Emit when the
  // official key (phase|summary|count) changes so file A → file B is not
  // dropped, but identical repeats (text deltas) still collapse.
  let lastActivityKey: string | null = null;
  /** Live official summary text, keyed by itemId:summaryIndex. */
  const liveReasoningSummaries = new Map<string, string>();
  let activeTurnHadAgentOutput = false;
  let lastRetryableStreamError: string | null = null;
  // Credential-death latch: emit exactly ONE auth_expired frame per primary
  // authentication failure episode. Auxiliary MCP startup failures do not
  // arm it; a fresh submit after re-login re-arms the detector.
  let authExpiredLatched = false;
  // External-turn watch: set when runtimeState==="active" came from a thread
  // snapshot (reconcile) rather than our own turn/start — that turn belongs to
  // another process and will never send US a turn/completed. While in that
  // state we poll opts.externalRuntimeProbe and heal to idle (draining the
  // follow-up queue) once the external turn is over. `ownsActiveTurn` flips
  // true on our own turn/start ACK / turn/started, which disarms the watch.
  let ownsActiveTurn = false;
  let ownedStopFence: (threadId: string) => boolean = () => false;
  let externalProbeTimer: ReturnType<typeof setTimeout> | null = null;
  let externalIdleStreak = 0;
  const EXTERNAL_PROBE_INTERVAL_MS = opts.externalProbeIntervalMs ?? 5_000;
  // Two consecutive idle verdicts before healing: a single "idle" can be a
  // sampling artifact between the external turn's items (rollout write gaps).
  const EXTERNAL_IDLE_CONFIRMATIONS = 2;

  // ACK timeout heals UI/queue state, but is not evidence that execution ended.
  // Keep this independent fence until a correlated live turn completes.
  let accountTurnUnconfirmed = false;
  let accountThreadReady = false;
  let queueRestored = false;
  const account = opts.accountFollower ? new CodexRuntimeAccount(opts.accountFollower, {
    write: message => io?.write(line(message)),
    busy: () => runtimeState === "active" || runtimeState === "starting",
    ready: () => {
      eventSink?.({ type: "event", kind: "account_status", payload: { state: "ready" } });
      if (!io) return;
      if (!accountThreadReady) { if (!threadRequest) for (const frame of writeThreadHandshake(io)) eventSink?.(frame); }
      else { flushPendingTurns(); if (runtimeState === "idle") drainOneQueuedFollowUp(); emitQueueStatus(); }
    },
    changed: () => { pauseStaleQueue(); },
    failure: code => {
      for (const item of queuedFollowUps) item.blockedReason ??= code;
      persistQueue();
      emitQueueStatus();
      eventSink?.({ type: "event", kind: "account_status", payload: { state: "blocked", reason: code } });
      for (const pending of pendingTurns.splice(0)) {
        if (pending.timer) clearTimeout(pending.timer);
        rejectAccountSend(code, pending.requestId);
      }
    },
  }) : null;

  function rejectAccountSend(code: CodexAccountFailure, requestId?: string): void {
    if (requestId && inflightSend?.requestId === requestId) { clearTimeout(inflightSend.timer); inflightSend = null; }
    emitSendReceipt(requestId, false, { error: code, safeToRetry: true });
    eventSink?.({ type: "event", kind: "account_status", payload: { state: "blocked", reason: code, requestId, delivery: "not_dispatched", safeToRetry: true, automaticRetry: false } });
  }
  function pauseStaleQueue(): void {
    if (!account) return;
    let changed = false;
    for (const item of queuedFollowUps) if (!item.blockedReason && item.accountEpoch !== account.epoch()) {
      item.blockedReason = "codex_account_changed"; changed = true;
    }
    if (changed) { persistQueue(); emitQueueStatus(); }
  }
  function accountAllowsSend(requestId?: string, epoch?: string): boolean {
    if (!account) return true;
    account.ensure();
    const reason = account.check(epoch);
    if (!reason) return true;
    rejectAccountSend(reason, requestId);
    return false;
  }

  function id() {
    return nextId++;
  }

  function line(obj: unknown): string {
    return JSON.stringify(obj) + "\n";
  }

  function queueItem(
    text: string,
    clientUserMessageId?: string,
  ): QueuedFollowUp {
    nextQueueId += 1;
    return {
      id: `q${nextQueueId}`,
      text,
      ...(clientUserMessageId ? { clientUserMessageId } : {}),
      createdAt: new Date().toISOString(),
      ...(account ? { accountEpoch: account.epoch() } : {}),
    };
  }

  function sendLog(msg: string) {
    process.stderr.write(`[codex-adapter] ${msg}\n`);
  }

  const ownedStop = createCodexOwnedStop((result) => {
    sendLog(`owned_stop reason=${result.reason} requested=${result.requested} acknowledged=${result.acknowledged} process_exit=${result.processExit}`);
    if (runtimeState === "idle") {
      drainOneQueuedFollowUp();
      emitQueueStatus();
    }
  });

  function resultErrorFrame(message: string): TranslatedFrame {
    return {
      type: "event",
      kind: "result_error",
      payload: { errors: [message] },
    };
  }

  /**
   * One `auth_expired` frame per credential-death episode. Cloud treats the
   * kind as turn-terminal (ends mac_agent_wait immediately instead of timing
   * out); the phone paints 「Codex 账号登录已失效 · 重新登录」. The payload
   * message is diagnostic only — consumers must key on the kind, never parse
   * the text (E2E encrypts payload fields anyway).
   */
  function authExpiredFrame(evidence: string, requestId = activeNotificationRequestId ?? inflightSend?.requestId): TranslatedFrame | null {
    if (authExpiredLatched) return null;
    authExpiredLatched = true;
    account?.authenticationFailed();
    sendLog(`auth_expired evidence=${evidence.slice(0, 160)}`);
    return {
      type: "event",
      kind: "auth_expired",
      payload: { engine: "codex", message: evidence.slice(0, 300), reason: account?.check() ?? "codex_login_required", delivery: ownsActiveTurn || activeTurnId ? "accepted" : "unknown", automaticRetry: false, ...(activeTurnId ? { turnId: activeTurnId } : {}), ...(requestId ? { requestId } : {}) },
    };
  }

  function emitSendReceipt(
    requestId: string | undefined,
    ok: boolean,
    extra: { queued?: boolean; steered?: boolean; error?: string; safeToRetry?: boolean } = {},
  ) {
    if (!requestId) return;
    const allowedErrors = new Set([
      ...CODEX_ACCOUNT_FAILURES,
      "attachment_unavailable",
      "desktop_submit_failed",
      "desktop_thread_not_open",
      "engine_error",
      "media_too_large",
      "session_not_ready_timeout",
      "selfhost_codex_config_unavailable",
      "turn_ack_timeout",
    ]);
    const safeError = extra.error
      ? allowedErrors.has(extra.error)
        ? extra.error
        : "engine_error"
      : undefined;
    sendLog(
      `send_receipt ${requestId} ok=${ok}` +
        (extra.queued ? " queued" : "") +
        (extra.steered ? " steered" : "") +
        (safeError ? ` error=${safeError}` : ""),
    );
    eventSink?.({
      type: "event",
      kind: "send_receipt",
      payload: {
        requestId,
        ok,
        ...(ok && !extra.queued && activeTurnId ? { turnId: activeTurnId } : {}),
        ...(extra.queued ? { queued: true } : {}),
        ...(extra.steered ? { steered: true } : {}),
        ...(safeError ? { error: safeError } : {}),
        ...(!ok && extra.safeToRetry === true ? { safeToRetry: true } : {}),
      },
    });
  }

  /** Arm the ACK watchdog for the turn we are about to submit. Resolved by the
   * engine's turn/start ACK; failed by engine error or timeout. */
  function trackInflightSend(requestId: string | undefined) {
    if (!requestId) return;
    // A fresh submit is the user's retry — possibly after re-login. Re-arm
    // the credential-death detector so a still-revoked token re-reports.
    authExpiredLatched = false;
    const entry: InflightSend = {
      requestId,
      timer: setTimeout(() => {
        if (inflightSend !== entry) return;
        inflightSend = null;
        accountTurnUnconfirmed = true;
        // The submit stamped runtimeState "starting"; a never-ACKed turn would
        // leave it stuck, so the user's retry would divert to queuedFollowUps
        // and get a false ok+queued receipt into a queue that only drains on
        // turn/completed — which a dead engine never sends. Heal to idle so the
        // retry submits a fresh turn/start (mirrors the engine-error handler).
        runtimeState = "idle";
        activeTurnId = null;
        emitSendReceipt(requestId, false, { error: "turn_ack_timeout" });
        eventSink?.(
          resultErrorFrame(
            "消息已递交，但 Codex 引擎尚未确认接收。正在等待记录确认，请勿重复发送。",
          ),
        );
      }, SEND_ACK_TIMEOUT_MS),
    };
    // Defensive: the "starting" runtime guard makes a second concurrent tracked
    // send unreachable today, but never leak a prior timer if that ever changes.
    if (inflightSend) clearTimeout(inflightSend.timer);
    inflightSend = entry;
  }

  function resolveInflightSend() {
    const s = inflightSend;
    if (!s) return;
    inflightSend = null;
    clearTimeout(s.timer);
    activeNotificationRequestId = s.requestId;
    emitSendReceipt(s.requestId, true);
  }

  function failAllTrackedSends(error: string) {
    if (inflightSend) {
      clearTimeout(inflightSend.timer);
      emitSendReceipt(inflightSend.requestId, false, { error: "engine_error" });
      inflightSend = null;
    }
    for (const p of pendingTurns.splice(0)) {
      if (p.timer) clearTimeout(p.timer);
      emitSendReceipt(p.requestId, false, { error: "engine_error" });
    }
  }

  function persistQueue(): boolean {
    return !account || Boolean(threadId && opts.accountFollower?.saveQueue(threadId, queuedFollowUps));
  }
  function enqueueTurn(content: string, requestId?: string, expectedEpoch = account?.epoch()): void {
    if (account && expectedEpoch !== account.epoch()) { rejectAccountSend("codex_account_changed", requestId); return; }
    const item = queueItem(content, requestId);
    queuedFollowUps.push(item);
    if (!persistQueue()) {
      queuedFollowUps.pop();
      rejectAccountSend("codex_account_unverified", requestId);
      return;
    }
    emitSendReceipt(requestId, true, { queued: true });
  }
  function emitQueueStatus() {
    eventSink?.({
      type: "event",
      kind: "queue_status",
      payload: {
        items: queuedFollowUps.map((item, index) => ({
          id: item.id,
          text: item.text,
          createdAt: item.createdAt,
          position: index,
          ...(item.blockedReason ? { blockedReason: item.blockedReason, paused: true, canResume: runtimeState === "idle" && !account?.check() } : {}),
        })),
        activeTurnId,
        canSteer: activeTurnId != null && (!account || !account.check()),
      },
    });
  }

  function rejectMissingMedia(content: string, requestId?: string): boolean {
    if (!opts.mediaFetch) return false;
    const failure = codexContentMediaFailure(content, mediaCache, opts.e2eMediaDir);
    if (!failure) return false;
    if (requestId && inflightSend?.requestId === requestId) {
      clearTimeout(inflightSend.timer);
      inflightSend = null;
    }
    // Rejected before turn/start: proven unsent, so Cloud records it safe to
    // retry and the phone shows the reason from the code on the red card.
    emitSendReceipt(requestId, false, { error: failure, safeToRetry: true });
    return true;
  }

  // Fix 2: shared helper so encodeUserTurn and the flush path produce identical lines
  function buildTurnLine(
    content: string,
    clientUserMessageId?: string,
    rpcId = id(),
  ): string {
    return line({
      id: rpcId,
      method: "turn/start",
      params: {
        threadId,
        input: codexInputFromContent(content, mediaCache, opts.e2eMediaDir),
        ...(clientUserMessageId ? { clientUserMessageId } : {}),
        ...activeTurnPolicy,
        ...(pendingModel ? { model: pendingModel } : {}),
        ...(pendingEffort ? { effort: pendingEffort } : {}),
        ...(pendingServiceTier ? { serviceTier: pendingServiceTier } : {}),
      },
    });
  }

  function buildSteerLine(
    content: string,
    clientUserMessageId?: string,
  ): string {
    if (!accountAllowsSend(clientUserMessageId)) return "";
    if (rejectMissingMedia(content, clientUserMessageId)) return "";
    return line({
      id: id(),
      method: "turn/steer",
      params: {
        threadId,
        expectedTurnId: activeTurnId,
        input: codexInputFromContent(content, mediaCache, opts.e2eMediaDir),
        ...(clientUserMessageId ? { clientUserMessageId } : {}),
        ...(pendingModel ? { model: pendingModel } : {}),
        ...(pendingEffort ? { effort: pendingEffort } : {}),
        ...(pendingServiceTier ? { serviceTier: pendingServiceTier } : {}),
      },
    });
  }

  function buildBusyTurnLine(
    content: string,
    clientUserMessageId?: string,
  ): string {
    if (!accountAllowsSend(clientUserMessageId)) return "";
    if (rejectMissingMedia(content, clientUserMessageId)) return "";
    // We are submitting our own turn — the external-turn watch (if armed) no
    // longer describes the active turn.
    stopExternalTurnWatch();
    runtimeState = "starting";
    activeTurnId = null;
    return buildTurnLine(content, clientUserMessageId);
  }

  function writeBusyTurn(content: string, clientUserMessageId?: string): boolean {
    if (!io) return false;
    const outgoing = buildBusyTurnLine(content, clientUserMessageId);
    if (!outgoing) return false;
    io.write(outgoing);
    return true;
  }

  function runtimeIsBusy(): boolean {
    return ownedStop.isStopping || runtimeState === "starting" || runtimeState === "active";
  }

  function turnStatusString(turn: Record<string, unknown>): string {
    return typeof turn.status === "string" ? turn.status.toLowerCase() : "";
  }

  function turnLooksActive(turn: Record<string, unknown>): boolean {
    const status = turnStatusString(turn);
    if (
      status === "running" ||
      status === "in_progress" ||
      status === "inprogress" ||
      status === "active"
    ) {
      return true;
    }
    if (
      status === "completed" ||
      status === "failed" ||
      status === "cancelled" ||
      status === "canceled" ||
      status === "aborted"
    ) {
      return false;
    }
    // No explicit status. We deliberately do NOT infer "active" from bare
    // timestamps (startedAt present, completedAt absent): a genuinely-COMPLETED
    // thread, when resumed, can arrive with startedAt set and no completedAt /
    // no terminal status in the snapshot. Trusting that fallback made the bridge
    // mark the resumed thread phantom-active, so the phone's next message was
    // silently diverted into the follow-up queue (runtimeIsBusy) and steering it
    // failed with the app-server's "no active turn to steer". A truly running
    // turn is reported with an explicit running status (handled above), so
    // requiring that here is the reliable signal; the rare case of a resume
    // snapshot that omits it is self-corrected by the engine (a turn/start
    // against a real active turn is rejected and surfaced) rather than by
    // guessing from timestamps.
    return false;
  }

  function activeTurnFromThread(
    thread: Record<string, unknown>,
  ): string | null {
    const turns = Array.isArray(thread.turns)
      ? (thread.turns as Record<string, unknown>[])
      : [];
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const turn = turns[i];
      if (!turn || typeof turn !== "object") continue;
      if (!turnLooksActive(turn)) continue;
      return typeof turn.id === "string" ? turn.id : null;
    }
    return null;
  }

  function stopExternalTurnWatch() {
    if (externalProbeTimer) {
      clearTimeout(externalProbeTimer);
      externalProbeTimer = null;
    }
    externalIdleStreak = 0;
  }

  function scheduleExternalTurnProbe() {
    if (!opts.externalRuntimeProbe) return;
    if (externalProbeTimer || threadId === null) return;
    externalProbeTimer = setTimeout(() => {
      void runExternalTurnProbe();
    }, EXTERNAL_PROBE_INTERVAL_MS);
    externalProbeTimer.unref?.();
  }

  async function runExternalTurnProbe() {
    externalProbeTimer = null;
    const tid = threadId;
    if (tid === null || runtimeState !== "active" || ownsActiveTurn) return;
    let verdict: "running" | "idle" | "unknown" = "unknown";
    try {
      verdict = await opts.externalRuntimeProbe!(tid);
    } catch {
      verdict = "unknown";
    }
    // State may have moved while the probe awaited (our own turn started, the
    // watch was stopped, or the runner is shutting down) — never heal then.
    if (
      threadId !== tid ||
      runtimeState !== "active" ||
      ownsActiveTurn ||
      externalProbeTimer !== null
    ) {
      return;
    }
    if (verdict !== "idle") {
      externalIdleStreak = 0;
      scheduleExternalTurnProbe();
      return;
    }
    externalIdleStreak += 1;
    if (externalIdleStreak < EXTERNAL_IDLE_CONFIRMATIONS) {
      scheduleExternalTurnProbe();
      return;
    }
    sendLog(
      `external turn watch: thread ${tid} idle — healing runtime state` +
        (queuedFollowUps.length > 0
          ? ` and draining ${queuedFollowUps.length} queued follow-up(s)`
          : ""),
    );
    stopExternalTurnWatch();
    if (resumeHold === "held") {
      // Do not turn/start until thread/resume lands. Stay busy so a send
      // cannot beat the handshake as a second writer.
      resumeHold = "released";
      if (io) writeThreadHandshake(io);
      emitQueueStatus();
      return;
    }
    runtimeState = "idle";
    activeTurnId = null;
    const drained = drainOneQueuedFollowUp();
    emitQueueStatus();
    if (!drained) {
      // Clear the phone's "working" state that the stale active latch drove.
      eventSink?.({
        type: "event",
        kind: "status",
        payload: { state: "idle" },
      });
      for (const f of activityFrame("idle")) eventSink?.(f);
    }
  }

  function emitExternalWorkingSnapshot() {
    for (const frame of activityFrame("working")) eventSink?.(frame);
    eventSink?.({
      type: "event",
      kind: "status",
      payload: { state: "running" },
    });
    emitQueueStatus();
  }

  async function beginResumeHoldProbe(tid: string) {
    if (!opts.externalRuntimeProbe) return;
    let verdict: "running" | "idle" | "unknown" = "unknown";
    try {
      verdict = await opts.externalRuntimeProbe(tid);
    } catch {
      verdict = "unknown";
    }
    if (resumeHold !== "checking" || threadId !== tid) return;
    if (verdict === "running") {
      resumeHold = "held";
      runtimeState = "active";
      parkPendingTurnsAsQueued();
      sendLog(`resume hold: external turn still running on ${tid}`);
      emitExternalWorkingSnapshot();
      scheduleExternalTurnProbe();
      return;
    }
    // Keep runtime unknown until thread/resume ACKs: sends buffer instead
    // of racing turn/start into an app-server that has not adopted the thread.
    resumeHold = "released";
    if (handshakeDone && io) writeThreadHandshake(io);
  }

  /** thread/resume is pending (or about to be written) for this thread. No
   * turn/start may be written until its response arrives. */
  function resumeAwaitingAck(): boolean {
    return resumeHold === "released" || resumeHold === "resuming";
  }

  /** Buffered sends whose thread never became ready: an explicit retryable
   * failure. No turn/start was written, so a retry cannot duplicate a turn. */
  function failPendingTurnsNotReady() {
    for (const p of pendingTurns.splice(0)) {
      if (p.timer) clearTimeout(p.timer);
      emitSendReceipt(p.requestId, false, {
        error: "session_not_ready_timeout",
      });
    }
  }

  function parkPendingTurnsAsQueued() {
    if (pendingTurns.length === 0) return;
    const turns = pendingTurns.splice(0);
    for (const t of turns) {
      if (t.timer) clearTimeout(t.timer);
      enqueueTurn(t.content, t.requestId, t.accountEpoch);
    }
    emitQueueStatus();
  }

  function clearConfigAdmission(): void {
    if (!configAdmission) return;
    clearTimeout(configAdmission.timer);
    settledConfigAdmissions.add(configAdmission.id);
    configAdmission = null;
  }

  function failConfigAdmission(): TranslatedFrame[] {
    clearConfigAdmission();
    configAdmissionFailed = true;
    for (const pending of pendingTurns.splice(0)) {
      if (pending.timer) clearTimeout(pending.timer);
      emitSendReceipt(pending.requestId, false, { error: "selfhost_codex_config_unavailable", safeToRetry: true });
    }
    return [resultErrorFrame(opts.sourceLocale === "zh"
      ? "无法确认 Codex 的独立工具配置，消息未发送。请检查原生配置后重试；也可在原生 Codex 继续。"
      : "Could not verify isolated Codex tool configuration. Nothing was sent. Check the native configuration and retry, or continue in Codex.")];
  }

  function requestConfigAdmission(ioArg: AdapterIO, kind: ConfigAdmission["kind"], cwd?: string): void {
    const requestId = id();
    const timer = setTimeout(() => {
      if (configAdmission?.id !== requestId) return;
      for (const frame of failConfigAdmission()) eventSink?.(frame);
    }, 15_000);
    timer.unref?.();
    configAdmission = { id: requestId, kind, cwd, timer };
    ioArg.write(line({ id: requestId, method: kind, params: kind === "thread/read"
      ? { threadId: resumeId, includeTurns: false }
      : { cwd, includeLayers: true } }));
  }

  function writeThreadHandshake(ioArg: AdapterIO, admitted?: { cwd: string; config: Record<string, unknown> }): TranslatedFrame[] {
    if (account && account.check()) return [];
    if (resumeId && !isCanonicalUuid(resumeId)) {
      const bad = resumeId;
      resumeId = undefined;
      resumeHold = "none";
      return [
        {
          type: "event",
          kind: "result_error",
          payload: {
            errors: [`session not found: id corrupted in transit (${bad})`],
          },
        },
      ];
    }
    if (resumeHold === "checking" || resumeHold === "held") return [];
    if (isolatedRuntime && !admitted) {
      if (!configAdmission && !configAdmissionFailed) {
        if (resumeId) requestConfigAdmission(ioArg, "thread/read");
        else requestConfigAdmission(ioArg, "config/read", resolveThreadCwd(startCwd));
      }
      return [];
    }
    const requestId = id();
    threadRequest = { id: requestId, resumeId };
    const wroteResume = Boolean(resumeId);
    if (resumeId) {
      ioArg.write(
        line({
          id: requestId,
          method: "thread/resume",
          params: {
            threadId: resumeId,
            ...activeThreadPolicy,
            ...(admitted ? { cwd: admitted.cwd, config: admitted.config } : {}),
          },
        }),
      );
    } else {
      ioArg.write(
        line({
          id: requestId,
          method: "thread/start",
          params: {
            ...activeThreadPolicy,
            cwd: admitted?.cwd ?? resolveThreadCwd(startCwd),
            ...(admitted ? { config: admitted.config } : {}),
            threadSource: CODEX_DESKTOP_SIDEBAR_THREAD_SOURCE,
          },
        }),
      );
    }
    resumeId = undefined;
    resumeHold = wroteResume ? "resuming" : "none";
    return [];
  }

  function reconcileThreadRuntime(thread: Record<string, unknown>) {
    if (runtimeState === "starting" || ownsActiveTurn) {
      return;
    }
    if (startedAsNew) {
      startedAsNew = false;
      stopExternalTurnWatch();
      runtimeState = "idle";
      activeTurnId = null;
      emitQueueStatus();
      return;
    }
    const activeId = activeTurnFromThread(thread);
    if (activeId) {
      runtimeState = "active";
      activeTurnId = activeId;
      // A resumed thread can already be mid-turn when the phone subscribes.
      // There is no new turn/started notification in that case, so merely
      // updating the bridge-local latch leaves iOS with an old/idle spinner.
      // Replay the current state as a snapshot; this is UI/liveness state, not
      // a new turn boundary, so do not emit term_turn (which could duplicate an
      // APNs hold/flush).
      for (const frame of activityFrame("working")) eventSink?.(frame);
      eventSink?.({
        type: "event",
        kind: "status",
        payload: { state: "running" },
      });
      // This active turn came from a snapshot, not from our own turn/start —
      // its owner is (or was) another process. Arm the liveness watch so its
      // completion is observed even though we get no turn/completed for it.
      ownsActiveTurn = false;
      externalIdleStreak = 0;
      scheduleExternalTurnProbe();
      emitQueueStatus();
      return;
    }
    stopExternalTurnWatch();
    runtimeState = "idle";
    activeTurnId = null;
    // Symmetric snapshot for a reconnect that discovers the turn has already
    // finished. Clear a stale phone spinner even when no completion event was
    // observed by this bridge process.
    eventSink?.({
      type: "event",
      kind: "status",
      payload: { state: "idle" },
    });
    for (const frame of activityFrame("idle")) eventSink?.(frame);
    emitQueueStatus();
  }

  function flushPendingTurns() {
    if (ownedStop.isStopping) return;
    if (threadId === null || runtimeState === "unknown") return;
    if (resumeAwaitingAck() || resumeHold === "failed") return;
    if (pendingTurns.length === 0) return;
    if (account?.check() === "codex_account_syncing") { account.ensure(); return; }
    const turns = pendingTurns.splice(0).filter(turn => {
      const reason = account?.check(turn.accountEpoch);
      if (!reason) return true;
      if (turn.timer) clearTimeout(turn.timer);
      rejectAccountSend(reason, turn.requestId);
      return false;
    });
    for (const t of turns) {
      if (t.timer) clearTimeout(t.timer);
    }
    // Older queued follow-ups go first: buffered sends join the queue tail.
    while (
      runtimeState === "idle" &&
      queuedFollowUps.every(item => Boolean(item.blockedReason)) &&
      turns.length > 0
    ) {
      const first = turns.shift()!;
      trackInflightSend(first.requestId);
      if (writeBusyTurn(first.content, first.requestId)) break;
    }
    if (turns.length > 0) {
      for (const t of turns) enqueueTurn(t.content, t.requestId, t.accountEpoch);
      emitQueueStatus();
    }
  }

  function drainOneQueuedFollowUp(): boolean {
    if (ownedStop.isStopping) return false;
    if (!io || threadId === null || queuedFollowUps.length === 0) return false;
    if (resumeAwaitingAck() || resumeHold === "failed") return false;
    pauseStaleQueue();
    if (account) {
      account.ensure();
      if (account.check()) return false;
    }
    while (queuedFollowUps.length > 0) {
      if (account?.check()) return false;
      const index = queuedFollowUps.findIndex(item => !item.blockedReason);
      if (index < 0) return false;
      const [next] = queuedFollowUps.splice(index, 1);
      if (!persistQueue()) { queuedFollowUps.splice(index, 0, next); next.blockedReason = "codex_account_unverified"; emitQueueStatus(); return false; }
      emitQueueStatus();
      if (writeBusyTurn(next.text, next.clientUserMessageId)) return true;
      const accountFailure = account?.check();
      if (accountFailure) {
        next.blockedReason = accountFailure;
        queuedFollowUps.splice(index, 0, next);
        persistQueue();
        emitQueueStatus();
        return false;
      }
    }
    return false;
  }

  function goalFrames(): TranslatedFrame[] {
    if (goal === undefined) return [];
    return [codexGoalFrame({ goal, completedGoal, actionable: goalSupported, source: "managed" })];
  }

  function recordGoal(next: CodexThreadGoal | null): void {
    if (!sameCodexGoalContent(goal, next)) goalContentRevision++;
    goal = next;
  }

  /** Apply one authoritative goal value. Desktop clears a completed goal and
   * keeps it as the achievement footnote; the managed path mirrors that. */
  function applyGoal(next: CodexThreadGoal | null): TranslatedFrame[] {
    if (next && (next.threadId !== threadId || (goal && next.updatedAt < goal.updatedAt))) return [];
    recordGoal(next);
    if (next?.status === "complete" && completedGoal?.updatedAt !== next.updatedAt) {
      completedGoal = next;
      if (io && threadId && !account?.check()) {
        const rpcId = id();
        goalReplies.set(rpcId, { kind: "autoClear", revision: goalContentRevision });
        io.write(line({ id: rpcId, method: "thread/goal/clear", params: { threadId, ...(goalProvenance ? { origin: "automatic" } : {}) } }));
      }
    }
    return goalFrames();
  }

  function goalResponse(reply: GoalReply, o: Record<string, unknown>): TranslatedFrame[] {
    const result = o.result && typeof o.result === "object" ? o.result as Record<string, unknown> : null;
    if (reply.kind === "seed") {
      // A newer notification is stronger evidence than this opening read,
      // including an old capability error received after live goal state.
      if (goal !== undefined) return [];
      if (o.error || !result) {
        // Only an explicit capability answer proves "no goals here". Any other
        // seed error keeps the value unknown; notifications still establish it.
        const error = o.error as { code?: unknown; message?: unknown } | undefined;
        if (error?.code !== -32601 && !/goals feature is disabled/i.test(String(error?.message ?? ""))) return [];
        goalSupported = false;
        recordGoal(null);
        return goalFrames();
      }
      const seeded = result.goal == null ? null : parseCodexThreadGoal(result.goal);
      if (result.goal != null && !seeded) return [];
      return applyGoal(seeded);
    }
    if (reply.kind === "autoClear") {
      if (o.error || result?.cleared !== true || reply.revision !== goalContentRevision) return [];
      recordGoal(null);
      return goalFrames();
    }
    clearTimeout(reply.timer);
    if (o.error || !result) {
      reply.settle({ status: "failed", goal });
      return [];
    }
    let frames: TranslatedFrame[] = [];
    if ("cleared" in result) {
      if (reply.action !== "clear" || result.cleared !== true ||
          (reply.revision !== goalContentRevision && goal !== null)) {
        reply.settle({ status: "unconfirmed", goal });
        return [];
      }
      recordGoal(null);
      frames = goalFrames();
    } else {
      const next = parseCodexThreadGoal(result.goal);
      const matchesAction = next && next.threadId === reply.target.threadId && next.createdAt === reply.target.createdAt && (
        reply.action === "edit" ? next.objective === reply.objective :
        reply.action === "pause" ? next.status === "paused" :
        reply.action === "resume" ? next.status === "active" : false);
      if (!matchesAction || (reply.revision !== goalContentRevision && !sameCodexGoalContent(next, goal))) {
        reply.settle({ status: "unconfirmed", goal });
        return [];
      }
      frames = applyGoal(next);
      if (!sameCodexGoalContent(next, goal)) {
        reply.settle({ status: "unconfirmed", goal });
        return frames;
      }
    }
    reply.settle({ status: "applied", goal: goal ?? null });
    return frames;
  }

  function threadReadyFrames(
    thread: Record<string, unknown>,
  ): TranslatedFrame[] {
    const newThreadId = typeof thread.id === "string" ? thread.id : null;
    if (!newThreadId) return [];
    threadId = newThreadId;
    resumeHold = "none";
    reconcileThreadRuntime(thread);
    const turns = Array.isArray(thread.turns) ? thread.turns : [];
    const active = turns.find(value => value && typeof value === "object" && (value as Record<string, unknown>).id === activeTurnId) as Record<string, unknown> | undefined;
    asyncItems.clear();
    if (Array.isArray(active?.items)) for (const value of active.items) {
      if (value && typeof value === "object" && typeof (value as Record<string, unknown>).id === "string") {
        const item = value as Record<string, unknown>; asyncItems.set(item.id as string, item);
      }
    }
    const asyncFrames = syncAsyncQuestions();
    flushPendingTurns();
    if (runtimeState === "idle") drainOneQueuedFollowUp();

    if (systemInitThreadId === newThreadId) return asyncFrames;
    systemInitThreadId = newThreadId;
    if (io) {
      const rpcId = id();
      goalReplies.set(rpcId, { kind: "seed" });
      io.write(line({ id: rpcId, method: "thread/goal/get", params: { threadId: newThreadId } }));
    }
    return [
      ...asyncFrames,
      {
        type: "event",
        kind: "system_init",
        payload: {
          session_id: newThreadId,
          cwd: thread.cwd as string,
        },
      },
    ];
  }

  function syncAsyncQuestions(): TranslatedFrame[] {
    // Panel membership outlives its source turn. Only a batch actually seen
    // running can replace it; completed history never opens a new panel.
    if (threadId && activeTurnId && runtimeState === "active") {
      const latest = [...asyncItems.values()].reverse().find(item => item.type === "agentMessage" && item.delivery === "async");
      const key = latest ? JSON.stringify([threadId, activeTurnId, latest.id]) : null;
      if (latest) {
        const candidates = activeAsyncQuestions({ turns: [{ id: activeTurnId, status: "inProgress", items: [latest] }] }, threadId);
        const previous = key === asyncBatchKey ? new Map(asyncBatch.map(control => [control.controlRequestId, control])) : new Map<string, AsyncQuestionControl>();
        asyncBatchKey = key;
        // An item/started can precede its completed question payload. Add new
        // identities while retaining immutable payloads already advertised.
        asyncBatch = candidates.map(control => previous.get(control.controlRequestId) ?? control);
      }
    }
    for (const item of asyncItems.values()) {
      if (item.type !== "userMessage" && !(item.type === "steeringUserMessage" && item.status === "accepted")) continue;
      const answered = asyncAnsweredQuestionIds(codexItemText(item));
      for (const control of asyncBatch) if (answered.has(control.params.questions[0].id)) {
        if (asyncOutcome(control.controlRequestId) !== "answered") persistAsyncOutcome(control.controlRequestId, "answered");
      }
    }
    const current = asyncBatch.filter(control => control.params.threadId === threadId);
    const open = new Set<string>();
    const frames: TranslatedFrame[] = [];
    for (const control of current) {
      if (["answered", "skipped"].includes(asyncOutcome(control.controlRequestId) ?? "")) continue;
      open.add(control.controlRequestId);
      if (!asyncControls.has(control.controlRequestId)) {
        asyncControls.set(control.controlRequestId, control);
        frames.push(asyncQuestionFrame(control));
      }
    }
    for (const controlId of asyncControls.keys()) if (!open.has(controlId)) {
      asyncControls.delete(controlId);
      frames.push({ type: "control_cancel", controlRequestId: controlId });
    }
    return frames;
  }

  function asyncReceipt(controlId: string, responseId: string | undefined, status: "accepted" | "rejected" | "stale" | "unconfirmed"): TranslatedFrame {
    return { type: "event", kind: "control_receipt", payload: { controlRequestId: controlId,
      ...(responseId ? { responseId } : {}), ok: status === "accepted", status } };
  }

  function encodeAsyncAnswer(controlId: string, response: Record<string, unknown>, responseId?: string, skip = false): string {
    if (account?.check()) { eventSink?.(asyncReceipt(controlId, responseId, "rejected")); return ""; }
    const control = asyncControls.get(controlId);
    const outcome = asyncOutcome(controlId);
    if (outcome === "sending" || outcome === "unconfirmed") {
      eventSink?.(asyncReceipt(controlId, responseId, "unconfirmed")); return "";
    }
    if (!control || !threadId || control.params.threadId !== threadId || asyncOutcome(controlId)) {
      eventSink?.(asyncReceipt(controlId, responseId, "stale"));
      return "";
    }
    if (!skip && (ownedStop.isStopping || resumeHold !== "none" || !(runtimeState === "idle" || (runtimeState === "active" && ownsActiveTurn && activeTurnId)))) {
      eventSink?.(asyncReceipt(controlId, responseId, "rejected")); return "";
    }
    const text = skip ? null : asyncQuestionReply({ method: "item/tool/requestUserInput", requestId: control.params.asyncMessageId, params: control.params }, response);
    if (!skip && !text) { eventSink?.(asyncReceipt(controlId, responseId, "rejected")); return ""; }
    if (!persistAsyncOutcome(controlId, skip ? "skipped" : "sending")) {
      eventSink?.(asyncReceipt(controlId, responseId, "unconfirmed")); return "";
    }
    if (skip) {
      eventSink?.(asyncReceipt(controlId, responseId, "accepted"));
      for (const frame of syncAsyncQuestions()) eventSink?.(frame);
      return "";
    }
    const rpcId = id();
    const kind = runtimeState === "idle" ? "start" as const : "steer" as const;
    if (kind === "start") runtimeState = "starting";
    const timer = setTimeout(() => {
      const pending = asyncReplies.get(rpcId);
      // Turn boundaries do not invalidate the exact RPC correlation.
      if (!pending || ["answered", "skipped"].includes(asyncOutcome(controlId) ?? "")) return;
      // The answer stamped runtimeState "starting"; a never-ACKed turn would
      // divert every later send into a queue that only drains on a completion
      // that never comes. Heal to idle like the tracked-send watchdog.
      if (pending.kind === "start" && runtimeState === "starting" && pending.revision === asyncRuntimeRevision) {
        runtimeState = "idle";
        activeTurnId = null;
        emitQueueStatus();
      }
      persistAsyncOutcome(controlId, "unconfirmed");
      eventSink?.(asyncReceipt(controlId, responseId, "unconfirmed"));
    }, SEND_ACK_TIMEOUT_MS);
    timer.unref?.();
    asyncReplies.set(rpcId, { controlId, threadId, turnId: activeTurnId, kind, revision: asyncRuntimeRevision, responseId, timer });
    if (kind === "start") return buildTurnLine(text!, undefined, rpcId);
    return line({ id: rpcId, method: "turn/steer", params: {
      threadId, expectedTurnId: activeTurnId, input: [{ type: "text", text, text_elements: [] }],
    } });
  }

  function isoFromMs(value: unknown): string | undefined {
    return typeof value === "number" && Number.isFinite(value)
      ? new Date(value).toISOString()
      : undefined;
  }

  function leftoverOfficialItemFrames(
    phase: "started" | "completed",
    item: Record<string, unknown>,
  ): TranslatedFrame[] {
    const leftover = mapOfficialCodexItem({ phase, item });
    if (leftover.length === 0) return [];
    if (phase === "completed") activeTurnHadAgentOutput = true;
    const hint = officialItemActivity(item);
    return hint
      ? [...activityFrame(hint.phase, hint.extra ?? {}), ...leftover]
      : leftover;
  }

  function fileChangePayload(item: Record<string, unknown>) {
    // Codex delivers `changes` either as an array or as an object keyed by path
    // (see normalizeFileChanges). An array-only guard here dropped the object
    // form to [] → the phone rendered a blank, non-expandable file-change card.
    return {
      id: item.id as string,
      changes: normalizeFileChanges(item.changes),
      status: item.status,
    };
  }

  function emitActivity(activity: CodexActivity): TranslatedFrame[] {
    const next = nextActivityFrame(
      lastActivityKey,
      activity,
      undefined,
      opts.sourceLocale,
    );
    lastActivityKey = next.key;
    return next.frames;
  }

  /** Emit an `activity_status` frame iff the official key changed. */
  function activityFrame(
    phase: string,
    extra: Record<string, unknown> = {},
  ): TranslatedFrame[] {
    return emitActivity({
      phase,
      active: phase !== "idle",
      ...(typeof extra.summary === "string" ? { summary: extra.summary } : {}),
      ...(typeof extra.count === "number" ? { count: extra.count } : {}),
    });
  }

  /** Official commandActions decide the working-row verb and filename. */
  function commandActivity(item: Record<string, unknown>): TranslatedFrame[] {
    return emitActivity(deriveCommandActivity(item));
  }

  const adapter: EngineAdapter = {
    dispose() { clearConfigAdmission(); account?.dispose(); stopExternalTurnWatch(); },
    runningMarkers: CODEX_RUNNING_MARKERS,
    noteColdStart() {
      newSessionReadyTimeoutMs = 60_000;
    },
    controlResponseAck: "stdin_write",
    expectsControlReceipt: controlId => controlId.startsWith("codex-async:"),
    controlResponseWriteFailed(controlId, responseId) {
      if (!controlId.startsWith("codex-async:")) return;
      for (const pending of asyncReplies.values()) if (pending.controlId === controlId) {
        clearTimeout(pending.timer);
      }
      persistAsyncOutcome(controlId, "unconfirmed");
      eventSink?.(asyncReceipt(controlId, responseId, "unconfirmed"));
    },
    setEventSink(sink: (frame: TranslatedFrame) => void) {
      eventSink = sink;
    },
    editQueuedTurn(itemId: string, text: string): boolean {
      const trimmed = text.trim();
      if (!trimmed) return false;
      const item = queuedFollowUps.find((q) => q.id === itemId);
      if (!item) return false;
      const oldText = item.text;
      item.text = trimmed;
      if (!persistQueue()) { item.text = oldText; return false; }
      emitQueueStatus();
      return true;
    },
    deleteQueuedTurn(itemId: string): boolean {
      const index = queuedFollowUps.findIndex((q) => q.id === itemId);
      if (index < 0) return false;
      const [removed] = queuedFollowUps.splice(index, 1);
      if (!persistQueue()) { queuedFollowUps.splice(index, 0, removed); return false; }
      emitQueueStatus();
      return true;
    },
    closeQueue(): boolean {
      if (queuedFollowUps.length === 0) return false;
      const previous = queuedFollowUps.splice(0);
      if (!persistQueue()) { queuedFollowUps.push(...previous); return false; }
      emitQueueStatus();
      return true;
    },
    steerQueuedTurn(itemId: string): string {
      pauseStaleQueue();
      account?.ensure();
      if (account?.check()) { emitQueueStatus(); return ""; }
      const resumePaused = Boolean(queuedFollowUps.find(item => item.id === itemId)?.blockedReason) && runtimeState === "idle";
      if (ownedStop.isStopping || threadId === null || (!resumePaused && activeTurnId === null)) {
        emitQueueStatus();
        return "";
      }
      const index = queuedFollowUps.findIndex((q) => q.id === itemId);
      if (index < 0) {
        emitQueueStatus();
        return "";
      }
      const [item] = queuedFollowUps.splice(index, 1);
      if (!persistQueue()) { queuedFollowUps.splice(index, 0, item); return ""; }
      emitQueueStatus();
      // This is an explicit user action. It authorizes exactly one retained
      // item on its original account, never releases the rest of the queue.
      const wire = resumePaused ? buildBusyTurnLine(item.text, item.clientUserMessageId) : buildSteerLine(item.text, item.clientUserMessageId);
      if (!wire) { queuedFollowUps.splice(index, 0, item); persistQueue(); emitQueueStatus(); }
      return wire;
    },
    replayGoal: goalFrames,
    goalCommand(action: CodexGoalAction, intent: CodexGoalIntent): CodexGoalCommand {
      if (account?.check()) return { result: { status: "unavailable" } };
      if (!threadId || !io || goal === undefined) return { result: { status: "unavailable" } };
      if (!goalSupported) return { result: { status: "unavailable", reason: "not_supported" } };
      if (!matchesCodexGoalIntent(goal, intent)) return { result: { status: "conflict", goal } };
      const rpc = codexGoalRpc(threadId, action, intent, goal, goalProvenance);
      if (!rpc || !goal) return { result: { status: "invalid", goal, ...(goal ? {} : { reason: "no_goal" as const }) } };
      const target = goal;
      const revision = goalContentRevision;
      const rpcId = id();
      // A late response stays correlated: it updates the mirror, never the
      // generic error path, and cannot answer the phone twice.
      const pending = new Promise<CodexGoalResult>((resolve) => {
        const reply: Extract<GoalReply, { kind: "action" }> = { kind: "action", revision, action, target, objective: intent.objective, settle: resolve, timer: setTimeout(() => {
          reply.settle = () => {};
          resolve({ status: "unconfirmed", goal });
        }, SEND_ACK_TIMEOUT_MS) };
        reply.timer.unref?.();
        goalReplies.set(rpcId, reply);
      });
      return { line: line({ id: rpcId, method: rpc.method, params: rpc.params }), pending };
    },
    steerLiveTurn(content: string, requestId?: string): string {
      const trimmed = content.trim();
      if (ownedStop.isStopping || !trimmed || threadId === null || activeTurnId === null || !ownsActiveTurn) {
        emitQueueStatus();
        return "";
      }
      const outgoing = buildSteerLine(trimmed, requestId);
      if (outgoing) emitSendReceipt(requestId, true, { steered: true });
      return outgoing;
    },
    command(
      _resumeSessionId?: string,
      ctx?: { cwd?: string; mcpConfigPath?: string },
    ) {
      // Capture the phone-selected project dir so a NEW thread/start opens in
      // it (resolveThreadCwd) instead of the daemon's "/" — that is what makes
      // a phone-created session visible in the desktop Codex sidebar.
      startCwd = ctx?.cwd;
      // codex app-server is always the same command; resuming is done via
      // thread/resume inside the JSON-RPC handshake, not via CLI flags. The
      // device-tool MCP server is configured out-of-band in ~/.codex/config.toml
      // (written by mcp-config.ts before spawn), so mcpConfigPath is unused here.
      return { bin: resolveCodexBin(), args: ["app-server"] };
    },

    start(ioArg: AdapterIO, resumeSessionId?: string) {
      clearConfigAdmission();
      isolatedRuntime = selfHostedProfileEnabled();
      configAdmissionFailed = false;
      ownedStop.reset();
      io = ioArg;
      account?.capture(resumeSessionId);
      accountThreadReady = false;
      queueRestored = false;
      asyncRuntimeRevision++;
      for (const [rpcId, pending] of asyncReplies) {
        clearTimeout(pending.timer);
        settledAsyncRpcIds.add(rpcId);
        if (asyncOutcome(pending.controlId) !== "answered") {
          persistAsyncOutcome(pending.controlId, "unconfirmed");
          eventSink?.(asyncReceipt(pending.controlId, pending.responseId, "unconfirmed"));
        }
      }
      asyncReplies.clear();
      for (const controlRequestId of asyncControls.keys()) eventSink?.({ type: "control_cancel", controlRequestId });
      asyncControls.clear();
      asyncItems.clear();
      asyncBatch = [];
      asyncBatchKey = null;
      handshakeDone = false;
      goalProvenance = false;
      threadRequest = null;
      threadId = null;
      runtimeState = "unknown";
      resumeHold = "none";
      stopExternalTurnWatch();
      ownsActiveTurn = false;
      activeTurnId = null;
      resumeId = resumeSessionId;
      startedAsNew = !resumeSessionId;
      lastActivityKey = null;
      const shouldOverridePermissions =
        !resumeSessionId || hasExplicitApprovalMode;
      // Resume with no phone mode still restates 完全访问. Empty params on
      // managed thread/resume are not "inherit Desktop" — they downgrade.
      activeThreadPolicy = shouldOverridePermissions
        ? selectedThreadPolicy
        : codexThreadPolicy("never");
      activeTurnPolicy = shouldOverridePermissions
        ? selectedTurnPolicy
        : codexTurnPolicy("never");
      // If resuming, set threadId immediately so encodeUserTurn works even
      // before thread/started arrives.
      if (resumeSessionId) {
        threadId = resumeSessionId;
        if (account) {
          queuedFollowUps.splice(0, queuedFollowUps.length, ...opts.accountFollower!.queue(resumeSessionId));
          queueRestored = true;
          nextQueueId = Math.max(nextQueueId, ...queuedFollowUps.map(item => Number(item.id.slice(1)) || 0));
          emitQueueStatus();
        }
      }
      if (resumeSessionId && opts.externalRuntimeProbe) {
        // Hold thread/resume until the jsonl probe answers. Do NOT latch
        // active here: that made the first phone send emit ok+queued before
        // we knew Desktop was running (a send was receipted queued, then
        // actually turn/start'd after the idle probe).
        resumeHold = "checking";
        runtimeState = "unknown";
        ownsActiveTurn = false;
        void beginResumeHoldProbe(resumeSessionId);
      }
      // Send the initialize request — the handshake continues from translate()
      // once the server responds, keeping ordering guarantees.
      initializeRequestId = id();
      io.write(
        line({
          id: initializeRequestId,
          method: "initialize",
          params: {
            clientInfo: {
              name: CODEX_CLIENT_NAME,
              title: "Nexting Agent Control",
              version: "0.1.0",
            },
            capabilities: {
              experimentalApi: true,
            },
          },
        }),
      );
    },

    translate(parsed: unknown, ioArg: AdapterIO): TranslatedFrame[] {
      const kind = classifyRpc(parsed);
      const o = parsed as Record<string, unknown>;
      if (account?.handle(o)) return [];
      if (configAdmission && kind !== "notification" && o.error && o.id == null) return failConfigAdmission();
      // Admission responses may include secret-bearing parser errors. Consume
      // them before generic engine logging, and fence replies after timeout.
      if (kind === "response" && typeof o.id === "number") {
        if (settledConfigAdmissions.has(o.id)) return [];
        const admission = configAdmission;
        if (admission && o.id === admission.id) {
          clearConfigAdmission();
          const result = o.result && typeof o.result === "object" ? o.result as Record<string, unknown> : null;
          if (o.error || !result) return failConfigAdmission();
          if (admission.kind === "thread/read") {
            const thread = result.thread && typeof result.thread === "object" ? result.thread as Record<string, unknown> : null;
            if (!thread || thread.id !== resumeId || typeof thread.cwd !== "string" || !path.isAbsolute(thread.cwd)) return failConfigAdmission();
            requestConfigAdmission(ioArg, "config/read", thread.cwd);
            return [];
          }
          try {
            const config = codexMcpAdmissionOverride(result, { cwd: admission.cwd });
            return writeThreadHandshake(ioArg, { cwd: admission.cwd!, config });
          } catch {
            return failConfigAdmission();
          }
        }
      }
      if (kind === "response" && ownedStop.response(o)) return [];
      if (kind === "response" && typeof o.id === "number" && settledAsyncRpcIds.has(o.id)) return [];
      const goalReply = typeof o.id === "number" && kind === "response" ? goalReplies.get(o.id) : undefined;
      if (goalReply) {
        goalReplies.delete(o.id as number);
        return goalResponse(goalReply, o);
      }
      const asyncReply = typeof o.id === "number" ? asyncReplies.get(o.id) : undefined;
      if (asyncReply && kind === "response") {
        asyncReplies.delete(o.id as number);
        settledAsyncRpcIds.add(o.id as number);
        clearTimeout(asyncReply.timer);
        const result = o.result && typeof o.result === "object" ? o.result as Record<string, unknown> : null;
        const turn = result?.turn && typeof result.turn === "object" ? result.turn as Record<string, unknown> : null;
        const accepted = !o.error && threadId === asyncReply.threadId && (asyncReply.kind === "steer"
          ? result?.turnId === asyncReply.turnId
          : typeof turn?.id === "string" && turn.id.length > 0);
        // A late ACK settles only this answer, never rolls newer runtime truth
        // back to an already completed or superseded turn.
        if (asyncReply.kind === "start" && runtimeState === "starting" && asyncReply.revision === asyncRuntimeRevision) {
          if (accepted) {
            activeTurnId = turn!.id as string;
            ownsActiveTurn = true;
            runtimeState = "active";
          } else if (o.error) {
            runtimeState = "idle";
          }
          emitQueueStatus();
        }
        const alreadyAnswered = asyncOutcome(asyncReply.controlId) === "answered";
        let status: "accepted" | "rejected" | "unconfirmed" = alreadyAnswered || accepted ? "accepted" : o.error ? "rejected" : "unconfirmed";
        if (!alreadyAnswered) {
          if (o.error) { if (!reopenAsyncOutcome(asyncReply.controlId)) status = "unconfirmed"; }
          else persistAsyncOutcome(asyncReply.controlId, accepted ? "answered" : "unconfirmed");
        }
        return [asyncReceipt(asyncReply.controlId, asyncReply.responseId, status), ...syncAsyncQuestions()];
      }

      // ---- terminal engine errors (surface, never drop) ----
      // Codex reports request failures in two shapes that would otherwise be
      // swallowed: an error RESPONSE ({id, error}) AND — the one that bit us — a
      // TOP-LEVEL id-less {error} frame (e.g. "no rollout found for thread id …"
      // when resuming a thread whose rollout was never written). classifyRpc tags
      // the latter "unknown", so without this it is dropped at the function tail
      // → the phone spins "working" forever with no feedback. Surface both as a
      // result_error so the UI clears and shows a real message. (Retryable stream
      // hiccups use the {method:"error",params.willRetry} NOTIFICATION path below;
      // those carry no top-level `error`, so kind==="notification" is excluded.)
      if (kind !== "notification") {
        const errObj = o.error as Record<string, unknown> | undefined;
        if (errObj && typeof errObj === "object") {
          const authEvidence = [errObj.additionalDetails, errObj.message].find(value => typeof value === "string" && isCodexAuthExpiryText(value));
          const authFrame = authEvidence ? authExpiredFrame(authEvidence as string) : null;
          // Only the thread/resume request's own error, or an id-less error
          // frame (e.g. "no rollout found for thread id") while resume is the
          // only request in flight, is a resume failure. An unrelated RPC
          // error must not release the hold.
          const resumeFailed =
            resumeHold === "resuming" &&
            (o.id === undefined || o.id === null || o.id === threadRequest?.id);
          if (o.id === threadRequest?.id) threadRequest = null;
          if (resumeFailed) {
            threadRequest = null;
            resumeHold = "failed";
            sendLog(
              `resume failed for ${threadId ?? "-"}; ${pendingTurns.length} buffered send(s) fail retryable`,
            );
            failPendingTurnsNotReady();
          }
          if (runtimeState === "starting" || runtimeState === "active") {
            stopExternalTurnWatch();
            ownsActiveTurn = false;
            runtimeState = "idle";
            activeTurnId = null;
            emitQueueStatus();
          }
          const msg =
            typeof errObj.message === "string"
              ? errObj.message
              : "Codex 引擎返回错误";
          const detail =
            typeof errObj.additionalDetails === "string"
              ? errObj.additionalDetails
              : undefined;
          sendLog(
            `engine_error ${msg}${detail ? `: ${detail}` : ""}`.slice(0, 300),
          );
          failAllTrackedSends(msg);
          return [
            ...(authFrame ? [authFrame] : []),
            {
              type: "event",
              kind: "result_error",
              payload: { errors: [detail ? `${msg}: ${detail}` : msg] },
            },
          ];
        }
      }

      // ---- initialize RESPONSE ----
      if (kind === "response") {
        const result = o.result as Record<string, unknown> | undefined;
        // Fix 1: only fire the handshake continuation once, even if a future
        // response happens to carry a userAgent field.
        if (
          result && typeof result.userAgent === "string" &&
          !handshakeDone && o.id === initializeRequestId
        ) {
          handshakeDone = true;
          goalProvenance = supportsCodexGoalProvenance(result.userAgent);
          if (account) { account.start(); return []; }
          // Current Codex app-server clients (including codex-relay) start/resume
          // directly after initialize; the legacy MCP-style "initialized"
          // notification is not part of this handshake.
          return writeThreadHandshake(ioArg);
        }
        if (result && result.thread && typeof result.thread === "object") {
          // A broadcast is not a creation receipt: other clients can start
          // threads on the same daemon while this request is still pending.
          const pending = threadRequest;
          if (!pending || o.id !== pending.id) return [];
          threadRequest = null;
          const thread = result.thread as Record<string, unknown>;
          if (
            !isCanonicalUuid(thread.id) ||
            (pending.resumeId && thread.id !== pending.resumeId)
          ) {
            if (pending.resumeId && resumeHold === "resuming") {
              // No turn/start was written: retryable, and the next send
              // re-resumes instead of waiting on a receipt that never comes.
              resumeHold = "failed";
              failPendingTurnsNotReady();
            }
            failAllTrackedSends("invalid_thread_creation_receipt");
            return [resultErrorFrame("Codex 未返回本次请求的有效会话，消息未发送。")];
          }
          if (account && !account.bind(thread.id as string)) {
            for (const p of pendingTurns.splice(0)) { if (p.timer) clearTimeout(p.timer); rejectAccountSend("codex_account_unverified", p.requestId); }
            return [resultErrorFrame(codexAccountMessage("codex_account_unverified", opts.sourceLocale !== "zh"))];
          }
          accountThreadReady = true;
          if (account && !queueRestored) {
            queueRestored = true;
            queuedFollowUps.push(...opts.accountFollower!.queue(thread.id as string));
            nextQueueId = Math.max(nextQueueId, ...queuedFollowUps.map(item => Number(item.id.slice(1)) || 0));
          }
          return threadReadyFrames(thread);
        }
        if (result && result.turn && typeof result.turn === "object") {
          const turn = result.turn as Record<string, unknown>;
          stopExternalTurnWatch();
          ownsActiveTurn = true;
          runtimeState = "active";
          activeTurnId = typeof turn.id === "string" ? turn.id : activeTurnId;
          if (threadId && activeTurnId) ownedStop.turnStarted(threadId, activeTurnId);
          // This response IS the turn/start ACK (both the real app-server and
          // the Desktop IPC child answer turn/start with result.turn) — the
          // proof the engine accepted the oldest submitted phone turn.
          resolveInflightSend();
          emitQueueStatus();
          return [];
        }
        // All other responses (e.g. turn/start ACK) are ignored.
        return [];
      }

      // ---- notifications ----
      if (kind === "notification") {
        const method = o.method as string;
        const params = (o.params ?? {}) as Record<string, unknown>;
        // Before creation is acknowledged, no notification can be attributed
        // to this draft. Once bound, another thread cannot change its state.
        if (initializeRequestId !== null && (
          (!threadId && method !== "error" && !method.startsWith("account/")) ||
          (typeof params.threadId === "string" && params.threadId !== threadId)
        )) return [];

        switch (method) {
          case "serverRequest/resolved": {
            const requestId = params.requestId;
            const resolved =
              (typeof requestId === "string" ||
                typeof requestId === "number") &&
              typeof params.threadId === "string"
                ? controlRegistry.resolve({
                    threadId: params.threadId,
                    requestId,
                  })
                : null;
            return resolved ? [resolved] : [];
          }
          case "thread/goal/updated": {
            if (params.threadId !== threadId) return [];
            const next = parseCodexThreadGoal(params.goal);
            return next ? applyGoal(next) : [];
          }
          case "thread/goal/cleared": {
            if (params.threadId !== threadId) return [];
            recordGoal(null);
            return goalFrames();
          }

          case "thread/started": {
            if (account && !accountThreadReady) return [];
            const thread = params.thread as Record<string, unknown>;
            // Notifications may refresh an already identified thread, but
            // cannot choose the target of a new draft or switch an existing one.
            if (!thread || !threadId || thread.id !== threadId) return [];
            // The app-server announcing this exact thread as started is an
            // engine-side adoption fact (the daemon has it loaded), unlike a
            // jsonl probe — it may stand in for the thread/resume response.
            if (threadRequest?.resumeId === threadId) threadRequest = null;
            return threadReadyFrames(thread);
          }

          case "turn/started": {
            asyncRuntimeRevision++;
            stopExternalTurnWatch();
            ownsActiveTurn = true;
            runtimeState = "active";
            activeTurnHadAgentOutput = false;
            lastRetryableStreamError = null;
            liveReasoningSummaries.clear();
            liveAgentMessages.clear();
            liveItemPositions.clear();
            const turn = params.turn as Record<string, unknown> | undefined;
            activeTurnId = typeof turn?.id === "string" ? turn.id : null;
            if (threadId && activeTurnId) ownedStop.turnStarted(threadId, activeTurnId);
            asyncItems.clear();
            const asyncFrames = syncAsyncQuestions();
            // A turn is confirmed running — resolve the inflight send here too,
            // not only on the result.turn ACK. This closes the receipt before
            // any later unrelated error frame could failAllTrackedSends() a turn
            // that is demonstrably alive (belt-and-braces; no-op if already
            // resolved by the ACK, or if this is a drained follow-up).
            resolveInflightSend();
            emitQueueStatus();
            return [
              ...asyncFrames,
              observation(activeTurnId, "running"),
              ...activityFrame("working"),
              { type: "event", kind: "status", payload: { state: "running" } },
              // Feed the cloud codex-push turn-coalescer: a term_turn boundary lets
              // ONE whole turn fire exactly ONE APNs push (mirrors CC's turn-probe,
              // but driven by the app-server lifecycle — no PTY needed). iOS Codex
              // also consumes running:true as a spinner-liveness heartbeat.
              { type: "event", kind: "term_turn", payload: { running: true, turnId: activeTurnId, ...(activeNotificationRequestId ? { requestId: activeNotificationRequestId } : {}) } },
            ];
          }

          case "turn/completed": {
            const completed = params.turn as Record<string, unknown> | undefined;
            // A delayed terminal for an older turn cannot release the current
            // turn's admission fence or its queued continuation.
            if (activeTurnId && typeof completed?.id === "string" && completed.id !== activeTurnId) return [];
            if (activeTurnId && completed?.id === activeTurnId) accountTurnUnconfirmed = false;
            asyncRuntimeRevision++;
            const terminalRequestId = activeNotificationRequestId;
            activeNotificationRequestId = undefined;
            const terminalTurnId = typeof completed?.id === "string" ? completed.id : activeTurnId;
            if (threadId && terminalTurnId) ownedStop.turnEnded(threadId, terminalTurnId, completed?.status === "interrupted");
            const terminalErrorIndex = liveItemPositions.size;
            const completedFailed = completed?.status === "failed" || Boolean(completed?.error);
            const terminalOutcome = completed?.status === "interrupted" ? "cancelled" : completedFailed ? "failed" : completed?.status === "completed" ? "completed" : undefined;
            const terminalObservation = observation(typeof completed?.id === "string" ? completed.id : activeTurnId, completed?.status === "interrupted" ? "interrupted" : completedFailed ? "failed" : "completed");
            // A token-revoked turn ends here with zero agent output — without
            // this frame Cloud would wait the full timeout for a reply that
            // can never come (the phone saw chat_timeout).
            const retryText = lastRetryableStreamError;
            const retryIsAuth = isCodexAuthExpiryText(retryText);
            const authEvidence =
              codexAuthExpiryFromTurn(params) ?? (retryIsAuth ? retryText : null);
            const authFrame = authEvidence ? authExpiredFrame(authEvidence, terminalRequestId) : null;
            const authDeath = Boolean(authFrame) || retryIsAuth;
            ownsActiveTurn = false;
            activeTurnId = null;
            asyncItems.clear();
            const asyncFrames = syncAsyncQuestions();
            runtimeState = "idle";
            const drained = drainOneQueuedFollowUp();
            if (!drained) runtimeState = "idle";
            emitQueueStatus();
            const emptyRetryFailure =
              !activeTurnHadAgentOutput && retryText && !retryIsAuth
                ? [
                    {
                      type: "event" as const,
                      kind: "result_error",
                      payload: {
                        errors: [
                          `Codex 本次执行没有返回内容：${retryText}`,
                        ],
                      },
                    },
                  ]
                : [];
            activeTurnHadAgentOutput = false;
            lastRetryableStreamError = null;
            // status idle first (legacy), then the turn-boundary flush signal,
            // then the activity bar clear stays the terminal frame (consumers
            // key on activity_status idle as the last frame of a turn).
            const terminalError = completed?.error as { message?: unknown } | undefined;
            const terminalErrorFrames = terminalError && typeof terminalError.message === "string"
              ? projectedItemFrames({ type: "error", message: terminalError.message, willRetry: false },
                  { turnId: terminalTurnId ?? undefined, itemIndex: terminalErrorIndex }) : [];
            return [...asyncFrames, terminalObservation, ...terminalErrorFrames,
              ...(authFrame ? [authFrame] : []),
              ...emptyRetryFailure,
              { type: "event", kind: "status", payload: { state: "idle" } },
              // Turn boundary: flush the coalesced turn as ONE push (final text).
              {
                type: "event",
                kind: "term_turn",
                payload: { running: false, continued: drained, turnId: terminalTurnId, ...(terminalRequestId ? { requestId: terminalRequestId } : {}), ...(authDeath || emptyRetryFailure.length > 0 ? { outcome: "failed" } : terminalOutcome ? { outcome: terminalOutcome } : {}) },
              },
              ...activityFrame("idle"),
            ];
          }

          case "turn/failed":
          case "turn/cancelled":
          case "turn/aborted": {
            const endingTurnId = typeof params.turnId === "string" ? params.turnId : activeTurnId;
            if (activeTurnId && endingTurnId !== activeTurnId) return [];
            if (threadId && endingTurnId) ownedStop.turnEnded(threadId, endingTurnId, method !== "turn/failed");
            const endingRequestId = activeNotificationRequestId;
            activeNotificationRequestId = undefined;
            const authEvidence =
              method === "turn/failed" ? codexAuthExpiryFromTurn(params) : null;
            const authFrame = authEvidence ? authExpiredFrame(authEvidence, endingRequestId) : null;
            stopExternalTurnWatch();
            ownsActiveTurn = false;
            runtimeState = "idle";
            activeTurnId = null;
            activeTurnHadAgentOutput = false;
            lastRetryableStreamError = null;
            emitQueueStatus();
            return [
              observation(endingTurnId, method === "turn/failed" ? "failed" : "interrupted"),
              ...(authFrame ? [authFrame] : []),
              { type: "event", kind: "status", payload: { state: "idle" } },
              {
                type: "event",
                kind: "term_turn",
                payload: {
                  running: false,
                  continued: queuedFollowUps.length > 0,
                  turnId: endingTurnId,
                  ...(endingRequestId ? { requestId: endingRequestId } : {}),
                  outcome: method === "turn/failed" ? "failed" : "cancelled",
                },
              },
              ...activityFrame("idle"),
            ];
          }

          case "item/agentMessage/delta": {
            const delta = typeof params.delta === "string" ? params.delta : "";
            const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
            const turnId = typeof params.turnId === "string" ? params.turnId : activeTurnId;
            let payload: Record<string, unknown> = { index: 0, text: delta };
            if (itemId && turnId) {
              const key = `${turnId}:${itemId}`;
              const text = (liveAgentMessages.get(key) ?? "") + delta;
              liveAgentMessages.set(key, text);
              if (!liveItemPositions.has(key)) liveItemPositions.set(key, liveItemPositions.size);
              payload = { index: liveItemPositions.get(key), text, itemId, turnId, replace: true, streaming: true };
            }
            activeTurnHadAgentOutput = true;
            return [
              ...activityFrame("writing"),
              {
                type: "event",
                kind: "stream_text_delta",
                payload,
              },
            ];
          }

          case "item/reasoning/textDelta":
            // Official gray box is summary only. CoT text stays off the phone.
            return activityFrame("thinking");

          case "item/reasoning/summaryTextDelta": {
            const delta = typeof params.delta === "string" ? params.delta : "";
            const itemId =
              typeof params.itemId === "string" && params.itemId.trim()
                ? params.itemId
                : "reasoning";
            const summaryIndex =
              typeof params.summaryIndex === "number" &&
              Number.isFinite(params.summaryIndex)
                ? params.summaryIndex
                : 0;
            const key = reasoningSummaryKey(itemId, summaryIndex);
            const next = `${liveReasoningSummaries.get(key) ?? ""}${delta}`;
            liveReasoningSummaries.set(key, next);
            const trimmed = next.trim();
            if (!trimmed) return activityFrame("thinking");
            return [
              ...activityFrame("thinking"),
              reasoningSummaryFrame(
                { itemId, summaryIndex, text: trimmed },
                true,
              ),
            ];
          }

          case "item/completed": {
            const item = params.item as Record<string, unknown>;
            const asyncFrames: TranslatedFrame[] = [];
            if (params.turnId === activeTurnId && typeof item.id === "string" && (item.type === "agentMessage" || item.type === "userMessage" || item.type === "steeringUserMessage")) {
              asyncItems.set(item.id, item);
              asyncFrames.push(...syncAsyncQuestions());
            }
            if (item.type === "userMessage") {
              const text = codexUserMessageText(item.content);
              if (!text) return asyncFrames;
              return [
                ...asyncFrames,
                {
                  type: "event",
                  kind: "user",
                  payload: {
                    uuid: item.id as string,
                    text,
                    timestamp: isoFromMs(params.completedAtMs),
                  },
                },
              ];
            }
            if (item.type === "agentMessage") {
              activeTurnHadAgentOutput = true;
              const text = typeof item.text === "string" ? codexAssistantText(item.text) : item.text as string;
              const turnId = typeof params.turnId === "string" ? params.turnId : activeTurnId;
              const itemId = typeof item.id === "string" ? item.id : undefined;
              const key = `${turnId}:${itemId}`;
              const completedMessage: TranslatedFrame[] = itemId && turnId ? [{
                type: "event", kind: "stream_text_delta", payload: {
                  index: liveItemPositions.get(key) ?? 0, itemId, turnId,
                  text: typeof text === "string" ? text : "", replace: true, streaming: false,
                },
              }] : [];
              liveAgentMessages.delete(key);
              return [
                ...asyncFrames,
                ...completedMessage,
                {
                  type: "event",
                  kind: "assistant",
                  payload: {
                    uuid: item.id as string,
                    index: 0,
                    text,
                  },
                },
                // Push-feed ONLY: cloud codex-push `extractAssistantText` reads
                // {kind:"assistant_text",text} from `entries` to build the APNs
                // body. iOS ignores this frame (its transcript_append handler
                // requires a startIndex) — the `assistant` frame above is what
                // renders on the phone. This keeps the pushed text = the turn's
                // final wrap-up (coalescer overwrites with the latest segment).
                {
                  type: "event",
                  kind: "transcript_append",
                  payload: {
                    entries: [
                      { kind: "assistant_text", text },
                    ],
                  },
                },
              ];
            }
            if (item.type === "commandExecution") {
              const exitCode = item.exitCode as number | null | undefined;
              return [
                {
                  type: "event",
                  kind: "tool_result",
                  payload: {
                    tool_use_id: item.id as string,
                    content: item.aggregatedOutput,
                    is_error: exitCode !== 0 && exitCode != null,
                  },
                },
              ];
            }
            if (item.type === "fileChange") {
              return [
                {
                  type: "event",
                  kind: "file_change",
                  payload: fileChangePayload(item),
                },
              ];
            }
            if (item.type === "reasoning") {
              return officialReasoningSummaries(item).map((summary) =>
                reasoningSummaryFrame(summary, false),
              );
            }
            return leftoverOfficialItemFrames("completed", item);
          }

          case "item/started": {
            ownedStop.itemStarted(params);
            const item = params.item as Record<string, unknown>;
            if (typeof item.id === "string" && typeof params.turnId === "string") {
              const key = `${params.turnId}:${item.id}`;
              if (!liveItemPositions.has(key)) liveItemPositions.set(key, liveItemPositions.size);
            }
            if (params.turnId === activeTurnId && typeof item.id === "string" && (item.type === "agentMessage" || item.type === "userMessage" || item.type === "steeringUserMessage")) {
              asyncItems.set(item.id, item);
              return syncAsyncQuestions();
            }
            if (item.type === "commandExecution") {
              const commandActions = Array.isArray(item.commandActions)
                ? item.commandActions
                : [];
              return [
                ...commandActivity(item),
                {
                  type: "event",
                  kind: "tool_use",
                  payload: {
                    id: item.id as string,
                    name: "shell",
                    input: { command: item.command },
                    commandActions,
                    commandSource: item.source,
                  },
                },
              ];
            }
            if (item.type === "fileChange") {
              const changes = normalizeFileChanges(item.changes);
              return [
                ...activityFrame("editing", { count: changes.length }),
                {
                  type: "event",
                  kind: "file_change",
                  payload: fileChangePayload(item),
                },
              ];
            }
            return leftoverOfficialItemFrames("started", item);
          }

          case "item/fileChange/patchUpdated": {
            const changes = normalizeFileChanges(params.changes);
            return [
              ...activityFrame("editing", { count: changes.length }),
              {
                type: "event",
                kind: "file_change",
                payload: {
                  id: params.itemId,
                  changes,
                  status: "inProgress",
                },
              },
            ];
          }

          case "error": {
            const willRetry = params.willRetry as boolean;
            const err = params.error as Record<string, unknown>;
            const msg = err.message as string;
            const detail = err.additionalDetails as string | undefined;
            const full = detail ? `${msg}: ${detail}` : msg;
            if (willRetry) {
              lastRetryableStreamError = full;
              const authFrame = isCodexAuthExpiryText(full)
                ? authExpiredFrame(full)
                : null;
              return [
                ...(authFrame ? [authFrame] : []),
                ...activityFrame("reconnecting", {
                  summary: msg || "Codex reconnecting",
                }),
              ];
            }
            return [
              {
                type: "event",
                kind: "result_error",
                payload: { errors: [full] },
              },
            ];
          }

          // MCP server startup status is diagnostic only. An auxiliary server's
          // credentials do not prove that the primary turn is unauthenticated.
          case "mcpServer/startupStatus/updated": {
            try {
              process.stderr.write(
                `[codex-adapter] mcpServer/startupStatus: ${JSON.stringify(params)}\n`,
              );
            } catch {
              /* logging must never break translate */
            }
            return [];
          }

          // Official usage windows (codex app-server
          // AccountRateLimitsUpdatedNotification). Window ids follow
          // window_minutes / limit_id — primary is no longer assumed to be 5h.
          // Mapped onto the same rate_limit frame CC uses so the phone store
          // stays engine-agnostic.
          case "account/rateLimits/updated": {
            return windowsFromCodexRateLimits(params.rateLimits).map((w) => ({
              type: "event" as const,
              kind: "rate_limit",
              payload: {
                windowId: w.id,
                usedPercent: w.usedPercent,
                resetsAt: w.resetsAt,
                status: null,
              },
            }));
          }

          // Ignored notifications
          case "remoteControl/status/changed":
          case "thread/status/changed":
          case "warning":
          default:
            return [];
        }
      }

      if (kind === "server_request") {
        const request = controlRegistry.observe(o as CodexServerRequest);
        return request ? [request] : [];
      }

      // unknown: ignore
      return [];
    },

    prefetchTurnMedia(content: string): Promise<void> {
      return prefetchCodexTurnMedia(expandCodexPrompt(content), opts.mediaFetch, mediaCache, {
        renew: opts.mediaRenew,
        // Buffered turns and queued follow-ups are rebuilt from text later;
        // their images must survive eviction until they are sent.
        isPinned: (key) =>
          pendingTurns.some((turn) => codexContentMediaKeys(expandCodexPrompt(turn.content)).includes(key)) ||
          queuedFollowUps.some((item) => codexContentMediaKeys(expandCodexPrompt(item.text)).includes(key)),
      });
    },

    encodeUserTurn(content: string, requestId?: string): string {
      // A failed inspection is retried only for a new explicit user send.
      // Timed-out/failed intents have already received a not-dispatched receipt.
      if (configAdmissionFailed && io && handshakeDone) {
        configAdmissionFailed = false;
        for (const frame of writeThreadHandshake(io)) eventSink?.(frame);
      }
      // A new explicit user intent may continue this local thread under the
      // newly selected official login. Never migrate active/uncertain work or
      // buffered requests. Re-verify auth and resume the SAME thread before send.
      if (!runtimeIsBusy() && !accountTurnUnconfirmed && !inflightSend && !threadRequest && !pendingTurns.length &&
          !asyncReplies.size && account?.prepareExplicitSend()) {
        pauseStaleQueue();
        accountThreadReady = false;
        resumeId = threadId ?? undefined;
        resumeHold = "none";
        runtimeState = "unknown";
        asyncRuntimeRevision++;
        for (const frame of controlRegistry.invalidate()) eventSink?.(frame);
        for (const controlRequestId of asyncControls.keys()) eventSink?.({ type: "control_cancel", controlRequestId });
        asyncControls.clear();
        asyncItems.clear();
        asyncBatch = [];
        asyncBatchKey = null;
      }
      account?.ensure();
      const accountFailure = account?.check();
      if (accountFailure && accountFailure !== "codex_account_syncing") { rejectAccountSend(accountFailure, requestId); return ""; }
      // Custom prompts ("/name args") are a TUI feature the app-server does
      // NOT expand — substitute the prompt body here so phone sends behave
      // like the Codex terminal. Non-matching text passes through untouched.
      content = expandCodexPrompt(content);
      // A failed private download must not become a model-owned URL fetch.
      // Report failure here (with requestId) rather than rejecting prefetch,
      // whose caller intentionally keeps the serial send chain alive.
      if (rejectMissingMedia(content, requestId)) return "";
      // Fix 2: if threadId is not yet known, buffer the turn and return an
      // empty string (a harmless noop write to stdin); it will be flushed
      // in the thread/started handler. The buffer must not be a black hole:
      // if the thread never becomes ready, fail the send with a receipt.
      // An unadopted existing thread (thread/resume pending or failed) also
      // buffers: turn/start only after the resume response arrives.
      if (
        accountFailure === "codex_account_syncing" ||
        resumeHold === "checking" ||
        resumeHold === "failed" ||
        threadId === null ||
        runtimeState === "unknown" ||
        (resumeAwaitingAck() && !runtimeIsBusy())
      ) {
        const entry: BufferedTurn = { content, requestId, timer: null, ...(account ? { accountEpoch: account.epoch() } : {}) };
        if (requestId && resumeHold !== "checking") {
          entry.timer = setTimeout(() => {
            const i = pendingTurns.indexOf(entry);
            if (i >= 0) pendingTurns.splice(i, 1);
            if (threadId === null) threadRequest = null;
            emitSendReceipt(requestId, false, {
              error: "session_not_ready_timeout",
            });
            eventSink?.(resultErrorFrame(CODEX_STALL_RED_CARD));
          }, threadId === null ? newSessionReadyTimeoutMs : RESUME_READY_TIMEOUT_MS);
        }
        pendingTurns.push(entry);
        sendLog(`send ${requestId ?? "-"} buffered (thread not ready)`);
        if (resumeHold === "failed" && io && handshakeDone && threadId) {
          // The user's retry after a failed resume: resume again, then send.
          resumeId = threadId;
          resumeHold = "none";
          for (const frame of writeThreadHandshake(io)) eventSink?.(frame);
        }
        return "";
      }
      // Codex App does not accept a second same-thread turn/start while a turn
      // is active. Match the desktop app's end-of-turn follow-up queue instead
      // of leaking Claude Code's immediate-send semantics into Codex.
      if (runtimeIsBusy()) {
        enqueueTurn(content, requestId);
        emitQueueStatus();
        return "";
      }
      sendLog(`send ${requestId ?? "-"} submitting turn/start`);
      trackInflightSend(requestId);
      return buildBusyTurnLine(content, requestId);
    },

    encodeSetModel(model: string, effort?: string, serviceTier?: string): string {
      pendingModel = model;
      pendingEffort = effort;
      if (serviceTier && VALID_SERVICE_TIERS.has(serviceTier)) {
        pendingServiceTier = serviceTier;
      }
      // No wire line needed now: Codex applies model/effort/speed via
      // TurnStartParams on the NEXT turn/start. Emit a noop so stdin is valid.
      return line({ method: "noop" });
    },

    encodeAnswer(controlRequestId: string, updatedInput: unknown, responseId?: string): string {
      if (controlRequestId.startsWith("codex-async:")) return encodeAsyncAnswer(controlRequestId,
        updatedInput && typeof updatedInput === "object" ? updatedInput as Record<string, unknown> : {}, responseId);
      if (account?.check()) { eventSink?.(asyncReceipt(controlRequestId, responseId, "rejected")); return ""; }
      const response = controlRegistry.answer(controlRequestId, updatedInput);
      return response ? line(response) : "";
    },

    encodeDeny(controlRequestId: string, _message: string, responseId?: string): string {
      if (controlRequestId.startsWith("codex-async:")) return encodeAsyncAnswer(controlRequestId, {}, responseId, true);
      const response = controlRegistry.deny(controlRequestId);
      return response ? line(response) : "";
    },

    cancelExpectedTurn(expectedTurnId) {
      if (!io || threadId === null || activeTurnId !== expectedTurnId || !ownsActiveTurn) return false;
      const targetThread = threadId;
      const targetIO = io;
      const targetFence = ownedStopFence;
      if (targetFence(targetThread)) ownedStop.begin(targetThread, expectedTurnId, targetIO, () =>
        ownedStopFence === targetFence && targetFence(targetThread) && io === targetIO && threadId === targetThread &&
        (activeTurnId === expectedTurnId || (activeTurnId === null && runtimeState === "idle")));
      io.write(line({ id: id(), method: "turn/interrupt", params: { threadId, turnId: expectedTurnId } }));
      return true;
    },

    setOwnedStopFence(isCurrent) {
      ownedStop.reset();
      ownedStopFence = isCurrent;
    },

    cancel() {
      if (!io || threadId === null || activeTurnId == null) return;
      io.write(
        line({
          id: id(),
          method: "turn/interrupt",
          params: { threadId, turnId: activeTurnId },
        }),
      );
    },
  };
  const projectWorkDisplay = createManagedWorkDisplay(opts.sourceLocale);
  let lastWorkDisplay: string | undefined;
  let displayTurnId: string | null = null;
  const blockingRequests = new Set<string>();
  return {
    ...adapter,
    translate(parsed, ioArg) {
      const frames = adapter.translate(parsed, ioArg);
      if (displayTurnId !== activeTurnId) {
        displayTurnId = activeTurnId;
        blockingRequests.clear();
      }
      for (const frame of frames) {
        if (frame.type === "control_request") {
          const input = frame.input as Record<string, unknown> | undefined;
          if (input?.isBlocking !== false && (!input?.turnId || input.turnId === activeTurnId))
            blockingRequests.add(frame.controlRequestId);
        }
        if (frame.type === "control_cancel") blockingRequests.delete(frame.controlRequestId);
      }
      const workDisplay = projectWorkDisplay(parsed, activeTurnId, runtimeState === "active", blockingRequests.size > 0);
      const key = JSON.stringify([activeTurnId, workDisplay]);
      const hasObservation = frames.some(frame => frame.type === "event" && frame.kind === "codex_observation");
      const projected = frames.map(frame => frame.type === "event" && frame.kind === "codex_observation"
        ? { ...frame, payload: { ...frame.payload, workDisplay } } : frame);
      if (!hasObservation && activeTurnId && runtimeState === "active" && key !== lastWorkDisplay) {
        const frame = observation(activeTurnId, "running");
        if (frame.type === "event") projected.push({ ...frame, payload: { ...frame.payload, workDisplay } });
      }
      lastWorkDisplay = key;
      return projected;
    },
  };
}
