import { realpathSync } from "node:fs";
import path from "node:path";
import {
  isBoardHubTargetHandle,
  sanitizeBoardDisplayText,
  type BoardMemberRecord,
  type BoardResolveInput,
  type BoardResolveResult,
  type BoardResolveStateFilter,
  type BoardSessionDiscoveryState,
  type BoardSessionKind,
  type BoardSessionView,
  type ManagedAccessProfile,
  type PtySummary,
  type SessionDirectoryEntry,
} from "@nexting/managed-pty";

export interface SessionDiscoveryActor {
  readonly role: "root" | "member";
  readonly actorPtyId?: string;
  readonly actorHandle?: string;
  readonly actorOwnerPtyId?: string;
  readonly actorOwnerHandle?: string;
  readonly actorWorkspaceRoot?: string;
  readonly actorAccessProfile?: ManagedAccessProfile;
  readonly isDescendantPty?: (targetPtyId: string) => boolean;
  readonly isDescendantHandle?: (targetHandle: string) => boolean;
}

export interface SessionOwnershipInfo {
  readonly ownerPtyId?: string;
  readonly ownerHandle?: string;
  readonly accessProfile?: ManagedAccessProfile;
  readonly rootWorkspaceId?: string;
}

export interface BuildSessionDiscoveryInput {
  readonly members: readonly BoardMemberRecord[];
  readonly sessionDirectory: readonly SessionDirectoryEntry[];
  readonly livePtys: readonly PtySummary[];
  readonly ownershipByPtyId?: (ptyId: string) => SessionOwnershipInfo | undefined;
  readonly actor: SessionDiscoveryActor;
  readonly includeHistory?: boolean;
  readonly platform?: NodeJS.Platform;
}

export interface BuildSessionDiscoveryResult {
  readonly sessions: BoardSessionView[];
  readonly visibleMembers: BoardMemberRecord[];
  readonly visibleHandles: ReadonlySet<string>;
}

/**
 * Canonicalizes a workspace root path across POSIX and Win32:
 * - Resolves relative segments (`path.resolve` / `path.win32.resolve`)
 * - Resolves symlinks via `realpathSync.native` when the path exists on the current OS
 * - Strips trailing path separators (preserving root `/` or `c:\`)
 * - Lowercases on Win32 for case-insensitive drive/path equality
 */
export function normalizeCanonicalWorkspaceRoot(
  rawPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (typeof rawPath !== "string") return undefined;
  const cleaned = rawPath.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!cleaned) return undefined;

  if (platform === "win32") {
    let resolved = path.win32.resolve(cleaned);
    if (process.platform === "win32") {
      try {
        resolved = realpathSync.native(resolved);
      } catch {
        // Fallback to resolved path when target directory does not exist on disk
      }
    }
    const parsed = path.win32.parse(resolved);
    let normalized = resolved;
    while (normalized.length > parsed.root.length && normalized.endsWith("\\")) {
      normalized = normalized.slice(0, -1);
    }
    return normalized.toLowerCase();
  }

  let resolved = path.posix.resolve(cleaned);
  if (process.platform !== "win32") {
    try {
      resolved = realpathSync.native(resolved);
    } catch {
      // Fallback to resolved path when target directory does not exist on disk
    }
  }
  while (resolved.length > 1 && resolved.endsWith("/")) {
    resolved = resolved.slice(0, -1);
  }
  return resolved;
}

/**
 * Derives the canonical workspace root for a Managed PTY.
 * Prefers explicit `metadata.workspaceRoot`, then `workspaceIsolation.requestedCwd`
 * (keeping monorepo subdirectory isolation anchored to the requested subdir),
 * falling back to `repoRoot` and live `cwd`.
 */
export function derivePtyWorkspaceRoot(
  summary: Pick<PtySummary, "cwd" | "metadata">,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const iso = summary.metadata.workspaceIsolation;
  const raw =
    summary.metadata.workspaceRoot ??
    iso?.requestedCwd ??
    iso?.repoRoot ??
    summary.cwd;
  return normalizeCanonicalWorkspaceRoot(raw, platform);
}

export function isActiveDiscoveryState(state: BoardSessionDiscoveryState): boolean {
  return state === "working" || state === "idle_alive" || state === "blocked";
}

export function isPausedDiscoveryState(state: BoardSessionDiscoveryState): boolean {
  return state === "parked_retired" || state === "parked_historical";
}

export function matchesStateFilter(
  state: BoardSessionDiscoveryState,
  filter: BoardResolveStateFilter = "all",
): boolean {
  if (filter === "active") return isActiveDiscoveryState(state);
  if (filter === "paused") return isPausedDiscoveryState(state);
  return true;
}

function compareBoardSessionViews(a: BoardSessionView, b: BoardSessionView): number {
  const aHasOrder = typeof a.sidebarOrder === "number";
  const bHasOrder = typeof b.sidebarOrder === "number";
  if (aHasOrder && bHasOrder && a.sidebarOrder !== b.sidebarOrder) {
    return a.sidebarOrder! - b.sidebarOrder!;
  }
  if (aHasOrder !== bHasOrder) {
    return aHasOrder ? -1 : 1;
  }
  const aActive = isActiveDiscoveryState(a.state) ? 0 : 1;
  const bActive = isActiveDiscoveryState(b.state) ? 0 : 1;
  if (aActive !== bActive) {
    return aActive - bActive;
  }
  const aTs = a.lastActivityAt ?? 0;
  const bTs = b.lastActivityAt ?? 0;
  if (aTs !== bTs) {
    return bTs - aTs;
  }
  const aKey = a.displayTitle ?? a.handle ?? a.conversationId ?? a.ptyId ?? "";
  const bKey = b.displayTitle ?? b.handle ?? b.conversationId ?? b.ptyId ?? "";
  return aKey.localeCompare(bKey);
}

