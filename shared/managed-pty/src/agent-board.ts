import { ManagedPtyError } from "./protocol.js";

export const BOARD_ROUTING_POLICIES = ["hub_and_spoke", "peer_mesh"] as const;
export type BoardRoutingPolicy = (typeof BOARD_ROUTING_POLICIES)[number];

export const BOARD_EVENT_KINDS = [
  "brief",
  "msg",
  "done",
  "blocked",
  "stall",
  "nudge",
  "human_intervened",
  "system_fact",
] as const;
export type BoardEventKind = (typeof BOARD_EVENT_KINDS)[number];

export const BOARD_MEMBER_TRANSPORTS = [
  "managed_pty",
  "external_sync",
  "dsh_native",
] as const;
export type BoardMemberTransport = (typeof BOARD_MEMBER_TRANSPORTS)[number];

export const BOARD_MEMBER_STATES = [
  "working",
  "idle_alive",
  "parked_retired",
  "blocked",
  "killed",
] as const;
export type BoardMemberState = (typeof BOARD_MEMBER_STATES)[number];

export const BOARD_ACCESS_PROFILES = [
  "read_only",
  "workspace_write",
  "full",
] as const;
export type BoardAccessProfile = (typeof BOARD_ACCESS_PROFILES)[number];

export const BOARD_PRINCIPAL_ROLES = [
  "root",
  "coordinator",
  "member",
  "observer",
] as const;
export type BoardPrincipalRole = (typeof BOARD_PRINCIPAL_ROLES)[number];

export const BOARD_NODE_ROLES = ["voter", "witness", "learner"] as const;
export type BoardNodeRole = (typeof BOARD_NODE_ROLES)[number];

export const BOARD_LEADER_ROLES = ["leader", "follower", "candidate"] as const;
export type BoardLeaderRole = (typeof BOARD_LEADER_ROLES)[number];

export const BOARD_DISTRIBUTED_ERROR_CODES = [
  "stale_term",
  "not_leader",
  "lease_expired",
  "log_mismatch",
  "quorum_unavailable",
  "handover_rejected",
] as const;
export type BoardDistributedErrorCode = (typeof BOARD_DISTRIBUTED_ERROR_CODES)[number];

export interface BoardPeerDescriptor {
  nodeId: string;
  role: BoardNodeRole;
  label?: string;
  endpoint?: string;
}

export interface BoardLeadershipState {
  version: 1;
  scopeId: string;
  nodeId: string;
  currentTerm: number;
  votedFor: string | null;
  role: BoardLeaderRole;
  leaderNodeId: string | null;
  leaderHandle?: string;
  leaderMemberId?: string;
  leaseExpiresAt: number;
  commitSeq: number;
  lastLogSeq: number;
  lastLogTerm: number;
  updatedAt: number;
}

export interface BoardHandoverSnapshot {
  scopeId: string;
  fromNodeId: string;
  toNodeId: string;
  toHandle?: string;
  toMemberId?: string;
  term: number;
  headSeq: number;
  headTerm: number;
  commitSeq: number;
  members: BoardMemberRecord[];
}

export interface BoardPrincipalContext {
  role?: BoardPrincipalRole;
  accountKey?: string;
  scopeId?: string;
  handle?: string;
}

export interface BoardMemberBinding {
  transport: BoardMemberTransport;
  engine?: string;
  ptyId?: string;
  nativeSessionId?: string;
  workspaceIsolationId?: string;
}

export interface BoardMemberCursors {
  lastDeliveredSeq: number;
  lastReadSeq: number;
  lastPostSeq: number;
  lastActivityAt: number;
  lastNudgedSeq?: number;
}

export interface BoardMemberRecord {
  memberId: string;
  handle: string;
  ownerHandle?: string;
  accessProfile?: BoardAccessProfile;
  binding: BoardMemberBinding;
  cursors: BoardMemberCursors;
  state: BoardMemberState;
  pendingWakeSeq?: number;
  updatedAt: number;
}

export interface BoardEventAuthor {
  memberId?: string;
  handle: string;
  ptyId?: string;
  sessionId?: string;
}

export interface BoardEvent {
  seq: number;
  ts: number;
  scopeId: string;
  deviceId?: string;
  term?: number;
  originNodeId?: string;
  prevTerm?: number;
  author: BoardEventAuthor;
  to: string[];
  kind: BoardEventKind;
  summary: string;
  body?: string;
  refs?: string[];
  payloadRef?: string;
  payloadBytes?: number;
  idempotencyKey?: string;
}

export interface BoardScopeMetaInput {
  title?: string;
  projectRoot?: string;
  routingPolicy?: BoardRoutingPolicy;
  deviceId?: string;
}

export interface BoardScopeSummary {
  scopeId: string;
  deviceId?: string;
  title?: string;
  projectRoot?: string;
  routingPolicy: BoardRoutingPolicy;
  headSeq: number;
  lastActivityAt: number;
  activeMembers: number;
  blockedCount: number;
  stalledHandles: string[];
}

export interface BoardScopeIndex {
  version: 1;
  indexRevision: number;
  updatedAt: number;
  scopes: BoardScopeSummary[];
}

export interface BoardRegisterMemberInput {
  scopeId: string;
  accountKey?: string;
  handle: string;
  memberId?: string;
  ownerHandle?: string;
  accessProfile?: BoardAccessProfile;
  binding: BoardMemberBinding;
  state?: BoardMemberState;
  scopeMeta?: BoardScopeMetaInput;
}

export interface BoardRegisterMemberResult {
  member: BoardMemberRecord;
  scope: BoardScopeSummary;
}

export interface BoardPostInput {
  scopeId: string;
  accountKey?: string;
  author: BoardEventAuthor;
  to: string[];
  kind: BoardEventKind;
  summary: string;
  body?: string;
  refs?: string[];
  idempotencyKey?: string;
  expectedTerm?: number;
}

export interface BoardPostResult {
  event: BoardEvent;
  deduplicated: boolean;
  headSeq: number;
}

export interface BoardReadInput {
  scopeId: string;
  accountKey?: string;
  since?: number;
  seqs?: number[];
  limit?: number;
  includeArtifacts?: boolean;
}

export interface ValidatedBoardReadInput {
  scopeId: string;
  accountKey?: string;
  since?: number;
  seqs?: number[];
  limit: number;
  includeArtifacts: boolean;
}

export interface BoardReadResult {
  scopeId: string;
  headSeq: number;
  events: BoardEvent[];
  truncated?: boolean;
}

export interface BoardWaitInput {
  scopeId: string;
  accountKey?: string;
  since: number;
  handle: string;
  mentionsOnly?: boolean;
  timeoutMs?: number;
}

export interface ValidatedBoardWaitInput {
  scopeId: string;
  accountKey?: string;
  since: number;
  handle: string;
  mentionsOnly: boolean;
  timeoutMs: number;
}

