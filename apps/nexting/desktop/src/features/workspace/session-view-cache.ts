import type { CodexLive } from "../../../electron/shared/codex-control";
import type { LocalTranscriptResult } from "../../../electron/shared/local-transcript";
import type { MainPage } from "../next-hub/next-main-paper";
import type { TranscriptPage, TranscriptRead } from "./subagent-session";
import type { PaperEvent, PaperRow } from "./workspace-model";

export const DEFAULT_MAX_SESSIONS = 5;
export const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_POLICY_SWR_TTL_MS = 15_000;

const MAX_SCROLL_ANCHORS = 24;
const MAX_CODEX_CONTROLS = 16;

export type SessionViewKind = "subagent" | "local-source" | "next-main";

export type SessionScrollAnchor = {
  pinnedToBottom: boolean;
  anchorId?: string;
  anchorOffset?: number;
  scrollTop: number;
};

export type SubagentCachedView = {
  history: TranscriptRead | { kind: "native"; rows: PaperRow[] };
  protected?: boolean;
};

export type LocalSourceNextPage = {
  events: PaperEvent[];
  cursor?: string;
};

export type LocalSourceCachedView = {
  found: boolean;
  awaitingFirstMessage?: boolean;
  resolvedEngine: LocalTranscriptResult["engine"];
  title: string | null;
  cwd: string | null;
  page: TranscriptPage | null;
  nextPage?: LocalSourceNextPage;
};

export type NextMainCachedView = {
  page: MainPage;
  older?: MainPage;
};

export type SessionViewDataMap = {
  subagent: SubagentCachedView;
  "local-source": LocalSourceCachedView;
  "next-main": NextMainCachedView;
};

export type SessionViewPayload =
  | { kind: "subagent"; data: SubagentCachedView }
  | { kind: "local-source"; data: LocalSourceCachedView }
  | { kind: "next-main"; data: NextMainCachedView };

export type SessionViewCacheStats = {
  sessions: number;
  bytes: number;
  maxSessions: number;
  maxBytes: number;
  hits: number;
  misses: number;
  evictions: number;
};

export type SessionViewCacheOptions = {
  maxSessions?: number;
  maxBytes?: number;
  policySwrTtlMs?: number;
  now?: () => number;
};

type CachedEntry = {
  key: string;
  payload: SessionViewPayload;
  bytes: number;
};

type PolicyCacheEntry = {
  accountId: string;
  protectedAccount: boolean;
  expiresAt: number;
};

const DATA_IMAGE_RE = /^data:image\//i;

function stringBytes(value: unknown): number {
  return typeof value === "string" ? value.length * 2 : 0;
}

function estimateValueBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 8;
  const type = typeof value;
  if (type === "string") return 16 + (value as string).length * 2;
  if (type === "number" || type === "boolean") return 8;
  if (type === "function") return 32;
  if (depth > 6) return 64;
  if (Array.isArray(value)) {
    let total = 32;
    for (let i = 0; i < value.length; i++) {
      total += estimateValueBytes(value[i], depth + 1);
    }
    return total;
  }
  if (type === "object") {
    let total = 48;
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
      total += 16 + key.length * 2 + estimateValueBytes(record[key], depth + 1);
    }
    return total;
  }
  return 16;
}

function containsOversizedInlineMedia(value: unknown, depth = 0): boolean {
  if (typeof value === "string") {
    return value.length > 512 && DATA_IMAGE_RE.test(value);
  }
  if (!value || typeof value !== "object" || depth > 5) return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (containsOversizedInlineMedia(value[i], depth + 1)) return true;
    }
    return false;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    if (containsOversizedInlineMedia(record[key], depth + 1)) return true;
  }
  return false;
}