function normalizeEngine(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeJoinId(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

type RawNode =
  | {
      readonly kind: "directory";
      readonly index: number;
      readonly entry: SessionDirectoryEntry;
      readonly workspaceRoot?: string;
    }
  | {
      readonly kind: "member";
      readonly member: BoardMemberRecord;
      readonly livePty?: PtySummary;
      readonly ownership?: SessionOwnershipInfo;
      readonly workspaceRoot?: string;
    }
  | {
      readonly kind: "live_only";
      readonly livePty: PtySummary;
      readonly ownership?: SessionOwnershipInfo;
      readonly workspaceRoot?: string;
    };

function isSubagentRawNode(node: RawNode): boolean {
  if (node.kind === "directory") {
    return node.entry.sessionKind === "subagent";
  }
  if (node.kind === "member") {
    return Boolean(
      node.livePty?.metadata.ownership?.ownerPtyId ||
        node.livePty?.metadata.ownership?.ownerHandle ||
        node.ownership?.ownerPtyId ||
        node.ownership?.ownerHandle ||
        node.member.ownerHandle ||
        node.member.sessionKind === "subagent",
    );
  }
  return Boolean(
    node.livePty.metadata.ownership?.ownerPtyId ||
      node.livePty.metadata.ownership?.ownerHandle ||
      node.ownership?.ownerPtyId ||
      node.ownership?.ownerHandle,
  );
}

function extractJoinKeys(node: RawNode): string[] {
  const keys: string[] = [];
  const subagent = isSubagentRawNode(node);
  let conversationId: string | undefined;
  let engine: string | undefined;
  let nativeSessionId: string | undefined;
  let ptyId: string | undefined;
  let handle: string | undefined;

  if (node.kind === "directory") {
    conversationId = normalizeJoinId(node.entry.conversationId);
    engine = normalizeEngine(node.entry.engine);
    nativeSessionId = normalizeJoinId(node.entry.nativeSessionId);
    ptyId = normalizeJoinId(node.entry.ptyId);
    handle = normalizeJoinId(node.entry.handle);
  } else if (node.kind === "member") {
    conversationId = normalizeJoinId(
      node.livePty?.metadata.conversationId ?? node.member.conversationId,
    );
    engine = normalizeEngine(node.livePty?.metadata.engine ?? node.member.binding.engine);
    nativeSessionId = normalizeJoinId(
      node.livePty?.metadata.nativeSessionId ??
        node.livePty?.metadata.observedAgent?.nativeSessionId ??
        node.member.binding.nativeSessionId,
    );
    ptyId = normalizeJoinId(node.livePty?.ptyId ?? node.member.binding.ptyId);
    handle = normalizeJoinId(node.member.handle);
  } else {
    conversationId = normalizeJoinId(node.livePty.metadata.conversationId);
    engine = normalizeEngine(node.livePty.metadata.engine);
    nativeSessionId = normalizeJoinId(
      node.livePty.metadata.nativeSessionId ?? node.livePty.metadata.observedAgent?.nativeSessionId,
    );
    ptyId = normalizeJoinId(node.livePty.ptyId);
    handle = normalizeJoinId(node.livePty.metadata.ownership?.handle);
  }

  // Sub-agents MUST NEVER coalesce via conversationId or nativeSessionId (trust-domain isolation).
  if (!subagent) {
    if (conversationId) keys.push(`conv:${conversationId}`);
    if (engine && nativeSessionId) {
      keys.push(`native:${engine}:${nativeSessionId.toLowerCase()}`);
    }
  }
  if (ptyId) keys.push(`pty:${ptyId}`);
  if (handle) keys.push(`handle:${handle}`);
  return keys;
}

function isNativeJoinKey(key: string): boolean {
  return key.startsWith("native:");
}

class UnionFind {
  private readonly parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root]! !== root) {
      root = this.parent[root]!;
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent[cur]!;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      this.parent[rb] = ra;
    }
  }
}

function memberActivityTs(member: BoardMemberRecord, livePty?: PtySummary): number {
  return Math.max(
    member.cursors.lastActivityAt || 0,
    member.updatedAt || 0,
    livePty?.metadata.oscStatus?.updatedAt || 0,
    livePty?.createdAt || 0,
  );
}

function isMemberActive(member: BoardMemberRecord, livePty?: PtySummary): boolean {
  if (member.binding.transport === "managed_pty") {
    return (
      livePty !== undefined &&
      livePty.state === "running" &&
      (member.state === "working" || member.state === "idle_alive" || member.state === "blocked")
    );
  }
  return member.state === "working" || member.state === "idle_alive" || member.state === "blocked";
}

