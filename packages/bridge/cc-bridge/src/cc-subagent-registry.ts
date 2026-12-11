import { bridgeStateDir } from "./bridge-profile.js";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fsyncDescriptor } from "./durable-fs.js";

export type ParentBinding = {
  parentHandle: string;
  parentSessionId: string;
  canonicalParentPath: string;
  pathFingerprint: string;
  projectBucket: string;
  observedCwd?: string;
};

export type ChildWorkspaceAuthorityState =
  | "declared_available"
  | "declared_unavailable";

export type ChildWorkspaceRootIdentity = {
  dev: string;
  ino: string;
  mode: string;
  mtimeNs: string;
  ctimeNs: string;
};

export type ChildBinding = {
  parentHandle: string;
  childHandle: string;
  parentToolUseId: string;
  agentId: string;
  canonicalChildPath: string;
  childPathFingerprint: string;
  workspaceAuthority?: string;
  workspaceRootIdentity?: ChildWorkspaceRootIdentity;
  workspaceAuthorityState?: ChildWorkspaceAuthorityState;
};

export type ParentWireView = {
  parentHandle: string;
  parentSessionId: string;
};

export type ChildWireView = {
  parentHandle: string;
  childHandle: string;
  parentToolUseId: string;
  agentId: string;
};

export type LocalFileIdentity = {
  dev: number | bigint;
  ino: number | bigint;
};

type RegistryManifest = {
  version: 1;
  fingerprintKey: string;
  parents: ParentBinding[];
  children: ChildBinding[];
};

type RegisterParentInput = {
  parentSessionId: string;
  parentPath: string;
  allowedProjectRoot: string;
  projectBucket: string;
  observedCwd?: string;
  fileIdentity?: LocalFileIdentity;
};

type RegisterChildInput = {
  parentHandle: string;
  parentToolUseId: string;
  agentId: string;
  childPath: string;
  allowedProjectRoot: string;
  workspaceAuthority?: string;
  workspaceRootIdentity?: ChildWorkspaceRootIdentity;
  workspaceAuthorityState?: ChildWorkspaceAuthorityState;
  fileIdentity?: LocalFileIdentity;
};

export type CCSubagentRegistryFs = {
  realpathSync(file: string): string;
  lstatSync(file: string): fs.Stats;
  lstatBigIntSync(file: string): fs.BigIntStats;
  statSync(file: string): fs.Stats;
  fstatSync(descriptor: number): fs.Stats;
  fstatBigIntSync(descriptor: number): fs.BigIntStats;
  readSync(
    descriptor: number,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): number;
  mkdirSync(file: string, options: { recursive: boolean; mode: number }): void;
  openSync(file: string, flags: string | number, mode?: number): number;
  fchmodSync(descriptor: number, mode: number): void;
  writeFileSync(descriptor: number, data: string): void;
  /** Recovery-only (sync lookups after uncertain durability). */
  fsyncSync(descriptor: number): void;
  /** Normal persistence path: must not block the event loop. */
  fsync(descriptor: number): Promise<void>;
  closeSync(descriptor: number): void;
  renameSync(from: string, to: string): void;
  unlinkSync(file: string): void;
};

export type CCSubagentRegistryOptions = {
  manifestPath?: string;
  random?: (size: number) => Buffer;
  fs?: Partial<CCSubagentRegistryFs>;
};

const defaultRegistryFs: CCSubagentRegistryFs = {
  realpathSync: (file) => fs.realpathSync(file),
  lstatSync: (file) => fs.lstatSync(file),
  lstatBigIntSync: (file) => fs.lstatSync(file, { bigint: true }),
  statSync: (file) => fs.statSync(file),
  fstatSync: (descriptor) => fs.fstatSync(descriptor),
  fstatBigIntSync: (descriptor) => fs.fstatSync(descriptor, { bigint: true }),
  readSync: (descriptor, buffer, offset, length, position) =>
    fs.readSync(descriptor, buffer, offset, length, position),
  mkdirSync: (file, options) => {
    fs.mkdirSync(file, options);
  },
  openSync: (file, flags, mode) => fs.openSync(file, flags, mode),
  fchmodSync: (descriptor, mode) => fs.fchmodSync(descriptor, mode),
  writeFileSync: (descriptor, data) => fs.writeFileSync(descriptor, data, "utf8"),
  fsyncSync: (descriptor) => fs.fsyncSync(descriptor),
  fsync: (descriptor) => fsyncDescriptor(descriptor),
  closeSync: (descriptor) => fs.closeSync(descriptor),
  renameSync: (from, to) => fs.renameSync(from, to),
  unlinkSync: (file) => fs.unlinkSync(file),
};

export type ParentLookupResult =
  | { ok: true; binding: ParentBinding }
  | { ok: false; error: "unknown_parent_handle" };

export type ChildLookupResult =
  | { ok: true; binding: ChildBinding }
  | { ok: false; error: "unknown_child_handle" };

export type LegacyParentLookupResult =
  | { ok: true; binding: ParentBinding }
  | { ok: false; error: "ambiguous_session" | "session_not_found" };

const HANDLE_BYTES = 24;
const FINGERPRINT_KEY_BYTES = 32;
const REGISTRY_MANIFEST_MAX_BYTES = 16 * 1024 * 1024;
const PARENT_TRANSCRIPT_MAX_BYTES = 64 * 1024 * 1024;
const LOCAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROJECT_BUCKET_RE = /^[A-Za-z0-9._-]{1,255}$/;
const HANDLE_RE = /^[A-Za-z0-9_-]{22,128}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isChildWorkspaceAuthorityState(
  value: unknown,
): value is ChildWorkspaceAuthorityState | undefined {
  return value === undefined ||
    value === "declared_available" ||
    value === "declared_unavailable";
}

const UNSIGNED_METADATA_RE = /^\d{1,64}$/;
const SIGNED_METADATA_RE = /^-?\d{1,64}$/;
const MODE_TYPE_MASK = 0o170000n;
const DIRECTORY_MODE_TYPE = 0o040000n;

function isDirectoryMode(value: string): boolean {
  try {
    return (BigInt(value) & MODE_TYPE_MASK) === DIRECTORY_MODE_TYPE;
  } catch {
    return false;
  }
}