function estimateTranscriptEntriesBytes(entries: readonly Record<string, unknown>[]): number {
  let bytes = 64;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    bytes +=
      96 +
      stringBytes(entry.kind) +
      stringBytes(entry.uuid) +
      stringBytes(entry.text) +
      stringBytes(entry.subtype) +
      stringBytes(entry.name) +
      stringBytes(entry.inputJson) +
      stringBytes(entry.questionText) +
      stringBytes(entry.messageText) +
      stringBytes(entry.toolUseId) +
      stringBytes(entry.detailDigest) +
      stringBytes(entry.fileChangeStatus);
    if (entry.questionReplies) bytes += estimateValueBytes(entry.questionReplies, 2);
    if (entry.fileChanges) bytes += estimateValueBytes(entry.fileChanges, 2);
    if (entry.commandActions) bytes += estimateValueBytes(entry.commandActions, 2);
    if (entry.codexSubagent) bytes += estimateValueBytes(entry.codexSubagent, 2);
    if (entry.codexExecution) bytes += estimateValueBytes(entry.codexExecution, 2);
    if (entry.codexWork) bytes += 48;
  }
  return bytes;
}

function estimateTranscriptPageBytes(page: TranscriptPage): number {
  let bytes = 128 + stringBytes(page.epoch) + stringBytes(page.cwd);
  bytes += estimateTranscriptEntriesBytes(page.entries as unknown as Record<string, unknown>[]);
  if (page.codexDisplay) bytes += estimateValueBytes(page.codexDisplay, 1);
  if (page.before) bytes += 64 + stringBytes(page.before.inode);
  return bytes;
}

function estimateMainPageBytes(page: MainPage): number {
  let bytes = 96 + stringBytes(page.cursor);
  for (let i = 0; i < page.messages.length; i++) {
    const msg = page.messages[i];
    bytes +=
      128 +
      stringBytes(msg.id) +
      stringBytes(msg.role) +
      stringBytes(msg.content) +
      stringBytes(msg.created_at) +
      stringBytes(msg.replyTo) +
      stringBytes(msg.agentTaskId) +
      stringBytes(msg.turnStatus) +
      stringBytes(msg.error);
    if (msg.toolCalls) bytes += estimateValueBytes(msg.toolCalls, 2);
    if (msg.attachments) bytes += estimateValueBytes(msg.attachments, 2);
  }
  return bytes;
}

export function estimateSessionViewBytes(payload: SessionViewPayload): number {
  switch (payload.kind) {
    case "subagent": {
      const { history } = payload.data;
      if (history.kind === "e2e_protected") return 128;
      if (history.kind === "native") {
        let bytes = 128;
        for (let i = 0; i < history.rows.length; i++) {
          const row = history.rows[i];
          bytes +=
            128 +
            stringBytes(row.id) +
            stringBytes(row.role) +
            stringBytes(row.text) +
            stringBytes(row.name) +
            stringBytes(row.parameters) +
            stringBytes(row.result) +
            stringBytes(row.error);
          if (row.toolCalls) bytes += estimateValueBytes(row.toolCalls, 2);
        }
        return bytes;
      }
      return estimateTranscriptPageBytes(history);
    }
    case "local-source": {
      let bytes = 128 + stringBytes(payload.data.title) + stringBytes(payload.data.cwd);
      if (payload.data.page) bytes += estimateTranscriptPageBytes(payload.data.page);
      if (payload.data.nextPage) bytes += estimateValueBytes(payload.data.nextPage, 1);
      return bytes;
    }
    case "next-main": {
      let bytes = 96 + estimateMainPageBytes(payload.data.page);
      if (payload.data.older) bytes += estimateMainPageBytes(payload.data.older);
      return bytes;
    }
  }
}

function buildKey(
  accountId: string,
  localDeviceId: string,
  kind: SessionViewKind,
  sessionKey: string,
): string {
  return JSON.stringify([accountId, localDeviceId, kind, sessionKey]);
}

function buildScopeKey(accountId: string, localDeviceId: string): string {
  return JSON.stringify([accountId, localDeviceId]);
}