function computeResumable(
  engine: string | undefined,
  nativeSessionId: string | undefined,
  dirResumable: boolean | undefined,
): boolean {
  const normEngine = normalizeEngine(engine);
  if (normEngine === "shell") return false;
  if (dirResumable === false) return false;
  if (nativeSessionId && normEngine) return true;
  return dirResumable === true;
}

function canActorSeeCandidate(
  actor: SessionDiscoveryActor,
  candidate: {
    readonly handle: string | null;
    readonly ptyId?: string;
    readonly ownerHandle?: string;
    readonly ownerPtyId?: string;
    readonly sessionKind: BoardSessionKind;
    readonly workspaceRoot?: string;
    readonly archived: boolean;
    readonly isSelf: boolean;
  },
): boolean {
  if (actor.role === "root") {
    return !candidate.archived;
  }

  // Members NEVER see archived sessions (even with includeHistory: true).
  if (candidate.archived) return false;

  if (candidate.isSelf) return true;

  const isSubagentCaller = Boolean(actor.actorOwnerPtyId || actor.actorOwnerHandle);
  const actorWs = actor.actorWorkspaceRoot;
  const candWs = candidate.workspaceRoot;

  const sameWorkspaceRoot = Boolean(actorWs && candWs && actorWs === candWs);
  const noConflictingWorkspaceRoot = !actorWs || !candWs || actorWs === candWs;

  const isHub = candidate.handle !== null && isBoardHubTargetHandle(candidate.handle);
  if (isHub) {
    return noConflictingWorkspaceRoot;
  }

  // Live cryptographic PTY lineage stays visible across subdirectories / isolated worktrees.
  const isLiveOwnDescendant = Boolean(
    candidate.ptyId && actor.isDescendantPty?.(candidate.ptyId),
  );
  if (isLiveOwnDescendant) {
    return true;
  }

  const isHandleOwnDescendant = Boolean(
    candidate.handle && actor.isDescendantHandle?.(candidate.handle),
  );
  if (isHandleOwnDescendant) {
    return noConflictingWorkspaceRoot;
  }

  if (isSubagentCaller) {
    const isLiveDirectParent = Boolean(
      actor.actorOwnerPtyId && candidate.ptyId && candidate.ptyId === actor.actorOwnerPtyId,
    );
    if (isLiveDirectParent) {
      return true;
    }
    const isHandleDirectParent = Boolean(
      actor.actorOwnerHandle && candidate.handle && candidate.handle === actor.actorOwnerHandle,
    );
    return isHandleDirectParent && noConflictingWorkspaceRoot;
  }

  // Top-level user member (both workspace_write/full and read_only for read-only discovery):
  // sees non-archived top-level user siblings in the EXACT same canonical workspaceRoot.
  return candidate.sessionKind === "top_level_user" && sameWorkspaceRoot;
}

/**
 * Joins live running PTYs + persisted `members.json` + `session-directory.json` into:
 * 1. `sessions`: logically coalesced, permission-filtered, `sidebarOrder`-sorted views
 * 2. `visibleMembers`: filtered by workspace & metadata-enriched `BoardMemberRecord[]`
 */