export interface BoardWaitResult {
  scopeId: string;
  headSeq: number;
  woke: boolean;
  timedOut: boolean;
  events: BoardEvent[];
  truncated?: boolean;
}

export interface BoardStatusInput {
  scopeId: string;
  accountKey?: string;
}

export interface BoardStatusResult {
  scope: BoardScopeSummary;
  members: BoardMemberRecord[];
}

export interface BoardListScopesInput {
  accountKey?: string;
}

export interface BoardListScopesResult {
  index: BoardScopeIndex;
}

export interface BoardRegisterMemberRequest extends BoardRegisterMemberInput {
  type: "board.register_member";
  requestId: string;
}

export interface BoardPostRequest extends BoardPostInput {
  type: "board.post";
  requestId: string;
}

export interface BoardReadRequest extends BoardReadInput {
  type: "board.read";
  requestId: string;
}

export interface BoardWaitRequest extends BoardWaitInput {
  type: "board.wait";
  requestId: string;
}

export interface BoardStatusRequest extends BoardStatusInput {
  type: "board.status";
  requestId: string;
}

export interface BoardPeerRequestVoteRequest {
  type: "request_vote";
  scopeId: string;
  accountKey?: string;
  term: number;
  candidateNodeId: string;
  candidateHandle?: string;
  lastLogSeq: number;
  lastLogTerm: number;
  force?: boolean;
}

export interface BoardPeerAppendEntriesRequest {
  type: "append_entries";
  scopeId: string;
  accountKey?: string;
  term: number;
  leaderNodeId: string;
  leaderHandle?: string;
  leaderMemberId?: string;
  leaseMs: number;
  prevLogSeq: number;
  prevLogTerm: number;
  entries: BoardEvent[];
  leaderCommitSeq: number;
  membersSnapshot?: BoardMemberRecord[];
}

export interface BoardPeerTransferLeaderRequest {
  type: "transfer_leader";
  scopeId: string;
  accountKey?: string;
  term: number;
  fromNodeId: string;
  toNodeId: string;
  toHandle?: string;
  toMemberId?: string;
  headSeq: number;
  headTerm: number;
}

export interface BoardPeerFetchArtifactRequest {
  type: "fetch_artifact";
  scopeId: string;
  accountKey?: string;
  payloadRef: string;
  /** Reject a stale copy from a peer whose log reused this seq in another term. */
  entryTerm?: number;
}

export type BoardPeerRpcRequest =
  | BoardPeerRequestVoteRequest
  | BoardPeerAppendEntriesRequest
  | BoardPeerTransferLeaderRequest
  | BoardPeerFetchArtifactRequest;

export interface BoardPeerRequestVoteResponse {
  type: "request_vote";
  term: number;
  voteGranted: boolean;
  voterNodeId: string;
  reason?: string;
}

export interface BoardPeerAppendEntriesResponse {
  type: "append_entries";
  term: number;
  success: boolean;
  matchSeq: number;
  responderNodeId: string;
  conflictSeq?: number;
  conflictTerm?: number;
  reason?: string;
}

export interface BoardPeerTransferLeaderResponse {
  type: "transfer_leader";
  term: number;
  accepted: boolean;
  newLeaderNodeId?: string;
  leaderHandle?: string;
  leaderMemberId?: string;
  reason?: string;
}

export interface BoardPeerFetchArtifactResponse {
  type: "fetch_artifact";
  found: boolean;
  payloadRef: string;
  content?: string;
  sha256?: string;
  sizeBytes?: number;
  reason?: string;
}

export type BoardPeerRpcResponse =
  | BoardPeerRequestVoteResponse
  | BoardPeerAppendEntriesResponse
  | BoardPeerTransferLeaderResponse
  | BoardPeerFetchArtifactResponse;

export interface BoardPeerTransport {
  send(
    peerNodeId: string,
    request: BoardPeerRpcRequest,
    timeoutMs?: number,
  ): Promise<BoardPeerRpcResponse>;
}

export interface BoardLeaderStatusInput {
  scopeId: string;
  accountKey?: string;
}

export interface BoardLeaderStatusResult {
  state: BoardLeadershipState;
  peers: BoardPeerDescriptor[];
  clusterMode: boolean;
}

export interface BoardLeaderHandoverInput {
  scopeId: string;
  accountKey?: string;
  toNodeId: string;
  toHandle?: string;
  toMemberId?: string;
  reason?: string;
  expectedTerm?: number;
  timeoutMs?: number;
}

export interface BoardLeaderHandoverResult {
  snapshot: BoardHandoverSnapshot;
  state: BoardLeadershipState;
}

export interface BoardLeaderStepDownInput {
  scopeId: string;
  accountKey?: string;
  expectedTerm?: number;
  reason?: string;
}

export interface BoardLeaderStepDownResult {
  steppedDown: boolean;
  state: BoardLeadershipState;
}

export interface BoardPeerRpcInput {
  request: BoardPeerRpcRequest;
}

export interface BoardPeerRpcResult {
  response: BoardPeerRpcResponse;
}

export interface BoardLeaderStatusRequest extends BoardLeaderStatusInput {
  type: "board.leader_status";
  requestId: string;
}

export interface BoardLeaderHandoverRequest extends BoardLeaderHandoverInput {
  type: "board.leader_handover";
  requestId: string;
}

export interface BoardLeaderStepDownRequest extends BoardLeaderStepDownInput {
  type: "board.leader_step_down";
  requestId: string;
}

export interface BoardPeerRpcDaemonRequest extends BoardPeerRpcInput {
  type: "board.peer_rpc";
  requestId: string;
}

export interface BoardListScopesRequest extends BoardListScopesInput {
  type: "board.list_scopes";
  requestId: string;
}

export type BoardClientMessage =
  | BoardRegisterMemberRequest
  | BoardPostRequest
  | BoardReadRequest
  | BoardWaitRequest
  | BoardStatusRequest
  | BoardListScopesRequest
  | BoardLeaderStatusRequest
  | BoardLeaderHandoverRequest
  | BoardLeaderStepDownRequest
  | BoardPeerRpcDaemonRequest;

export const AGENT_BOARD_LIMITS = Object.freeze({
  maxScopeIdLength: 128,
  maxHandleLength: 64,
  maxAccountKeyLength: 128,
  maxMemberIdLength: 128,
  maxToTargets: 32,
  maxSummaryLength: 512,
  maxInlineBodyBytes: 4096,
  maxBodyBytes: 2 * 1024 * 1024,
  maxResponseBytes: 4 * 1024 * 1024,
  maxRefs: 32,
  maxRefLength: 256,
  maxIdempotencyKeyLength: 160,
  maxReadLimit: 500,
  defaultReadLimit: 100,
  maxSeqsPerRead: 200,
  defaultWaitTimeoutMs: 30_000,
  maxWaitTimeoutMs: 300_000,
  maxTitleLength: 200,
  maxProjectRootLength: 1024,
  maxIdentifierLength: 128,
});