export function createSessionViewCache(options: SessionViewCacheOptions = {}) {
  const maxSessions = Math.max(1, Math.floor(options.maxSessions ?? DEFAULT_MAX_SESSIONS));
  const maxBytes = Math.max(1024, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES));
  const policySwrTtlMs = Math.max(0, Math.floor(options.policySwrTtlMs ?? DEFAULT_POLICY_SWR_TTL_MS));
  const now = options.now ?? Date.now;

  let activeScope: string | null = null;
  let activeAccount: string | null = null;
  let generation = 0;
  let totalBytes = 0;
  let hits = 0;
  let misses = 0;
  let evictions = 0;

  const entries = new Map<string, CachedEntry>();
  const scrollAnchors = new Map<string, SessionScrollAnchor>();
  const codexControls = new Map<string, CodexLive>();
  let policyCache: PolicyCacheEntry | null = null;

  function clear() {
    generation++;
    entries.clear();
    scrollAnchors.clear();
    codexControls.clear();
    policyCache = null;
    totalBytes = 0;
  }

  function syncScope(accountId?: string | null, localDeviceId?: string | null) {
    const normalizedAccount = accountId?.trim() ?? "";
    const normalizedDevice = localDeviceId?.trim() ?? "";
    if (!normalizedAccount) {
      clear();
      activeScope = null;
      activeAccount = null;
      return;
    }
    const nextScope = buildScopeKey(normalizedAccount, normalizedDevice);
    if (activeScope !== null && activeScope !== nextScope) {
      clear();
    }
    activeScope = nextScope;
    activeAccount = normalizedAccount;
  }

  function checkAccountFence(accountId?: string | null): string | null {
    const normalizedAccount = accountId?.trim() ?? "";
    if (!normalizedAccount) return null;
    if (activeScope !== null) {
      // Authoritative scope is pinned by syncScope(); refuse foreign-account access without mutating scope.
      if (activeAccount !== normalizedAccount) return null;
      return normalizedAccount;
    }
    if (activeAccount !== null && activeAccount !== normalizedAccount) {
      clear();
      activeAccount = normalizedAccount;
    } else if (activeAccount === null) {
      activeAccount = normalizedAccount;
    }
    return normalizedAccount;
  }

  function evictIfNeeded() {
    while (entries.size > maxSessions || totalBytes > maxBytes) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = entries.get(oldestKey);
      entries.delete(oldestKey);
      if (oldest) totalBytes = Math.max(0, totalBytes - oldest.bytes);
      evictions++;
    }
  }

  function get<K extends SessionViewKind>(
    accountId: string | null | undefined,
    localDeviceId: string | null | undefined,
    kind: K,
    sessionKey: string,
  ): SessionViewDataMap[K] | undefined {
    const account = checkAccountFence(accountId);
    if (!account || !sessionKey) return undefined;
    const key = buildKey(account, localDeviceId?.trim() ?? "", kind, sessionKey);
    const hit = entries.get(key);
    if (!hit || hit.payload.kind !== kind) {
      misses++;
      return undefined;
    }
    // Bump LRU position.
    entries.delete(key);
    entries.set(key, hit);
    hits++;
    return hit.payload.data as SessionViewDataMap[K];
  }

  function set(
    accountId: string | null | undefined,
    localDeviceId: string | null | undefined,
    sessionKey: string,
    payload: SessionViewPayload,
  ): boolean {
    const account = checkAccountFence(accountId);
    if (!account || !sessionKey) return false;
    // Never retain base64 inline media blobs inside the renderer hot cache.
    if (containsOversizedInlineMedia(payload.data)) return false;

    const key = buildKey(account, localDeviceId?.trim() ?? "", payload.kind, sessionKey);
    const bytes = estimateSessionViewBytes(payload);
    const existing = entries.get(key);
    if (existing) {
      entries.delete(key);
      totalBytes = Math.max(0, totalBytes - existing.bytes);
    }
    // Refuse caching a single oversized blob rather than exceeding the hard byte cap.
    if (bytes > maxBytes) {
      return false;
    }
    entries.set(key, { key, payload, bytes });
    totalBytes += bytes;
    evictIfNeeded();
    return true;
  }

  function remove(
    accountId: string | null | undefined,
    localDeviceId: string | null | undefined,
    kind: SessionViewKind,
    sessionKey: string,
  ) {
    const account = accountId?.trim() ?? "";
    if (!account || !sessionKey) return;
    const key = buildKey(account, localDeviceId?.trim() ?? "", kind, sessionKey);
    const existing = entries.get(key);
    if (existing) {
      entries.delete(key);
      totalBytes = Math.max(0, totalBytes - existing.bytes);
    }
    scrollAnchors.delete(key);
  }

  function getScrollAnchor(
    accountId: string | null | undefined,
    localDeviceId: string | null | undefined,
    kind: SessionViewKind,
    sessionKey: string,
  ): SessionScrollAnchor | undefined {
    const account = checkAccountFence(accountId);
    if (!account || !sessionKey) return undefined;
    const key = buildKey(account, localDeviceId?.trim() ?? "", kind, sessionKey);
    const anchor = scrollAnchors.get(key);
    if (!anchor) return undefined;
    scrollAnchors.delete(key);
    scrollAnchors.set(key, anchor);
    return anchor;
  }

  function setScrollAnchor(
    accountId: string | null | undefined,
    localDeviceId: string | null | undefined,
    kind: SessionViewKind,
    sessionKey: string,
    anchor: SessionScrollAnchor,
  ) {
    const account = checkAccountFence(accountId);
    if (!account || !sessionKey) return;
    const key = buildKey(account, localDeviceId?.trim() ?? "", kind, sessionKey);
    scrollAnchors.delete(key);
    scrollAnchors.set(key, anchor);
    if (scrollAnchors.size > MAX_SCROLL_ANCHORS) {
      const oldest = scrollAnchors.keys().next().value;
      if (oldest !== undefined) scrollAnchors.delete(oldest);
    }
  }

  function getCodexControl(
    accountId: string | null | undefined,
    localDeviceId: string | null | undefined,
    sessionId: string | null | undefined,
  ): CodexLive | undefined {
    const account = checkAccountFence(accountId);
    const device = localDeviceId?.trim() ?? "";
    const sid = sessionId?.trim() ?? "";
    if (!account || !device || !sid) return undefined;
    const key = JSON.stringify([account, device, sid]);
    const hit = codexControls.get(key);
    if (!hit) return undefined;
    codexControls.delete(key);
    codexControls.set(key, hit);
    return hit;
  }

  function setCodexControl(
    accountId: string | null | undefined,
    localDeviceId: string | null | undefined,
    sessionId: string | null | undefined,
    live: CodexLive,
  ) {
    const account = checkAccountFence(accountId);
    const device = localDeviceId?.trim() ?? "";
    const sid = sessionId?.trim() ?? "";
    if (!account || !device || !sid) return;
    const key = JSON.stringify([account, device, sid]);
    codexControls.delete(key);
    codexControls.set(key, live);
    if (codexControls.size > MAX_CODEX_CONTROLS) {
      const oldest = codexControls.keys().next().value;
      if (oldest !== undefined) codexControls.delete(oldest);
    }
  }

  function getPolicySwr(accountId: string | null | undefined): boolean | undefined {
    const account = checkAccountFence(accountId);
    if (!account || !policyCache) return undefined;
    if (policyCache.accountId !== account || now() >= policyCache.expiresAt) {
      policyCache = null;
      return undefined;
    }
    return policyCache.protectedAccount;
  }

  function setPolicySwr(accountId: string | null | undefined, protectedAccount: boolean) {
    const account = checkAccountFence(accountId);
    if (!account) return;
    policyCache = {
      accountId: account,
      protectedAccount,
      expiresAt: now() + policySwrTtlMs,
    };
  }

  function clearPolicySwr() {
    policyCache = null;
  }

  function stats(): SessionViewCacheStats {
    return {
      sessions: entries.size,
      bytes: totalBytes,
      maxSessions,
      maxBytes,
      hits,
      misses,
      evictions,
    };
  }

  function resetStats() {
    hits = 0;
    misses = 0;
    evictions = 0;
  }

  return {
    syncScope,
    clear,
    generation: () => generation,
    get,
    set,
    remove,
    getScrollAnchor,
    setScrollAnchor,
    getCodexControl,
    setCodexControl,
    getPolicySwr,
    setPolicySwr,
    clearPolicySwr,
    stats,
    resetStats,
  };
}