export function buildSessionDiscoveryView(
  input: BuildSessionDiscoveryInput,
): BuildSessionDiscoveryResult {
  const platform = input.platform ?? process.platform;
  const includeHistory = input.includeHistory === true;

  const liveByPtyId = new Map<string, PtySummary>();
  for (const pty of input.livePtys) {
    if (pty.state === "running") {
      liveByPtyId.set(pty.ptyId, pty);
    }
  }

  const nodes: RawNode[] = [];
  const coveredLivePtyIds = new Set<string>();

  for (let i = 0; i < input.sessionDirectory.length; i++) {
    const entry = input.sessionDirectory[i]!;
    nodes.push({
      kind: "directory",
      index: i,
      entry,
      workspaceRoot: normalizeCanonicalWorkspaceRoot(entry.workspaceRoot, platform),
    });
  }

  for (const member of input.members) {
    const livePty = member.binding.ptyId ? liveByPtyId.get(member.binding.ptyId) : undefined;
    if (livePty) coveredLivePtyIds.add(livePty.ptyId);
    const ownership = member.binding.ptyId
      ? input.ownershipByPtyId?.(member.binding.ptyId)
      : undefined;
    const workspaceRoot = livePty
      ? derivePtyWorkspaceRoot(livePty, platform)
      : normalizeCanonicalWorkspaceRoot(member.workspaceRoot, platform);
    nodes.push({
      kind: "member",
      member,
      ...(livePty ? { livePty } : {}),
      ...(ownership ? { ownership } : {}),
      ...(workspaceRoot ? { workspaceRoot } : {}),
    });
  }

  for (const livePty of liveByPtyId.values()) {
    if (coveredLivePtyIds.has(livePty.ptyId)) continue;
    const ownership = input.ownershipByPtyId?.(livePty.ptyId);
    const workspaceRoot = derivePtyWorkspaceRoot(livePty, platform);
    nodes.push({
      kind: "live_only",
      livePty,
      ...(ownership ? { ownership } : {}),
      ...(workspaceRoot ? { workspaceRoot } : {}),
    });
  }

  // Disjoint-set union across (engine, nativeSessionId), then conversationId -> ptyId -> handle.
  // Trust-domain guard:
  // - Subagent nodes never emit conv:/native: keys and never merge with non-subagent directory nodes.
  // - Never merge two components whose non-empty canonical workspaceRoot values differ.
  // - Never merge directory entries of different native sessions. A terminal can switch to another
  //   listed conversation (`/resume`), which must not pull its old entry along.
  const uf = new UnionFind(nodes.length);
  const componentWorkspaceRoot = new Map<number, string | undefined>();
  const componentIsSubagent = new Map<number, boolean>();
  const componentDirectoryNative = new Map<number, string | undefined>();
  const joins: Array<{ i: number; key: string }> = [];
  for (let i = 0; i < nodes.length; i++) {
    componentWorkspaceRoot.set(i, nodes[i]!.workspaceRoot);
    componentIsSubagent.set(i, isSubagentRawNode(nodes[i]!));
    const keys = extractJoinKeys(nodes[i]!);
    if (nodes[i]!.kind === "directory") {
      componentDirectoryNative.set(i, keys.find(isNativeJoinKey));
    }
    for (const key of keys) joins.push({ i, key });
  }

  const nodesByKey = new Map<string, number[]>();
  for (const native of [true, false]) {
    for (const { i, key } of joins) {
      if (isNativeJoinKey(key) !== native) continue;
      let bucket = nodesByKey.get(key);
      if (!bucket) {
        bucket = [i];
        nodesByKey.set(key, bucket);
        continue;
      }
      for (const prev of bucket) {
        const ra = uf.find(prev);
        const rb = uf.find(i);
        if (ra === rb) continue;
        if (componentIsSubagent.get(ra) !== componentIsSubagent.get(rb)) continue;
        const wsA = componentWorkspaceRoot.get(ra);
        const wsB = componentWorkspaceRoot.get(rb);
        if (wsA !== undefined && wsB !== undefined && wsA !== wsB) {
          continue;
        }
        const nativeA = componentDirectoryNative.get(ra);
        const nativeB = componentDirectoryNative.get(rb);
        if (nativeA !== undefined && nativeB !== undefined && nativeA !== nativeB) continue;
        uf.union(ra, rb);
        const mergedRoot = uf.find(ra);
        componentWorkspaceRoot.set(mergedRoot, wsA ?? wsB);
        componentIsSubagent.set(mergedRoot, Boolean(componentIsSubagent.get(ra)));
        componentDirectoryNative.set(mergedRoot, nativeA ?? nativeB);
      }
      bucket.push(i);
    }
  }

  const groups = new Map<number, RawNode[]>();
  for (let i = 0; i < nodes.length; i++) {
    const root = uf.find(i);
    let bucket = groups.get(root);
    if (!bucket) {
      bucket = [];
      groups.set(root, bucket);
    }
    bucket.push(nodes[i]!);
  }

  const sessions: BoardSessionView[] = [];
  const visibleMembers: BoardMemberRecord[] = [];
  const visibleHandles = new Set<string>();

  for (const group of groups.values()) {
    const dirNodes = group.filter(
      (n): n is Extract<RawNode, { kind: "directory" }> => n.kind === "directory",
    );
    const memberNodes = group.filter(
      (n): n is Extract<RawNode, { kind: "member" }> => n.kind === "member",
    );
    const liveOnlyNodes = group.filter(
      (n): n is Extract<RawNode, { kind: "live_only" }> => n.kind === "live_only",
    );

    // Prefer the first non-archived directory entry (or the last entry if all archived).
    const primaryDir = dirNodes.find((d) => d.entry.archived !== true) ?? dirNodes[dirNodes.length - 1];
    const hasLiveRunning =
      liveOnlyNodes.length > 0 || memberNodes.some((m) => isMemberActive(m.member, m.livePty));
    const groupArchived =
      dirNodes.length > 0 && dirNodes.every((d) => d.entry.archived === true);

    // Shared group-level metadata (desktop sidebar directory is authoritative for displayTitle & sidebarOrder).
    const memberNodesByRecency = [...memberNodes].sort(
      (a, b) => memberActivityTs(b.member, b.livePty) - memberActivityTs(a.member, a.livePty),
    );
    const activeMembers = memberNodesByRecency.filter((m) => isMemberActive(m.member, m.livePty));
    const parkedRetiredMembers = memberNodesByRecency.filter(
      (m) => m.member.state === "parked_retired",
    );

    const groupDisplayTitle =
      sanitizeBoardDisplayText(primaryDir?.entry.displayTitle) ??
      activeMembers
        .map((m) =>
          sanitizeBoardDisplayText(
            m.livePty?.metadata.displayTitle ??
              m.livePty?.metadata.label ??
              m.member.displayTitle,
          ),
        )
        .find(Boolean) ??
      liveOnlyNodes
        .map((l) =>
          sanitizeBoardDisplayText(l.livePty.metadata.displayTitle ?? l.livePty.metadata.label),
        )
        .find(Boolean) ??
      memberNodesByRecency
        .map((m) => sanitizeBoardDisplayText(m.member.displayTitle))
        .find(Boolean);

    const groupSidebarOrder =
      primaryDir?.entry.sidebarOrder ??
      activeMembers
        .map((m) => m.livePty?.metadata.sidebarOrder ?? m.member.sidebarOrder)
        .find((v): v is number => typeof v === "number") ??
      liveOnlyNodes
        .map((l) => l.livePty.metadata.sidebarOrder)
        .find((v): v is number => typeof v === "number") ??
      memberNodesByRecency
        .map((m) => m.member.sidebarOrder)
        .find((v): v is number => typeof v === "number");

    const groupConversationId =
      primaryDir?.entry.conversationId ??
      activeMembers
        .map((m) => m.livePty?.metadata.conversationId ?? m.member.conversationId)
        .find(Boolean) ??
      liveOnlyNodes.map((l) => l.livePty.metadata.conversationId).find(Boolean) ??
      memberNodesByRecency.map((m) => m.member.conversationId).find(Boolean);

    const groupWorkspaceName =
      sanitizeBoardDisplayText(primaryDir?.entry.workspaceName) ??
      activeMembers
        .map((m) =>
          sanitizeBoardDisplayText(
            m.livePty?.metadata.workspaceName ?? m.member.workspaceName,
          ),
        )
        .find(Boolean) ??
      liveOnlyNodes
        .map((l) => sanitizeBoardDisplayText(l.livePty.metadata.workspaceName))
        .find(Boolean) ??
      memberNodesByRecency
        .map((m) => sanitizeBoardDisplayText(m.member.workspaceName))
        .find(Boolean);

    const groupWorkspaceRoot =
      activeMembers.map((m) => m.workspaceRoot).find(Boolean) ??
      liveOnlyNodes.map((l) => l.workspaceRoot).find(Boolean) ??
      primaryDir?.workspaceRoot ??
      memberNodesByRecency.map((m) => m.workspaceRoot).find(Boolean);

    const groupEngine =
      activeMembers
        .map((m) => normalizeEngine(m.livePty?.metadata.engine ?? m.member.binding.engine))
        .find(Boolean) ??
      liveOnlyNodes.map((l) => normalizeEngine(l.livePty.metadata.engine)).find(Boolean) ??
      normalizeEngine(primaryDir?.entry.engine) ??
      memberNodesByRecency.map((m) => normalizeEngine(m.member.binding.engine)).find(Boolean);

    const groupNativeSessionId =
      activeMembers
        .map(
          (m) =>
            m.livePty?.metadata.nativeSessionId ??
            m.livePty?.metadata.observedAgent?.nativeSessionId ??
            m.member.binding.nativeSessionId,
        )
        .find(Boolean) ??
      liveOnlyNodes
        .map(
          (l) =>
            l.livePty.metadata.nativeSessionId ??
            l.livePty.metadata.observedAgent?.nativeSessionId,
        )
        .find(Boolean) ??
      primaryDir?.entry.nativeSessionId ??
      memberNodesByRecency.map((m) => m.member.binding.nativeSessionId).find(Boolean);

    const buildViewForMember = (
      node: Extract<RawNode, { kind: "member" }>,
    ): { view: BoardSessionView; ownerPtyId?: string; enrichedMember: BoardMemberRecord } => {
      const m = node.member;
      const livePty = node.livePty;
      const ownerPtyId =
        livePty?.metadata.ownership?.ownerPtyId ?? node.ownership?.ownerPtyId;
      const ownerHandle =
        livePty?.metadata.ownership?.ownerHandle ??
        node.ownership?.ownerHandle ??
        m.ownerHandle;
      const sessionKind: BoardSessionKind =
        ownerPtyId || ownerHandle
          ? "subagent"
          : m.sessionKind ?? primaryDir?.entry.sessionKind ?? "top_level_user";
      const engine = normalizeEngine(livePty?.metadata.engine ?? m.binding.engine) ?? groupEngine;
      const ptyId = livePty?.ptyId ?? m.binding.ptyId;
      const nativeSessionId =
        livePty?.metadata.nativeSessionId ??
        livePty?.metadata.observedAgent?.nativeSessionId ??
        m.binding.nativeSessionId ??
        groupNativeSessionId;
      const workspaceRoot = node.workspaceRoot ?? groupWorkspaceRoot;
      const displayTitle =
        groupDisplayTitle ??
        sanitizeBoardDisplayText(
          livePty?.metadata.displayTitle ?? livePty?.metadata.label ?? m.displayTitle,
        );
      const sidebarOrder =
        groupSidebarOrder ?? livePty?.metadata.sidebarOrder ?? m.sidebarOrder;
      const conversationId =
        groupConversationId ?? livePty?.metadata.conversationId ?? m.conversationId;
      const workspaceName =
        groupWorkspaceName ??
        sanitizeBoardDisplayText(livePty?.metadata.workspaceName ?? m.workspaceName);
      const accessProfile =
        livePty?.metadata.ownership?.accessProfile ??
        node.ownership?.accessProfile ??
        m.accessProfile;
      const isSelf =
        input.actor.role === "member"
          ? Boolean(
              (ptyId && input.actor.actorPtyId && ptyId === input.actor.actorPtyId) ||
                (input.actor.actorHandle && m.handle === input.actor.actorHandle),
            )
          : false;
      const resumable = computeResumable(engine, nativeSessionId, primaryDir?.entry.resumable);
      const lastActivityAt = Math.max(
        memberActivityTs(m, livePty),
        primaryDir?.entry.lastActivityAt ?? 0,
      );

      const view: BoardSessionView = {
        handle: m.handle,
        memberId: m.memberId,
        ...(engine ? { engine } : {}),
        ...(displayTitle ? { displayTitle } : {}),
        ...(sidebarOrder !== undefined ? { sidebarOrder } : {}),
        ...(conversationId ? { conversationId } : {}),
        ...(workspaceName ? { workspaceName } : {}),
        ...(workspaceRoot ? { workspaceRoot } : {}),
        sessionKind,
        isSelf,
        state: m.state,
        resumable,
        ...(ptyId ? { ptyId } : {}),
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...(ownerHandle ? { ownerHandle } : {}),
        ...(accessProfile ? { accessProfile } : {}),
        ...(lastActivityAt > 0 ? { lastActivityAt } : {}),
      };

      const enrichedMember: BoardMemberRecord = {
        ...m,
        binding: {
          ...m.binding,
          ...(engine ? { engine } : {}),
          ...(nativeSessionId ? { nativeSessionId } : {}),
        },
        cursors: { ...m.cursors },
        ...(displayTitle ? { displayTitle } : {}),
        ...(conversationId ? { conversationId } : {}),
        ...(workspaceName ? { workspaceName } : {}),
        ...(workspaceRoot ? { workspaceRoot } : {}),
        ...(sidebarOrder !== undefined ? { sidebarOrder } : {}),
        sessionKind,
        isSelf,
        resumable,
      };

      return { view, ...(ownerPtyId ? { ownerPtyId } : {}), enrichedMember };
    };

    // 1. Emit visibleMembers (coalesced by logical group when !includeHistory; all visible when includeHistory)
    if (memberNodesByRecency.length > 0) {
      const winnerMember =
        activeMembers[0] ?? parkedRetiredMembers[0] ?? memberNodesByRecency[0]!;
      const memberCandidates = includeHistory ? memberNodesByRecency : [winnerMember];
      for (const mNode of memberCandidates) {
        const built = buildViewForMember(mNode);
        // For root callers, keep `members` 100% backward compatible (even if directory archived),
        // while still deduplicating repeated historical handles unless includeHistory=true.
        const visibleForMembers =
          input.actor.role === "root"
            ? true
            : canActorSeeCandidate(input.actor, {
                handle: built.view.handle,
                ptyId: built.view.ptyId,
                ownerHandle: built.view.ownerHandle,
                ownerPtyId: built.ownerPtyId,
                sessionKind: built.view.sessionKind,
                workspaceRoot: built.view.workspaceRoot,
                archived: groupArchived,
                isSelf: built.view.isSelf,
              });
        if (visibleForMembers) {
          visibleMembers.push(built.enrichedMember);
          visibleHandles.add(built.enrichedMember.handle);
        }
      }
    }

    // 2. Emit `sessions` discovery views
    if (includeHistory && memberNodesByRecency.length > 0) {
      for (const mNode of memberNodesByRecency) {
        const built = buildViewForMember(mNode);
        if (
          canActorSeeCandidate(input.actor, {
            handle: built.view.handle,
            ptyId: built.view.ptyId,
            ownerHandle: built.view.ownerHandle,
            ownerPtyId: built.ownerPtyId,
            sessionKind: built.view.sessionKind,
            workspaceRoot: built.view.workspaceRoot,
            archived: groupArchived,
            isSelf: built.view.isSelf,
          })
        ) {
          sessions.push(built.view);
        }
      }
      continue;
    }

    // Default coalesced mode (!includeHistory) or directory-only / live-only group:
    if (activeMembers.length > 0) {
      const built = buildViewForMember(activeMembers[0]!);
      if (
        canActorSeeCandidate(input.actor, {
          handle: built.view.handle,
          ptyId: built.view.ptyId,
          ownerHandle: built.view.ownerHandle,
          ownerPtyId: built.ownerPtyId,
          sessionKind: built.view.sessionKind,
          workspaceRoot: built.view.workspaceRoot,
          archived: groupArchived,
          isSelf: built.view.isSelf,
        })
      ) {
        sessions.push(built.view);
      }
      continue;
    }

    if (liveOnlyNodes.length > 0) {
      const lNode = liveOnlyNodes[0]!;
      const pty = lNode.livePty;
      const ownerPtyId = pty.metadata.ownership?.ownerPtyId ?? lNode.ownership?.ownerPtyId;
      const ownerHandle = pty.metadata.ownership?.ownerHandle ?? lNode.ownership?.ownerHandle;
      const sessionKind: BoardSessionKind =
        ownerPtyId || ownerHandle
          ? "subagent"
          : primaryDir?.entry.sessionKind ?? "top_level_user";
      const handle = pty.metadata.ownership?.handle ?? null;
      const engine = normalizeEngine(pty.metadata.engine) ?? groupEngine;
      const nativeSessionId =
        pty.metadata.nativeSessionId ??
        pty.metadata.observedAgent?.nativeSessionId ??
        groupNativeSessionId;
      const isSelf =
        input.actor.role === "member"
          ? Boolean(
              (input.actor.actorPtyId && pty.ptyId === input.actor.actorPtyId) ||
                (handle && input.actor.actorHandle && handle === input.actor.actorHandle),
            )
          : false;
      const oscState = pty.metadata.oscStatus?.state;
      const state: BoardSessionDiscoveryState =
        oscState === "working" ? "working" : oscState === "blocked" ? "blocked" : "idle_alive";
      const lastActivityAt = Math.max(
        pty.metadata.oscStatus?.updatedAt ?? 0,
        pty.createdAt,
        primaryDir?.entry.lastActivityAt ?? 0,
      );
      const view: BoardSessionView = {
        handle,
        ...(engine ? { engine } : {}),
        ...(groupDisplayTitle ? { displayTitle: groupDisplayTitle } : {}),
        ...(groupSidebarOrder !== undefined ? { sidebarOrder: groupSidebarOrder } : {}),
        ...(groupConversationId ? { conversationId: groupConversationId } : {}),
        ...(groupWorkspaceName ? { workspaceName: groupWorkspaceName } : {}),
        ...(groupWorkspaceRoot ? { workspaceRoot: groupWorkspaceRoot } : {}),
        sessionKind,
        isSelf,
        state,
        resumable: computeResumable(engine, nativeSessionId, primaryDir?.entry.resumable),
        ptyId: pty.ptyId,
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...(ownerHandle ? { ownerHandle } : {}),
        ...(pty.metadata.ownership?.accessProfile
          ? { accessProfile: pty.metadata.ownership.accessProfile }
          : {}),
        ...(lastActivityAt > 0 ? { lastActivityAt } : {}),
      };
      if (
        canActorSeeCandidate(input.actor, {
          handle: view.handle,
          ptyId: view.ptyId,
          ownerHandle: view.ownerHandle,
          ownerPtyId,
          sessionKind: view.sessionKind,
          workspaceRoot: view.workspaceRoot,
          archived: groupArchived,
          isSelf: view.isSelf,
        })
      ) {
        sessions.push(view);
      }
      continue;
    }

    if (parkedRetiredMembers.length > 0) {
      const built = buildViewForMember(parkedRetiredMembers[0]!);
      if (
        canActorSeeCandidate(input.actor, {
          handle: built.view.handle,
          ptyId: built.view.ptyId,
          ownerHandle: built.view.ownerHandle,
          ownerPtyId: built.ownerPtyId,
          sessionKind: built.view.sessionKind,
          workspaceRoot: built.view.workspaceRoot,
          archived: groupArchived,
          isSelf: built.view.isSelf,
        })
      ) {
        sessions.push(built.view);
      }
      continue;
    }

    // Directory-only (or directory-backed after an older PTY was killed): `parked_historical`
    if (primaryDir && !groupArchived) {
      const entry = primaryDir.entry;
      const latestMember = memberNodesByRecency[0];
      const ownerPtyId = latestMember?.ownership?.ownerPtyId;
      const ownerHandle = latestMember?.member.ownerHandle;
      const sessionKind: BoardSessionKind =
        ownerPtyId || ownerHandle
          ? "subagent"
          : entry.sessionKind ?? latestMember?.member.sessionKind ?? "top_level_user";
      const engine = normalizeEngine(entry.engine) ?? groupEngine;
      const nativeSessionId = entry.nativeSessionId ?? groupNativeSessionId;
      // A live terminal outside this group shows another conversation now.
      const lastPtyId = entry.ptyId ?? latestMember?.member.binding.ptyId;
      const ptyId = lastPtyId && liveByPtyId.has(lastPtyId) ? undefined : lastPtyId;
      const accessProfile =
        latestMember?.ownership?.accessProfile ?? latestMember?.member.accessProfile;
      const lastActivityAt = Math.max(
        entry.lastActivityAt ?? 0,
        latestMember ? memberActivityTs(latestMember.member) : 0,
      );
      const view: BoardSessionView = {
        handle: null,
        ...(engine ? { engine } : {}),
        ...(groupDisplayTitle ? { displayTitle: groupDisplayTitle } : {}),
        ...(groupSidebarOrder !== undefined ? { sidebarOrder: groupSidebarOrder } : {}),
        ...(groupConversationId ? { conversationId: groupConversationId } : {}),
        ...(groupWorkspaceName ? { workspaceName: groupWorkspaceName } : {}),
        ...(groupWorkspaceRoot ? { workspaceRoot: groupWorkspaceRoot } : {}),
        sessionKind,
        isSelf: false,
        state: "parked_historical",
        resumable: computeResumable(engine, nativeSessionId, entry.resumable ?? true),
        ...(ptyId ? { ptyId } : {}),
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...(ownerHandle ? { ownerHandle } : {}),
        ...(accessProfile ? { accessProfile } : {}),
        ...(lastActivityAt > 0 ? { lastActivityAt } : {}),
      };
      if (
        canActorSeeCandidate(input.actor, {
          handle: view.handle,
          ptyId: view.ptyId,
          ownerHandle: view.ownerHandle,
          ownerPtyId,
          sessionKind: view.sessionKind,
          workspaceRoot: view.workspaceRoot,
          archived: false,
          isSelf: false,
        })
      ) {
        sessions.push(view);
      }
      continue;
    }

    // Only `killed` member(s) without a non-archived directory entry:
    // excluded from default `sessions` view (already handled above when includeHistory=true).
    void hasLiveRunning;
  }

  sessions.sort(compareBoardSessionViews);
  visibleMembers.sort((a, b) => a.handle.localeCompare(b.handle));

  return { sessions, visibleMembers, visibleHandles };
}

