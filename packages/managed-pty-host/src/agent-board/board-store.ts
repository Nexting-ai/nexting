import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  truncateSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  AGENT_BOARD_LIMITS,
  BOARD_EVENT_KINDS,
  BOARD_MEMBER_STATES,
  BOARD_MEMBER_TRANSPORTS,
  BOARD_ROUTING_POLICIES,
  BOARD_SESSION_KINDS,
  ManagedPtyError,
  sanitizeBoardDisplayText,
  validateBoardAccountKey,
  validateBoardHandle,
  validateBoardScopeId,
  validateBoardSyncSessionDirectoryInput,
  validateSessionDirectoryEntry,
  type BoardEvent,
  type BoardEventAuthor,
  type BoardEventKind,
  type BoardMemberBinding,
  type BoardMemberCursors,
  type BoardMemberRecord,
  type BoardMemberState,
  type BoardMemberTransport,
  type BoardRoutingPolicy,
  type BoardScopeIndex,
  type BoardScopeMetaInput,
  type BoardScopeSummary,
  type BoardSessionKind,
  type BoardSyncSessionDirectoryInput,
  type BoardSyncSessionDirectoryResult,
  type SessionDirectoryEntry,
} from "@nexting/managed-pty";
import { ensurePrivateDirectory, safeUnlink } from "../endpoint.js";
import { normalizeCanonicalWorkspaceRoot } from "./session-discovery.js";

const ARTIFACT_REF_RE = /^artifacts\/([1-9][0-9]*)\.md$/;
const ROUTING_POLICY_SET = new Set<string>(BOARD_ROUTING_POLICIES);
const EVENT_KIND_SET = new Set<string>(BOARD_EVENT_KINDS);
const MEMBER_STATE_SET = new Set<string>(BOARD_MEMBER_STATES);
const TRANSPORT_SET = new Set<string>(BOARD_MEMBER_TRANSPORTS);
const SESSION_KIND_SET = new Set<string>(BOARD_SESSION_KINDS);

interface PersistedSessionDirectoryFile {
  version: 1;
  scopeId: string;
  syncedAt: number;
  updatedAt: number;
  entries: SessionDirectoryEntry[];
}

interface PersistedMembersFile {
  version: 1;
  scopeId: string;
  deviceId?: string;
  title?: string;
  projectRoot?: string;
  routingPolicy: BoardRoutingPolicy;
  stalledHandles?: string[];
  updatedAt: number;
  members: BoardMemberRecord[];
}

export interface PersistedBoardLeaderState {
  version: 1;
  currentTerm: number;
  votedFor: string | null;
  leaderNodeId: string | null;
  leaderHandle?: string;
  leaderMemberId?: string;
  commitSeq: number;
  leaseExpiresAt: number;
  updatedAt: number;
}

export interface AppendReplicatedEntriesInput {
  accountKey?: string;
  prevLogSeq: number;
  prevLogTerm: number;
  entries: BoardEvent[];
  membersSnapshot?: BoardMemberRecord[];
  commitSeq?: number;
}

export interface AppendReplicatedEntriesResult {
  ok: boolean;
  matchSeq: number;
  appendedEvents: BoardEvent[];
  truncatedFromSeq?: number;
  conflictSeq?: number;
  conflictTerm?: number;
}

export interface ArtifactContentRecord {
  payloadRef: string;
  content: string;
  sha256: string;
  sizeBytes: number;
}

export interface LoadedBoardScope {
  accountKey?: string;
  accountHash: string;
  scopeId: string;
  scopeDir: string;
  boardPath: string;
  membersPath: string;
  sessionDirectoryPath: string;
  leaderPath: string;
  artifactsDir: string;
  deviceId?: string;
  title?: string;
  projectRoot?: string;
  routingPolicy: BoardRoutingPolicy;
  headSeq: number;
  lastActivityAt: number;
  members: Map<string, BoardMemberRecord>;
  sessionDirectory: SessionDirectoryEntry[];
  sessionDirectoryUpdatedAt: number;
  stalledHandles: Set<string>;
  events: BoardEvent[];
  idempotencyMap: Map<string, BoardEvent>;
}

export interface BoardStoreOptions {
  stateDir: string;
  clock?: () => number;
  maxResponseBytes?: number;
}

export const BOARD_MAX_RESPONSE_BYTES = AGENT_BOARD_LIMITS.maxResponseBytes;

export function normalizeBoardAccountKey(accountKey?: string): string | undefined {
  if (accountKey === undefined) return undefined;
  const trimmed = accountKey.trim();
  return trimmed.length > 0 ? trimmed.toLowerCase() : undefined;
}

export function deriveBoardAccountHash(accountKey?: string): string {
  const normalized = normalizeBoardAccountKey(accountKey);
  const namespaced = normalized !== undefined ? `acct:${normalized}` : "anon:default";
  return createHash("sha256").update(namespaced).digest("hex").slice(0, 24);
}

export function packBoardEventsWithinBudget(
  events: readonly BoardEvent[],
  opts?: {
    maxCount?: number;
    maxBytes?: number;
    hydrate?: (ev: BoardEvent) => BoardEvent;
  },
): { events: BoardEvent[]; truncated: boolean } {
  const maxCount = Math.min(
    Math.max(1, opts?.maxCount ?? AGENT_BOARD_LIMITS.maxReadLimit),
    AGENT_BOARD_LIMITS.maxReadLimit,
  );
  const maxBytes = Math.min(
    Math.max(1024, opts?.maxBytes ?? BOARD_MAX_RESPONSE_BYTES),
    BOARD_MAX_RESPONSE_BYTES,
  );

  const results: BoardEvent[] = [];
  let usedBytes = 2; // "[]"
  let truncated = false;

  for (let i = 0; i < events.length; i++) {
    if (results.length >= maxCount) {
      truncated = true;
      break;
    }

    const raw = events[i]!;
    let candidate = opts?.hydrate ? opts.hydrate(raw) : cloneEvent(raw);
    let candidateBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
    const sepBytes = results.length > 0 ? 1 : 0;

    if (usedBytes + sepBytes + candidateBytes > maxBytes) {
      if (results.length === 0) {
        // Always try to return at least 1 event: if hydrated artifact body pushed it over
        // budget, drop the hydrated body and keep the compact summary + payloadRef.
        if (candidate.payloadRef && candidate.body !== undefined) {
          const compact = cloneEvent(raw);
          delete compact.body;
          const compactBytes = Buffer.byteLength(JSON.stringify(compact), "utf8");
          if (usedBytes + compactBytes <= maxBytes) {
            results.push(compact);
            usedBytes += compactBytes;
            truncated = true;
            break;
          }
        }
        // Fallback: single compact event fits under normal limits, return truncated if still too large
        truncated = true;
        break;
      }
      truncated = true;
      break;
    }

    results.push(candidate);
    usedBytes += sepBytes + candidateBytes;
  }

  return { events: results, truncated };
}

export function deriveBoardScopeDirName(scopeId: string): string {
  const validated = validateBoardScopeId(scopeId);
  const safePrefix = validated.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  const suffix = createHash("sha256").update(validated).digest("hex").slice(0, 12);
  return `${safePrefix}_${suffix}`;
}

function isOwnedByCurrentUser(uid: number): boolean {
  if (process.platform === "win32") return true;
  const currentUid = process.getuid?.();
  return currentUid === undefined || uid === currentUid;
}

function isConfinedWithin(candidateReal: string, rootReal: string): boolean {
  const cand = process.platform === "win32" ? candidateReal.toLowerCase() : candidateReal;
  const root = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
  if (cand === root) return true;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return cand.startsWith(prefix);
}

function pathExistsNoFollow(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}

function ensureConfinedPrivateDir(dirPath: string, rootRealPath?: string): string {
  let st;
  try {
    st = lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    st = lstatSync(dirPath);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ManagedPtyError("insecure_board_path", `Refusing symlink or non-directory: ${dirPath}`);
  }
  if (!isOwnedByCurrentUser(st.uid)) {
    throw new ManagedPtyError("insecure_board_owner", `Board directory not owned by current user`);
  }
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
    chmodSync(dirPath, 0o700);
  }
  const real = realpathSync.native(dirPath);
  if (rootRealPath && !isConfinedWithin(real, rootRealPath)) {
    throw new ManagedPtyError("board_path_escape", `Board path escaped confinement: ${dirPath}`);
  }
  return real;
}

function assertSafeTargetFile(filePath: string, parentRealPath: string): void {
  const dirReal = realpathSync.native(path.dirname(filePath));
  if (!isConfinedWithin(dirReal, parentRealPath)) {
    throw new ManagedPtyError("board_path_escape", `Board file parent escaped confinement`);
  }
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ManagedPtyError("insecure_board_path", `Refusing symlink or non-regular file: ${filePath}`);
  }
  if (!isOwnedByCurrentUser(st.uid)) {
    throw new ManagedPtyError("insecure_board_owner", `Board file not owned by current user`);
  }
}

function writeTextAtomicPrivate(
  filePath: string,
  content: string,
  parentRealPath: string,
): void {
  assertSafeTargetFile(filePath, parentRealPath);
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const tmpFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0);
    const fd = openSync(tmpPath, tmpFlags, 0o600);
    try {
      if (process.platform !== "win32") {
        fchmodSync(fd, 0o600);
      }
      writeSync(fd, content, null, "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    safeUnlink(tmpPath);
    throw err;
  }
}

function cloneAuthor(author: BoardEventAuthor): BoardEventAuthor {
  return {
    handle: author.handle,
    ...(author.memberId !== undefined ? { memberId: author.memberId } : {}),
    ...(author.ptyId !== undefined ? { ptyId: author.ptyId } : {}),
    ...(author.sessionId !== undefined ? { sessionId: author.sessionId } : {}),
  };
}

function cloneEvent(ev: BoardEvent): BoardEvent {
  return {
    seq: ev.seq,
    ts: ev.ts,
    scopeId: ev.scopeId,
    ...(ev.deviceId !== undefined ? { deviceId: ev.deviceId } : {}),
    ...(ev.term !== undefined ? { term: ev.term } : {}),
    ...(ev.originNodeId !== undefined ? { originNodeId: ev.originNodeId } : {}),
    ...(ev.prevTerm !== undefined ? { prevTerm: ev.prevTerm } : {}),
    author: cloneAuthor(ev.author),
    to: [...ev.to],
    kind: ev.kind,
    summary: ev.summary,
    ...(ev.body !== undefined ? { body: ev.body } : {}),
    ...(ev.refs !== undefined ? { refs: [...ev.refs] } : {}),
    ...(ev.payloadRef !== undefined ? { payloadRef: ev.payloadRef } : {}),
    ...(ev.payloadBytes !== undefined ? { payloadBytes: ev.payloadBytes } : {}),
    ...(ev.idempotencyKey !== undefined ? { idempotencyKey: ev.idempotencyKey } : {}),
  };
}