const defaultCache = createSessionViewCache();

export function clearSessionViewCache() {
  defaultCache.clear();
}

export function getSessionViewCacheGeneration(): number {
  return defaultCache.generation();
}

export function getCachedSessionView<K extends SessionViewKind>(
  accountId: string | null | undefined,
  localDeviceId: string | null | undefined,
  kind: K,
  sessionKey: string,
) {
  return defaultCache.get(accountId, localDeviceId, kind, sessionKey);
}

export function setCachedSessionView(
  accountId: string | null | undefined,
  localDeviceId: string | null | undefined,
  sessionKey: string,
  payload: SessionViewPayload,
) {
  return defaultCache.set(accountId, localDeviceId, sessionKey, payload);
}

export function getCachedScrollAnchor(
  accountId: string | null | undefined,
  localDeviceId: string | null | undefined,
  kind: SessionViewKind,
  sessionKey: string,
) {
  return defaultCache.getScrollAnchor(accountId, localDeviceId, kind, sessionKey);
}

export function setCachedScrollAnchor(
  accountId: string | null | undefined,
  localDeviceId: string | null | undefined,
  kind: SessionViewKind,
  sessionKey: string,
  anchor: SessionScrollAnchor,
) {
  defaultCache.setScrollAnchor(accountId, localDeviceId, kind, sessionKey, anchor);
}