/**
 * Fail-closed title resolver operating strictly over the caller's visible sessions:
 * - 1 exact case-insensitive match -> `resolved`
 * - >1 exact matches -> `ambiguous` (`multiple_matches`)
 * - 0 exact matches, >=1 prefix/substring matches -> `ambiguous` (`fuzzy_only`), NEVER auto-selected
 * - 0 matches -> `not_found`
 */
export function resolveSessionByTitle(
  visibleSessions: readonly BoardSessionView[],
  query: Pick<BoardResolveInput, "title" | "engine" | "state">,
): BoardResolveResult {
  const needle = query.title.trim().toLowerCase();
  if (!needle) return { status: "not_found" };

  const filterEngine = normalizeEngine(query.engine);
  const filterState: BoardResolveStateFilter = query.state ?? "all";

  const pool = visibleSessions.filter((s) => {
    if (filterEngine && normalizeEngine(s.engine) !== filterEngine) return false;
    if (!matchesStateFilter(s.state, filterState)) return false;
    return true;
  });

  const exactMatches: BoardSessionView[] = [];
  for (const s of pool) {
    const title = s.displayTitle?.trim().toLowerCase();
    if (title !== undefined && title === needle) {
      exactMatches.push(s);
    }
  }

  if (exactMatches.length === 1) {
    return { status: "resolved", target: exactMatches[0]! };
  }
  if (exactMatches.length > 1) {
    return {
      status: "ambiguous",
      reason: "multiple_matches",
      candidates: exactMatches,
    };
  }

  const prefixMatches: BoardSessionView[] = [];
  const substringMatches: BoardSessionView[] = [];
  for (const s of pool) {
    const title = s.displayTitle?.trim().toLowerCase();
    if (!title) continue;
    if (title.startsWith(needle)) {
      prefixMatches.push(s);
    } else if (title.includes(needle)) {
      substringMatches.push(s);
    }
  }

  const fuzzyMatches = [...prefixMatches, ...substringMatches];
  if (fuzzyMatches.length > 0) {
    return {
      status: "ambiguous",
      reason: "fuzzy_only",
      candidates: fuzzyMatches,
    };
  }

  return { status: "not_found" };
}