function isChildWorkspaceRootIdentity(
  value: unknown,
): value is ChildWorkspaceRootIdentity | undefined {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return typeof value.dev === "string" &&
    UNSIGNED_METADATA_RE.test(value.dev) &&
    typeof value.ino === "string" &&
    UNSIGNED_METADATA_RE.test(value.ino) &&
    typeof value.mode === "string" &&
    UNSIGNED_METADATA_RE.test(value.mode) &&
    isDirectoryMode(value.mode) &&
    typeof value.mtimeNs === "string" &&
    SIGNED_METADATA_RE.test(value.mtimeNs) &&
    typeof value.ctimeNs === "string" &&
    SIGNED_METADATA_RE.test(value.ctimeNs);
}

function isParentBinding(value: unknown): value is ParentBinding {
  if (!isRecord(value)) return false;
  return (
    typeof value.parentHandle === "string" &&
    HANDLE_RE.test(value.parentHandle) &&
    typeof value.parentSessionId === "string" &&
    typeof value.canonicalParentPath === "string" &&
    path.isAbsolute(value.canonicalParentPath) &&
    typeof value.pathFingerprint === "string" &&
    typeof value.projectBucket === "string" &&
    isOptionalString(value.observedCwd)
  );
}

function isChildBinding(value: unknown): value is ChildBinding {
  if (!isRecord(value)) return false;
  return (
    typeof value.parentHandle === "string" &&
    HANDLE_RE.test(value.parentHandle) &&
    typeof value.childHandle === "string" &&
    HANDLE_RE.test(value.childHandle) &&
    typeof value.parentToolUseId === "string" &&
    typeof value.agentId === "string" &&
    typeof value.canonicalChildPath === "string" &&
    path.isAbsolute(value.canonicalChildPath) &&
    typeof value.childPathFingerprint === "string" &&
    isOptionalString(value.workspaceAuthority) &&
    (value.workspaceAuthority === undefined ||
      (path.isAbsolute(value.workspaceAuthority) &&
        path.resolve(value.workspaceAuthority) === value.workspaceAuthority)) &&
    isChildWorkspaceRootIdentity(value.workspaceRootIdentity) &&
    isChildWorkspaceAuthorityState(value.workspaceAuthorityState) &&
    !(value.workspaceAuthorityState === "declared_unavailable" &&
      (value.workspaceAuthority !== undefined ||
        value.workspaceRootIdentity !== undefined)) &&
    !(value.workspaceAuthorityState === "declared_available" &&
      (value.workspaceAuthority === undefined ||
        value.workspaceRootIdentity === undefined)) &&
    ((value.workspaceAuthority === undefined) ===
      (value.workspaceRootIdentity === undefined))
  );
}

function childStrongTuple(binding: Pick<
  ChildBinding,
  "parentHandle" | "parentToolUseId" | "agentId"
>): string {
  return JSON.stringify([
    binding.parentHandle,
    binding.parentToolUseId,
    binding.agentId,
  ]);
}

function parentDiskIdentity(binding: Pick<
  ParentBinding,
  "projectBucket" | "parentSessionId"
>): string {
  return JSON.stringify([binding.projectBucket, binding.parentSessionId]);
}

function parseManifest(text: string): RegistryManifest | null {
  try {
    const parsed: unknown = JSON.parse(text.replace(/^﻿/, ""));
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      typeof parsed.fingerprintKey !== "string" ||
      Buffer.from(parsed.fingerprintKey, "base64url").byteLength <
        FINGERPRINT_KEY_BYTES ||
      !Array.isArray(parsed.parents) ||
      !parsed.parents.every(isParentBinding) ||
      !Array.isArray(parsed.children) ||
      !parsed.children.every(isChildBinding)
    ) {
      return null;
    }

    const parents = parsed.parents.map((item) => ({ ...item }));
    const children = parsed.children.map((item) => ({ ...item }));
    const parentHandles = new Set<string>();
    const parentPaths = new Set<string>();
    const parentIdentities = new Set<string>();
    for (const parent of parents) {
      if (
        !LOCAL_ID_RE.test(parent.parentSessionId) ||
        parent.projectBucket === "." ||
        parent.projectBucket === ".." ||
        !PROJECT_BUCKET_RE.test(parent.projectBucket) ||
        path.resolve(parent.canonicalParentPath) !== parent.canonicalParentPath ||
        parentHandles.has(parent.parentHandle) ||
        parentPaths.has(parent.canonicalParentPath) ||
        parentIdentities.has(parentDiskIdentity(parent))
      ) {
        return null;
      }
      parentHandles.add(parent.parentHandle);
      parentPaths.add(parent.canonicalParentPath);
      parentIdentities.add(parentDiskIdentity(parent));
    }

    const childHandles = new Set<string>();
    const childPaths = new Set<string>();
    const childTuples = new Set<string>();
    for (const child of children) {
      const tuple = childStrongTuple(child);
      if (
        !LOCAL_ID_RE.test(child.parentToolUseId) ||
        !LOCAL_ID_RE.test(child.agentId) ||
        path.resolve(child.canonicalChildPath) !== child.canonicalChildPath ||
        !parentHandles.has(child.parentHandle) ||
        parentHandles.has(child.childHandle) ||
        childHandles.has(child.childHandle) ||
        childPaths.has(child.canonicalChildPath) ||
        childTuples.has(tuple)
      ) {
        return null;
      }
      childHandles.add(child.childHandle);
      childPaths.add(child.canonicalChildPath);
      childTuples.add(tuple);
    }

    return {
      version: 1,
      fingerprintKey: parsed.fingerprintKey,
      parents,
      children,
    };
  } catch {
    return null;
  }
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
}

type VerifiedFileIdentity = LocalFileIdentity & { size: number };

function verifiedIdentity(stat: fs.Stats): VerifiedFileIdentity {
  return { dev: stat.dev, ino: stat.ino, size: stat.size };
}

function sameVerifiedIdentity(
  left: VerifiedFileIdentity,
  right: VerifiedFileIdentity,
): boolean {
  return sameIdentity(left, right) && left.size === right.size;
}

type VerifiedFileMetadata = LocalFileIdentity & {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
};

function verifiedMetadata(stat: fs.Stats): VerifiedFileMetadata {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}

function sameVerifiedMetadata(
  left: VerifiedFileMetadata,
  right: VerifiedFileMetadata,
): boolean {
  return sameIdentity(left, right) &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs;
}