export function getCachedCodexControl(
  accountId: string | null | undefined,
  localDeviceId: string | null | undefined,
  sessionId: string | null | undefined,
) {
  return defaultCache.getCodexControl(accountId, localDeviceId, sessionId);
}

export function setCachedCodexControl(
  accountId: string | null | undefined,
  localDeviceId: string | null | undefined,
  sessionId: string | null | undefined,
  live: CodexLive,
) {
  defaultCache.setCodexControl(accountId, localDeviceId, sessionId, live);
}

export function captureScrollAnchor(
  el: HTMLElement | null | undefined,
  pinnedToBottom: boolean,
  rowAttr: "data-session-row" | "data-main-row",
): SessionScrollAnchor | null {
  // A hidden chat has no height and always reports the top.
  if (!el || el.clientHeight === 0) return null;
  if (pinnedToBottom) {
    return { pinnedToBottom: true, scrollTop: el.scrollTop };
  }
  const containerTop =
    typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect().top : 0;
  let anchorId: string | undefined;
  let anchorOffset: number | undefined;
  if (typeof el.querySelectorAll === "function") {
    const datasetKey = rowAttr === "data-main-row" ? "mainRow" : "sessionRow";
    const rows = Array.from(el.querySelectorAll<HTMLElement>(`[${rowAttr}]`));
    const firstVisible = rows.find((row) => {
      if (typeof row.getBoundingClientRect !== "function") return false;
      return row.getBoundingClientRect().bottom > containerTop;
    });
    if (firstVisible) {
      anchorId = firstVisible.dataset?.[datasetKey] ?? firstVisible.getAttribute?.(rowAttr) ?? undefined;
      anchorOffset = firstVisible.getBoundingClientRect().top - containerTop;
    }
  }
  return {
    pinnedToBottom: false,
    anchorId,
    anchorOffset,
    scrollTop: el.scrollTop,
  };
}

export function restoreScrollAnchor(
  el: HTMLElement | null | undefined,
  anchor: SessionScrollAnchor,
  rowAttr: "data-session-row" | "data-main-row",
): void {
  if (!el) return;
  if (anchor.pinnedToBottom) {
    el.scrollTop = el.scrollHeight;
    return;
  }
  el.scrollTop = anchor.scrollTop;
  if (
    anchor.anchorId &&
    anchor.anchorOffset !== undefined &&
    typeof el.querySelectorAll === "function" &&
    typeof el.getBoundingClientRect === "function"
  ) {
    const datasetKey = rowAttr === "data-main-row" ? "mainRow" : "sessionRow";
    const target = Array.from(el.querySelectorAll<HTMLElement>(`[${rowAttr}]`)).find(
      (row) => (row.dataset?.[datasetKey] ?? row.getAttribute?.(rowAttr)) === anchor.anchorId,
    );
    if (target && typeof target.getBoundingClientRect === "function") {
      const currentOffset = target.getBoundingClientRect().top - el.getBoundingClientRect().top;
      const delta = currentOffset - anchor.anchorOffset;
      if (Math.abs(delta) > 0.5) {
        el.scrollTop += delta;
      }
    }
  }
}
