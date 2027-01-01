import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { LEAD_ENV_KEYS, requireEnforceableAccess } from "./local-lead.js";
import {
  canGrantAccessProfile,
  isManagedAccessProfile,
  ManagedPtyError,
  validateOwnershipHandle,
  type GetOwnershipTreeResult,
  type LaunchPermissionMode,
  type ManagedAccessProfile,
  type ManagedAgentEngine,
  type OwnershipTreeNode,
  type PtyLifecycleState,
  type PtyOwnershipInput,
  type PtyOwnershipState,
} from "@nexting/managed-pty";

export interface RootPrincipal {
  readonly role: "root";
}

export interface MemberPrincipal {
  readonly role: "member";
  readonly actorPtyId: string;
  readonly actorHandle?: string;
  readonly rootWorkspaceId?: string;
  readonly accessProfile: ManagedAccessProfile;
  readonly canSpawnHelpers: boolean;
  readonly tokenHash: string;
}

export type AuthPrincipal = RootPrincipal | MemberPrincipal;

export type ScopedTokenAuthResult =
  | { status: "ok"; principal: MemberPrincipal }
  | { status: "revoked" }
  | { status: "invalid" };

export interface OwnershipRecord {
  readonly ptyId: string;
  readonly localLead?: true;
  readonly handle?: string;
  readonly ownerPtyId?: string;
  readonly ownerHandle?: string;
  readonly rootWorkspaceId?: string;
  readonly accessProfile: ManagedAccessProfile;
  readonly canSpawnHelpers: boolean;
  readonly createdAt: number;
  readonly hasExplicitOwnership: boolean;
  state: PtyLifecycleState;
}

export interface ValidatedSpawnPlan {
  readonly hasExplicitOwnership: boolean;
  readonly localLead?: true;
  readonly handle?: string;
  readonly ownerPtyId?: string;
  readonly ownerHandle?: string;
  readonly rootWorkspaceId?: string;
  readonly accessProfile: ManagedAccessProfile;
  readonly canSpawnHelpers: boolean;
  readonly effectiveWorkspaceId?: string;
}

export interface PreparedSpawn {
  readonly ptyId: string;
  readonly ownershipState?: PtyOwnershipState;
  readonly envOverrides?: Record<string, string>;
}

/**
 * Daemon-internal resume-wake spawn parameters.
 * NEVER construct directly from untrusted client `ownership` RPC payloads.
 */
export interface ResumeWakeSpawnInput {
  readonly handle?: string;
  readonly rootWorkspaceId?: string;
  readonly ownerPtyId?: string;
  readonly ownerHandle?: string;
  readonly accessProfile: ManagedAccessProfile;
  readonly canSpawnHelpers: boolean;
  readonly ptyId?: string;
  readonly envOverrides?: Record<string, string>;
  readonly createdAt?: number;
}

export const PROTECTED_OWNERSHIP_ENV_KEYS = [
  "NEXTING_MANAGED_PTY_ID",
  "NEXTING_MEMBER_TOKEN",
  "NEXTING_ACCESS_PROFILE",
  "NEXTING_WORKSPACE_ID",
  "NEXTING_MEMBER_HANDLE",
  ...LEAD_ENV_KEYS,
] as const;

const PROTECTED_ENV_UPPER_SET = new Set<string>(PROTECTED_OWNERSHIP_ENV_KEYS);
const SCOPED_TOKEN_RE = /^[a-f0-9]{64}$/;
const WORKSPACE_ID_CONTROL_RE = /[\x00-\x1f\x7f]/;
const DEFAULT_WORKSPACE_BUCKET = "";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hashEqualsHex(expectedHex: string, candidateHex: string): boolean {
  if (expectedHex.length !== candidateHex.length) return false;
  try {
    return timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(candidateHex, "hex"));
  } catch {
    return false;
  }
}

function validateExplicitWorkspaceId(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ManagedPtyError("invalid_workspace_id", "rootWorkspaceId must be a string");
  }
  if (WORKSPACE_ID_CONTROL_RE.test(raw)) {
    throw new ManagedPtyError(
      "invalid_workspace_id",
      "rootWorkspaceId must not contain control characters",
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 256) {
    throw new ManagedPtyError(
      "invalid_workspace_id",
      "rootWorkspaceId must be a non-empty string of at most 256 characters",
    );
  }
  return trimmed;
}