function cloneMember(member: BoardMemberRecord): BoardMemberRecord {
  return {
    memberId: member.memberId,
    handle: member.handle,
    ...(member.ownerHandle !== undefined ? { ownerHandle: member.ownerHandle } : {}),
    ...(member.accessProfile !== undefined ? { accessProfile: member.accessProfile } : {}),
    binding: { ...member.binding },
    cursors: { ...member.cursors },
    state: member.state,
    ...(member.pendingWakeSeq !== undefined ? { pendingWakeSeq: member.pendingWakeSeq } : {}),
    updatedAt: member.updatedAt,
    ...(member.displayTitle !== undefined ? { displayTitle: member.displayTitle } : {}),
    ...(member.conversationId !== undefined ? { conversationId: member.conversationId } : {}),
    ...(member.workspaceName !== undefined ? { workspaceName: member.workspaceName } : {}),
    ...(member.workspaceRoot !== undefined ? { workspaceRoot: member.workspaceRoot } : {}),
    ...(member.sidebarOrder !== undefined ? { sidebarOrder: member.sidebarOrder } : {}),
    ...(member.sessionKind !== undefined ? { sessionKind: member.sessionKind } : {}),
    ...(member.isSelf !== undefined ? { isSelf: member.isSelf } : {}),
    ...(member.resumable !== undefined ? { resumable: member.resumable } : {}),
  };
}

function cloneSessionDirectoryEntry(entry: SessionDirectoryEntry): SessionDirectoryEntry {
  return { ...entry };
}

function cloneScopeSummary(summary: BoardScopeSummary): BoardScopeSummary {
  return {
    scopeId: summary.scopeId,
    ...(summary.deviceId !== undefined ? { deviceId: summary.deviceId } : {}),
    ...(summary.title !== undefined ? { title: summary.title } : {}),
    ...(summary.projectRoot !== undefined ? { projectRoot: summary.projectRoot } : {}),
    routingPolicy: summary.routingPolicy,
    headSeq: summary.headSeq,
    lastActivityAt: summary.lastActivityAt,
    activeMembers: summary.activeMembers,
    blockedCount: summary.blockedCount,
    stalledHandles: [...summary.stalledHandles],
  };
}

function parsePersistedEvent(raw: unknown, expectedScopeId: string): BoardEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.seq !== "number" ||
    !Number.isSafeInteger(obj.seq) ||
    obj.seq < 1 ||
    typeof obj.ts !== "number" ||
    !Number.isFinite(obj.ts) ||
    obj.scopeId !== expectedScopeId ||
    typeof obj.kind !== "string" ||
    !EVENT_KIND_SET.has(obj.kind) ||
    typeof obj.summary !== "string" ||
    !Array.isArray(obj.to) ||
    !obj.author ||
    typeof obj.author !== "object" ||
    Array.isArray(obj.author)
  ) {
    return null;
  }
  const rawAuthor = obj.author as Record<string, unknown>;
  if (typeof rawAuthor.handle !== "string" || !rawAuthor.handle) return null;
  const author: BoardEventAuthor = {
    handle: rawAuthor.handle,
    ...(typeof rawAuthor.memberId === "string" ? { memberId: rawAuthor.memberId } : {}),
    ...(typeof rawAuthor.ptyId === "string" ? { ptyId: rawAuthor.ptyId } : {}),
    ...(typeof rawAuthor.sessionId === "string" ? { sessionId: rawAuthor.sessionId } : {}),
  };
  const to = obj.to.filter((x): x is string => typeof x === "string");
  if (to.length !== obj.to.length) return null;

  const refs =
    Array.isArray(obj.refs) && obj.refs.every((r): r is string => typeof r === "string")
      ? [...obj.refs]
      : undefined;

  const term =
    typeof obj.term === "number" && Number.isSafeInteger(obj.term) && obj.term >= 0
      ? obj.term
      : undefined;
  const originNodeId =
    typeof obj.originNodeId === "string" && obj.originNodeId.length > 0
      ? obj.originNodeId
      : undefined;
  const prevTerm =
    typeof obj.prevTerm === "number" && Number.isSafeInteger(obj.prevTerm) && obj.prevTerm >= 0
      ? obj.prevTerm
      : undefined;

  return {
    seq: obj.seq,
    ts: obj.ts,
    scopeId: expectedScopeId,
    ...(typeof obj.deviceId === "string" ? { deviceId: obj.deviceId } : {}),
    ...(term !== undefined ? { term } : {}),
    ...(originNodeId !== undefined ? { originNodeId } : {}),
    ...(prevTerm !== undefined ? { prevTerm } : {}),
    author,
    to,
    kind: obj.kind as BoardEventKind,
    summary: obj.summary,
    ...(typeof obj.body === "string" ? { body: obj.body } : {}),
    ...(refs !== undefined ? { refs } : {}),
    ...(typeof obj.payloadRef === "string" ? { payloadRef: obj.payloadRef } : {}),
    ...(typeof obj.payloadBytes === "number" && Number.isSafeInteger(obj.payloadBytes)
      ? { payloadBytes: obj.payloadBytes }
      : {}),
    ...(typeof obj.idempotencyKey === "string" ? { idempotencyKey: obj.idempotencyKey } : {}),
  };
}