export const BOARD_COORDINATOR_HANDLES: ReadonlySet<string> = new Set([
  "coordinator",
  "next",
  "root",
  "system",
  "user",
]);

export const BOARD_HUB_TARGET_HANDLES: ReadonlySet<string> = new Set([
  "coordinator",
  "next",
  "root",
]);

export function isBoardCoordinatorHandle(handle: string): boolean {
  return BOARD_COORDINATOR_HANDLES.has(handle);
}

export function isBoardHubTargetHandle(handle: string): boolean {
  return BOARD_HUB_TARGET_HANDLES.has(handle);
}

const ROUTING_POLICY_SET: ReadonlySet<string> = new Set(BOARD_ROUTING_POLICIES);
const EVENT_KIND_SET: ReadonlySet<string> = new Set(BOARD_EVENT_KINDS);
const TRANSPORT_SET: ReadonlySet<string> = new Set(BOARD_MEMBER_TRANSPORTS);
const MEMBER_STATE_SET: ReadonlySet<string> = new Set(BOARD_MEMBER_STATES);
const ACCESS_PROFILE_SET: ReadonlySet<string> = new Set(BOARD_ACCESS_PROFILES);
const NODE_ROLE_SET: ReadonlySet<string> = new Set(BOARD_NODE_ROLES);