function normalizeOptionalWorkspaceId(raw?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function workspaceBucket(rootWorkspaceId?: string): string {
  return rootWorkspaceId ?? DEFAULT_WORKSPACE_BUCKET;
}

function sanitizeEnvOverrides(
  envOverrides: Record<string, string> | undefined,
  injected: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (envOverrides) {
    for (const [key, value] of Object.entries(envOverrides)) {
      if (typeof value !== "string" || !key || /[=\0]/.test(key)) continue;
      if (PROTECTED_ENV_UPPER_SET.has(key.toUpperCase())) continue;
      out[key] = value;
    }
  }
  for (const [key, value] of Object.entries(injected)) {
    out[key] = value;
  }
  return out;
}

export class OwnershipAuthManager {
  private readonly recordsByPtyId = new Map<string, OwnershipRecord>();
  private readonly activeHandlesByWorkspace = new Map<string, Map<string, string>>();
  private readonly retiredHandlesByWorkspace = new Map<string, Set<string>>();
  private readonly activeTokensByHash = new Map<string, MemberPrincipal>();
  private readonly tokenHashByPtyId = new Map<string, string>();
  private readonly revokedTokenHashes = new Set<string>();
  private readonly reboundRetiredHandlesByPtyId = new Map<
    string,
    { bucket: string; handle: string }
  >();

  allocatePtyId(): string {
    return `pty_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  }

  hasRecord(ptyId: string): boolean {
    return this.recordsByPtyId.has(ptyId);
  }

  getRecord(ptyId: string): OwnershipRecord | undefined {
    const rec = this.recordsByPtyId.get(ptyId);
    return rec ? { ...rec } : undefined;
  }

  authenticateScopedToken(rawToken: unknown): ScopedTokenAuthResult {
    if (typeof rawToken !== "string" || !SCOPED_TOKEN_RE.test(rawToken)) {
      return { status: "invalid" };
    }
    const candidateHash = sha256Hex(rawToken);
    if (this.revokedTokenHashes.has(candidateHash)) {
      return { status: "revoked" };
    }
    const principal = this.activeTokensByHash.get(candidateHash);
    if (!principal || !hashEqualsHex(principal.tokenHash, candidateHash)) {
      return { status: "invalid" };
    }
    const record = this.recordsByPtyId.get(principal.actorPtyId);
    if (!record || record.state !== "running") {
      this.revokeTokenForPty(principal.actorPtyId);
      return { status: "revoked" };
    }
    return { status: "ok", principal };
  }

  assertPrincipalActive(principal: AuthPrincipal): void {
    if (principal.role === "root") return;
    const active = this.activeTokensByHash.get(principal.tokenHash);
    const record = this.recordsByPtyId.get(principal.actorPtyId);
    if (
      !active ||
      active.actorPtyId !== principal.actorPtyId ||
      !record ||
      record.state !== "running"
    ) {
      throw new ManagedPtyError(
        "auth_token_revoked",
        "Scoped member token has been revoked or actor PTY is no longer running",
      );
    }
  }

  isDescendant(targetPtyId: string, ancestorPtyId: string): boolean {
    if (!targetPtyId || !ancestorPtyId || targetPtyId === ancestorPtyId) {
      return false;
    }
    const visited = new Set<string>([targetPtyId]);
    let current = this.recordsByPtyId.get(targetPtyId)?.ownerPtyId;
    while (current) {
      if (current === ancestorPtyId) return true;
      if (visited.has(current)) return false;
      visited.add(current);
      current = this.recordsByPtyId.get(current)?.ownerPtyId;
    }
    return false;
  }

  canReadPty(principal: AuthPrincipal, targetPtyId: string): boolean {
    if (principal.role === "root") return true;
    const record = this.recordsByPtyId.get(targetPtyId);
    if (!record) return false;
    if (targetPtyId === principal.actorPtyId || this.isDescendant(targetPtyId, principal.actorPtyId)) {
      return true;
    }
    if (principal.rootWorkspaceId !== undefined) {
      return record.rootWorkspaceId === principal.rootWorkspaceId;
    }
    return false;
  }

  authorizeOperation(
    principal: AuthPrincipal,
    op: "read" | "mutate" | "admin",
    targetPtyId?: string,
  ): void {
    if (principal.role === "root") return;
    this.assertPrincipalActive(principal);

    if (op === "admin") {
      throw new ManagedPtyError(
        "ownership_permission_denied",
        "Member principal cannot perform daemon administration operations",
      );
    }

    if (!targetPtyId) {
      throw new ManagedPtyError("ownership_permission_denied", "Target PTY is required");
    }

    const target = this.recordsByPtyId.get(targetPtyId);
    if (!target) {
      throw new ManagedPtyError("pty_unknown", `Unknown PTY: ${targetPtyId}`);
    }

    if (op === "read") {
      if (!this.canReadPty(principal, targetPtyId)) {
        throw new ManagedPtyError(
          "ownership_cross_workspace_denied",
          "Member cannot inspect or observe a PTY outside its workspace scope",
        );
      }
      return;
    }

    // Mutating / control operations are strictly restricted to proper descendants of actorPtyId.
    if (!this.isDescendant(targetPtyId, principal.actorPtyId)) {
      throw new ManagedPtyError(
        "ownership_permission_denied",
        "Member can only mutate or stop its own descendant helpers",
      );
    }
  }

  /** The role comes exclusively from the daemon. A handle or a persisted board entry is insufficient. */
  leadFor(ptyId: string): string | undefined {
    let record = this.recordsByPtyId.get(ptyId);
    const seen = new Set<string>();
    while (record && !seen.has(record.ptyId)) {
      if (record.localLead) return record.ptyId;
      seen.add(record.ptyId);
      record = record.ownerPtyId ? this.recordsByPtyId.get(record.ownerPtyId) : undefined;
    }
    return undefined;
  }

  liveDirectLead(ptyId: string): string | undefined {
    const id = this.recordsByPtyId.get(ptyId)?.ownerPtyId;
    const owner = id && this.recordsByPtyId.get(id);
    return owner && owner.localLead && owner.state === "running" ? owner.ptyId : undefined;
  }

  validateSpawn(
    principal: AuthPrincipal,
    opts: {
      ownership?: PtyOwnershipInput;
      metadataWorkspaceId?: string;
      permissionMode?: LaunchPermissionMode;
      engine?: ManagedAgentEngine;
      isLaunchSession?: boolean;
      deferActiveHandleCheck?: boolean;
      /** Set only after host-side provider validation. Never forward an RPC option bag here. */
      localLead?: boolean;
    },
  ): ValidatedSpawnPlan {
    if (opts.ownership !== undefined) {
      if (
        !opts.ownership ||
        typeof opts.ownership !== "object" ||
        Array.isArray(opts.ownership)
      ) {
        throw new ManagedPtyError("invalid_ownership", "ownership must be an object");
      }
    }

    if (principal.role === "member") {
      this.assertPrincipalActive(principal);
      if (!principal.canSpawnHelpers) {
        throw new ManagedPtyError(
          "ownership_spawn_denied",
          "Member is not authorized to spawn helper PTYs",
        );
      }

      const handle =
        opts.ownership?.handle !== undefined
          ? validateOwnershipHandle(opts.ownership.handle)
          : undefined;

      if (opts.ownership?.accessProfile !== undefined) {
        if (!isManagedAccessProfile(opts.ownership.accessProfile)) {
          throw new ManagedPtyError(
            "invalid_access_profile",
            `Unsupported access profile: ${String(opts.ownership.accessProfile)}`,
          );
        }
        if (!canGrantAccessProfile(principal.accessProfile, opts.ownership.accessProfile)) {
          throw new ManagedPtyError(
            "access_profile_escalation_denied",
            `Member with '${principal.accessProfile}' cannot spawn child with '${opts.ownership.accessProfile}'`,
          );
        }
      }

      let accessProfile: ManagedAccessProfile;
      if (opts.ownership?.accessProfile !== undefined) {
        accessProfile = opts.ownership.accessProfile;
      } else if (opts.isLaunchSession && opts.permissionMode === "read-only") {
        accessProfile = "read_only";
      } else if (
        opts.isLaunchSession &&
        opts.permissionMode === "bypass" &&
        principal.accessProfile === "full"
      ) {
        accessProfile = "full";
      } else if (principal.accessProfile === "read_only") {
        accessProfile = "read_only";
      } else {
        accessProfile = "workspace_write";
      }

      if (!opts.isLaunchSession) {
        if (accessProfile === "read_only" || principal.accessProfile === "read_only") {
          throw new ManagedPtyError(
            "unsupported_permission",
            "Raw pty.spawn cannot enforce read_only access profile; use pty.launch_session instead",
          );
        }
      }

      if (
        (!opts.isLaunchSession || opts.engine === "shell") &&
        (principal.accessProfile !== "full" || accessProfile !== "full")
      ) {
        throw new ManagedPtyError(
          "access_profile_escalation_denied",
          "Unsandboxed PTYs require full access for both parent and child",
        );
      }

      if (opts.isLaunchSession && opts.permissionMode === "bypass") {
        if (principal.accessProfile !== "full" || accessProfile !== "full") {
          throw new ManagedPtyError(
            "access_profile_escalation_denied",
            "Child permissionMode 'bypass' requires 'full' access profile",
          );
        }
      }

      if (this.leadFor(principal.actorPtyId)) {
        if ((opts.permissionMode === "read-only" && accessProfile !== "read_only") ||
            (opts.permissionMode === "default" && accessProfile === "full")) {
          throw new ManagedPtyError("access_profile_escalation_denied", "Child token exceeds the chosen permission");
        }
        // A full-access lead may start a provider with no restricted mode.
        // Never reinterpret an explicit restriction or downgrade as full.
        if (principal.accessProfile === "full" && opts.isLaunchSession &&
            opts.engine && !["codex", "claude", "shell"].includes(opts.engine) &&
            opts.permissionMode === undefined && opts.ownership?.accessProfile === undefined) {
          accessProfile = "full";
        }
        requireEnforceableAccess(opts.engine ?? "shell", accessProfile);
      }
      const rootWorkspaceId = principal.rootWorkspaceId;
      if (handle) {
        this.assertHandleAvailable(rootWorkspaceId, handle, Boolean(opts.deferActiveHandleCheck));
      }

      return {
        hasExplicitOwnership: true,
        ...(handle ? { handle } : {}),
        ownerPtyId: principal.actorPtyId,
        ...(principal.actorHandle ? { ownerHandle: principal.actorHandle } : {}),
        ...(rootWorkspaceId !== undefined ? { rootWorkspaceId } : {}),
        accessProfile,
        canSpawnHelpers: opts.ownership?.canSpawnHelpers === true,
        ...(rootWorkspaceId !== undefined ? { effectiveWorkspaceId: rootWorkspaceId } : {}),
      };
    }

    // Root principal
    if (opts.ownership === undefined) {
      const rootWorkspaceId = normalizeOptionalWorkspaceId(opts.metadataWorkspaceId);
      const accessProfile: ManagedAccessProfile =
        opts.isLaunchSession && opts.permissionMode === "read-only"
          ? "read_only"
          : "workspace_write";
      return {
        hasExplicitOwnership: false,
        ...(rootWorkspaceId !== undefined ? { rootWorkspaceId } : {}),
        accessProfile,
        canSpawnHelpers: false,
        ...(opts.metadataWorkspaceId !== undefined
          ? { effectiveWorkspaceId: opts.metadataWorkspaceId }
          : {}),
      };
    }

    const localLead = opts.localLead === true && opts.isLaunchSession === true &&
      opts.ownership.handle === "next" && opts.ownership.ownerPtyId === undefined;
    const handle = localLead ? "next" : opts.ownership.handle === undefined
      ? undefined : validateOwnershipHandle(opts.ownership.handle);

    if (
      opts.ownership.accessProfile !== undefined &&
      !isManagedAccessProfile(opts.ownership.accessProfile)
    ) {
      throw new ManagedPtyError(
        "invalid_access_profile",
        `Unsupported access profile: ${String(opts.ownership.accessProfile)}`,
      );
    }

    const explicitRootWs =
      opts.ownership.rootWorkspaceId !== undefined
        ? validateExplicitWorkspaceId(opts.ownership.rootWorkspaceId)
        : undefined;

    let ownerPtyId: string | undefined;
    let ownerHandle: string | undefined;
    let ownerWorkspaceId: string | undefined;
    if (opts.ownership.ownerPtyId !== undefined) {
      if (typeof opts.ownership.ownerPtyId !== "string" || !opts.ownership.ownerPtyId.trim()) {
        throw new ManagedPtyError("invalid_ownership_owner", "ownerPtyId must be a non-empty string");
      }
      const ownerRecord = this.recordsByPtyId.get(opts.ownership.ownerPtyId.trim());
      if (!ownerRecord || ownerRecord.state !== "running") {
        throw new ManagedPtyError(
          "invalid_ownership_owner",
          `Owner PTY '${opts.ownership.ownerPtyId}' does not exist or is not running`,
        );
      }
      ownerPtyId = ownerRecord.ptyId;
      ownerHandle = ownerRecord.handle;
      ownerWorkspaceId = ownerRecord.rootWorkspaceId;
      if (
        ownerWorkspaceId !== undefined &&
        explicitRootWs !== undefined &&
        ownerWorkspaceId !== explicitRootWs
      ) {
        throw new ManagedPtyError(
          "ownership_cross_workspace_denied",
          "Child rootWorkspaceId must match ownerPtyId workspace",
        );
      }
    }

    const metaWs = normalizeOptionalWorkspaceId(opts.metadataWorkspaceId);
    if (explicitRootWs !== undefined && metaWs !== undefined && metaWs !== explicitRootWs) {
      throw new ManagedPtyError(
        "ownership_cross_workspace_denied",
        "metadata.workspaceId does not match ownership.rootWorkspaceId",
      );
    }

    const rootWorkspaceId = explicitRootWs ?? ownerWorkspaceId ?? metaWs;
    const accessProfile: ManagedAccessProfile =
      opts.ownership.accessProfile ??
      (opts.isLaunchSession && opts.permissionMode === "read-only"
        ? "read_only"
        : "workspace_write");

    if (!opts.isLaunchSession && accessProfile === "read_only") {
      throw new ManagedPtyError(
        "unsupported_permission",
        "Raw pty.spawn cannot enforce read_only access profile; use pty.launch_session instead",
      );
    }

    if (opts.isLaunchSession && accessProfile === "read_only" && opts.permissionMode === "bypass") {
      throw new ManagedPtyError(
        "access_profile_escalation_denied",
        "Cannot launch with permissionMode 'bypass' under read_only access profile",
      );
    }

    if (handle) {
      this.assertHandleAvailable(rootWorkspaceId, handle, Boolean(opts.deferActiveHandleCheck));
    }

    return {
      hasExplicitOwnership: true,
      ...(localLead ? { localLead: true as const } : {}),
      ...(handle ? { handle } : {}),
      ...(ownerPtyId ? { ownerPtyId } : {}),
      ...(ownerHandle ? { ownerHandle } : {}),
      ...(rootWorkspaceId !== undefined ? { rootWorkspaceId } : {}),
      accessProfile,
      canSpawnHelpers: opts.ownership.canSpawnHelpers === true,
      ...(opts.metadataWorkspaceId !== undefined
        ? { effectiveWorkspaceId: opts.metadataWorkspaceId }
        : {}),
    };
  }

  commitSpawn(
    plan: ValidatedSpawnPlan,
    opts: {
      ptyId?: string;
      envOverrides?: Record<string, string>;
      createdAt?: number;
    } = {},
  ): PreparedSpawn {
    if (plan.ownerPtyId) {
      const ownerRecord = this.recordsByPtyId.get(plan.ownerPtyId);
      if (!ownerRecord || ownerRecord.state !== "running") {
        throw new ManagedPtyError(
          "auth_token_revoked",
          `Owner PTY '${plan.ownerPtyId}' is no longer running`,
        );
      }
    }

    if (plan.handle) {
      this.assertHandleAvailable(plan.rootWorkspaceId, plan.handle, false);
    }

    const ptyId = opts.ptyId ?? this.allocatePtyId();
    if (this.recordsByPtyId.has(ptyId)) {
      throw new ManagedPtyError("pty_id_conflict", `PTY ID already registered: ${ptyId}`);
    }

    const createdAt = opts.createdAt ?? Date.now();
    const record: OwnershipRecord = {
      ptyId,
      ...(plan.localLead ? { localLead: true as const } : {}),
      ...(plan.handle ? { handle: plan.handle } : {}),
      ...(plan.ownerPtyId ? { ownerPtyId: plan.ownerPtyId } : {}),
      ...(plan.ownerHandle ? { ownerHandle: plan.ownerHandle } : {}),
      ...(plan.rootWorkspaceId !== undefined ? { rootWorkspaceId: plan.rootWorkspaceId } : {}),
      accessProfile: plan.accessProfile,
      canSpawnHelpers: plan.canSpawnHelpers,
      createdAt,
      hasExplicitOwnership: plan.hasExplicitOwnership,
      state: "running",
    };

    this.recordsByPtyId.set(ptyId, record);

    if (plan.handle) {
      const bucket = workspaceBucket(plan.rootWorkspaceId);
      let active = this.activeHandlesByWorkspace.get(bucket);
      if (!active) {
        active = new Map<string, string>();
        this.activeHandlesByWorkspace.set(bucket, active);
      }
      active.set(plan.handle, ptyId);
    }

    if (!plan.hasExplicitOwnership) {
      return {
        ptyId,
        ...(opts.envOverrides ? { envOverrides: sanitizeEnvOverrides(opts.envOverrides, {}) } : {}),
      };
    }

    const scopedToken = randomBytes(32).toString("hex");
    const tokenHash = sha256Hex(scopedToken);
    const principal: MemberPrincipal = {
      role: "member",
      actorPtyId: ptyId,
      ...(plan.handle ? { actorHandle: plan.handle } : {}),
      ...(plan.rootWorkspaceId !== undefined ? { rootWorkspaceId: plan.rootWorkspaceId } : {}),
      accessProfile: plan.accessProfile,
      canSpawnHelpers: plan.canSpawnHelpers,
      tokenHash,
    };
    this.activeTokensByHash.set(tokenHash, principal);
    this.tokenHashByPtyId.set(ptyId, tokenHash);

    const injectedEnv: Record<string, string> = {
      NEXTING_MANAGED_PTY_ID: ptyId,
      NEXTING_MEMBER_TOKEN: scopedToken,
      NEXTING_ACCESS_PROFILE: plan.accessProfile,
      ...(plan.rootWorkspaceId !== undefined
        ? { NEXTING_WORKSPACE_ID: plan.rootWorkspaceId }
        : {}),
      ...(plan.handle ? { NEXTING_MEMBER_HANDLE: plan.handle } : {}),
    };

    const ownershipState: PtyOwnershipState = {
      ...(plan.handle ? { handle: plan.handle } : {}),
      ...(plan.ownerPtyId ? { ownerPtyId: plan.ownerPtyId } : {}),
      ...(plan.ownerHandle ? { ownerHandle: plan.ownerHandle } : {}),
      ...(plan.rootWorkspaceId !== undefined ? { rootWorkspaceId: plan.rootWorkspaceId } : {}),
      accessProfile: plan.accessProfile,
      canSpawnHelpers: plan.canSpawnHelpers,
      createdAt,
    };

    return {
      ptyId,
      ownershipState,
      envOverrides: sanitizeEnvOverrides(opts.envOverrides, injectedEnv),
    };
  }

  /**
   * Daemon-internal narrow path for authorized `board.wake_session` resume:
   * - Refuses if the handle is currently active (`ownership_handle_in_use`).
   * - Lifts ONLY this exact canonical handle from `retiredHandlesByWorkspace`.
   * - NEVER touches `revokedTokenHashes`: previously exited PTY tokens remain
   *   permanently revoked and a brand-new 64-hex token is minted for the new PTY.
   * - Preserves `top_level_user` peer identity when `ownerPtyId`/`ownerHandle` are omitted.
   */
  prepareResumeWakeSpawn(input: ResumeWakeSpawnInput): PreparedSpawn {
    if (!isManagedAccessProfile(input.accessProfile)) {
      throw new ManagedPtyError(
        "invalid_access_profile",
        `Unsupported access profile: ${String(input.accessProfile)}`,
      );
    }

    const rootWorkspaceId =
      input.rootWorkspaceId !== undefined
        ? validateExplicitWorkspaceId(input.rootWorkspaceId)
        : undefined;

    let ownerPtyId: string | undefined;
    let ownerHandle: string | undefined;
    if (input.ownerPtyId !== undefined) {
      const ownerRecord = this.recordsByPtyId.get(input.ownerPtyId);
      if (!ownerRecord || ownerRecord.state !== "running") {
        throw new ManagedPtyError(
          "auth_token_revoked",
          `Owner PTY '${input.ownerPtyId}' is no longer running`,
        );
      }
      if (
        ownerRecord.rootWorkspaceId !== undefined &&
        rootWorkspaceId !== undefined &&
        ownerRecord.rootWorkspaceId !== rootWorkspaceId
      ) {
        throw new ManagedPtyError(
          "ownership_cross_workspace_denied",
          "Child rootWorkspaceId must match ownerPtyId workspace",
        );
      }
      ownerPtyId = ownerRecord.ptyId;
      ownerHandle = input.ownerHandle ?? ownerRecord.handle;
    } else if (input.ownerHandle !== undefined) {
      ownerHandle = input.ownerHandle;
    }

    const handle =
      input.handle !== undefined ? validateOwnershipHandle(input.handle) : undefined;
    const bucket = workspaceBucket(rootWorkspaceId);

    if (handle !== undefined && this.activeHandlesByWorkspace.get(bucket)?.has(handle)) {
      throw new ManagedPtyError(
        "ownership_handle_in_use",
        `Ownership handle '${handle}' is already active in this workspace`,
      );
    }

    const ptyId = input.ptyId ?? this.allocatePtyId();
    if (this.recordsByPtyId.has(ptyId)) {
      throw new ManagedPtyError("pty_id_conflict", `PTY ID already registered: ${ptyId}`);
    }

    let wasRetiredHandle = false;
    if (handle !== undefined) {
      const retired = this.retiredHandlesByWorkspace.get(bucket);
      if (retired?.has(handle)) {
        retired.delete(handle);
        if (retired.size === 0) {
          this.retiredHandlesByWorkspace.delete(bucket);
        }
        wasRetiredHandle = true;
      }
    }

    const createdAt = input.createdAt ?? Date.now();
    const canSpawnHelpers = input.canSpawnHelpers === true;
    const record: OwnershipRecord = {
      ptyId,
      ...(handle ? { handle } : {}),
      ...(ownerPtyId ? { ownerPtyId } : {}),
      ...(ownerHandle ? { ownerHandle } : {}),
      ...(rootWorkspaceId !== undefined ? { rootWorkspaceId } : {}),
      accessProfile: input.accessProfile,
      canSpawnHelpers,
      createdAt,
      hasExplicitOwnership: true,
      state: "running",
    };

    this.recordsByPtyId.set(ptyId, record);

    if (handle !== undefined) {
      let active = this.activeHandlesByWorkspace.get(bucket);
      if (!active) {
        active = new Map<string, string>();
        this.activeHandlesByWorkspace.set(bucket, active);
      }
      active.set(handle, ptyId);
      if (wasRetiredHandle) {
        this.reboundRetiredHandlesByPtyId.set(ptyId, { bucket, handle });
      }
    }

    // Mint a brand-new 64-hex scoped token; NEVER remove anything from revokedTokenHashes.
    const scopedToken = randomBytes(32).toString("hex");
    const tokenHash = sha256Hex(scopedToken);
    const principal: MemberPrincipal = {
      role: "member",
      actorPtyId: ptyId,
      ...(handle ? { actorHandle: handle } : {}),
      ...(rootWorkspaceId !== undefined ? { rootWorkspaceId } : {}),
      accessProfile: input.accessProfile,
      canSpawnHelpers,
      tokenHash,
    };
    this.activeTokensByHash.set(tokenHash, principal);
    this.tokenHashByPtyId.set(ptyId, tokenHash);

    const injectedEnv: Record<string, string> = {
      NEXTING_MANAGED_PTY_ID: ptyId,
      NEXTING_MEMBER_TOKEN: scopedToken,
      NEXTING_ACCESS_PROFILE: input.accessProfile,
      ...(rootWorkspaceId !== undefined ? { NEXTING_WORKSPACE_ID: rootWorkspaceId } : {}),
      ...(handle ? { NEXTING_MEMBER_HANDLE: handle } : {}),
    };

    const ownershipState: PtyOwnershipState = {
      ...(handle ? { handle } : {}),
      ...(ownerPtyId ? { ownerPtyId } : {}),
      ...(ownerHandle ? { ownerHandle } : {}),
      ...(rootWorkspaceId !== undefined ? { rootWorkspaceId } : {}),
      accessProfile: input.accessProfile,
      canSpawnHelpers,
      createdAt,
    };

    return {
      ptyId,
      ownershipState,
      envOverrides: sanitizeEnvOverrides(input.envOverrides, injectedEnv),
    };
  }

  rollbackSpawn(ptyId: string): void {
    const record = this.recordsByPtyId.get(ptyId);
    if (!record) return;
    this.recordsByPtyId.delete(ptyId);
    if (record.handle) {
      const bucket = workspaceBucket(record.rootWorkspaceId);
      const active = this.activeHandlesByWorkspace.get(bucket);
      if (active?.get(record.handle) === ptyId) {
        active.delete(record.handle);
        if (active.size === 0) {
          this.activeHandlesByWorkspace.delete(bucket);
        }
      }
    }
    const rebound = this.reboundRetiredHandlesByPtyId.get(ptyId);
    if (rebound) {
      this.reboundRetiredHandlesByPtyId.delete(ptyId);
      let retired = this.retiredHandlesByWorkspace.get(rebound.bucket);
      if (!retired) {
        retired = new Set<string>();
        this.retiredHandlesByWorkspace.set(rebound.bucket, retired);
      }
      retired.add(rebound.handle);
    }
    this.revokeTokenForPty(ptyId);
  }

  markPtyExited(ptyId: string): void {
    this.reboundRetiredHandlesByPtyId.delete(ptyId);
    const record = this.recordsByPtyId.get(ptyId);
    if (record) {
      record.state = "exited";
      if (record.handle) {
        const bucket = workspaceBucket(record.rootWorkspaceId);
        const active = this.activeHandlesByWorkspace.get(bucket);
        if (active?.get(record.handle) === ptyId) {
          active.delete(record.handle);
          if (active.size === 0) {
            this.activeHandlesByWorkspace.delete(bucket);
          }
        }
        // The reserved role can be relaunched after an engine change. Its
        // former token is still revoked, and ordinary handles stay retired.
        if (!record.localLead) {
          let retired = this.retiredHandlesByWorkspace.get(bucket);
          if (!retired) {
            retired = new Set<string>();
            this.retiredHandlesByWorkspace.set(bucket, retired);
          }
          retired.add(record.handle);
        }
      }
    }
    this.revokeTokenForPty(ptyId);
  }

  listRunningDirectChildren(ownerPtyId: string): string[] {
    const result: string[] = [];
    for (const record of this.recordsByPtyId.values()) {
      if (record.ownerPtyId === ownerPtyId && record.state === "running") {
        result.push(record.ptyId);
      }
    }
    return result;
  }

  getOwnershipTree(
    principal: AuthPrincipal,
    requestedWorkspaceId?: string,
  ): GetOwnershipTreeResult {
    const normalizedWs =
      requestedWorkspaceId !== undefined
        ? validateExplicitWorkspaceId(requestedWorkspaceId)
        : undefined;

    if (principal.role === "member") {
      this.assertPrincipalActive(principal);
      if (normalizedWs !== undefined && normalizedWs !== principal.rootWorkspaceId) {
        throw new ManagedPtyError(
          "ownership_cross_workspace_denied",
          "Member cannot inspect ownership tree for another workspace",
        );
      }
    }

    const visibleRecords: OwnershipRecord[] = [];
    for (const record of this.recordsByPtyId.values()) {
      if (principal.role === "root") {
        if (normalizedWs !== undefined && record.rootWorkspaceId !== normalizedWs) continue;
        visibleRecords.push(record);
      } else if (this.canReadPty(principal, record.ptyId)) {
        visibleRecords.push(record);
      }
    }

    const childrenByOwner = new Map<string, string[]>();
    for (const record of visibleRecords) {
      if (record.ownerPtyId) {
        let list = childrenByOwner.get(record.ownerPtyId);
        if (!list) {
          list = [];
          childrenByOwner.set(record.ownerPtyId, list);
        }
        list.push(record.ptyId);
      }
    }

    const nodes: OwnershipTreeNode[] = visibleRecords.map((record) => ({
      ptyId: record.ptyId,
      ...(record.handle ? { handle: record.handle } : {}),
      ...(record.ownerPtyId ? { ownerPtyId: record.ownerPtyId } : {}),
      ...(record.ownerHandle ? { ownerHandle: record.ownerHandle } : {}),
      ...(record.rootWorkspaceId !== undefined ? { rootWorkspaceId: record.rootWorkspaceId } : {}),
      accessProfile: record.accessProfile,
      canSpawnHelpers: record.canSpawnHelpers,
      state: record.state,
      helperPtyIds: childrenByOwner.get(record.ptyId) ?? [],
    }));

    const retiredHandles: Record<string, string[]> = {};
    if (principal.role === "root") {
      if (normalizedWs !== undefined) {
        const retired = this.retiredHandlesByWorkspace.get(workspaceBucket(normalizedWs));
        if (retired && retired.size > 0) {
          retiredHandles[normalizedWs] = [...retired].sort();
        }
      } else {
        for (const [bucket, retired] of this.retiredHandlesByWorkspace.entries()) {
          if (retired.size > 0) {
            retiredHandles[bucket] = [...retired].sort();
          }
        }
      }
    } else if (principal.rootWorkspaceId !== undefined) {
      const retired = this.retiredHandlesByWorkspace.get(
        workspaceBucket(principal.rootWorkspaceId),
      );
      if (retired && retired.size > 0) {
        retiredHandles[principal.rootWorkspaceId] = [...retired].sort();
      }
    }

    return { nodes, retiredHandles };
  }

  private assertHandleAvailable(
    rootWorkspaceId: string | undefined,
    handle: string,
    deferActiveCheck: boolean,
  ): void {
    const bucket = workspaceBucket(rootWorkspaceId);
    if (this.retiredHandlesByWorkspace.get(bucket)?.has(handle)) {
      throw new ManagedPtyError(
        "ownership_handle_retired",
        `Ownership handle '${handle}' has been retired and cannot be reused`,
      );
    }
    if (!deferActiveCheck && this.activeHandlesByWorkspace.get(bucket)?.has(handle)) {
      throw new ManagedPtyError(
        "ownership_handle_in_use",
        `Ownership handle '${handle}' is already active in this workspace`,
      );
    }
  }

  private revokeTokenForPty(ptyId: string): void {
    const tokenHash = this.tokenHashByPtyId.get(ptyId);
    if (!tokenHash) return;
    this.tokenHashByPtyId.delete(ptyId);
    this.activeTokensByHash.delete(tokenHash);
    this.revokedTokenHashes.add(tokenHash);
  }
}