function parsePersistedMember(raw: unknown): BoardMemberRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.memberId !== "string" ||
    !obj.memberId ||
    typeof obj.handle !== "string" ||
    !obj.handle ||
    typeof obj.state !== "string" ||
    !MEMBER_STATE_SET.has(obj.state) ||
    typeof obj.updatedAt !== "number" ||
    !Number.isFinite(obj.updatedAt) ||
    !obj.binding ||
    typeof obj.binding !== "object" ||
    Array.isArray(obj.binding) ||
    !obj.cursors ||
    typeof obj.cursors !== "object" ||
    Array.isArray(obj.cursors)
  ) {
    return null;
  }
  const b = obj.binding as Record<string, unknown>;
  if (typeof b.transport !== "string" || !TRANSPORT_SET.has(b.transport)) return null;
  const binding: BoardMemberBinding = {
    transport: b.transport as BoardMemberTransport,
    ...(typeof b.engine === "string" ? { engine: b.engine } : {}),
    ...(typeof b.ptyId === "string" ? { ptyId: b.ptyId } : {}),
    ...(typeof b.nativeSessionId === "string" ? { nativeSessionId: b.nativeSessionId } : {}),
    ...(typeof b.workspaceIsolationId === "string"
      ? { workspaceIsolationId: b.workspaceIsolationId }
      : {}),
  };
  const c = obj.cursors as Record<string, unknown>;
  const lastNudgedSeq =
    typeof c.lastNudgedSeq === "number" &&
    Number.isSafeInteger(c.lastNudgedSeq) &&
    c.lastNudgedSeq > 0
      ? c.lastNudgedSeq
      : undefined;
  const cursors: BoardMemberCursors = {
    lastDeliveredSeq:
      typeof c.lastDeliveredSeq === "number" && Number.isSafeInteger(c.lastDeliveredSeq)
        ? Math.max(0, c.lastDeliveredSeq)
        : 0,
    lastReadSeq:
      typeof c.lastReadSeq === "number" && Number.isSafeInteger(c.lastReadSeq)
        ? Math.max(0, c.lastReadSeq)
        : 0,
    lastPostSeq:
      typeof c.lastPostSeq === "number" && Number.isSafeInteger(c.lastPostSeq)
        ? Math.max(0, c.lastPostSeq)
        : 0,
    lastActivityAt:
      typeof c.lastActivityAt === "number" && Number.isFinite(c.lastActivityAt)
        ? c.lastActivityAt
        : obj.updatedAt,
    ...(lastNudgedSeq !== undefined ? { lastNudgedSeq } : {}),
  };

  const displayTitle = sanitizeBoardDisplayText(obj.displayTitle, AGENT_BOARD_LIMITS.maxTitleLength);
  const conversationId =
    typeof obj.conversationId === "string" && obj.conversationId.trim()
      ? obj.conversationId.trim().slice(0, AGENT_BOARD_LIMITS.maxConversationIdLength)
      : undefined;
  const workspaceName = sanitizeBoardDisplayText(
    obj.workspaceName,
    AGENT_BOARD_LIMITS.maxTitleLength,
  );
  const workspaceRoot =
    typeof obj.workspaceRoot === "string" && obj.workspaceRoot.trim()
      ? obj.workspaceRoot
          .replace(/[\x00-\x1f\x7f]/g, "")
          .trim()
          .slice(0, AGENT_BOARD_LIMITS.maxProjectRootLength)
      : undefined;
  const sidebarOrder =
    typeof obj.sidebarOrder === "number" &&
    Number.isSafeInteger(obj.sidebarOrder) &&
    obj.sidebarOrder >= 0 &&
    obj.sidebarOrder <= AGENT_BOARD_LIMITS.maxSidebarOrder
      ? obj.sidebarOrder
      : undefined;
  const sessionKind =
    typeof obj.sessionKind === "string" && SESSION_KIND_SET.has(obj.sessionKind)
      ? (obj.sessionKind as BoardSessionKind)
      : undefined;

  return {
    memberId: obj.memberId,
    handle: obj.handle,
    ...(typeof obj.ownerHandle === "string" ? { ownerHandle: obj.ownerHandle } : {}),
    ...(obj.accessProfile === "read_only" ||
    obj.accessProfile === "workspace_write" ||
    obj.accessProfile === "full"
      ? { accessProfile: obj.accessProfile }
      : {}),
    binding,
    cursors,
    state: obj.state as BoardMemberState,
    ...(typeof obj.pendingWakeSeq === "number" &&
    Number.isSafeInteger(obj.pendingWakeSeq) &&
    obj.pendingWakeSeq > 0
      ? { pendingWakeSeq: obj.pendingWakeSeq }
      : {}),
    updatedAt: obj.updatedAt,
    ...(displayTitle ? { displayTitle } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(workspaceName ? { workspaceName } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
    ...(sidebarOrder !== undefined ? { sidebarOrder } : {}),
    ...(sessionKind ? { sessionKind } : {}),
  };
}

/**
 * Two-layer AOF + seq storage for Agent Board:
 * - Layer 1: `<stateDir>/boards/<accountHash>/scope-index.json` (metadata only; ZERO message bodies).
 * - Layer 2: `<stateDir>/boards/<accountHash>/<scopeDirName>/{board.jsonl,members.json,artifacts/<seq>.md}`.
 */
export class BoardStore {
  readonly stateDir: string;
  readonly boardsDir: string;
  readonly maxResponseBytes: number;

  private readonly clock: () => number;
  private readonly loadedScopes = new Map<string, LoadedBoardScope>();
  private readonly accountIndexes = new Map<string, BoardScopeIndex>();
  private readonly scopeLocks = new Map<string, Promise<void>>();

  constructor(options: BoardStoreOptions) {
    this.stateDir = path.resolve(options.stateDir);
    this.boardsDir = path.join(this.stateDir, "boards");
    this.clock = options.clock ?? (() => Date.now());
    this.maxResponseBytes = Math.min(
      Math.max(1024, options.maxResponseBytes ?? BOARD_MAX_RESPONSE_BYTES),
      BOARD_MAX_RESPONSE_BYTES,
    );
  }

  private scopeMapKey(accountHash: string, scopeId: string): string {
    return `${accountHash}\0${scopeId}`;
  }

  private ensureAccountDir(accountHash: string): { boardsReal: string; accountDir: string; accountReal: string } {
    ensurePrivateDirectory(this.stateDir);
    const stateReal = realpathSync.native(this.stateDir);
    const boardsReal = ensureConfinedPrivateDir(this.boardsDir, stateReal);
    const accountDir = path.join(this.boardsDir, accountHash);
    const accountReal = ensureConfinedPrivateDir(accountDir, boardsReal);
    return { boardsReal, accountDir, accountReal };
  }

  private ensureScopeDir(accountHash: string, scopeId: string): {
    accountDir: string;
    accountReal: string;
    scopeDir: string;
    scopeReal: string;
  } {
    const { accountDir, accountReal } = this.ensureAccountDir(accountHash);
    const scopeDir = path.join(accountDir, deriveBoardScopeDirName(scopeId));
    const scopeReal = ensureConfinedPrivateDir(scopeDir, accountReal);
    return { accountDir, accountReal, scopeDir, scopeReal };
  }

  async withScopeLock<T>(
    accountKey: string | undefined,
    scopeId: string,
    fn: () => T | Promise<T>,
  ): Promise<T> {
    const accountHash = deriveBoardAccountHash(validateBoardAccountKey(accountKey));
    const validatedScopeId = validateBoardScopeId(scopeId);
    const key = this.scopeMapKey(accountHash, validatedScopeId);

    while (this.scopeLocks.has(key)) {
      await this.scopeLocks.get(key);
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.scopeLocks.set(key, gate);
    try {
      return await fn();
    } finally {
      if (this.scopeLocks.get(key) === gate) {
        this.scopeLocks.delete(key);
      }
      release();
    }
  }

  getScopeSummary(scope: LoadedBoardScope): BoardScopeSummary {
    let activeMembers = 0;
    let blockedCount = 0;
    for (const member of scope.members.values()) {
      if (
        member.state === "working" ||
        member.state === "idle_alive" ||
        member.state === "blocked"
      ) {
        activeMembers += 1;
      }
      if (member.state === "blocked") {
        blockedCount += 1;
      }
    }
    return {
      scopeId: scope.scopeId,
      ...(scope.deviceId !== undefined ? { deviceId: scope.deviceId } : {}),
      ...(scope.title !== undefined ? { title: scope.title } : {}),
      ...(scope.projectRoot !== undefined ? { projectRoot: scope.projectRoot } : {}),
      routingPolicy: scope.routingPolicy,
      headSeq: scope.headSeq,
      lastActivityAt: scope.lastActivityAt,
      activeMembers,
      blockedCount,
      stalledHandles: [...scope.stalledHandles].sort(),
    };
  }

  getLoadedScopes(): LoadedBoardScope[] {
    return [...this.loadedScopes.values()];
  }

  /**
   * Synchronously loads (or returns cached) scope state, automatically trimming
   * any torn trailing line in `board.jsonl` on disk.
   */
  loadScopeSync(accountKey: string | undefined, scopeId: string): LoadedBoardScope {
    const validatedAccountKey = normalizeBoardAccountKey(validateBoardAccountKey(accountKey));
    const accountHash = deriveBoardAccountHash(validatedAccountKey);
    const validatedScopeId = validateBoardScopeId(scopeId);
    const mapKey = this.scopeMapKey(accountHash, validatedScopeId);
    const cached = this.loadedScopes.get(mapKey);
    if (cached) return cached;

    const accountDir = path.join(this.boardsDir, accountHash);
    const scopeDir = path.join(accountDir, deriveBoardScopeDirName(validatedScopeId));
    const boardPath = path.join(scopeDir, "board.jsonl");
    const membersPath = path.join(scopeDir, "members.json");
    const sessionDirectoryPath = path.join(scopeDir, "session-directory.json");
    const leaderPath = path.join(scopeDir, "leader.json");
    const artifactsDir = path.join(scopeDir, "artifacts");

    const loaded: LoadedBoardScope = {
      ...(validatedAccountKey ? { accountKey: validatedAccountKey } : {}),
      accountHash,
      scopeId: validatedScopeId,
      scopeDir,
      boardPath,
      membersPath,
      sessionDirectoryPath,
      leaderPath,
      artifactsDir,
      routingPolicy: "hub_and_spoke",
      headSeq: 0,
      lastActivityAt: 0,
      members: new Map(),
      sessionDirectory: [],
      sessionDirectoryUpdatedAt: 0,
      stalledHandles: new Set(),
      events: [],
      idempotencyMap: new Map(),
    };

    if (pathExistsNoFollow(scopeDir)) {
      const stateReal = realpathSync.native(this.stateDir);
      const boardsReal = ensureConfinedPrivateDir(this.boardsDir, stateReal);
      const accountReal = ensureConfinedPrivateDir(accountDir, boardsReal);
      const scopeReal = ensureConfinedPrivateDir(scopeDir, accountReal);

      // 1. Load members.json if present
      if (pathExistsNoFollow(membersPath)) {
        assertSafeTargetFile(membersPath, scopeReal);
        try {
          const parsed = JSON.parse(readFileSync(membersPath, "utf8")) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && parsed.version === 1) {
            if (typeof parsed.deviceId === "string" && parsed.deviceId.trim()) {
              loaded.deviceId = parsed.deviceId.trim();
            }
            if (typeof parsed.title === "string" && parsed.title.trim()) {
              loaded.title = parsed.title.trim();
            }
            if (typeof parsed.projectRoot === "string" && parsed.projectRoot.trim()) {
              loaded.projectRoot = parsed.projectRoot.trim();
            }
            if (typeof parsed.routingPolicy === "string" && ROUTING_POLICY_SET.has(parsed.routingPolicy)) {
              loaded.routingPolicy = parsed.routingPolicy as BoardRoutingPolicy;
            }
            if (typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)) {
              loaded.lastActivityAt = Math.max(loaded.lastActivityAt, parsed.updatedAt);
            }
            if (Array.isArray(parsed.stalledHandles)) {
              for (const h of parsed.stalledHandles) {
                if (typeof h === "string" && h.trim()) {
                  loaded.stalledHandles.add(h.trim());
                }
              }
            }
            if (Array.isArray(parsed.members)) {
              for (const rawMember of parsed.members) {
                const member = parsePersistedMember(rawMember);
                if (member) {
                  loaded.members.set(member.handle, member);
                }
              }
            }
          }
        } catch {
          // Ignore corrupt members.json; board.jsonl remains source of truth for events.
        }
      }

      // 2. Load board.jsonl and automatically trim any torn trailing line from a crash.
      if (pathExistsNoFollow(boardPath)) {
        assertSafeTargetFile(boardPath, scopeReal);
        const rawBuf = readFileSync(boardPath);
        let cursor = 0;
        let validEndOffset = 0;
        let needsTruncate = false;

        while (cursor < rawBuf.length) {
          const nlIdx = rawBuf.indexOf(0x0a, cursor);
          if (nlIdx === -1) {
            // Incomplete line without trailing newline -> torn tail from crash
            needsTruncate = true;
            break;
          }
          const lineText = rawBuf.subarray(cursor, nlIdx).toString("utf8").trim();
          const nextCursor = nlIdx + 1;
          if (lineText.length === 0) {
            cursor = nextCursor;
            validEndOffset = nextCursor;
            continue;
          }
          let parsedLine: unknown;
          try {
            parsedLine = JSON.parse(lineText);
          } catch {
            needsTruncate = true;
            break;
          }
          const ev = parsePersistedEvent(parsedLine, validatedScopeId);
          if (!ev || ev.seq <= loaded.headSeq) {
            needsTruncate = true;
            break;
          }
          loaded.events.push(ev);
          loaded.headSeq = ev.seq;
          loaded.lastActivityAt = Math.max(loaded.lastActivityAt, ev.ts);
          if (ev.idempotencyKey) {
            loaded.idempotencyMap.set(ev.idempotencyKey, ev);
          }
          cursor = nextCursor;
          validEndOffset = nextCursor;
        }

        if (needsTruncate && validEndOffset < rawBuf.length) {
          truncateSync(boardPath, validEndOffset);
        }
      }

      // 3. Load session-directory.json if present (fail-safe on corrupt file)
      if (pathExistsNoFollow(sessionDirectoryPath)) {
        assertSafeTargetFile(sessionDirectoryPath, scopeReal);
        try {
          const rawDirText = readFileSync(sessionDirectoryPath, "utf8");
          if (Buffer.byteLength(rawDirText, "utf8") <= AGENT_BOARD_LIMITS.maxSessionDirectoryBytes) {
            const parsed = JSON.parse(rawDirText) as Record<string, unknown>;
            if (
              parsed &&
              typeof parsed === "object" &&
              parsed.version === 1 &&
              Array.isArray(parsed.entries)
            ) {
              const entries: SessionDirectoryEntry[] = [];
              for (const rawEntry of parsed.entries.slice(
                0,
                AGENT_BOARD_LIMITS.maxSessionDirectoryEntries,
              )) {
                try {
                  entries.push(validateSessionDirectoryEntry(rawEntry));
                } catch {
                  // Skip malformed persisted entry
                }
              }
              loaded.sessionDirectory = entries;
              if (typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)) {
                loaded.sessionDirectoryUpdatedAt = parsed.updatedAt;
              }
            }
          }
        } catch {
          // Ignore corrupt session-directory.json
        }
      }
    }

    this.loadedScopes.set(mapKey, loaded);
    return loaded;
  }

  /** Persists the authoritative desktop sidebar session directory atomically (0600, bounded). */
  syncSessionDirectory(input: BoardSyncSessionDirectoryInput): BoardSyncSessionDirectoryResult {
    const validated = validateBoardSyncSessionDirectoryInput(input);
    const scope = this.loadScopeSync(validated.accountKey, validated.scopeId);
    const { scopeReal } = this.ensureScopeDir(scope.accountHash, scope.scopeId);
    const now = this.clock();
    const payload: PersistedSessionDirectoryFile = {
      version: 1,
      scopeId: scope.scopeId,
      syncedAt: validated.syncedAt ?? now,
      updatedAt: now,
      entries: validated.entries.map(cloneSessionDirectoryEntry),
    };
    const serialized = `${JSON.stringify(payload)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > AGENT_BOARD_LIMITS.maxSessionDirectoryBytes) {
      throw new ManagedPtyError(
        "session_directory_too_large",
        `Session directory exceeds maximum ${AGENT_BOARD_LIMITS.maxSessionDirectoryBytes} bytes`,
      );
    }
    writeTextAtomicPrivate(scope.sessionDirectoryPath, serialized, scopeReal);
    scope.sessionDirectory = validated.entries.map(cloneSessionDirectoryEntry);
    scope.sessionDirectoryUpdatedAt = now;
    return {
      scopeId: scope.scopeId,
      count: scope.sessionDirectory.length,
      updatedAt: now,
    };
  }

  getSessionDirectory(
    accountKey: string | undefined,
    scopeId: string,
  ): { entries: SessionDirectoryEntry[]; updatedAt: number } {
    const scope = this.loadScopeSync(accountKey, scopeId);
    return {
      entries: scope.sessionDirectory.map(cloneSessionDirectoryEntry),
      updatedAt: scope.sessionDirectoryUpdatedAt,
    };
  }

  /**
   * Reconciles persisted `managed_pty` members in a loaded scope whose state is
   * active (`idle_alive` | `working` | `blocked`) even though their `binding.ptyId`
   * is no longer running in the live `ManagedPtyManager`, demoting them to `parked_retired`.
   */
  reconcileGhostManagedPtyMembers(
    accountKey: string | undefined,
    scopeId: string,
    isPtyRunning: (ptyId: string) => boolean,
  ): number {
    const scope = this.loadScopeSync(accountKey, scopeId);
    const now = this.clock();
    let demoted = 0;
    for (const member of scope.members.values()) {
      if (member.binding.transport !== "managed_pty") continue;
      if (
        member.state !== "idle_alive" &&
        member.state !== "working" &&
        member.state !== "blocked"
      ) {
        continue;
      }
      const ptyId = member.binding.ptyId;
      if (ptyId && isPtyRunning(ptyId)) continue;
      member.state = "parked_retired";
      member.updatedAt = now;
      scope.stalledHandles.delete(member.handle);
      demoted += 1;
    }
    if (demoted > 0) {
      this.persistMembers(scope);
      this.refreshScopeIndex(scope);
    }
    return demoted;
  }

  /**
   * Startup reconciliation across all persisted `<boardsDir>/<accountHash>/<scopeDir>/members.json`
   * files so dead PTYs from prior daemon runs never remain stuck in `idle_alive`/`working`/`blocked`.
   */
  reconcileGhostManagedPtyMembersAllAccounts(
    isPtyRunning: (ptyId: string) => boolean,
  ): number {
    if (!pathExistsNoFollow(this.boardsDir)) return 0;
    let totalDemoted = 0;
    const now = this.clock();

    try {
      const stateReal = realpathSync.native(this.stateDir);
      const boardsReal = ensureConfinedPrivateDir(this.boardsDir, stateReal);

      for (const acctEntry of readdirSync(this.boardsDir, { withFileTypes: true })) {
        if (!acctEntry.isDirectory() || acctEntry.isSymbolicLink() || acctEntry.name.startsWith(".")) {
          continue;
        }
        const accountHash = acctEntry.name;
        const accountDir = path.join(this.boardsDir, accountHash);
        let accountReal: string;
        try {
          accountReal = ensureConfinedPrivateDir(accountDir, boardsReal);
        } catch {
          continue;
        }

        let accountTouched = false;
        for (const scopeEntry of readdirSync(accountDir, { withFileTypes: true })) {
          if (
            !scopeEntry.isDirectory() ||
            scopeEntry.isSymbolicLink() ||
            scopeEntry.name.startsWith(".")
          ) {
            continue;
          }
          const scopeDir = path.join(accountDir, scopeEntry.name);
          const membersPath = path.join(scopeDir, "members.json");
          if (!pathExistsNoFollow(membersPath)) continue;

          try {
            const scopeReal = ensureConfinedPrivateDir(scopeDir, accountReal);
            assertSafeTargetFile(membersPath, scopeReal);
            const parsed = JSON.parse(readFileSync(membersPath, "utf8")) as Record<string, unknown>;
            if (
              !parsed ||
              typeof parsed !== "object" ||
              parsed.version !== 1 ||
              typeof parsed.scopeId !== "string" ||
              !Array.isArray(parsed.members)
            ) {
              continue;
            }
            const scopeId = parsed.scopeId;
            const cached = this.loadedScopes.get(this.scopeMapKey(accountHash, scopeId));
            if (cached) {
              let cachedDemoted = 0;
              for (const member of cached.members.values()) {
                if (member.binding.transport !== "managed_pty") continue;
                if (
                  member.state !== "idle_alive" &&
                  member.state !== "working" &&
                  member.state !== "blocked"
                ) {
                  continue;
                }
                if (member.binding.ptyId && isPtyRunning(member.binding.ptyId)) continue;
                member.state = "parked_retired";
                member.updatedAt = now;
                cached.stalledHandles.delete(member.handle);
                cachedDemoted += 1;
              }
              if (cachedDemoted > 0) {
                this.persistMembers(cached);
                this.refreshScopeIndex(cached);
                totalDemoted += cachedDemoted;
              }
              continue;
            }

            const stalledSet = new Set<string>(
              Array.isArray(parsed.stalledHandles)
                ? parsed.stalledHandles.filter((h): h is string => typeof h === "string")
                : [],
            );
            let scopeDemoted = 0;
            const nextMembers: BoardMemberRecord[] = [];
            for (const rawMember of parsed.members) {
              const member = parsePersistedMember(rawMember);
              if (!member) continue;
              if (
                member.binding.transport === "managed_pty" &&
                (member.state === "idle_alive" ||
                  member.state === "working" ||
                  member.state === "blocked") &&
                (!member.binding.ptyId || !isPtyRunning(member.binding.ptyId))
              ) {
                member.state = "parked_retired";
                member.updatedAt = now;
                stalledSet.delete(member.handle);
                scopeDemoted += 1;
              }
              nextMembers.push(member);
            }

            if (scopeDemoted > 0) {
              const nextPayload: PersistedMembersFile = {
                version: 1,
                scopeId,
                ...(typeof parsed.deviceId === "string" && parsed.deviceId.trim()
                  ? { deviceId: parsed.deviceId.trim() }
                  : {}),
                ...(typeof parsed.title === "string" && parsed.title.trim()
                  ? { title: parsed.title.trim() }
                  : {}),
                ...(typeof parsed.projectRoot === "string" && parsed.projectRoot.trim()
                  ? { projectRoot: parsed.projectRoot.trim() }
                  : {}),
                routingPolicy:
                  typeof parsed.routingPolicy === "string" &&
                  ROUTING_POLICY_SET.has(parsed.routingPolicy)
                    ? (parsed.routingPolicy as BoardRoutingPolicy)
                    : "hub_and_spoke",
                ...(stalledSet.size > 0 ? { stalledHandles: [...stalledSet].sort() } : {}),
                updatedAt: now,
                members: nextMembers.sort((a, b) => a.handle.localeCompare(b.handle)),
              };
              writeTextAtomicPrivate(
                membersPath,
                `${JSON.stringify(nextPayload, null, 2)}\n`,
                scopeReal,
              );
              totalDemoted += scopeDemoted;
              accountTouched = true;
            }
          } catch {
            // Skip unreadable or malformed scope
          }
        }

        // Invalidate stale cached/persisted scope-index counts for this account if mutated on disk.
        if (accountTouched) {
          this.accountIndexes.delete(accountHash);
          const indexPath = path.join(accountDir, "scope-index.json");
          if (pathExistsNoFollow(indexPath)) {
            try {
              assertSafeTargetFile(indexPath, accountReal);
              const rawIdx = JSON.parse(readFileSync(indexPath, "utf8")) as Record<string, unknown>;
              if (rawIdx && typeof rawIdx === "object" && rawIdx.version === 1 && Array.isArray(rawIdx.scopes)) {
                const updatedScopes: BoardScopeSummary[] = [];
                for (const rawScope of rawIdx.scopes) {
                  if (!rawScope || typeof rawScope !== "object") continue;
                  const s = rawScope as Record<string, unknown>;
                  if (typeof s.scopeId !== "string" || !s.scopeId) continue;
                  const mPath = path.join(
                    accountDir,
                    deriveBoardScopeDirName(s.scopeId),
                    "members.json",
                  );
                  if (pathExistsNoFollow(mPath)) {
                    try {
                      const mp = JSON.parse(readFileSync(mPath, "utf8")) as Record<string, unknown>;
                      if (Array.isArray(mp.members)) {
                        let activeMembers = 0;
                        let blockedCount = 0;
                        for (const rm of mp.members) {
                          const m = parsePersistedMember(rm);
                          if (!m) continue;
                          if (
                            m.state === "working" ||
                            m.state === "idle_alive" ||
                            m.state === "blocked"
                          ) {
                            activeMembers += 1;
                          }
                          if (m.state === "blocked") blockedCount += 1;
                        }
                        const stalledHandles = Array.isArray(mp.stalledHandles)
                          ? mp.stalledHandles.filter((h): h is string => typeof h === "string").sort()
                          : [];
                        updatedScopes.push({
                          ...(s as unknown as BoardScopeSummary),
                          activeMembers,
                          blockedCount,
                          stalledHandles,
                        });
                        continue;
                      }
                    } catch {
                      // Fall through to keep existing entry
                    }
                  }
                  updatedScopes.push(s as unknown as BoardScopeSummary);
                }
                const nextIdx: BoardScopeIndex = {
                  version: 1,
                  indexRevision:
                    typeof rawIdx.indexRevision === "number" &&
                    Number.isSafeInteger(rawIdx.indexRevision)
                      ? rawIdx.indexRevision + 1
                      : 1,
                  updatedAt: now,
                  scopes: updatedScopes,
                };
                writeTextAtomicPrivate(
                  indexPath,
                  `${JSON.stringify(nextIdx, null, 2)}\n`,
                  accountReal,
                );
                this.accountIndexes.set(accountHash, nextIdx);
              }
            } catch {
              // Best-effort index count refresh
            }
          }
        }
      }
    } catch {
      // Best-effort startup reconciliation
    }
    return totalDemoted;
  }

  /** Upserts a member and optional scope metadata, persisting `members.json` and `scope-index.json`. */
  upsertMember(opts: {
    accountKey?: string;
    scopeId: string;
    handle: string;
    memberId?: string;
    ownerHandle?: string;
    accessProfile?: BoardMemberRecord["accessProfile"];
    binding: BoardMemberBinding;
    state?: BoardMemberState;
    scopeMeta?: BoardScopeMetaInput;
    displayTitle?: string;
    conversationId?: string;
    workspaceName?: string;
    workspaceRoot?: string;
    sidebarOrder?: number;
    sessionKind?: BoardSessionKind;
  }): { member: BoardMemberRecord; scope: BoardScopeSummary } {
    const scope = this.loadScopeSync(opts.accountKey, opts.scopeId);
    const now = this.clock();

    if (opts.scopeMeta) {
      if (opts.scopeMeta.projectRoot !== undefined) {
        const prevCanon = normalizeCanonicalWorkspaceRoot(scope.projectRoot);
        const nextCanon = normalizeCanonicalWorkspaceRoot(opts.scopeMeta.projectRoot);
        if (
          prevCanon !== undefined &&
          nextCanon !== undefined &&
          prevCanon !== nextCanon &&
          opts.scopeMeta.title === undefined
        ) {
          delete scope.title;
        }
        scope.projectRoot = opts.scopeMeta.projectRoot;
      }
      if (opts.scopeMeta.title !== undefined) scope.title = opts.scopeMeta.title;
      if (opts.scopeMeta.deviceId !== undefined) scope.deviceId = opts.scopeMeta.deviceId;
      if (opts.scopeMeta.routingPolicy !== undefined) {
        scope.routingPolicy = opts.scopeMeta.routingPolicy;
      }
    }

    const handle = validateBoardHandle(opts.handle, { allowBroadcast: false });
    const existing = scope.members.get(handle);
    const member: BoardMemberRecord = existing
      ? {
          ...existing,
          ...(opts.memberId !== undefined ? { memberId: opts.memberId } : {}),
          ...(opts.ownerHandle !== undefined ? { ownerHandle: opts.ownerHandle } : {}),
          ...(opts.accessProfile !== undefined ? { accessProfile: opts.accessProfile } : {}),
          ...(opts.displayTitle !== undefined ? { displayTitle: opts.displayTitle } : {}),
          ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
          ...(opts.workspaceName !== undefined ? { workspaceName: opts.workspaceName } : {}),
          ...(opts.workspaceRoot !== undefined ? { workspaceRoot: opts.workspaceRoot } : {}),
          ...(opts.sidebarOrder !== undefined ? { sidebarOrder: opts.sidebarOrder } : {}),
          ...(opts.sessionKind !== undefined ? { sessionKind: opts.sessionKind } : {}),
          binding: { ...opts.binding },
          state: opts.state ?? existing.state,
          cursors: {
            ...existing.cursors,
            lastActivityAt: now,
          },
          updatedAt: now,
        }
      : {
          memberId: opts.memberId ?? `mbr_${randomBytes(6).toString("hex")}`,
          handle,
          ...(opts.ownerHandle !== undefined ? { ownerHandle: opts.ownerHandle } : {}),
          ...(opts.accessProfile !== undefined ? { accessProfile: opts.accessProfile } : {}),
          ...(opts.displayTitle !== undefined ? { displayTitle: opts.displayTitle } : {}),
          ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
          ...(opts.workspaceName !== undefined ? { workspaceName: opts.workspaceName } : {}),
          ...(opts.workspaceRoot !== undefined ? { workspaceRoot: opts.workspaceRoot } : {}),
          ...(opts.sidebarOrder !== undefined ? { sidebarOrder: opts.sidebarOrder } : {}),
          ...(opts.sessionKind !== undefined ? { sessionKind: opts.sessionKind } : {}),
          binding: { ...opts.binding },
          cursors: {
            lastDeliveredSeq: 0,
            lastReadSeq: 0,
            lastPostSeq: 0,
            lastActivityAt: now,
          },
          state: opts.state ?? "idle_alive",
          updatedAt: now,
        };

    scope.members.set(handle, member);
    if (member.state === "blocked" || member.state === "killed") {
      scope.stalledHandles.delete(handle);
    }
    scope.lastActivityAt = Math.max(scope.lastActivityAt, now);

    this.persistMembers(scope);
    const summary = this.refreshScopeIndex(scope);
    return { member: cloneMember(member), scope: summary };
  }

  /** Persists in-memory member/scope mutations to `members.json` and updates `scope-index.json`. */
  persistScopeState(scope: LoadedBoardScope, updateIndex = true): BoardScopeSummary {
    this.persistMembers(scope);
    if (updateIndex) {
      return this.refreshScopeIndex(scope);
    }
    return this.getScopeSummary(scope);
  }

  /**
   * Appends a single event to `board.jsonl`, automatically externalizing `body`
   * exceeding `4096` UTF-8 bytes to `artifacts/<seq>.md`, and deduplicating by `idempotencyKey`.
   */
  appendEvent(opts: {
    accountKey?: string;
    scopeId: string;
    author: BoardEventAuthor;
    to: string[];
    kind: BoardEventKind;
    summary: string;
    body?: string;
    refs?: string[];
    idempotencyKey?: string;
    deviceId?: string;
    term?: number;
    originNodeId?: string;
    prevTerm?: number;
    advanceAuthorPostCursor?: boolean;
  }): { event: BoardEvent; deduplicated: boolean; headSeq: number; scope: LoadedBoardScope } {
    const scope = this.loadScopeSync(opts.accountKey, opts.scopeId);

    if (opts.idempotencyKey) {
      const existing = scope.idempotencyMap.get(opts.idempotencyKey);
      if (existing) {
        return {
          event: cloneEvent(existing),
          deduplicated: true,
          headSeq: scope.headSeq,
          scope,
        };
      }
    }

    const { scopeReal } = this.ensureScopeDir(scope.accountHash, scope.scopeId);
    const seq = scope.headSeq + 1;
    const ts = this.clock();

    let inlineBody: string | undefined = opts.body;
    let payloadRef: string | undefined;
    let payloadBytes: number | undefined;

    if (opts.body !== undefined) {
      const byteLen = Buffer.byteLength(opts.body, "utf8");
      if (byteLen > AGENT_BOARD_LIMITS.maxInlineBodyBytes) {
        const artifactsReal = ensureConfinedPrivateDir(scope.artifactsDir, scopeReal);
        const artifactFilename = `${seq}.md`;
        const artifactPath = path.join(scope.artifactsDir, artifactFilename);
        writeTextAtomicPrivate(artifactPath, opts.body, artifactsReal);
        payloadRef = `artifacts/${artifactFilename}`;
        payloadBytes = byteLen;
        inlineBody = undefined;
      }
    }

    const event: BoardEvent = {
      seq,
      ts,
      scopeId: scope.scopeId,
      ...(opts.deviceId ?? scope.deviceId ? { deviceId: opts.deviceId ?? scope.deviceId } : {}),
      ...(opts.term !== undefined ? { term: opts.term } : {}),
      ...(opts.originNodeId !== undefined ? { originNodeId: opts.originNodeId } : {}),
      ...(opts.prevTerm !== undefined ? { prevTerm: opts.prevTerm } : {}),
      author: cloneAuthor(opts.author),
      to: [...opts.to],
      kind: opts.kind,
      summary: opts.summary,
      ...(inlineBody !== undefined ? { body: inlineBody } : {}),
      ...(opts.refs !== undefined ? { refs: [...opts.refs] } : {}),
      ...(payloadRef !== undefined ? { payloadRef } : {}),
      ...(payloadBytes !== undefined ? { payloadBytes } : {}),
      ...(opts.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}),
    };

    assertSafeTargetFile(scope.boardPath, scopeReal);
    const line = `${JSON.stringify(event)}\n`;
    const openFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_APPEND |
      (fsConstants.O_NOFOLLOW ?? 0);
    let fd: number;
    try {
      fd = openSync(scope.boardPath, openFlags, 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ELOOP" || code === "EMLINK") {
        throw new ManagedPtyError(
          "insecure_board_path",
          `Refusing symlink target on open: ${scope.boardPath}`,
        );
      }
      throw err;
    }
    try {
      if (process.platform !== "win32") {
        fchmodSync(fd, 0o600);
      }
      writeSync(fd, line, null, "utf8");
    } finally {
      closeSync(fd);
    }

    scope.events.push(event);
    scope.headSeq = seq;
    scope.lastActivityAt = Math.max(scope.lastActivityAt, ts);
    if (event.idempotencyKey) {
      scope.idempotencyMap.set(event.idempotencyKey, event);
    }

    // Update author cursor / stall state if author is a registered member
    const authorMember = scope.members.get(event.author.handle);
    if (authorMember) {
      if (opts.advanceAuthorPostCursor !== false) {
        authorMember.cursors.lastPostSeq = seq;
      }
      authorMember.cursors.lastActivityAt = ts;
      authorMember.updatedAt = ts;
      scope.stalledHandles.delete(authorMember.handle);
      if (event.kind === "blocked") {
        authorMember.state = "blocked";
      }
      if (
        event.kind === "done" &&
        authorMember.pendingWakeSeq !== undefined &&
        authorMember.pendingWakeSeq <= seq
      ) {
        authorMember.pendingWakeSeq = undefined;
      }
      this.persistMembers(scope);
    } else if (scope.members.size === 0 && !existsSync(scope.membersPath)) {
      this.persistMembers(scope);
    }

    this.refreshScopeIndex(scope);

    return {
      event: cloneEvent(event),
      deduplicated: false,
      headSeq: scope.headSeq,
      scope,
    };
  }

  /** Reads events by `since` and/or `seqs`, optionally hydrating externalized `artifacts/<seq>.md`. */
  readEvents(opts: {
    accountKey?: string;
    scopeId: string;
    since?: number;
    throughSeq?: number;
    seqs?: number[];
    limit: number;
    includeArtifacts: boolean;
  }): { scopeId: string; headSeq: number; events: BoardEvent[]; truncated?: boolean } {
    const scope = this.loadScopeSync(opts.accountKey, opts.scopeId);
    const effectiveLimit = Math.min(Math.max(1, opts.limit), AGENT_BOARD_LIMITS.maxReadLimit);
    // Apply the commit boundary before limit, byte budgeting or hydration.
    const headSeq = Math.min(opts.throughSeq ?? scope.headSeq, scope.headSeq);
    const visible = headSeq < scope.headSeq
      ? scope.events.filter((ev) => ev.seq <= headSeq)
      : scope.events;
    let selected: BoardEvent[];

    if (opts.seqs && opts.seqs.length > 0) {
      const wanted = new Set(opts.seqs);
      selected = visible.filter((ev) => wanted.has(ev.seq));
    } else if (opts.since !== undefined) {
      selected = visible.filter((ev) => ev.seq > opts.since!);
    } else {
      selected = visible.slice(-effectiveLimit);
    }

    const packed = packBoardEventsWithinBudget(selected, {
      maxCount: effectiveLimit,
      maxBytes: this.maxResponseBytes,
      hydrate: (ev) => {
        const copy = cloneEvent(ev);
        if (opts.includeArtifacts && copy.payloadRef && copy.body === undefined) {
          copy.body = this.readArtifact(scope, copy.payloadRef);
        }
        return copy;
      },
    });

    return {
      scopeId: scope.scopeId,
      headSeq,
      events: packed.events,
      ...(packed.truncated ? { truncated: true } : {}),
    };
  }

  readArtifact(scope: LoadedBoardScope, payloadRef: string): string {
    const match = ARTIFACT_REF_RE.exec(payloadRef);
    if (!match) {
      throw new ManagedPtyError("invalid_board_artifact_ref", `Invalid artifact ref: ${payloadRef}`);
    }
    const stateReal = realpathSync.native(this.stateDir);
    const boardsReal = ensureConfinedPrivateDir(this.boardsDir, stateReal);
    const accountReal = ensureConfinedPrivateDir(path.join(this.boardsDir, scope.accountHash), boardsReal);
    const scopeReal = ensureConfinedPrivateDir(scope.scopeDir, accountReal);
    const artifactsReal = ensureConfinedPrivateDir(scope.artifactsDir, scopeReal);

    const artifactPath = path.join(scope.artifactsDir, `${match[1]}.md`);
    assertSafeTargetFile(artifactPath, artifactsReal);
    if (!existsSync(artifactPath)) {
      throw new ManagedPtyError("board_artifact_missing", `Artifact missing: ${payloadRef}`);
    }
    const resolvedArtifact = realpathSync.native(artifactPath);
    if (!isConfinedWithin(resolvedArtifact, artifactsReal)) {
      throw new ManagedPtyError("board_path_escape", `Artifact path escaped confinement`);
    }
    return readFileSync(artifactPath, "utf8");
  }

  hasArtifact(scopeId: string, payloadRef: string, accountKey?: string): boolean {
    const match = ARTIFACT_REF_RE.exec(payloadRef);
    if (!match) {
      throw new ManagedPtyError("invalid_board_artifact_ref", `Invalid artifact ref: ${payloadRef}`);
    }
    const scope = this.loadScopeSync(accountKey, scopeId);
    const artifactPath = path.join(scope.artifactsDir, `${match[1]}.md`);
    if (!pathExistsNoFollow(artifactPath)) return false;
    const st = lstatSync(artifactPath);
    return !st.isSymbolicLink() && st.isFile();
  }

  getReferencedArtifactRefs(scopeId: string, accountKey?: string): Set<string> {
    const scope = this.loadScopeSync(accountKey, scopeId);
    const refs = new Set<string>();
    for (const ev of scope.events) {
      if (ev.payloadRef) refs.add(ev.payloadRef);
    }
    return refs;
  }

  hasPersistedLeaderState(scopeId: string, accountKey?: string): boolean {
    const scope = this.loadScopeSync(accountKey, scopeId);
    return pathExistsNoFollow(scope.leaderPath);
  }

  readArtifactContent(
    scopeId: string,
    payloadRef: string,
    accountKey?: string,
  ): ArtifactContentRecord | null {
    const match = ARTIFACT_REF_RE.exec(payloadRef);
    if (!match) {
      throw new ManagedPtyError("invalid_board_artifact_ref", `Invalid artifact ref: ${payloadRef}`);
    }
    const scope = this.loadScopeSync(accountKey, scopeId);
    if (!pathExistsNoFollow(scope.artifactsDir)) return null;
    const stateReal = realpathSync.native(this.stateDir);
    const boardsReal = ensureConfinedPrivateDir(this.boardsDir, stateReal);
    const accountReal = ensureConfinedPrivateDir(
      path.join(this.boardsDir, scope.accountHash),
      boardsReal,
    );
    const scopeReal = ensureConfinedPrivateDir(scope.scopeDir, accountReal);
    const artifactsReal = ensureConfinedPrivateDir(scope.artifactsDir, scopeReal);

    const artifactPath = path.join(scope.artifactsDir, `${match[1]}.md`);
    assertSafeTargetFile(artifactPath, artifactsReal);
    if (!pathExistsNoFollow(artifactPath)) return null;
    const resolvedArtifact = realpathSync.native(artifactPath);
    if (!isConfinedWithin(resolvedArtifact, artifactsReal)) {
      throw new ManagedPtyError("board_path_escape", `Artifact path escaped confinement`);
    }
    const content = readFileSync(artifactPath, "utf8");
    const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
    return {
      payloadRef,
      content,
      sha256,
      sizeBytes: Buffer.byteLength(content, "utf8"),
    };
  }

  writeReplicatedArtifact(
    scopeId: string,
    payloadRef: string,
    content: string,
    expectedSha256?: string,
    accountKey?: string,
  ): ArtifactContentRecord {
    const match = ARTIFACT_REF_RE.exec(payloadRef);
    if (!match) {
      throw new ManagedPtyError("invalid_board_artifact_ref", `Invalid artifact ref: ${payloadRef}`);
    }
    if (typeof content !== "string" || content.includes("\0")) {
      throw new ManagedPtyError("invalid_board_post", "Replicated artifact content is invalid");
    }
    const sizeBytes = Buffer.byteLength(content, "utf8");
    if (sizeBytes > AGENT_BOARD_LIMITS.maxBodyBytes) {
      throw new ManagedPtyError(
        "invalid_board_post",
        `Artifact exceeds maximum ${AGENT_BOARD_LIMITS.maxBodyBytes} bytes`,
      );
    }
    const actualSha256 = createHash("sha256").update(content, "utf8").digest("hex");
    if (expectedSha256 !== undefined) {
      const expectedNorm = expectedSha256.trim().toLowerCase();
      const aBuf = Buffer.from(actualSha256, "utf8");
      const eBuf = Buffer.from(expectedNorm, "utf8");
      if (aBuf.length !== eBuf.length || !timingSafeEqual(aBuf, eBuf)) {
        throw new ManagedPtyError(
          "board_artifact_integrity_mismatch",
          `Artifact SHA-256 mismatch for ${payloadRef}`,
        );
      }
    }

    const scope = this.loadScopeSync(accountKey, scopeId);
    const { scopeReal } = this.ensureScopeDir(scope.accountHash, scope.scopeId);
    const artifactsReal = ensureConfinedPrivateDir(scope.artifactsDir, scopeReal);
    const artifactPath = path.join(scope.artifactsDir, `${match[1]}.md`);
    writeTextAtomicPrivate(artifactPath, content, artifactsReal);

    return {
      payloadRef,
      content,
      sha256: actualSha256,
      sizeBytes,
    };
  }

  readLeaderState(scopeId: string, accountKey?: string): PersistedBoardLeaderState | null {
    const scope = this.loadScopeSync(accountKey, scopeId);
    if (!pathExistsNoFollow(scope.leaderPath)) return null;

    const stateReal = realpathSync.native(this.stateDir);
    const boardsReal = ensureConfinedPrivateDir(this.boardsDir, stateReal);
    const accountReal = ensureConfinedPrivateDir(
      path.join(this.boardsDir, scope.accountHash),
      boardsReal,
    );
    const scopeReal = ensureConfinedPrivateDir(scope.scopeDir, accountReal);
    assertSafeTargetFile(scope.leaderPath, scopeReal);

    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(scope.leaderPath, "utf8"));
    } catch {
      throw new ManagedPtyError(
        "corrupt_leader_state",
        `Malformed leader.json for scope ${scope.scopeId}`,
      );
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ManagedPtyError(
        "corrupt_leader_state",
        `Invalid leader.json root for scope ${scope.scopeId}`,
      );
    }
    const obj = raw as Record<string, unknown>;
    if (
      obj.version !== 1 ||
      typeof obj.currentTerm !== "number" ||
      !Number.isSafeInteger(obj.currentTerm) ||
      obj.currentTerm < 0 ||
      (obj.votedFor !== null && typeof obj.votedFor !== "string") ||
      (obj.leaderNodeId !== null && typeof obj.leaderNodeId !== "string") ||
      typeof obj.commitSeq !== "number" ||
      !Number.isSafeInteger(obj.commitSeq) ||
      obj.commitSeq < 0 ||
      typeof obj.leaseExpiresAt !== "number" ||
      !Number.isFinite(obj.leaseExpiresAt) ||
      obj.leaseExpiresAt < 0 ||
      typeof obj.updatedAt !== "number" ||
      !Number.isFinite(obj.updatedAt) ||
      obj.updatedAt < 0
    ) {
      throw new ManagedPtyError(
        "corrupt_leader_state",
        `Invalid leader.json fields for scope ${scope.scopeId}`,
      );
    }

    return {
      version: 1,
      currentTerm: obj.currentTerm,
      votedFor: obj.votedFor,
      leaderNodeId: obj.leaderNodeId,
      ...(typeof obj.leaderHandle === "string" && obj.leaderHandle
        ? { leaderHandle: obj.leaderHandle }
        : {}),
      ...(typeof obj.leaderMemberId === "string" && obj.leaderMemberId
        ? { leaderMemberId: obj.leaderMemberId }
        : {}),
      commitSeq: obj.commitSeq,
      leaseExpiresAt: obj.leaseExpiresAt,
      updatedAt: obj.updatedAt,
    };
  }

  writeLeaderState(
    scopeId: string,
    state: PersistedBoardLeaderState,
    accountKey?: string,
  ): void {
    const scope = this.loadScopeSync(accountKey, scopeId);
    const { scopeReal } = this.ensureScopeDir(scope.accountHash, scope.scopeId);

    const existing = this.readLeaderState(scopeId, accountKey);
    if (existing && state.currentTerm < existing.currentTerm) {
      throw new ManagedPtyError(
        "stale_term",
        `Refusing to regress persisted term from ${existing.currentTerm} to ${state.currentTerm}`,
      );
    }

    const normalized: PersistedBoardLeaderState = {
      version: 1,
      currentTerm: state.currentTerm,
      votedFor: state.votedFor,
      leaderNodeId: state.leaderNodeId,
      ...(state.leaderHandle ? { leaderHandle: state.leaderHandle } : {}),
      ...(state.leaderMemberId ? { leaderMemberId: state.leaderMemberId } : {}),
      commitSeq: state.commitSeq,
      leaseExpiresAt: state.leaseExpiresAt,
      updatedAt: state.updatedAt,
    };
    writeTextAtomicPrivate(scope.leaderPath, `${JSON.stringify(normalized, null, 2)}\n`, scopeReal);
  }

  private findEventBySeq(scope: LoadedBoardScope, seq: number): BoardEvent | undefined {
    if (seq < 1 || scope.events.length === 0) return undefined;
    const direct = scope.events[seq - 1];
    if (direct && direct.seq === seq) return direct;
    let lo = 0;
    let hi = scope.events.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const candidate = scope.events[mid]!;
      if (candidate.seq === seq) return candidate;
      if (candidate.seq < seq) lo = mid + 1;
      else hi = mid - 1;
    }
    return undefined;
  }

  getLastLogMeta(scopeId: string, accountKey?: string): { lastLogSeq: number; lastLogTerm: number } {
    const scope = this.loadScopeSync(accountKey, scopeId);
    if (scope.events.length === 0) {
      return { lastLogSeq: 0, lastLogTerm: 0 };
    }
    const last = scope.events[scope.events.length - 1]!;
    return {
      lastLogSeq: last.seq,
      lastLogTerm: last.term ?? 0,
    };
  }

  getLogTerm(scopeId: string, seq: number, accountKey?: string): number | null {
    if (!Number.isSafeInteger(seq) || seq < 0) return null;
    if (seq === 0) return 0;
    const scope = this.loadScopeSync(accountKey, scopeId);
    const ev = this.findEventBySeq(scope, seq);
    return ev ? (ev.term ?? 0) : null;
  }

  getEventsAfter(
    scopeId: string,
    afterSeq: number,
    limit?: number,
    accountKey?: string,
  ): BoardEvent[] {
    const scope = this.loadScopeSync(accountKey, scopeId);
    const filtered = scope.events.filter((ev) => ev.seq > afterSeq);
    const sliced = limit !== undefined && filtered.length > limit ? filtered.slice(0, limit) : filtered;
    return sliced.map(cloneEvent);
  }

  /**
   * Replicates leader log entries onto a follower with Raft prefix verification,
   * idempotent `(seq, term)` deduplication, and atomic truncation of divergent uncommitted tails.
   */
  appendReplicatedEntries(
    scopeId: string,
    opts: AppendReplicatedEntriesInput,
  ): AppendReplicatedEntriesResult {
    const scope = this.loadScopeSync(opts.accountKey, scopeId);

    // 1. Exact prefix check at (prevLogSeq, prevLogTerm)
    if (opts.prevLogSeq === 0) {
      if (opts.prevLogTerm !== 0) {
        return {
          ok: false,
          matchSeq: scope.headSeq,
          appendedEvents: [],
          conflictSeq: 1,
          conflictTerm: 0,
        };
      }
    } else {
      const localTerm = this.getLogTerm(scopeId, opts.prevLogSeq, opts.accountKey);
      if (localTerm === null) {
        return {
          ok: false,
          matchSeq: scope.headSeq,
          appendedEvents: [],
          conflictSeq: scope.headSeq + 1,
          conflictTerm: 0,
        };
      }
      if (localTerm !== opts.prevLogTerm) {
        // Fast backtrack: report the first seq belonging to localTerm
        let firstSeq = opts.prevLogSeq;
        for (let idx = scope.events.length - 1; idx >= 0; idx--) {
          const ev = scope.events[idx]!;
          if (ev.seq > opts.prevLogSeq) continue;
          if ((ev.term ?? 0) === localTerm) {
            firstSeq = ev.seq;
          } else {
            break;
          }
        }
        return {
          ok: false,
          matchSeq: scope.headSeq,
          appendedEvents: [],
          conflictSeq: firstSeq,
          conflictTerm: localTerm,
        };
      }
    }

    // 2. Validate incoming entries form a strict contiguous suffix starting at prevLogSeq + 1
    const incoming: BoardEvent[] = [];
    for (let i = 0; i < opts.entries.length; i++) {
      const entry = opts.entries[i]!;
      const expectedSeq = opts.prevLogSeq + 1 + i;
      if (entry.scopeId !== scope.scopeId || entry.seq !== expectedSeq) {
        throw new ManagedPtyError(
          "log_mismatch",
          `Replicated entry seq mismatch: expected ${expectedSeq} for scope ${scope.scopeId}, got ${entry.seq}`,
        );
      }
      if (entry.payloadRef && entry.payloadRef !== `artifacts/${entry.seq}.md`) {
        throw new ManagedPtyError("log_mismatch", "Artifact ref does not belong to entry seq");
      }
      incoming.push(cloneEvent(entry));
    }

    // 3. Scan for idempotent skips vs. conflicting uncommitted tail
    let truncateFromSeq: number | undefined;
    let firstAppendIdx = incoming.length;

    for (let i = 0; i < incoming.length; i++) {
      const entry = incoming[i]!;
      const local = this.findEventBySeq(scope, entry.seq);
      if (!local) {
        firstAppendIdx = i;
        break;
      }
      // Compare every persisted field (including author identity, refs and payload metadata).
      if (isDeepStrictEqual(cloneEvent(local), entry)) {
        continue;
      }
      if (opts.commitSeq !== undefined && entry.seq <= opts.commitSeq) {
        throw new ManagedPtyError(
          "log_mismatch",
          `Refusing to truncate committed seq ${entry.seq} (commitSeq=${opts.commitSeq})`,
        );
      }
      truncateFromSeq = entry.seq;
      firstAppendIdx = i;
      break;
    }

    const toAppend = incoming.slice(firstAppendIdx);

    // Check idempotencyKey collisions against kept prefix
    if (toAppend.length > 0) {
      const keptLimit = truncateFromSeq ?? Number.MAX_SAFE_INTEGER;
      for (const entry of toAppend) {
        if (!entry.idempotencyKey) continue;
        const existing = scope.idempotencyMap.get(entry.idempotencyKey);
        if (existing && existing.seq < keptLimit && existing.seq !== entry.seq) {
          throw new ManagedPtyError(
            "log_mismatch",
            `Replicated idempotencyKey "${entry.idempotencyKey}" conflicts with existing seq ${existing.seq}`,
          );
        }
      }
    }

    let mutatedLog = false;
    let mutatedMembers = false;

    // 4. Persist log mutations cleanly
    if (truncateFromSeq !== undefined) {
      const { scopeReal } = this.ensureScopeDir(scope.accountHash, scope.scopeId);
      const removedEvents = scope.events.filter((ev) => ev.seq >= truncateFromSeq!);
      const keptEvents = scope.events.filter((ev) => ev.seq < truncateFromSeq!);
      const nextEvents = [...keptEvents, ...toAppend];

      const serialized =
        nextEvents.length > 0 ? `${nextEvents.map((ev) => JSON.stringify(ev)).join("\n")}\n` : "";
      writeTextAtomicPrivate(scope.boardPath, serialized, scopeReal);

      // Remove any orphaned artifact files from truncated seqs
      for (const removed of removedEvents) {
        if (removed.payloadRef && ARTIFACT_REF_RE.test(removed.payloadRef)) {
          const artPath = path.join(scope.scopeDir, removed.payloadRef);
          if (pathExistsNoFollow(artPath)) {
            safeUnlink(artPath);
          }
        }
      }

      scope.events = nextEvents;
      scope.headSeq = nextEvents.length > 0 ? nextEvents[nextEvents.length - 1]!.seq : 0;
      scope.idempotencyMap.clear();
      scope.lastActivityAt = 0;
      for (const ev of scope.events) {
        if (ev.idempotencyKey) {
          scope.idempotencyMap.set(ev.idempotencyKey, ev);
        }
        scope.lastActivityAt = Math.max(scope.lastActivityAt, ev.ts);
      }
      mutatedLog = true;
    } else if (toAppend.length > 0) {
      const { scopeReal } = this.ensureScopeDir(scope.accountHash, scope.scopeId);
      assertSafeTargetFile(scope.boardPath, scopeReal);
      const chunk = `${toAppend.map((ev) => JSON.stringify(ev)).join("\n")}\n`;
      const openFlags =
        fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_APPEND |
        (fsConstants.O_NOFOLLOW ?? 0);
      let fd: number;
      try {
        fd = openSync(scope.boardPath, openFlags, 0o600);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ELOOP" || code === "EMLINK") {
          throw new ManagedPtyError(
            "insecure_board_path",
            `Refusing symlink target on open: ${scope.boardPath}`,
          );
        }
        throw err;
      }
      try {
        if (process.platform !== "win32") {
          fchmodSync(fd, 0o600);
        }
        writeSync(fd, chunk, null, "utf8");
      } finally {
        closeSync(fd);
      }

      for (const ev of toAppend) {
        scope.events.push(ev);
        scope.headSeq = ev.seq;
        scope.lastActivityAt = Math.max(scope.lastActivityAt, ev.ts);
        if (ev.idempotencyKey) {
          scope.idempotencyMap.set(ev.idempotencyKey, ev);
        }
      }
      mutatedLog = true;
    }

    // 5. Sync members snapshot authoritatively from leader (immune to local clock skew
    //    or stale uncommitted tail cursors), or reconcile cursors for appended/truncated entries.
    if (opts.membersSnapshot !== undefined) {
      for (const rawMember of opts.membersSnapshot) {
        const parsed = parsePersistedMember(rawMember);
        if (!parsed) continue;
        const existing = scope.members.get(parsed.handle);
        if (!existing || JSON.stringify(existing) !== JSON.stringify(parsed)) {
          scope.members.set(parsed.handle, parsed);
          mutatedMembers = true;
        }
      }
    } else {
      if (truncateFromSeq !== undefined) {
        const maxPostByHandle = new Map<string, number>();
        for (const ev of scope.events) {
          const prev = maxPostByHandle.get(ev.author.handle) ?? 0;
          if (ev.seq > prev) maxPostByHandle.set(ev.author.handle, ev.seq);
        }
        for (const member of scope.members.values()) {
          const validPostSeq = maxPostByHandle.get(member.handle) ?? 0;
          if (member.cursors.lastPostSeq > scope.headSeq || member.cursors.lastPostSeq !== validPostSeq) {
            if (member.cursors.lastPostSeq >= truncateFromSeq) {
              member.cursors.lastPostSeq = validPostSeq;
              mutatedMembers = true;
            }
          }
          if (member.cursors.lastDeliveredSeq > scope.headSeq) {
            member.cursors.lastDeliveredSeq = scope.headSeq;
            mutatedMembers = true;
          }
          if (member.cursors.lastReadSeq > scope.headSeq) {
            member.cursors.lastReadSeq = scope.headSeq;
            mutatedMembers = true;
          }
        }
      }
      if (toAppend.length > 0) {
        for (const ev of toAppend) {
          const authorMember = scope.members.get(ev.author.handle);
          if (!authorMember) continue;
          authorMember.cursors.lastPostSeq = Math.max(authorMember.cursors.lastPostSeq, ev.seq);
          authorMember.cursors.lastActivityAt = Math.max(authorMember.cursors.lastActivityAt, ev.ts);
          authorMember.updatedAt = Math.max(authorMember.updatedAt, ev.ts);
          scope.stalledHandles.delete(authorMember.handle);
          if (ev.kind === "blocked") {
            authorMember.state = "blocked";
          }
          mutatedMembers = true;
        }
      }
    }

    if (mutatedMembers || (mutatedLog && scope.members.size === 0 && !pathExistsNoFollow(scope.membersPath))) {
      this.persistMembers(scope);
    }
    if (mutatedLog || mutatedMembers) {
      this.refreshScopeIndex(scope);
    }

    return {
      ok: true,
      matchSeq: opts.prevLogSeq + opts.entries.length,
      appendedEvents: toAppend.map(cloneEvent),
      ...(truncateFromSeq !== undefined ? { truncatedFromSeq: truncateFromSeq } : {}),
    };
  }

  getStatus(accountKey: string | undefined, scopeId: string): {
    scope: BoardScopeSummary;
    members: BoardMemberRecord[];
  } {
    const scope = this.loadScopeSync(accountKey, scopeId);
    const members = [...scope.members.values()]
      .sort((a, b) => a.handle.localeCompare(b.handle))
      .map(cloneMember);
    return {
      scope: this.getScopeSummary(scope),
      members,
    };
  }

  listScopes(accountKey?: string): BoardScopeIndex {
    const validatedAccountKey = normalizeBoardAccountKey(validateBoardAccountKey(accountKey));
    const accountHash = deriveBoardAccountHash(validatedAccountKey);
    const idx = this.loadOrInitScopeIndex(validatedAccountKey, accountHash);
    return {
      version: 1,
      indexRevision: idx.indexRevision,
      updatedAt: idx.updatedAt,
      scopes: idx.scopes.map(cloneScopeSummary),
    };
  }

  private persistMembers(scope: LoadedBoardScope): void {
    const { scopeReal } = this.ensureScopeDir(scope.accountHash, scope.scopeId);
    const payload: PersistedMembersFile = {
      version: 1,
      scopeId: scope.scopeId,
      ...(scope.deviceId !== undefined ? { deviceId: scope.deviceId } : {}),
      ...(scope.title !== undefined ? { title: scope.title } : {}),
      ...(scope.projectRoot !== undefined ? { projectRoot: scope.projectRoot } : {}),
      routingPolicy: scope.routingPolicy,
      ...(scope.stalledHandles.size > 0 ? { stalledHandles: [...scope.stalledHandles].sort() } : {}),
      updatedAt: this.clock(),
      members: [...scope.members.values()]
        .sort((a, b) => a.handle.localeCompare(b.handle))
        .map(cloneMember),
    };
    writeTextAtomicPrivate(scope.membersPath, `${JSON.stringify(payload, null, 2)}\n`, scopeReal);
  }

  private loadOrInitScopeIndex(
    accountKey: string | undefined,
    accountHash: string,
  ): BoardScopeIndex {
    const cached = this.accountIndexes.get(accountHash);
    if (cached) return cached;

    const accountDir = path.join(this.boardsDir, accountHash);
    const indexPath = path.join(accountDir, "scope-index.json");

    if (pathExistsNoFollow(indexPath)) {
      const stateReal = realpathSync.native(this.stateDir);
      const boardsReal = ensureConfinedPrivateDir(this.boardsDir, stateReal);
      const accountReal = ensureConfinedPrivateDir(accountDir, boardsReal);
      assertSafeTargetFile(indexPath, accountReal);
      try {
        const parsed = JSON.parse(readFileSync(indexPath, "utf8")) as Record<string, unknown>;
        if (
          parsed &&
          typeof parsed === "object" &&
          parsed.version === 1 &&
          typeof parsed.indexRevision === "number" &&
          Number.isSafeInteger(parsed.indexRevision) &&
          typeof parsed.updatedAt === "number" &&
          Array.isArray(parsed.scopes)
        ) {
          const scopes: BoardScopeSummary[] = [];
          for (const raw of parsed.scopes) {
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
            const s = raw as Record<string, unknown>;
            if (typeof s.scopeId !== "string" || !s.scopeId) continue;
            scopes.push({
              scopeId: s.scopeId,
              ...(typeof s.deviceId === "string" ? { deviceId: s.deviceId } : {}),
              ...(typeof s.title === "string" ? { title: s.title } : {}),
              ...(typeof s.projectRoot === "string" ? { projectRoot: s.projectRoot } : {}),
              routingPolicy:
                typeof s.routingPolicy === "string" && ROUTING_POLICY_SET.has(s.routingPolicy)
                  ? (s.routingPolicy as BoardRoutingPolicy)
                  : "hub_and_spoke",
              headSeq:
                typeof s.headSeq === "number" && Number.isSafeInteger(s.headSeq) ? s.headSeq : 0,
              lastActivityAt:
                typeof s.lastActivityAt === "number" && Number.isFinite(s.lastActivityAt)
                  ? s.lastActivityAt
                  : 0,
              activeMembers:
                typeof s.activeMembers === "number" && Number.isSafeInteger(s.activeMembers)
                  ? s.activeMembers
                  : 0,
              blockedCount:
                typeof s.blockedCount === "number" && Number.isSafeInteger(s.blockedCount)
                  ? s.blockedCount
                  : 0,
              stalledHandles: Array.isArray(s.stalledHandles)
                ? s.stalledHandles.filter((h): h is string => typeof h === "string")
                : [],
            });
          }
          const loadedIdx: BoardScopeIndex = {
            version: 1,
            indexRevision: parsed.indexRevision,
            updatedAt: parsed.updatedAt,
            scopes,
          };
          this.accountIndexes.set(accountHash, loadedIdx);
          return loadedIdx;
        }
      } catch {
        // Fall through to rebuild from disk or empty index
      }
    }

    // Attempt recovery from any persisted scope directories if scope-index.json is missing.
    const recoveredScopes: BoardScopeSummary[] = [];
    if (existsSync(accountDir)) {
      try {
        for (const entry of readdirSync(accountDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
          const mPath = path.join(accountDir, entry.name, "members.json");
          if (!existsSync(mPath)) continue;
          try {
            const st = lstatSync(mPath);
            if (st.isSymbolicLink() || !st.isFile()) continue;
            const parsed = JSON.parse(readFileSync(mPath, "utf8")) as Record<string, unknown>;
            if (typeof parsed.scopeId === "string" && parsed.scopeId) {
              const scope = this.loadScopeSync(accountKey, parsed.scopeId);
              if (scope.accountHash === accountHash) {
                recoveredScopes.push(this.getScopeSummary(scope));
              }
            }
          } catch {
            // Skip unreadable directory
          }
        }
      } catch {
        // Ignore
      }
    }

    const empty: BoardScopeIndex = {
      version: 1,
      indexRevision: recoveredScopes.length > 0 ? 1 : 0,
      updatedAt: recoveredScopes.length > 0 ? this.clock() : 0,
      scopes: recoveredScopes,
    };
    this.accountIndexes.set(accountHash, empty);
    return empty;
  }

  refreshScopeIndex(scope: LoadedBoardScope): BoardScopeSummary {
    const { accountDir, accountReal } = this.ensureAccountDir(scope.accountHash);
    const current = this.loadOrInitScopeIndex(scope.accountKey, scope.accountHash);
    const summary = this.getScopeSummary(scope);

    const nextScopes = current.scopes.filter((s) => s.scopeId !== scope.scopeId);
    nextScopes.push(summary);
    nextScopes.sort((a, b) => {
      if (b.lastActivityAt !== a.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
      return a.scopeId.localeCompare(b.scopeId);
    });

    const nextIndex: BoardScopeIndex = {
      version: 1,
      indexRevision: current.indexRevision + 1,
      updatedAt: this.clock(),
      scopes: nextScopes,
    };

    const indexPath = path.join(accountDir, "scope-index.json");
    writeTextAtomicPrivate(indexPath, `${JSON.stringify(nextIndex, null, 2)}\n`, accountReal);
    this.accountIndexes.set(scope.accountHash, nextIndex);
    return cloneScopeSummary(summary);
  }
}