/**
 * Resolves a session by exact handle or ptyId strictly within the caller's visible sessions.
 */
export function findSessionByTarget(
  visibleSessions: readonly BoardSessionView[],
  target: string,
  filter?: { engine?: string; state?: BoardResolveStateFilter },
): BoardSessionView | null {
  const trimmed = target.trim();
  if (!trimmed) return null;
  const filterEngine = normalizeEngine(filter?.engine);
  const filterState: BoardResolveStateFilter = filter?.state ?? "all";

  for (const s of visibleSessions) {
    if (filterEngine && normalizeEngine(s.engine) !== filterEngine) continue;
    if (!matchesStateFilter(s.state, filterState)) continue;
    if (s.handle === trimmed || s.ptyId === trimmed) {
      return s;
    }
  }
  return null;
}

/**
 * Checks whether a non-subagent target session is archived in `sessionDirectory`
 * using the same trust-domain and join keys as `buildSessionDiscoveryView`.
 * Returns `true` iff >= 1 compatible directory entries match and ALL matching entries
 * have `archived === true`.
 */
export function isSessionArchivedInDirectory(
  sessionDirectory: readonly SessionDirectoryEntry[],
  target: {
    readonly handle?: string | null;
    readonly ptyId?: string;
    readonly conversationId?: string;
    readonly engine?: string;
    readonly nativeSessionId?: string;
    readonly workspaceRoot?: string;
    readonly isSubagent?: boolean;
  },
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (sessionDirectory.length === 0 || target.isSubagent) return false;
  const targetWs = normalizeCanonicalWorkspaceRoot(target.workspaceRoot, platform);
  const handleKey = target.handle?.trim() || undefined;
  const ptyIdKey = target.ptyId?.trim() || undefined;
  const convKey = target.conversationId?.trim() || undefined;
  const engineKey = normalizeEngine(target.engine);
  const nativeKey = target.nativeSessionId?.trim().toLowerCase() || undefined;

  let matchedAny = false;
  for (const entry of sessionDirectory) {
    if (entry.sessionKind === "subagent") continue;
    const entryWs = normalizeCanonicalWorkspaceRoot(entry.workspaceRoot, platform);
    if (targetWs !== undefined && entryWs !== undefined && entryWs !== targetWs) continue;

    const entryHandle = entry.handle?.trim() || undefined;
    const entryPtyId = entry.ptyId?.trim() || undefined;
    const entryConv = entry.conversationId?.trim() || undefined;
    const entryEngine = normalizeEngine(entry.engine);
    const entryNative = entry.nativeSessionId?.trim().toLowerCase() || undefined;

    const matches =
      (handleKey !== undefined && entryHandle === handleKey) ||
      (ptyIdKey !== undefined && entryPtyId === ptyIdKey) ||
      (convKey !== undefined && entryConv === convKey) ||
      (engineKey !== undefined &&
        nativeKey !== undefined &&
        entryEngine === engineKey &&
        entryNative === nativeKey);

    if (!matches) continue;
    matchedAny = true;
    if (entry.archived !== true) {
      return false;
    }
  }
  return matchedAny;
}