// Strict identifiers: disallow path separators, traversal (".."), whitespace, and control chars.
const SCOPE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const NODE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const HANDLE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const ARTIFACT_REF_PATH_RE = /^artifacts\/([1-9][0-9]*)\.md$/;
const ANY_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SUMMARY_CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateOptionalShortString(
  value: unknown,
  field: string,
  maxLength: number,
  errorCode: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ManagedPtyError(errorCode, `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ManagedPtyError(errorCode, `${field} must not be empty`);
  }
  if (trimmed.length > maxLength) {
    throw new ManagedPtyError(errorCode, `${field} exceeds maximum length ${maxLength}`);
  }
  if (ANY_CONTROL_CHAR_RE.test(trimmed)) {
    throw new ManagedPtyError(errorCode, `${field} must not contain control characters`);
  }
  return trimmed;
}

export function validateBoardScopeId(scopeId: unknown): string {
  if (typeof scopeId !== "string" || scopeId.length === 0) {
    throw new ManagedPtyError("invalid_board_scope", "scopeId must be a non-empty string");
  }
  if (scopeId !== scopeId.trim()) {
    throw new ManagedPtyError("invalid_board_scope", "scopeId must not have leading or trailing whitespace");
  }
  if (scopeId.length > AGENT_BOARD_LIMITS.maxScopeIdLength) {
    throw new ManagedPtyError(
      "invalid_board_scope",
      `scopeId exceeds max length ${AGENT_BOARD_LIMITS.maxScopeIdLength}`,
    );
  }
  if (
    ANY_CONTROL_CHAR_RE.test(scopeId) ||
    scopeId.includes("..") ||
    scopeId.includes("/") ||
    scopeId.includes("\\") ||
    scopeId.endsWith(".") ||
    scopeId.endsWith(":") ||
    scopeId.includes("::") ||
    scopeId.includes(":.") ||
    !SCOPE_ID_RE.test(scopeId)
  ) {
    throw new ManagedPtyError("invalid_board_scope", `Invalid scopeId: ${scopeId}`);
  }
  return scopeId;
}

export function validateBoardHandle(
  handle: unknown,
  options?: { allowBroadcast?: boolean },
): string {
  if (typeof handle !== "string" || handle.length === 0) {
    throw new ManagedPtyError("invalid_board_handle", "handle must be a non-empty string");
  }
  if (handle !== handle.trim()) {
    throw new ManagedPtyError("invalid_board_handle", "handle must not have leading or trailing whitespace");
  }
  if (handle.length > AGENT_BOARD_LIMITS.maxHandleLength) {
    throw new ManagedPtyError(
      "invalid_board_handle",
      `handle exceeds max length ${AGENT_BOARD_LIMITS.maxHandleLength}`,
    );
  }
  if (
    ANY_CONTROL_CHAR_RE.test(handle) ||
    handle.includes("..") ||
    handle.includes("/") ||
    handle.includes("\\") ||
    handle.endsWith(".") ||
    !HANDLE_RE.test(handle)
  ) {
    throw new ManagedPtyError("invalid_board_handle", `Invalid handle: ${handle}`);
  }
  if (!options?.allowBroadcast && handle === "all") {
    throw new ManagedPtyError(
      "invalid_board_handle",
      'Handle "all" is reserved for broadcast targets',
    );
  }
  return handle;
}

export function validateBoardAccountKey(accountKey: unknown): string | undefined {
  return validateOptionalShortString(
    accountKey,
    "accountKey",
    AGENT_BOARD_LIMITS.maxAccountKeyLength,
    "invalid_board_account",
  );
}

export function validateBoardRegisterMemberInput(input: unknown): BoardRegisterMemberInput {
  if (!isPlainObject(input)) {
    throw new ManagedPtyError("invalid_board_member", "register_member payload must be an object");
  }
  const scopeId = validateBoardScopeId(input.scopeId);
  const accountKey = validateBoardAccountKey(input.accountKey);
  const handle = validateBoardHandle(input.handle, { allowBroadcast: false });
  const memberId = validateOptionalShortString(
    input.memberId,
    "memberId",
    AGENT_BOARD_LIMITS.maxMemberIdLength,
    "invalid_board_member",
  );
  const ownerHandle =
    input.ownerHandle !== undefined
      ? validateBoardHandle(input.ownerHandle, { allowBroadcast: false })
      : undefined;

  let accessProfile: BoardAccessProfile | undefined;
  if (input.accessProfile !== undefined) {
    if (typeof input.accessProfile !== "string" || !ACCESS_PROFILE_SET.has(input.accessProfile)) {
      throw new ManagedPtyError("invalid_board_member", "Invalid accessProfile");
    }
    accessProfile = input.accessProfile as BoardAccessProfile;
  }

  let state: BoardMemberState | undefined;
  if (input.state !== undefined) {
    if (typeof input.state !== "string" || !MEMBER_STATE_SET.has(input.state)) {
      throw new ManagedPtyError("invalid_board_member", "Invalid member state");
    }
    state = input.state as BoardMemberState;
  }

  if (!isPlainObject(input.binding)) {
    throw new ManagedPtyError("invalid_board_member", "binding must be an object");
  }
  const rawBinding = input.binding;
  if (typeof rawBinding.transport !== "string" || !TRANSPORT_SET.has(rawBinding.transport)) {
    throw new ManagedPtyError("invalid_board_member", "Invalid binding.transport");
  }
  const binding: BoardMemberBinding = {
    transport: rawBinding.transport as BoardMemberTransport,
  };
  const engine = validateOptionalShortString(
    rawBinding.engine,
    "binding.engine",
    AGENT_BOARD_LIMITS.maxIdentifierLength,
    "invalid_board_member",
  );
  const ptyId = validateOptionalShortString(
    rawBinding.ptyId,
    "binding.ptyId",
    AGENT_BOARD_LIMITS.maxIdentifierLength,
    "invalid_board_member",
  );
  const nativeSessionId = validateOptionalShortString(
    rawBinding.nativeSessionId,
    "binding.nativeSessionId",
    AGENT_BOARD_LIMITS.maxIdentifierLength,
    "invalid_board_member",
  );
  const workspaceIsolationId = validateOptionalShortString(
    rawBinding.workspaceIsolationId,
    "binding.workspaceIsolationId",
    AGENT_BOARD_LIMITS.maxIdentifierLength,
    "invalid_board_member",
  );
  if (engine) binding.engine = engine;
  if (ptyId) binding.ptyId = ptyId;
  if (nativeSessionId) binding.nativeSessionId = nativeSessionId;
  if (workspaceIsolationId) binding.workspaceIsolationId = workspaceIsolationId;

  let scopeMeta: BoardScopeMetaInput | undefined;
  if (input.scopeMeta !== undefined) {
    if (!isPlainObject(input.scopeMeta)) {
      throw new ManagedPtyError("invalid_board_member", "scopeMeta must be an object");
    }
    const meta: BoardScopeMetaInput = {};
    const title = validateOptionalShortString(
      input.scopeMeta.title,
      "scopeMeta.title",
      AGENT_BOARD_LIMITS.maxTitleLength,
      "invalid_board_member",
    );
    const projectRoot = validateOptionalShortString(
      input.scopeMeta.projectRoot,
      "scopeMeta.projectRoot",
      AGENT_BOARD_LIMITS.maxProjectRootLength,
      "invalid_board_member",
    );
    const deviceId = validateOptionalShortString(
      input.scopeMeta.deviceId,
      "scopeMeta.deviceId",
      AGENT_BOARD_LIMITS.maxIdentifierLength,
      "invalid_board_member",
    );
    if (input.scopeMeta.routingPolicy !== undefined) {
      if (
        typeof input.scopeMeta.routingPolicy !== "string" ||
        !ROUTING_POLICY_SET.has(input.scopeMeta.routingPolicy)
      ) {
        throw new ManagedPtyError("invalid_board_member", "Invalid scopeMeta.routingPolicy");
      }
      meta.routingPolicy = input.scopeMeta.routingPolicy as BoardRoutingPolicy;
    }
    if (title) meta.title = title;
    if (projectRoot) meta.projectRoot = projectRoot;
    if (deviceId) meta.deviceId = deviceId;
    scopeMeta = meta;
  }

  return {
    scopeId,
    ...(accountKey ? { accountKey } : {}),
    handle,
    ...(memberId ? { memberId } : {}),
    ...(ownerHandle ? { ownerHandle } : {}),
    ...(accessProfile ? { accessProfile } : {}),
    binding,
    ...(state ? { state } : {}),
    ...(scopeMeta ? { scopeMeta } : {}),
  };
}

export function validateBoardPostInput(input: unknown): BoardPostInput {
  if (!isPlainObject(input)) {
    throw new ManagedPtyError("invalid_board_post", "board.post payload must be an object");
  }
  const scopeId = validateBoardScopeId(input.scopeId);
  const accountKey = validateBoardAccountKey(input.accountKey);

  if (!isPlainObject(input.author)) {
    throw new ManagedPtyError("invalid_board_post", "author must be an object");
  }
  const authorHandle = validateBoardHandle(input.author.handle, { allowBroadcast: false });
  const authorMemberId = validateOptionalShortString(
    input.author.memberId,
    "author.memberId",
    AGENT_BOARD_LIMITS.maxMemberIdLength,
    "invalid_board_post",
  );
  const authorPtyId = validateOptionalShortString(
    input.author.ptyId,
    "author.ptyId",
    AGENT_BOARD_LIMITS.maxIdentifierLength,
    "invalid_board_post",
  );
  const authorSessionId = validateOptionalShortString(
    input.author.sessionId,
    "author.sessionId",
    AGENT_BOARD_LIMITS.maxIdentifierLength,
    "invalid_board_post",
  );
  const author: BoardEventAuthor = {
    handle: authorHandle,
    ...(authorMemberId ? { memberId: authorMemberId } : {}),
    ...(authorPtyId ? { ptyId: authorPtyId } : {}),
    ...(authorSessionId ? { sessionId: authorSessionId } : {}),
  };

  if (!Array.isArray(input.to)) {
    throw new ManagedPtyError("invalid_board_post", "to must be an array of handles");
  }
  if (input.to.length > AGENT_BOARD_LIMITS.maxToTargets) {
    throw new ManagedPtyError(
      "invalid_board_post",
      `to exceeds maximum ${AGENT_BOARD_LIMITS.maxToTargets} targets`,
    );
  }
  const seenTo = new Set<string>();
  const to: string[] = [];
  for (const rawTarget of input.to) {
    const validatedTarget = validateBoardHandle(rawTarget, { allowBroadcast: true });
    if (!seenTo.has(validatedTarget)) {
      seenTo.add(validatedTarget);
      to.push(validatedTarget);
    }
  }

  if (typeof input.kind !== "string" || !EVENT_KIND_SET.has(input.kind)) {
    throw new ManagedPtyError("invalid_board_post", `Invalid board event kind: ${String(input.kind)}`);
  }
  const kind = input.kind as BoardEventKind;

  if (typeof input.summary !== "string") {
    throw new ManagedPtyError("invalid_board_post", "summary must be a string");
  }
  const summary = input.summary.trim();
  if (summary.length === 0) {
    throw new ManagedPtyError("invalid_board_post", "summary must be non-empty");
  }
  if (summary.length > AGENT_BOARD_LIMITS.maxSummaryLength) {
    throw new ManagedPtyError(
      "invalid_board_post",
      `summary exceeds maximum length ${AGENT_BOARD_LIMITS.maxSummaryLength}`,
    );
  }
  if (SUMMARY_CONTROL_CHAR_RE.test(summary)) {
    throw new ManagedPtyError("invalid_board_post", "summary contains disallowed control characters");
  }

  let body: string | undefined;
  if (input.body !== undefined) {
    if (typeof input.body !== "string") {
      throw new ManagedPtyError("invalid_board_post", "body must be a string");
    }
    if (input.body.includes("\0")) {
      throw new ManagedPtyError("invalid_board_post", "body must not contain NUL bytes");
    }
    if (utf8ByteLength(input.body) > AGENT_BOARD_LIMITS.maxBodyBytes) {
      throw new ManagedPtyError(
        "invalid_board_post",
        `body exceeds maximum ${AGENT_BOARD_LIMITS.maxBodyBytes} bytes`,
      );
    }
    body = input.body;
  }

  let refs: string[] | undefined;
  if (input.refs !== undefined) {
    if (!Array.isArray(input.refs)) {
      throw new ManagedPtyError("invalid_board_post", "refs must be an array of strings");
    }
    if (input.refs.length > AGENT_BOARD_LIMITS.maxRefs) {
      throw new ManagedPtyError(
        "invalid_board_post",
        `refs exceeds maximum ${AGENT_BOARD_LIMITS.maxRefs} entries`,
      );
    }
    refs = [];
    for (const rawRef of input.refs) {
      if (typeof rawRef !== "string") {
        throw new ManagedPtyError("invalid_board_post", "each ref must be a string");
      }
      const trimmedRef = rawRef.trim();
      if (!trimmedRef || trimmedRef.length > AGENT_BOARD_LIMITS.maxRefLength) {
        throw new ManagedPtyError(
          "invalid_board_post",
          `ref must be 1..${AGENT_BOARD_LIMITS.maxRefLength} characters`,
        );
      }
      if (ANY_CONTROL_CHAR_RE.test(trimmedRef)) {
        throw new ManagedPtyError("invalid_board_post", "ref must not contain control characters");
      }
      refs.push(trimmedRef);
    }
  }

  const idempotencyKey = validateOptionalShortString(
    input.idempotencyKey,
    "idempotencyKey",
    AGENT_BOARD_LIMITS.maxIdempotencyKeyLength,
    "invalid_board_post",
  );

  let expectedTerm: number | undefined;
  if (input.expectedTerm !== undefined) {
    if (
      typeof input.expectedTerm !== "number" ||
      !Number.isSafeInteger(input.expectedTerm) ||
      input.expectedTerm < 0
    ) {
      throw new ManagedPtyError(
        "invalid_board_post",
        "expectedTerm must be a non-negative integer",
      );
    }
    expectedTerm = input.expectedTerm;
  }

  return {
    scopeId,
    ...(accountKey ? { accountKey } : {}),
    author,
    to,
    kind,
    summary,
    ...(body !== undefined ? { body } : {}),
    ...(refs !== undefined ? { refs } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(expectedTerm !== undefined ? { expectedTerm } : {}),
  };
}

export function validateBoardReadInput(input: unknown): ValidatedBoardReadInput {
  if (!isPlainObject(input)) {
    throw new ManagedPtyError("invalid_board_read", "board.read payload must be an object");
  }
  const scopeId = validateBoardScopeId(input.scopeId);
  const accountKey = validateBoardAccountKey(input.accountKey);

  let since: number | undefined;
  if (input.since !== undefined) {
    if (
      typeof input.since !== "number" ||
      !Number.isSafeInteger(input.since) ||
      input.since < 0
    ) {
      throw new ManagedPtyError("invalid_board_read", "since must be a non-negative integer");
    }
    since = input.since;
  }

  let seqs: number[] | undefined;
  if (input.seqs !== undefined) {
    if (!Array.isArray(input.seqs)) {
      throw new ManagedPtyError("invalid_board_read", "seqs must be an array of positive integers");
    }
    if (input.seqs.length > AGENT_BOARD_LIMITS.maxSeqsPerRead) {
      throw new ManagedPtyError(
        "invalid_board_read",
        `seqs exceeds maximum ${AGENT_BOARD_LIMITS.maxSeqsPerRead} items`,
      );
    }
    seqs = [];
    for (const rawSeq of input.seqs) {
      if (typeof rawSeq !== "number" || !Number.isSafeInteger(rawSeq) || rawSeq < 1) {
        throw new ManagedPtyError("invalid_board_read", "each seq must be a positive integer >= 1");
      }
      seqs.push(rawSeq);
    }
  }

  let limit: number = AGENT_BOARD_LIMITS.defaultReadLimit;
  if (input.limit !== undefined) {
    if (
      typeof input.limit !== "number" ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > AGENT_BOARD_LIMITS.maxReadLimit
    ) {
      throw new ManagedPtyError(
        "invalid_board_read",
        `limit must be an integer between 1 and ${AGENT_BOARD_LIMITS.maxReadLimit}`,
      );
    }
    limit = input.limit;
  }

  let includeArtifacts = false;
  if (input.includeArtifacts !== undefined) {
    if (typeof input.includeArtifacts !== "boolean") {
      throw new ManagedPtyError("invalid_board_read", "includeArtifacts must be a boolean");
    }
    includeArtifacts = input.includeArtifacts;
  }

  return {
    scopeId,
    ...(accountKey ? { accountKey } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(seqs !== undefined ? { seqs } : {}),
    limit,
    includeArtifacts,
  };
}

export function validateBoardWaitInput(input: unknown): ValidatedBoardWaitInput {
  if (!isPlainObject(input)) {
    throw new ManagedPtyError("invalid_board_wait", "board.wait payload must be an object");
  }
  const scopeId = validateBoardScopeId(input.scopeId);
  const accountKey = validateBoardAccountKey(input.accountKey);
  const handle = validateBoardHandle(input.handle, { allowBroadcast: false });

  if (
    typeof input.since !== "number" ||
    !Number.isSafeInteger(input.since) ||
    input.since < 0
  ) {
    throw new ManagedPtyError("invalid_board_wait", "since must be a non-negative integer");
  }

  let mentionsOnly = false;
  if (input.mentionsOnly !== undefined) {
    if (typeof input.mentionsOnly !== "boolean") {
      throw new ManagedPtyError("invalid_board_wait", "mentionsOnly must be a boolean");
    }
    mentionsOnly = input.mentionsOnly;
  }

  let timeoutMs: number = AGENT_BOARD_LIMITS.defaultWaitTimeoutMs;
  if (input.timeoutMs !== undefined) {
    if (
      typeof input.timeoutMs !== "number" ||
      !Number.isSafeInteger(input.timeoutMs) ||
      input.timeoutMs < 0 ||
      input.timeoutMs > AGENT_BOARD_LIMITS.maxWaitTimeoutMs
    ) {
      throw new ManagedPtyError(
        "invalid_board_wait",
        `timeoutMs must be an integer between 0 and ${AGENT_BOARD_LIMITS.maxWaitTimeoutMs}`,
      );
    }
    timeoutMs = input.timeoutMs;
  }

  return {
    scopeId,
    ...(accountKey ? { accountKey } : {}),
    since: input.since,
    handle,
    mentionsOnly,
    timeoutMs,
  };
}

export function validateBoardStatusInput(input: unknown): BoardStatusInput {
  if (!isPlainObject(input)) {
    throw new ManagedPtyError("invalid_board_status", "board.status payload must be an object");
  }
  const scopeId = validateBoardScopeId(input.scopeId);
  const accountKey = validateBoardAccountKey(input.accountKey);
  return {
    scopeId,
    ...(accountKey ? { accountKey } : {}),
  };
}

export function validateBoardListScopesInput(input: unknown): BoardListScopesInput {
  if (input === undefined) return {};
  if (!isPlainObject(input)) {
    throw new ManagedPtyError("invalid_board_scopes", "board.list_scopes payload must be an object");
  }
  const accountKey = validateBoardAccountKey(input.accountKey);
  return {
    ...(accountKey ? { accountKey } : {}),
  };
}

export function validateBoardNodeId(nodeId: unknown, field = "nodeId"): string {
  if (typeof nodeId !== "string" || nodeId.length === 0) {
    throw new ManagedPtyError("invalid_board_node", `${field} must be a non-empty string`);
  }
  if (nodeId !== nodeId.trim()) {
    throw new ManagedPtyError(
      "invalid_board_node",
      `${field} must not have leading or trailing whitespace`,
    );
  }
  if (nodeId.length > AGENT_BOARD_LIMITS.maxIdentifierLength) {
    throw new ManagedPtyError(
      "invalid_board_node",
      `${field} exceeds max length ${AGENT_BOARD_LIMITS.maxIdentifierLength}`,
    );
  }
  if (
    ANY_CONTROL_CHAR_RE.test(nodeId) ||
    nodeId.includes("..") ||
    nodeId.includes("/") ||
    nodeId.includes("\\") ||
    nodeId.endsWith(".") ||
    nodeId.endsWith(":") ||
    nodeId.includes("::") ||
    !NODE_ID_RE.test(nodeId)
  ) {
    throw new ManagedPtyError("invalid_board_node", `Invalid ${field}: ${nodeId}`);
  }
  return nodeId;
}

export function validateBoardNodeRole(role: unknown, field = "nodeRole"): BoardNodeRole {
  if (typeof role !== "string" || !NODE_ROLE_SET.has(role)) {
    throw new ManagedPtyError(
      "invalid_board_node",
      `Invalid ${field}: ${String(role)} (expected one of ${BOARD_NODE_ROLES.join(", ")})`,
    );
  }
  return role as BoardNodeRole;
}

export function validateBoardPeerDescriptor(input: unknown): BoardPeerDescriptor {
  if (!isPlainObject(input)) {
    throw new ManagedPtyError("invalid_board_peer", "peer descriptor must be an object");
  }
  const nodeId = validateBoardNodeId(input.nodeId, "peer.nodeId");
  if (typeof input.role !== "string" || !NODE_ROLE_SET.has(input.role)) {
    throw new ManagedPtyError("invalid_board_peer", `Invalid peer role: ${String(input.role)}`);
  }
  const label = validateOptionalShortString(
    input.label,
    "peer.label",
    AGENT_BOARD_LIMITS.maxTitleLength,
    "invalid_board_peer",
  );
  const endpoint = validateOptionalShortString(
    input.endpoint,
    "peer.endpoint",
    AGENT_BOARD_LIMITS.maxProjectRootLength,
    "invalid_board_peer",
  );
  return {
    nodeId,
    role: input.role as BoardNodeRole,
    ...(label ? { label } : {}),
    ...(endpoint ? { endpoint } : {}),
  };
}

export function validateBoardLeaderStatusInput(input: unknown): BoardLeaderStatusInput {
  if (!isPlainObject(input)) {
    throw new ManagedPtyError(
      "invalid_board_leader",
      "board.leader_status payload must be an object",
    );
  }
  const scopeId = validateBoardScopeId(input.scopeId);
  const accountKey = validateBoardAccountKey(input.accountKey);
  return {
    scopeId,
    ...(accountKey ? { accountKey } : {}),
  };
}

export function validateBoardLeaderHandoverInput(input: unknown): BoardLeaderHandoverInput {
  if (!isPlainObject(input)) {
    throw new ManagedPtyError(
      "invalid_board_leader",
      "board.leader_handover payload must be an object",
    );
  }
  const scopeId = validateBoardScopeId(input.scopeId);
  const accountKey = validateBoardAccountKey(input.accountKey);
  const toNodeId = validateBoardNodeId(input.toNodeId, "toNodeId");
  const toHandle =
    input.toHandle !== undefined
      ? validateBoardHandle(input.toHandle, { allowBroadcast: false })
      : undefined;
  const toMemberId = validateOptionalShortString(
    input.toMemberId,
    "toMemberId",
    AGENT_BOARD_LIMITS.maxMemberIdLength,
    "invalid_board_leader",
  );
  const reason = validateOptionalShortString(
    input.reason,
    "reason",
    AGENT_BOARD_LIMITS.maxSummaryLength,
    "invalid_board_leader",
  );

  let expectedTerm: number | undefined;
  if (input.expectedTerm !== undefined) {
    if (
      typeof input.expectedTerm !== "number" ||
      !Number.isSafeInteger(input.expectedTerm) ||
      input.expectedTerm < 0
    ) {
      throw new ManagedPtyError(
        "invalid_board_leader",
        "expectedTerm must be a non-negative integer",
      );
    }
    expectedTerm = input.expectedTerm;
  }

  let timeoutMs: number | undefined;
  if (input.timeoutMs !== undefined) {
    if (
      typeof input.timeoutMs !== "number" ||
      !Number.isSafeInteger(input.timeoutMs) ||
      input.timeoutMs < 1 ||
      input.timeoutMs > AGENT_BOARD_LIMITS.maxWaitTimeoutMs
    ) {
      throw new ManagedPtyError(
        "invalid_board_leader",
        `timeoutMs must be an integer between 1 and ${AGENT_BOARD_LIMITS.maxWaitTimeoutMs}`,
      );
    }
    timeoutMs = input.timeoutMs;
  }

  return {
    scopeId,
    ...(accountKey ? { accountKey } : {}),
    toNodeId,
    ...(toHandle ? { toHandle } : {}),
    ...(toMemberId ? { toMemberId } : {}),
    ...(reason ? { reason } : {}),
    ...(expectedTerm !== undefined ? { expectedTerm } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export function validateBoardLeaderStepDownInput(input: unknown): BoardLeaderStepDownInput {
  if (!isPlainObject(input)) {
    throw new ManagedPtyError(
      "invalid_board_leader",
      "board.leader_step_down payload must be an object",
    );
  }
  const scopeId = validateBoardScopeId(input.scopeId);
  const accountKey = validateBoardAccountKey(input.accountKey);
  const reason = validateOptionalShortString(
    input.reason,
    "reason",
    AGENT_BOARD_LIMITS.maxSummaryLength,
    "invalid_board_leader",
  );

  let expectedTerm: number | undefined;
  if (input.expectedTerm !== undefined) {
    if (
      typeof input.expectedTerm !== "number" ||
      !Number.isSafeInteger(input.expectedTerm) ||
      input.expectedTerm < 0
    ) {
      throw new ManagedPtyError(
        "invalid_board_leader",
        "expectedTerm must be a non-negative integer",
      );
    }
    expectedTerm = input.expectedTerm;
  }

  return {
    scopeId,
    ...(accountKey ? { accountKey } : {}),
    ...(expectedTerm !== undefined ? { expectedTerm } : {}),
    ...(reason ? { reason } : {}),
  };
}

function validateNonNegSafeInt(value: unknown, field: string, errorCode: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ManagedPtyError(errorCode, `${field} must be a non-negative integer`);
  }
  return value;
}

function validateReplicatedBoardEvent(raw: unknown, expectedScopeId: string): BoardEvent {
  if (!isPlainObject(raw)) {
    throw new ManagedPtyError("invalid_peer_rpc", "replicated entry must be an object");
  }
  const seq = validateNonNegSafeInt(raw.seq, "entry.seq", "invalid_peer_rpc");
  if (seq < 1) {
    throw new ManagedPtyError("invalid_peer_rpc", "entry.seq must be >= 1");
  }
  if (typeof raw.ts !== "number" || !Number.isFinite(raw.ts) || raw.ts < 0) {
    throw new ManagedPtyError("invalid_peer_rpc", "entry.ts must be a finite non-negative number");
  }
  if (raw.scopeId !== expectedScopeId) {
    throw new ManagedPtyError("invalid_peer_rpc", "entry.scopeId mismatch");
  }
  const deviceId = validateOptionalShortString(
    raw.deviceId,
    "entry.deviceId",
    AGENT_BOARD_LIMITS.maxIdentifierLength,
    "invalid_peer_rpc",
  );
  const term =
    raw.term !== undefined ? validateNonNegSafeInt(raw.term, "entry.term", "invalid_peer_rpc") : undefined;
  const originNodeId =
    raw.originNodeId !== undefined ? validateBoardNodeId(raw.originNodeId, "entry.originNodeId") : undefined;
  const prevTerm =
    raw.prevTerm !== undefined
      ? validateNonNegSafeInt(raw.prevTerm, "entry.prevTerm", "invalid_peer_rpc")
      : undefined;

  if (!isPlainObject(raw.author)) {
    throw new ManagedPtyError("invalid_peer_rpc", "entry.author must be an object");
  }
  const authorHandle = validateBoardHandle(raw.author.handle, { allowBroadcast: false });
  const authorMemberId = validateOptionalShortString(
    raw.author.memberId,
    "entry.author.memberId",
    AGENT_BOARD_LIMITS.maxMemberIdLength,
    "invalid_peer_rpc",
  );
  const authorPtyId = validateOptionalShortString(
    raw.author.ptyId,
    "entry.author.ptyId",
    AGENT_BOARD_LIMITS.maxIdentifierLength,
    "invalid_peer_rpc",
  );
  const authorSessionId = validateOptionalShortString(
    raw.author.sessionId,
    "entry.author.sessionId",
    AGENT_BOARD_LIMITS.maxIdentifierLength,
    "invalid_peer_rpc",
  );
  const author: BoardEventAuthor = {
    handle: authorHandle,
    ...(authorMemberId ? { memberId: authorMemberId } : {}),
    ...(authorPtyId ? { ptyId: authorPtyId } : {}),
    ...(authorSessionId ? { sessionId: authorSessionId } : {}),
  };

  if (!Array.isArray(raw.to) || raw.to.length > AGENT_BOARD_LIMITS.maxToTargets) {
    throw new ManagedPtyError("invalid_peer_rpc", "entry.to must be an array of valid handles");
  }
  const to = raw.to.map((t) => validateBoardHandle(t, { allowBroadcast: true }));

  if (typeof raw.kind !== "string" || !EVENT_KIND_SET.has(raw.kind)) {
    throw new ManagedPtyError("invalid_peer_rpc", `Invalid entry.kind: ${String(raw.kind)}`);
  }
  if (
    typeof raw.summary !== "string" ||
    raw.summary.length === 0 ||
    raw.summary.length > AGENT_BOARD_LIMITS.maxSummaryLength ||
    SUMMARY_CONTROL_CHAR_RE.test(raw.summary)
  ) {
    throw new ManagedPtyError("invalid_peer_rpc", "Invalid entry.summary");
  }

  let body: string | undefined;
  if (raw.body !== undefined) {
    if (
      typeof raw.body !== "string" ||
      raw.body.includes("\0") ||
      utf8ByteLength(raw.body) > AGENT_BOARD_LIMITS.maxBodyBytes
    ) {
      throw new ManagedPtyError("invalid_peer_rpc", "Invalid entry.body");
    }
    body = raw.body;
  }

  let refs: string[] | undefined;
  if (raw.refs !== undefined) {
    if (!Array.isArray(raw.refs) || raw.refs.length > AGENT_BOARD_LIMITS.maxRefs) {
      throw new ManagedPtyError("invalid_peer_rpc", "Invalid entry.refs");
    }
    refs = raw.refs.map((r) => {
      if (
        typeof r !== "string" ||
        r.length === 0 ||
        r.length > AGENT_BOARD_LIMITS.maxRefLength ||
        ANY_CONTROL_CHAR_RE.test(r)
      ) {
        throw new ManagedPtyError("invalid_peer_rpc", "Invalid ref in entry.refs");
      }
      return r;
    });
  }

  let payloadRef: string | undefined;
  if (raw.payloadRef !== undefined) {
    if (typeof raw.payloadRef !== "string" || !ARTIFACT_REF_PATH_RE.test(raw.payloadRef)) {
      throw new ManagedPtyError("invalid_peer_rpc", `Invalid entry.payloadRef: ${String(raw.payloadRef)}`);
    }
    payloadRef = raw.payloadRef;
  }

  const payloadBytes =
    raw.payloadBytes !== undefined
      ? validateNonNegSafeInt(raw.payloadBytes, "entry.payloadBytes", "invalid_peer_rpc")
      : undefined;

  const idempotencyKey = validateOptionalShortString(
    raw.idempotencyKey,
    "entry.idempotencyKey",
    AGENT_BOARD_LIMITS.maxIdempotencyKeyLength,
    "invalid_peer_rpc",
  );

  return {
    seq,
    ts: raw.ts,
    scopeId: expectedScopeId,
    ...(deviceId !== undefined ? { deviceId } : {}),
    ...(term !== undefined ? { term } : {}),
    ...(originNodeId !== undefined ? { originNodeId } : {}),
    ...(prevTerm !== undefined ? { prevTerm } : {}),
    author,
    to,
    kind: raw.kind as BoardEventKind,
    summary: raw.summary,
    ...(body !== undefined ? { body } : {}),
    ...(refs !== undefined ? { refs } : {}),
    ...(payloadRef !== undefined ? { payloadRef } : {}),
    ...(payloadBytes !== undefined ? { payloadBytes } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  };
}

export function validateBoardPeerRpcRequest(input: unknown): BoardPeerRpcRequest {
  if (!isPlainObject(input) || typeof input.type !== "string") {
    throw new ManagedPtyError("invalid_peer_rpc", "Peer RPC request must be an object with type");
  }
  const scopeId = validateBoardScopeId(input.scopeId);
  const accountKey = validateBoardAccountKey(input.accountKey);

  switch (input.type) {
    case "request_vote": {
      const term = validateNonNegSafeInt(input.term, "term", "invalid_peer_rpc");
      const candidateNodeId = validateBoardNodeId(input.candidateNodeId, "candidateNodeId");
      const candidateHandle =
        input.candidateHandle !== undefined
          ? validateBoardHandle(input.candidateHandle, { allowBroadcast: false })
          : undefined;
      const lastLogSeq = validateNonNegSafeInt(input.lastLogSeq, "lastLogSeq", "invalid_peer_rpc");
      const lastLogTerm = validateNonNegSafeInt(
        input.lastLogTerm,
        "lastLogTerm",
        "invalid_peer_rpc",
      );
      let force: boolean | undefined;
      if (input.force !== undefined) {
        if (typeof input.force !== "boolean") {
          throw new ManagedPtyError("invalid_peer_rpc", "force must be a boolean");
        }
        force = input.force;
      }
      return {
        type: "request_vote",
        scopeId,
        ...(accountKey ? { accountKey } : {}),
        term,
        candidateNodeId,
        ...(candidateHandle ? { candidateHandle } : {}),
        lastLogSeq,
        lastLogTerm,
        ...(force !== undefined ? { force } : {}),
      };
    }

    case "append_entries": {
      const term = validateNonNegSafeInt(input.term, "term", "invalid_peer_rpc");
      const leaderNodeId = validateBoardNodeId(input.leaderNodeId, "leaderNodeId");
      const leaderHandle =
        input.leaderHandle !== undefined
          ? validateBoardHandle(input.leaderHandle, { allowBroadcast: false })
          : undefined;
      const leaderMemberId = validateOptionalShortString(
        input.leaderMemberId,
        "leaderMemberId",
        AGENT_BOARD_LIMITS.maxMemberIdLength,
        "invalid_peer_rpc",
      );
      const leaseMs = validateNonNegSafeInt(input.leaseMs, "leaseMs", "invalid_peer_rpc");
      const prevLogSeq = validateNonNegSafeInt(input.prevLogSeq, "prevLogSeq", "invalid_peer_rpc");
      const prevLogTerm = validateNonNegSafeInt(
        input.prevLogTerm,
        "prevLogTerm",
        "invalid_peer_rpc",
      );
      const leaderCommitSeq = validateNonNegSafeInt(
        input.leaderCommitSeq,
        "leaderCommitSeq",
        "invalid_peer_rpc",
      );
      if (!Array.isArray(input.entries)) {
        throw new ManagedPtyError("invalid_peer_rpc", "entries must be an array");
      }
      if (input.entries.length > AGENT_BOARD_LIMITS.maxReadLimit) {
        throw new ManagedPtyError(
          "invalid_peer_rpc",
          `entries exceeds max batch size ${AGENT_BOARD_LIMITS.maxReadLimit}`,
        );
      }
      const entries = input.entries.map((entry) => validateReplicatedBoardEvent(entry, scopeId));
      let membersSnapshot: BoardMemberRecord[] | undefined;
      if (input.membersSnapshot !== undefined) {
        if (!Array.isArray(input.membersSnapshot)) {
          throw new ManagedPtyError("invalid_peer_rpc", "membersSnapshot must be an array");
        }
        membersSnapshot = input.membersSnapshot as BoardMemberRecord[];
      }
      return {
        type: "append_entries",
        scopeId,
        ...(accountKey ? { accountKey } : {}),
        term,
        leaderNodeId,
        ...(leaderHandle ? { leaderHandle } : {}),
        ...(leaderMemberId ? { leaderMemberId } : {}),
        leaseMs,
        prevLogSeq,
        prevLogTerm,
        entries,
        leaderCommitSeq,
        ...(membersSnapshot !== undefined ? { membersSnapshot } : {}),
      };
    }

    case "transfer_leader": {
      const term = validateNonNegSafeInt(input.term, "term", "invalid_peer_rpc");
      const fromNodeId = validateBoardNodeId(input.fromNodeId, "fromNodeId");
      const toNodeId = validateBoardNodeId(input.toNodeId, "toNodeId");
      const toHandle =
        input.toHandle !== undefined
          ? validateBoardHandle(input.toHandle, { allowBroadcast: false })
          : undefined;
      const toMemberId = validateOptionalShortString(
        input.toMemberId,
        "toMemberId",
        AGENT_BOARD_LIMITS.maxMemberIdLength,
        "invalid_peer_rpc",
      );
      const headSeq = validateNonNegSafeInt(input.headSeq, "headSeq", "invalid_peer_rpc");
      const headTerm = validateNonNegSafeInt(input.headTerm, "headTerm", "invalid_peer_rpc");
      return {
        type: "transfer_leader",
        scopeId,
        ...(accountKey ? { accountKey } : {}),
        term,
        fromNodeId,
        toNodeId,
        ...(toHandle ? { toHandle } : {}),
        ...(toMemberId ? { toMemberId } : {}),
        headSeq,
        headTerm,
      };
    }

    case "fetch_artifact": {
      if (typeof input.payloadRef !== "string" || !ARTIFACT_REF_PATH_RE.test(input.payloadRef)) {
        throw new ManagedPtyError(
          "invalid_board_artifact_ref",
          `Invalid payloadRef: ${String(input.payloadRef)}`,
        );
      }
      return {
        type: "fetch_artifact",
        scopeId,
        ...(accountKey ? { accountKey } : {}),
        payloadRef: input.payloadRef,
        ...(input.entryTerm !== undefined
          ? { entryTerm: validateNonNegSafeInt(input.entryTerm, "entryTerm", "invalid_peer_rpc") }
          : {}),
      };
    }

    default:
      throw new ManagedPtyError(
        "invalid_peer_rpc",
        `Unsupported peer RPC type: ${String(input.type)}`,
      );
  }
}