function noFollowReadFlags(): number {
  return fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
}

function noFollowExclusiveWriteFlags(): number {
  return fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
}

function observedPathStat(
  registryFs: CCSubagentRegistryFs,
  root: string,
  file: string,
): fs.Stats {
  const relative = path.relative(root, file);
  if (
    path.isAbsolute(relative) ||
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`)
  ) {
    throw new Error("subagent registry path is outside the allowed root");
  }
  const rootStat = registryFs.lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("subagent registry allowed root is unsafe");
  }
  const components = relative.split(path.sep).filter(Boolean);
  let current = root;
  for (let index = 0; index < components.length; index += 1) {
    current = path.join(current, components[index]!);
    const componentStat = registryFs.lstatSync(current);
    if (componentStat.isSymbolicLink()) {
      throw new Error("subagent registry path contains a symlink component");
    }
    const final = index === components.length - 1;
    if (final ? !componentStat.isFile() : !componentStat.isDirectory()) {
      throw new Error("subagent registry observed a non-regular file");
    }
    if (final) return componentStat;
  }
  throw new Error("subagent registry observed a non-regular file");
}

function sameDirectoryMetadata(
  left: fs.BigIntStats,
  right: fs.BigIntStats,
): boolean {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs;
}

function workspaceRootIdentity(
  stat: fs.BigIntStats,
): ChildWorkspaceRootIdentity {
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    mode: String(stat.mode),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
  };
}

function sameWorkspaceRootIdentity(
  expected: ChildWorkspaceRootIdentity,
  actual: ChildWorkspaceRootIdentity,
): boolean {
  return expected.dev === actual.dev &&
    expected.ino === actual.ino &&
    expected.mode === actual.mode &&
    expected.mtimeNs === actual.mtimeNs &&
    expected.ctimeNs === actual.ctimeNs;
}

function sameOptionalWorkspaceRootIdentity(
  left: ChildWorkspaceRootIdentity | undefined,
  right: ChildWorkspaceRootIdentity | undefined,
): boolean {
  return left === undefined || right === undefined
    ? left === right
    : sameWorkspaceRootIdentity(left, right);
}

function canonicalWorkspaceDirectory(
  registryFs: CCSubagentRegistryFs,
  candidate: string,
  expected?: ChildWorkspaceRootIdentity,
): { root: string; identity: ChildWorkspaceRootIdentity } | undefined {
  let descriptor: number | null = null;
  try {
    const resolved = path.resolve(candidate);
    if (resolved === path.parse(resolved).root) return undefined;
    const parsed = path.parse(resolved);
    let current = parsed.root;
    for (const component of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, component);
      const componentStat = registryFs.lstatSync(current);
      if (componentStat.isSymbolicLink() || !componentStat.isDirectory()) return undefined;
    }
    const root = registryFs.realpathSync(resolved);
    if (root !== resolved) return undefined;
    const before = registryFs.lstatBigIntSync(root);
    if (before.isSymbolicLink() || !before.isDirectory()) return undefined;
    descriptor = registryFs.openSync(
      root,
      fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) |
        (fs.constants.O_NOFOLLOW ?? 0),
    );
    const pinned = registryFs.fstatBigIntSync(descriptor);
    const after = registryFs.lstatBigIntSync(root);
    const identity = workspaceRootIdentity(pinned);
    if (
      !pinned.isDirectory() ||
      after.isSymbolicLink() ||
      !after.isDirectory() ||
      registryFs.realpathSync(root) !== root ||
      !sameDirectoryMetadata(before, pinned) ||
      !sameDirectoryMetadata(pinned, after) ||
      (expected !== undefined && !sameWorkspaceRootIdentity(expected, identity))
    ) {
      return undefined;
    }
    return { root, identity };
  } catch {
    return undefined;
  } finally {
    if (descriptor !== null) registryFs.closeSync(descriptor);
  }
}

function canonicalObservedFile(
  registryFs: CCSubagentRegistryFs,
  allowedProjectRoot: string,
  observedPath: string,
): { root: string; file: string; identity: VerifiedFileIdentity } {
  const configuredRoot = path.resolve(allowedProjectRoot);
  const candidate = path.resolve(observedPath);
  if (!isPathInside(configuredRoot, candidate)) {
    throw new Error("subagent registry path is outside the allowed root");
  }

  const root = registryFs.realpathSync(configuredRoot);
  const original = candidate;
  observedPathStat(registryFs, root, original);

  const descriptor = registryFs.openSync(original, noFollowReadFlags());
  try {
    const descriptorBefore = registryFs.fstatSync(descriptor);
    if (!descriptorBefore.isFile() || !Number.isSafeInteger(descriptorBefore.size)) {
      throw new Error("subagent registry observed a non-regular file");
    }
    const file = registryFs.realpathSync(original);
    if (!isPathInside(root, file)) {
      throw new Error("subagent registry path is outside the allowed root");
    }

    const pathLstatBeforeStat = observedPathStat(registryFs, root, original);
    const pathStat = registryFs.statSync(original);
    const pathLstatAfterStat = observedPathStat(registryFs, root, original);
    const descriptorAfter = registryFs.fstatSync(descriptor);
    if (
      !pathStat.isFile() ||
      !descriptorAfter.isFile() ||
      !sameVerifiedIdentity(verifiedIdentity(descriptorBefore), verifiedIdentity(descriptorAfter)) ||
      !sameVerifiedIdentity(verifiedIdentity(descriptorAfter), verifiedIdentity(pathLstatBeforeStat)) ||
      !sameVerifiedIdentity(verifiedIdentity(descriptorAfter), verifiedIdentity(pathStat)) ||
      !sameVerifiedIdentity(verifiedIdentity(descriptorAfter), verifiedIdentity(pathLstatAfterStat))
    ) {
      throw new Error("subagent registry file identity changed during registration");
    }
    return { root, file, identity: verifiedIdentity(descriptorAfter) };
  } finally {
    registryFs.closeSync(descriptor);
  }
}

class ParentSourceDriftError extends Error {}

function subagentRegistryError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

function assertLocalId(value: string, field: string): void {
  if (!LOCAL_ID_RE.test(value)) {
    throw new Error(`${field} is malformed`);
  }
}

function assertProjectBucket(value: string): void {
  if (
    value === "." ||
    value === ".." ||
    !PROJECT_BUCKET_RE.test(value)
  ) {
    throw new Error("projectBucket is malformed");
  }
}

function sameIdentity(
  left: LocalFileIdentity,
  right: LocalFileIdentity,
): boolean {
  return String(left.dev) === String(right.dev) && String(left.ino) === String(right.ino);
}

function cloneParent(binding: ParentBinding): ParentBinding {
  return { ...binding };
}

function cloneChild(binding: ChildBinding): ChildBinding {
  return {
    ...binding,
    ...(binding.workspaceRootIdentity
      ? { workspaceRootIdentity: { ...binding.workspaceRootIdentity } }
      : {}),
  };
}

export function ccSubagentRegistryManifestPath(home = os.homedir()): string {
  return path.join(bridgeStateDir(home), "cc-subagent-registry.json");
}

const defaultRegistries = new Map<string, CCSubagentRegistry>();

export function defaultCCSubagentRegistry(home = os.homedir()): CCSubagentRegistry {
  const manifestPath = ccSubagentRegistryManifestPath(home);
  const existing = defaultRegistries.get(manifestPath);
  if (existing) return existing;
  const registry = new CCSubagentRegistry({ manifestPath });
  defaultRegistries.set(manifestPath, registry);
  return registry;
}

type RegistryState = {
  parents: ReadonlyMap<string, ParentBinding>;
  parentsByPath: ReadonlyMap<string, ParentBinding>;
  parentsByDiskIdentity: ReadonlyMap<string, ParentBinding>;
  children: ReadonlyMap<string, ChildBinding>;
  childrenByPath: ReadonlyMap<string, ChildBinding>;
  childrenByTuple: ReadonlyMap<string, ChildBinding>;
};

type DurabilityWaiter = {
  version: number;
  resolve: () => void;
  reject: (error: unknown) => void;
};

function registryState(
  parents: ReadonlyMap<string, ParentBinding>,
  children: ReadonlyMap<string, ChildBinding>,
): RegistryState {
  const nextParents = new Map(parents);
  const parentsByPath = new Map(
    Array.from(nextParents.values(), (parent) => [
      parent.canonicalParentPath,
      parent,
    ]),
  );
  const parentsByDiskIdentity = new Map(
    Array.from(nextParents.values(), (parent) => [
      parentDiskIdentity(parent),
      parent,
    ]),
  );
  const nextChildren = new Map(children);
  const childrenByPath = new Map(
    Array.from(nextChildren.values(), (child) => [
      child.canonicalChildPath,
      child,
    ]),
  );
  const childrenByTuple = new Map(
    Array.from(nextChildren.values(), (child) => [
      childStrongTuple(child),
      child,
    ]),
  );
  if (
    parentsByPath.size !== nextParents.size ||
    parentsByDiskIdentity.size !== nextParents.size ||
    childrenByPath.size !== nextChildren.size ||
    childrenByTuple.size !== nextChildren.size
  ) {
    throw new Error("subagent registry binding indexes are inconsistent");
  }
  return {
    parents: nextParents,
    parentsByPath,
    parentsByDiskIdentity,
    children: nextChildren,
    childrenByPath,
    childrenByTuple,
  };
}

/**
 * Durable registry of opaque parent/child handles.
 *
 * Registrations are staged in memory and written in coalesced batches: every
 * registration staged while a write is in flight joins the next single atomic
 * write (temp → async fsync → rename → async directory fsync). A registration
 * resolves only once a write containing it is durable, and lookups only ever
 * see durable bindings, so no handle can reach a phone before it survives a
 * crash. A failed batch rejects every staged registration and reverts staging
 * to the last durable state.
 */
export class CCSubagentRegistry {
  readonly #manifestPath: string;
  readonly #random: (size: number) => Buffer;
  readonly #fs: CCSubagentRegistryFs;
  #fingerprintKey: Buffer;
  /** Durable bindings: the only state lookups may expose. */
  #visible: RegistryState = registryState(new Map(), new Map());
  /** Durable bindings plus staged registrations awaiting a write. */
  #latest: RegistryState = this.#visible;
  #stagedVersion = 0;
  #durableVersion = 0;
  #waiters: DurabilityWaiter[] = [];
  #writer: Promise<void> | null = null;
  #needsReload = false;

  constructor(options: CCSubagentRegistryOptions = {}) {
    this.#manifestPath = path.resolve(
      options.manifestPath ?? ccSubagentRegistryManifestPath(),
    );
    this.#random = options.random ?? randomBytes;
    this.#fs = { ...defaultRegistryFs, ...options.fs };
    const loaded = this.#load();
    this.#fingerprintKey = loaded
      ? Buffer.from(loaded.fingerprintKey, "base64url")
      : this.#random(FINGERPRINT_KEY_BYTES);
    if (this.#fingerprintKey.byteLength < FINGERPRINT_KEY_BYTES) {
      throw new Error("subagent fingerprint key is too short");
    }
    this.#replaceBindings(loaded);
  }

  async registerParent(input: RegisterParentInput): Promise<ParentBinding> {
    const binding = this.#stageParent(input);
    await this.#durable(
      this.#visible.parents.get(binding.parentHandle),
      this.#latest.parents.get(binding.parentHandle),
    );
    return binding;
  }

  async registerChild(input: RegisterChildInput): Promise<ChildBinding> {
    const binding = this.#stageChild(input);
    await this.#durable(
      this.#visible.children.get(binding.childHandle),
      this.#latest.children.get(binding.childHandle),
    );
    return binding;
  }

  #stageParent(input: RegisterParentInput): ParentBinding {
    this.#ensureLoaded();
    assertLocalId(input.parentSessionId, "parentSessionId");
    assertProjectBucket(input.projectBucket);
    const observed = canonicalObservedFile(
      this.#fs,
      input.allowedProjectRoot,
      input.parentPath,
    );
    const identity = input.fileIdentity ?? observed.identity;
    if (input.fileIdentity && !sameIdentity(input.fileIdentity, observed.identity)) {
      throw new Error("parent file identity changed before registration");
    }
    const fingerprint = this.#fingerprint([
      "parent",
      observed.root,
      input.projectBucket,
      observed.file,
      input.parentSessionId,
      String(identity.dev),
      String(identity.ino),
    ]);
    const byPath = this.#latest.parentsByPath.get(observed.file);
    const diskIdentityOwner = this.#latest.parentsByDiskIdentity.get(
      parentDiskIdentity(input),
    );
    if (
      diskIdentityOwner &&
      diskIdentityOwner.parentHandle !== byPath?.parentHandle
    ) {
      throw new Error("parent binding identity conflict");
    }
    if (byPath) {
      if (byPath.parentSessionId !== input.parentSessionId) {
        throw new Error("parent binding identity conflict");
      }
      if (
        byPath.pathFingerprint === fingerprint &&
        byPath.projectBucket === input.projectBucket &&
        byPath.observedCwd === input.observedCwd
      ) {
        return cloneParent(byPath);
      }
      const replacement: ParentBinding = {
        ...byPath,
        pathFingerprint: fingerprint,
        projectBucket: input.projectBucket,
      };
      if (input.observedCwd) replacement.observedCwd = input.observedCwd;
      else delete replacement.observedCwd;
      const nextParents = new Map(this.#latest.parents);
      nextParents.set(replacement.parentHandle, replacement);
      this.#stage(nextParents, this.#latest.children);
      return cloneParent(replacement);
    }
    const binding: ParentBinding = {
      parentHandle: this.#newHandle(),
      parentSessionId: input.parentSessionId,
      canonicalParentPath: observed.file,
      pathFingerprint: fingerprint,
      projectBucket: input.projectBucket,
      ...(input.observedCwd ? { observedCwd: input.observedCwd } : {}),
    };
    const nextParents = new Map(this.#latest.parents);
    nextParents.set(binding.parentHandle, binding);
    this.#stage(nextParents, this.#latest.children);
    return cloneParent(binding);
  }

  #stageChild(input: RegisterChildInput): ChildBinding {
    this.#ensureLoaded();
    assertLocalId(input.parentToolUseId, "parentToolUseId");
    assertLocalId(input.agentId, "agentId");
    if (!isChildWorkspaceAuthorityState(input.workspaceAuthorityState)) {
      throw new Error("workspaceAuthorityState is malformed");
    }
    if (!isChildWorkspaceRootIdentity(input.workspaceRootIdentity)) {
      throw new Error("workspaceRootIdentity is malformed");
    }
    if (
      input.workspaceAuthorityState === "declared_unavailable" &&
      (input.workspaceAuthority !== undefined ||
        input.workspaceRootIdentity !== undefined)
    ) {
      throw new Error("declared unavailable workspace cannot carry authority");
    }
    if (
      input.workspaceRootIdentity !== undefined &&
      input.workspaceAuthority === undefined
    ) {
      throw new Error("workspace root identity requires authority path");
    }
    if (!this.#latest.parents.has(input.parentHandle)) {
      throw new Error("unknown_parent_handle");
    }
    const observed = canonicalObservedFile(
      this.#fs,
      input.allowedProjectRoot,
      input.childPath,
    );
    const identity = input.fileIdentity ?? observed.identity;
    if (input.fileIdentity && !sameIdentity(input.fileIdentity, observed.identity)) {
      throw new Error("child file identity changed before registration");
    }
    const fingerprint = this.#fingerprint([
      "child",
      observed.root,
      observed.file,
      input.parentHandle,
      input.parentToolUseId,
      input.agentId,
      String(identity.dev),
      String(identity.ino),
    ]);
    const tupleKey = childStrongTuple(input);
    const sameTuple = this.#latest.childrenByTuple.get(tupleKey);
    const samePath = this.#latest.childrenByPath.get(observed.file);
    const workspace = input.workspaceAuthority
      ? canonicalWorkspaceDirectory(
          this.#fs,
          input.workspaceAuthority,
          input.workspaceRootIdentity,
        )
      : undefined;
    const workspaceAuthority = workspace?.root;
    const workspaceRootIdentity = workspace?.identity;
    const workspaceAuthorityState =
      input.workspaceAuthorityState === "declared_available" &&
      !workspace
        ? "declared_unavailable"
        : input.workspaceAuthorityState;
    if (
      sameTuple?.workspaceAuthorityState === "declared_unavailable" &&
      (workspace !== undefined ||
        workspaceAuthorityState !== "declared_unavailable")
    ) {
      throw subagentRegistryError("workspace_removed");
    }
    if (
      sameTuple?.workspaceRootIdentity &&
      (sameTuple.workspaceAuthority !== workspaceAuthority ||
        !sameOptionalWorkspaceRootIdentity(
          sameTuple.workspaceRootIdentity,
          workspaceRootIdentity,
        ))
    ) {
      throw subagentRegistryError("workspace_removed");
    }
    if (samePath && samePath.childHandle !== sameTuple?.childHandle) {
      throw new Error("child binding identity conflict");
    }
    if (sameTuple) {
      if (sameTuple.canonicalChildPath !== observed.file) {
        throw new Error("child binding identity conflict");
      }
      if (
        sameTuple.childPathFingerprint === fingerprint &&
        sameTuple.workspaceAuthority === workspaceAuthority &&
        sameOptionalWorkspaceRootIdentity(
          sameTuple.workspaceRootIdentity,
          workspaceRootIdentity,
        ) &&
        sameTuple.workspaceAuthorityState === workspaceAuthorityState
      ) {
        return cloneChild(sameTuple);
      }
      const replacement: ChildBinding = {
        ...sameTuple,
        childPathFingerprint: fingerprint,
      };
      if (workspaceAuthority) replacement.workspaceAuthority = workspaceAuthority;
      else delete replacement.workspaceAuthority;
      if (workspaceRootIdentity) {
        replacement.workspaceRootIdentity = { ...workspaceRootIdentity };
      } else {
        delete replacement.workspaceRootIdentity;
      }
      if (workspaceAuthorityState) {
        replacement.workspaceAuthorityState = workspaceAuthorityState;
      } else {
        delete replacement.workspaceAuthorityState;
      }
      const nextChildren = new Map(this.#latest.children);
      nextChildren.set(replacement.childHandle, replacement);
      this.#stage(this.#latest.parents, nextChildren);
      return cloneChild(replacement);
    }
    const binding: ChildBinding = {
      parentHandle: input.parentHandle,
      childHandle: this.#newHandle(),
      parentToolUseId: input.parentToolUseId,
      agentId: input.agentId,
      canonicalChildPath: observed.file,
      childPathFingerprint: fingerprint,
      ...(workspaceAuthority ? { workspaceAuthority } : {}),
      ...(workspaceRootIdentity
        ? { workspaceRootIdentity: { ...workspaceRootIdentity } }
        : {}),
      ...(workspaceAuthorityState
        ? { workspaceAuthorityState }
        : {}),
    };
    const nextChildren = new Map(this.#latest.children);
    nextChildren.set(binding.childHandle, binding);
    this.#stage(this.#latest.parents, nextChildren);
    return cloneChild(binding);
  }

  lookupParent(parentHandle: string): ParentLookupResult {
    this.#ensureLoaded();
    const binding = this.#visible.parents.get(parentHandle);
    return binding
      ? { ok: true, binding: cloneParent(binding) }
      : { ok: false, error: "unknown_parent_handle" };
  }

  /**
   * Returns one owned byte snapshot from the exact registered nofollow fd. The
   * complete dev/ino/size/mtime/ctime tuple must remain stable across the read;
   * in-place drift retries exactly once and never releases torn bytes.
   */
  readVerifiedParentSource(
    parentHandle: string,
    allowedProjectRoot: string,
  ): Buffer {
    this.#ensureLoaded();
    const binding = this.#visible.parents.get(parentHandle);
    if (!binding) throw subagentRegistryError("unknown_parent_handle");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return this.#readVerifiedParentSourceOnce(binding, allowedProjectRoot);
      } catch (error) {
        if (error instanceof ParentSourceDriftError && attempt === 0) continue;
        throw subagentRegistryError("parent_identity_conflict");
      }
    }
    throw subagentRegistryError("parent_identity_conflict");
  }

  #readVerifiedParentSourceOnce(
    binding: ParentBinding,
    allowedProjectRoot: string,
  ): Buffer {
    const root = this.#fs.realpathSync(path.resolve(allowedProjectRoot));
    const file = binding.canonicalParentPath;
    let pathBefore: fs.Stats;
    try {
      pathBefore = observedPathStat(this.#fs, root, file);
    } catch {
      throw new ParentSourceDriftError();
    }
    const descriptor = this.#fs.openSync(file, noFollowReadFlags());
    try {
      const before = this.#fs.fstatSync(descriptor);
      if (
        !before.isFile() ||
        !Number.isSafeInteger(before.size) ||
        before.size < 0 ||
        before.size > PARENT_TRANSCRIPT_MAX_BYTES ||
        !sameVerifiedMetadata(verifiedMetadata(pathBefore), verifiedMetadata(before))
      ) {
        throw new ParentSourceDriftError();
      }
      const fingerprint = this.#fingerprint([
        "parent",
        root,
        binding.projectBucket,
        file,
        binding.parentSessionId,
        String(before.dev),
        String(before.ino),
      ]);
      if (fingerprint !== binding.pathFingerprint) {
        throw new ParentSourceDriftError();
      }
      const snapshot = this.#readExact(descriptor, before.size, 64 * 1024);
      const after = this.#fs.fstatSync(descriptor);
      let pathAfter: fs.Stats;
      try {
        pathAfter = observedPathStat(this.#fs, root, file);
      } catch {
        throw new ParentSourceDriftError();
      }
      if (
        !after.isFile() ||
        !sameVerifiedMetadata(verifiedMetadata(before), verifiedMetadata(after)) ||
        !sameVerifiedMetadata(verifiedMetadata(after), verifiedMetadata(pathAfter))
      ) {
        throw new ParentSourceDriftError();
      }
      return snapshot;
    } finally {
      this.#fs.closeSync(descriptor);
    }
  }

  lookupChild(childHandle: string): ChildLookupResult {
    this.#ensureLoaded();
    const binding = this.#visible.children.get(childHandle);
    return binding
      ? { ok: true, binding: cloneChild(binding) }
      : { ok: false, error: "unknown_child_handle" };
  }

  lookupLegacyParent(parentSessionId: string): LegacyParentLookupResult {
    this.#ensureLoaded();
    const matches = Array.from(this.#visible.parents.values()).filter(
      (binding) => binding.parentSessionId === parentSessionId,
    );
    if (matches.length === 0) return { ok: false, error: "session_not_found" };
    if (matches.length !== 1) return { ok: false, error: "ambiguous_session" };
    return { ok: true, binding: cloneParent(matches[0]!) };
  }

  parentWireView(
    parentHandle: string,
  ): { ok: true; value: ParentWireView } | { ok: false; error: "unknown_parent_handle" } {
    const result = this.lookupParent(parentHandle);
    if (!result.ok) return result;
    return {
      ok: true,
      value: {
        parentHandle: result.binding.parentHandle,
        parentSessionId: result.binding.parentSessionId,
      },
    };
  }

  childWireView(
    childHandle: string,
  ): { ok: true; value: ChildWireView } | { ok: false; error: "unknown_child_handle" } {
    const result = this.lookupChild(childHandle);
    if (!result.ok) return result;
    return {
      ok: true,
      value: {
        parentHandle: result.binding.parentHandle,
        childHandle: result.binding.childHandle,
        parentToolUseId: result.binding.parentToolUseId,
        agentId: result.binding.agentId,
      },
    };
  }

  /** Stable opaque presentation identity, scoped to this durable registry. */
  cardAnchor(parentHandle: string, parentToolUseId: string): string {
    this.#ensureLoaded();
    if (!this.#visible.parents.has(parentHandle)) throw new Error("unknown_parent_handle");
    assertLocalId(parentToolUseId, "parentToolUseId");
    return this.#fingerprint(["card-anchor", parentHandle, parentToolUseId]);
  }

  #newHandle(): string {
    let handle = this.#random(HANDLE_BYTES).toString("base64url");
    while (this.#isHandleTaken(handle)) {
      handle = this.#random(HANDLE_BYTES).toString("base64url");
    }
    if (Buffer.from(handle, "base64url").byteLength < 16) {
      throw new Error("subagent handle entropy is too short");
    }
    return handle;
  }

  #isHandleTaken(handle: string): boolean {
    return (
      this.#latest.parents.has(handle) ||
      this.#latest.children.has(handle) ||
      this.#visible.parents.has(handle) ||
      this.#visible.children.has(handle)
    );
  }

  #fingerprint(parts: readonly string[]): string {
    const hmac = createHmac("sha256", this.#fingerprintKey);
    for (const part of parts) {
      hmac.update(String(Buffer.byteLength(part)), "utf8");
      hmac.update(":", "utf8");
      hmac.update(part, "utf8");
      hmac.update("\0", "utf8");
    }
    return hmac.digest("base64url");
  }

  #stage(
    parents: ReadonlyMap<string, ParentBinding>,
    children: ReadonlyMap<string, ChildBinding>,
  ): void {
    this.#latest = registryState(parents, children);
    this.#stagedVersion += 1;
  }

  /**
   * Resolves once the staged binding is durable. A binding already identical
   * on disk resolves at once instead of waiting on (or failing with) an
   * unrelated in-flight batch.
   */
  #durable<T>(durableBinding: T | undefined, stagedBinding: T | undefined): Promise<void> {
    if (durableBinding !== undefined && durableBinding === stagedBinding) {
      return Promise.resolve();
    }
    const done = new Promise<void>((resolve, reject) => {
      this.#waiters.push({ version: this.#stagedVersion, resolve, reject });
    });
    this.#writer ??= this.#writeStaged();
    return done;
  }

  async #writeStaged(): Promise<void> {
    try {
      // Let every registration staged in this turn join the first write.
      await new Promise<void>((resolve) => setImmediate(resolve));
      while (this.#durableVersion < this.#stagedVersion) {
        const version = this.#stagedVersion;
        const state = this.#latest;
        try {
          await this.#persist(state.parents, state.children);
        } catch (error) {
          // Before rename the disk still holds #visible; after rename
          // #needsReload makes the next access reload what actually landed.
          this.#latest = this.#visible;
          this.#stagedVersion = this.#durableVersion;
          this.#settleWaiters(Number.POSITIVE_INFINITY, { error });
          return;
        }
        this.#visible = state;
        this.#durableVersion = version;
        this.#settleWaiters(version);
      }
    } finally {
      // Cleared before any waiter callback runs, so a registration made from
      // one always starts a fresh writer.
      this.#writer = null;
    }
  }

  #settleWaiters(throughVersion: number, failure?: { error: unknown }): void {
    const settled = this.#waiters.filter((waiter) => waiter.version <= throughVersion);
    this.#waiters = this.#waiters.filter((waiter) => waiter.version > throughVersion);
    for (const waiter of settled) {
      if (failure) waiter.reject(failure.error);
      else waiter.resolve();
    }
  }

  #replaceBindings(loaded: RegistryManifest | null): void {
    const parents = new Map(
      (loaded?.parents ?? []).map((parent) => [
        parent.parentHandle,
        cloneParent(parent),
      ]),
    );
    const children = new Map(
      (loaded?.children ?? []).map((child) => [
        child.childHandle,
        cloneChild(child),
      ]),
    );
    this.#visible = registryState(parents, children);
    this.#latest = this.#visible;
    this.#stagedVersion = this.#durableVersion;
  }

  #ensureLoaded(): void {
    if (!this.#needsReload) return;
    const directory = path.dirname(this.#manifestPath);
    this.#assertManifestDirectory();
    this.#fsyncDirectory(directory);
    const loaded = this.#load();
    if (!loaded) {
      throw new Error("subagent registry manifest disappeared after uncertain durability");
    }
    const fingerprintKey = Buffer.from(loaded.fingerprintKey, "base64url");
    if (fingerprintKey.byteLength < FINGERPRINT_KEY_BYTES) {
      throw new Error("subagent fingerprint key is too short");
    }
    this.#fingerprintKey = fingerprintKey;
    this.#replaceBindings(loaded);
    this.#needsReload = false;
  }

  #manifestTargetStat(allowMissing: boolean): fs.Stats | null {
    const parsed = path.parse(this.#manifestPath);
    let current = parsed.root;
    const components = this.#manifestPath
      .slice(parsed.root.length)
      .split(path.sep)
      .filter(Boolean);
    for (let index = 0; index < components.length; index += 1) {
      current = path.join(current, components[index]!);
      let stat: fs.Stats;
      try {
        stat = this.#fs.lstatSync(current);
      } catch (error) {
        if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") {
          return null;
        }
        throw error;
      }
      if (stat.isSymbolicLink()) {
        throw new Error("subagent registry manifest path contains a symlink component");
      }
      const final = index === components.length - 1;
      if (final ? !stat.isFile() : !stat.isDirectory()) {
        throw new Error(final
          ? "subagent registry manifest is not a regular file"
          : "subagent registry manifest directory is unsafe");
      }
      if (final) return stat;
    }
    throw new Error("subagent registry manifest is not a regular file");
  }

  #ensureManifestDirectory(): void {
    const directory = path.dirname(this.#manifestPath);
    const parsed = path.parse(directory);
    let current = parsed.root;
    for (const component of directory
      .slice(parsed.root.length)
      .split(path.sep)
      .filter(Boolean)) {
      current = path.join(current, component);
      let stat: fs.Stats;
      try {
        stat = this.#fs.lstatSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        try {
          this.#fs.mkdirSync(current, { recursive: false, mode: 0o700 });
        } catch (mkdirError) {
          if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") {
            throw mkdirError;
          }
        }
        stat = this.#fs.lstatSync(current);
      }
      if (stat.isSymbolicLink()) {
        throw new Error("subagent registry manifest path contains a symlink component");
      }
      if (!stat.isDirectory()) {
        throw new Error("subagent registry manifest directory is unsafe");
      }
    }
  }

  #assertManifestDirectory(): void {
    const directory = path.dirname(this.#manifestPath);
    const parsed = path.parse(directory);
    let current = parsed.root;
    for (const component of directory
      .slice(parsed.root.length)
      .split(path.sep)
      .filter(Boolean)) {
      current = path.join(current, component);
      const stat = this.#fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        throw new Error("subagent registry manifest path contains a symlink component");
      }
      if (!stat.isDirectory()) {
        throw new Error("subagent registry manifest directory is unsafe");
      }
    }
  }

  #readExact(descriptor: number, length: number, chunkBytes = length): Buffer {
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const requested = Math.min(length - offset, chunkBytes);
      const bytesRead = this.#fs.readSync(
        descriptor,
        buffer,
        offset,
        requested,
        offset,
      );
      if (bytesRead <= 0 || bytesRead > requested) {
        throw new Error("subagent registry manifest changed while reading");
      }
      offset += bytesRead;
    }
    return buffer;
  }

  #load(): RegistryManifest | null {
    const pathBefore = this.#manifestTargetStat(true);
    if (!pathBefore) return null;

    const descriptor = this.#fs.openSync(
      this.#manifestPath,
      noFollowReadFlags(),
    );
    try {
      const descriptorBefore = this.#fs.fstatSync(descriptor);
      if (!descriptorBefore.isFile()) {
        throw new Error("subagent registry manifest is not a regular file");
      }
      if (
        !Number.isSafeInteger(descriptorBefore.size) ||
        descriptorBefore.size < 0 ||
        descriptorBefore.size > REGISTRY_MANIFEST_MAX_BYTES
      ) {
        throw new Error("subagent registry manifest is too large");
      }
      if (
        !sameVerifiedIdentity(
          verifiedIdentity(pathBefore),
          verifiedIdentity(descriptorBefore),
        )
      ) {
        throw new Error("subagent registry manifest changed while opening");
      }
      if (process.platform !== "win32") {
        this.#fs.fchmodSync(descriptor, 0o600);
      }
      const descriptorAfterChmod = this.#fs.fstatSync(descriptor);
      if (
        !descriptorAfterChmod.isFile() ||
        !sameVerifiedIdentity(
          verifiedIdentity(descriptorBefore),
          verifiedIdentity(descriptorAfterChmod),
        )
      ) {
        throw new Error("subagent registry manifest changed while opening");
      }
      if (
        process.platform !== "win32" &&
        (descriptorAfterChmod.mode & 0o777) !== 0o600
      ) {
        throw new Error("subagent registry manifest mode is not 0600");
      }

      const text = this.#readExact(descriptor, descriptorAfterChmod.size)
        .toString("utf8");
      const descriptorAfterRead = this.#fs.fstatSync(descriptor);
      if (
        !descriptorAfterRead.isFile() ||
        !sameVerifiedIdentity(
          verifiedIdentity(descriptorAfterChmod),
          verifiedIdentity(descriptorAfterRead),
        )
      ) {
        throw new Error("subagent registry manifest changed while reading");
      }
      const pathAfter = this.#manifestTargetStat(false);
      if (
        !pathAfter ||
        !sameVerifiedIdentity(
          verifiedIdentity(descriptorAfterRead),
          verifiedIdentity(pathAfter),
        )
      ) {
        throw new Error("subagent registry manifest changed while reading");
      }
      const parsed = parseManifest(text);
      if (!parsed) {
        throw new Error("subagent registry manifest is invalid");
      }
      return parsed;
    } finally {
      this.#fs.closeSync(descriptor);
    }
  }

  async #persist(
    parents: ReadonlyMap<string, ParentBinding>,
    children: ReadonlyMap<string, ChildBinding>,
  ): Promise<void> {
    const directory = path.dirname(this.#manifestPath);
    this.#ensureManifestDirectory();
    this.#manifestTargetStat(true);
    const tempPath = path.join(
      directory,
      `.${path.basename(this.#manifestPath)}.${process.pid}.${randomUUID()}.tmp`,
    );
    const manifest: RegistryManifest = {
      version: 1,
      fingerprintKey: this.#fingerprintKey.toString("base64url"),
      parents: Array.from(parents.values(), cloneParent),
      children: Array.from(children.values(), cloneChild),
    };
    let descriptor: number | null = null;
    let renamed = false;
    try {
      descriptor = this.#fs.openSync(tempPath, noFollowExclusiveWriteFlags(), 0o600);
      const tempBefore = this.#fs.fstatSync(descriptor);
      if (!tempBefore.isFile()) {
        throw new Error("subagent registry temporary is not a regular file");
      }
      this.#fs.fchmodSync(descriptor, 0o600);
      const tempAfterChmod = this.#fs.fstatSync(descriptor);
      if (
        !tempAfterChmod.isFile() ||
        !sameVerifiedIdentity(verifiedIdentity(tempBefore), verifiedIdentity(tempAfterChmod)) ||
        (process.platform !== "win32" && (tempAfterChmod.mode & 0o777) !== 0o600)
      ) {
        throw new Error("subagent registry temporary mode is not 0600");
      }
      this.#fs.writeFileSync(descriptor, `${JSON.stringify(manifest)}\n`);
      await this.#fs.fsync(descriptor);
      const written = this.#fs.fstatSync(descriptor);
      if (!written.isFile()) {
        throw new Error("subagent registry temporary is not a regular file");
      }
      this.#fs.closeSync(descriptor);
      descriptor = null;

      this.#assertManifestDirectory();
      this.#manifestTargetStat(true);
      this.#fs.renameSync(tempPath, this.#manifestPath);
      renamed = true;
      const installed = this.#manifestTargetStat(false);
      if (
        !installed ||
        !sameVerifiedIdentity(verifiedIdentity(written), verifiedIdentity(installed))
      ) {
        throw new Error("subagent registry manifest changed during rename");
      }
      await this.#fsyncDirectoryAsync(directory);
    } catch (error) {
      if (renamed) this.#needsReload = true;
      throw error;
    } finally {
      if (descriptor !== null) {
        try {
          this.#fs.closeSync(descriptor);
        } catch {
          // Preserve the original write error.
        }
      }
      if (!renamed) {
        try {
          this.#fs.unlinkSync(tempPath);
        } catch {
          // Temp cleanup is best effort; reload ignores all temp files.
        }
      }
    }
  }

  async #fsyncDirectoryAsync(directory: string): Promise<void> {
    const descriptor = this.#fs.openSync(
      directory,
      fs.constants.O_RDONLY |
        (fs.constants.O_DIRECTORY ?? 0) |
        (fs.constants.O_NOFOLLOW ?? 0),
    );
    try {
      await this.#fs.fsync(descriptor);
    } finally {
      this.#fs.closeSync(descriptor);
    }
  }

  #fsyncDirectory(directory: string): void {
    const descriptor = this.#fs.openSync(
      directory,
      fs.constants.O_RDONLY |
        (fs.constants.O_DIRECTORY ?? 0) |
        (fs.constants.O_NOFOLLOW ?? 0),
    );
    try {
      this.#fs.fsyncSync(descriptor);
    } finally {
      this.#fs.closeSync(descriptor);
    }
  }
}
