import { createHash } from "node:crypto";
import fs from "node:fs";
import type { Dirent } from "node:fs";
import fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  CCSubagentRegistry,
  type ChildBinding,
  type LocalFileIdentity,
} from "./cc-subagent-registry.js";
import { verifyCCSubagentWorkspaceAuthority } from "./cc-subagent-entry-authority.js";

export const CC_SUBAGENT_IDENTITY_MAX_BYTES = 64 * 1024;
const SIDECAR_IDENTITY_MAX_BYTES = 16 * 1024;
const IDENTITY_MAX_RECORDS = 64;
const IDENTITY_MAX_DEPTH = 8;
const IDENTITY_MAX_NODES = 256;
const PROJECT_ROOT_MAX_BUCKETS = 10_000;
const CHILD_BODY_MAX_BYTES = 64 * 1024 * 1024;
const WORKSPACE_PATH_MAX_BYTES = 32 * 1024;
const LOCAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const HANDLE_RE = /^[A-Za-z0-9_-]{22,128}$/;
const COMPONENT_RE = /^[A-Za-z0-9._-]{1,255}$/;

export type ParentAgentEvidence = {
  parentToolUseId: string;
  agentId: string;
};

export type CCSubagentLocateRequest = {
  parentHandle: string;
  parentToolUseId: string;
  agentId: string;
  parentEvidence: readonly ParentAgentEvidence[];
};

export type CCSubagentLocatorError =
  | "invalid_subagent_identity"
  | "unknown_parent_handle"
  | "subagent_identity_conflict"
  | "subagent_clone_ambiguous"
  | "workspace_removed"
  | "subagent_path_unsafe"
  | "subagent_non_regular_file"
  | "subagent_source_changed"
  | "detail_unavailable";

export type CCSubagentFileIdentity = LocalFileIdentity & {
  size: number;
  regular: boolean;
};

export type CCSubagentReadContext = {
  filePath: string;
  purpose: "identity" | "body";
};

export type CCSubagentLocatorFs = {
  realpath(file: string): Promise<string>;
  readdir(file: string): Promise<Dirent[]>;
  lstat(file: string): Promise<fs.Stats>;
  open(file: string, flags: number): Promise<FileHandle>;
  read(
    handle: FileHandle,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
    context: CCSubagentReadContext,
  ): Promise<{ bytesRead: number; buffer: Buffer }>;
  fileIdentity(
    handle: FileHandle,
    file: string,
  ): Promise<CCSubagentFileIdentity>;
};

export type VerifiedChildSource = {
  binding: ChildBinding;
  readBody(): Promise<string>;
};

type LocatorSuccess<T> = {
  ok: true;
  binding: ChildBinding;
  projected?: T;
};

type LocatorFailureResult = {
  ok: false;
  error: CCSubagentLocatorError;
};

export type CCSubagentLocateResult<T> = LocatorSuccess<T> | LocatorFailureResult;

export type CCSubagentLocatorOptions<T = never> = {
  allowedProjectRoots: readonly string[];
  registry: CCSubagentRegistry;
  fs?: Partial<CCSubagentLocatorFs>;
  projectChild?: (source: VerifiedChildSource) => Promise<T> | T;
};

type CandidatePath = {
  root: string;
  childPath: string;
  childExpectedIdentity: LocalFileIdentity;
  sidecarPath: string;
  sidecarExpectedIdentity: LocalFileIdentity;
};

type OpenedIdentityFile = {
  handle: FileHandle;
  identity: CCSubagentFileIdentity;
  text: string;
  digest: string;
};

type MatchedCandidate = {
  root: string;
  canonicalChildPath: string;
  childHandle: FileHandle;
  childIdentity: CCSubagentFileIdentity;
  childIdentityDigest: string;
  canonicalSidecarPath: string;
  sidecarHandle: FileHandle;
  sidecarIdentity: CCSubagentFileIdentity;
  sidecarIdentityDigest: string;
  childIdentityText: string;
  sidecarWorktreePathDeclared: boolean;
  sidecarWorktreePath?: string;
};

class LocatorError extends Error {
  constructor(readonly code: CCSubagentLocatorError) {
    super(code);
  }
}

const defaultLocatorFs: CCSubagentLocatorFs = {
  realpath: (file) => fsp.realpath(file),
  readdir: (file) => fsp.readdir(file, { withFileTypes: true }),
  lstat: (file) => fsp.lstat(file),
  open: (file, flags) => fsp.open(file, flags),
  read: (handle, buffer, offset, length, position) =>
    handle.read(buffer, offset, length, position),
  fileIdentity: async (handle) => {
    const stat = await handle.stat();
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      regular: stat.isFile(),
    };
  },
};

function sameFileIdentity(
  left: CCSubagentFileIdentity,
  right: CCSubagentFileIdentity,
): boolean {
  return String(left.dev) === String(right.dev) &&
    String(left.ino) === String(right.ino) &&
    left.size === right.size;
}

function matchesExpectedIdentity(
  stat: fs.Stats,
  expected: LocalFileIdentity | CCSubagentFileIdentity,
): boolean {
  return String(stat.dev) === String(expected.dev) &&
    String(stat.ino) === String(expected.ino) &&
    (!("size" in expected) || stat.size === expected.size);
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
}

function isStrictId(value: string): boolean {
  return LOCAL_ID_RE.test(value);
}

function isSafeComponent(value: string): boolean {
  return value !== "." && value !== ".." && COMPONENT_RE.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function identityStructureIsBounded(value: unknown): boolean {
  const pending: Array<{ value: unknown; depth: number }> = [
    { value, depth: 0 },
  ];
  let nodes = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    nodes += 1;
    if (nodes > IDENTITY_MAX_NODES || current.depth > IDENTITY_MAX_DEPTH) {
      return false;
    }
    if (Array.isArray(current.value)) {
      for (const child of current.value) {
        pending.push({ value: child, depth: current.depth + 1 });
      }
    } else if (isRecord(current.value)) {
      for (const child of Object.values(current.value)) {
        pending.push({ value: child, depth: current.depth + 1 });
      }
    }
  }
  return true;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

type ParsedSidecar = {
  worktreePathDeclared: boolean;
  worktreePath?: string;
};

function parseSidecar(
  text: string,
  parentToolUseId: string,
  agentId: string,
): ParsedSidecar | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || !identityStructureIsBounded(parsed)) return null;
    if (parsed.toolUseId !== parentToolUseId) return null;
    if (parsed.agentId !== undefined && parsed.agentId !== agentId) return null;
    const worktreePathDeclared = Object.hasOwn(parsed, "worktreePath");
    const worktreePath = typeof parsed.worktreePath === "string" &&
        path.isAbsolute(parsed.worktreePath) &&
        Buffer.byteLength(parsed.worktreePath, "utf8") <= WORKSPACE_PATH_MAX_BYTES
      ? path.resolve(parsed.worktreePath)
      : undefined;
    return {
      worktreePathDeclared,
      ...(worktreePath ? { worktreePath } : {}),
    };
  } catch {
    return null;
  }
}

function boundedChildIdentityCwd(
  text: string,
  complete: boolean,
  parentSessionId: string,
  agentId: string,
): string | undefined {
  const split = text.split("\n");
  if (!complete && !text.endsWith("\n")) split.pop();
  const roots = new Set<string>();
  for (const line of split.filter((candidate) => candidate.trim()).slice(0, IDENTITY_MAX_RECORDS)) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed) || !identityStructureIsBounded(parsed)) continue;
      if (
        parsed.sessionId !== parentSessionId ||
        parsed.agentId !== agentId ||
        parsed.isSidechain !== true ||
        typeof parsed.cwd !== "string" ||
        !path.isAbsolute(parsed.cwd) ||
        Buffer.byteLength(parsed.cwd, "utf8") > WORKSPACE_PATH_MAX_BYTES
      ) {
        continue;
      }
      roots.add(path.resolve(parsed.cwd));
      if (roots.size > 1) return undefined;
    } catch {
      // Malformed rows cannot authorize a local workspace.
    }
  }
  return roots.size === 1 ? roots.values().next().value : undefined;
}

function childIdentityMatches(
  text: string,
  complete: boolean,
  parentSessionId: string,
  agentId: string,
  maxRecords = IDENTITY_MAX_RECORDS,
): boolean {
  const split = text.split("\n");
  if (!complete && !text.endsWith("\n")) split.pop();
  const lines = split.filter((line) => line.trim().length > 0)
    .slice(0, maxRecords);
  let matched = false;
  for (const line of lines) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed) || !identityStructureIsBounded(parsed)) continue;
      const hasIdentityField =
        Object.hasOwn(parsed, "sessionId") ||
        Object.hasOwn(parsed, "agentId") ||
        Object.hasOwn(parsed, "isSidechain");
      if (!hasIdentityField) continue;
      if (
        (Object.hasOwn(parsed, "sessionId") &&
          parsed.sessionId !== parentSessionId) ||
        (Object.hasOwn(parsed, "agentId") && parsed.agentId !== agentId) ||
        (Object.hasOwn(parsed, "isSidechain") && parsed.isSidechain !== true)
      ) {
        return false;
      }
      if (
        parsed.sessionId === parentSessionId &&
        parsed.agentId === agentId &&
        parsed.isSidechain === true
      ) {
        matched = true;
      }
    } catch {
      // Malformed or non-identity lines never contribute evidence.
    }
  }
  return matched;
}

function noFollowReadFlags(): number {
  return fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
}

function identityDigest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("base64url");
}

export class CCSubagentLocator<T = never> {
  readonly #roots: readonly string[];
  readonly #registry: CCSubagentRegistry;
  readonly #fs: CCSubagentLocatorFs;
  readonly #projectChild?: (source: VerifiedChildSource) => Promise<T> | T;

  constructor(options: CCSubagentLocatorOptions<T>) {
    this.#roots = [...options.allowedProjectRoots];
    this.#registry = options.registry;
    this.#fs = { ...defaultLocatorFs, ...options.fs };
    this.#projectChild = options.projectChild;
  }

  async locate(
    request: CCSubagentLocateRequest,
  ): Promise<CCSubagentLocateResult<T>> {
    let retriedSourceDrift = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await this.#locateOnce(request);
      if (result.ok) return result;
      if (result.error !== "subagent_source_changed") {
        return retriedSourceDrift && result.error === "subagent_identity_conflict"
          ? { ok: false, error: "subagent_source_changed" }
          : result;
      }
      if (attempt === 1) return result;
      retriedSourceDrift = true;
    }
    return { ok: false, error: "subagent_source_changed" };
  }

  async #locateOnce(
    request: CCSubagentLocateRequest,
  ): Promise<CCSubagentLocateResult<T>> {
    const openMatches: MatchedCandidate[] = [];
    try {
      if (
        !HANDLE_RE.test(request.parentHandle) ||
        !isStrictId(request.parentToolUseId) ||
        !isStrictId(request.agentId)
      ) {
        return { ok: false, error: "invalid_subagent_identity" };
      }
      const parentLookup = this.#registry.lookupParent(request.parentHandle);
      if (!parentLookup.ok) return parentLookup;
      const exactEvidence = request.parentEvidence.filter(
        (evidence) =>
          evidence.parentToolUseId === request.parentToolUseId &&
          evidence.agentId === request.agentId,
      );
      if (exactEvidence.length !== 1) {
        return { ok: false, error: "subagent_identity_conflict" };
      }
      if (
        request.parentEvidence.some(
          (evidence) =>
            !isStrictId(evidence.parentToolUseId) ||
            !isStrictId(evidence.agentId),
        )
      ) {
        return { ok: false, error: "invalid_subagent_identity" };
      }

      const roots = await this.#canonicalRoots();
      const candidates: CandidatePath[] = [];
      for (const root of roots) {
        candidates.push(
          ...(await this.#enumerateCandidates(
            root,
            parentLookup.binding.parentSessionId,
            request.agentId,
          )),
        );
      }

      for (const candidate of candidates) {
        const match = await this.#matchCandidate(
          candidate,
          parentLookup.binding.parentSessionId,
          request.parentToolUseId,
          request.agentId,
        );
        if (match) openMatches.push(match);
      }

      if (openMatches.length === 0) {
        return { ok: false, error: "subagent_identity_conflict" };
      }
      if (openMatches.length !== 1) {
        return { ok: false, error: "subagent_clone_ambiguous" };
      }

      const selected = openMatches[0]!;
      const body = await this.#readVerifiedBody(
        selected,
        parentLookup.binding.parentSessionId,
        request.agentId,
      );
      await this.#revalidateSidecar(
        selected,
        request.parentToolUseId,
        request.agentId,
      );
      await this.#readVerifiedBody(
        selected,
        parentLookup.binding.parentSessionId,
        request.agentId,
        body.digest,
      );
      const sidecarAuthority = selected.sidecarWorktreePath
        ? verifyCCSubagentWorkspaceAuthority(selected.sidecarWorktreePath)
        : null;
      const childIdentityCwd = selected.sidecarWorktreePathDeclared
        ? undefined
        : boundedChildIdentityCwd(
          selected.childIdentityText,
          selected.childIdentity.size <= Buffer.byteLength(selected.childIdentityText, "utf8"),
          parentLookup.binding.parentSessionId,
          request.agentId,
        );
      const cwdAuthority = childIdentityCwd
        ? verifyCCSubagentWorkspaceAuthority(childIdentityCwd)
        : null;
      const workspaceAuthority = sidecarAuthority ?? cwdAuthority;

      let binding: ChildBinding;
      try {
        binding = await this.#registry.registerChild({
          parentHandle: request.parentHandle,
          parentToolUseId: request.parentToolUseId,
          agentId: request.agentId,
          childPath: selected.canonicalChildPath,
          allowedProjectRoot: selected.root,
          fileIdentity: {
            dev: selected.childIdentity.dev,
            ino: selected.childIdentity.ino,
          },
          ...(workspaceAuthority
            ? {
                workspaceAuthority: workspaceAuthority.root,
                workspaceRootIdentity: {
                  dev: workspaceAuthority.dev,
                  ino: workspaceAuthority.ino,
                  mode: workspaceAuthority.mode!,
                  mtimeNs: workspaceAuthority.mtimeNs!,
                  ctimeNs: workspaceAuthority.ctimeNs!,
                },
              }
            : {}),
          ...(selected.sidecarWorktreePathDeclared
            ? {
                workspaceAuthorityState: sidecarAuthority
                  ? "declared_available" as const
                  : "declared_unavailable" as const,
              }
            : {}),
        });
      } catch (error) {
        return (error as { code?: unknown }).code === "workspace_removed"
          ? { ok: false, error: "workspace_removed" }
          : { ok: false, error: "subagent_identity_conflict" };
      }

      if (!this.#projectChild) return { ok: true, binding };
      try {
        const projected = await this.#projectChild({
          binding,
          readBody: async () => body.text,
        });
        return { ok: true, binding, projected };
      } catch {
        return { ok: false, error: "detail_unavailable" };
      }
    } catch (error) {
      if (error instanceof LocatorError) {
        return { ok: false, error: error.code };
      }
      return { ok: false, error: "detail_unavailable" };
    } finally {
      await Promise.all(
        openMatches.flatMap((candidate) => [
          candidate.childHandle.close().catch(() => undefined),
          candidate.sidecarHandle.close().catch(() => undefined),
        ]),
      );
    }
  }

  async #canonicalRoots(): Promise<string[]> {
    if (this.#roots.length === 0) throw new LocatorError("workspace_removed");
    const canonical = new Set<string>();
    for (const configuredRoot of this.#roots) {
      try {
        const root = await this.#fs.realpath(configuredRoot);
        const stat = await this.#fs.lstat(root);
        if (stat.isSymbolicLink()) throw new LocatorError("subagent_path_unsafe");
        if (!stat.isDirectory()) throw new LocatorError("workspace_removed");
        canonical.add(root);
      } catch (error) {
        if (error instanceof LocatorError) throw error;
        if (isMissing(error)) continue;
        throw new LocatorError("subagent_path_unsafe");
      }
    }
    if (canonical.size === 0) throw new LocatorError("workspace_removed");
    return Array.from(canonical);
  }

  async #enumerateCandidates(
    root: string,
    parentSessionId: string,
    agentId: string,
  ): Promise<CandidatePath[]> {
    let entries: Dirent[];
    try {
      entries = await this.#fs.readdir(root);
    } catch (error) {
      if (isMissing(error)) throw new LocatorError("workspace_removed");
      throw new LocatorError("subagent_path_unsafe");
    }
    if (entries.length > PROJECT_ROOT_MAX_BUCKETS) {
      throw new LocatorError("subagent_path_unsafe");
    }
    const candidates: CandidatePath[] = [];
    for (const entry of entries) {
      if (!isSafeComponent(entry.name)) {
        throw new LocatorError("subagent_path_unsafe");
      }
      if (entry.isSymbolicLink()) {
        throw new LocatorError("subagent_path_unsafe");
      }
      if (!entry.isDirectory()) continue;
      const bucket = path.join(root, entry.name);
      candidates.push(
        ...(await this.#candidateInSubagents(
          root,
          path.join(bucket, "subagents"),
          agentId,
        )),
      );
      candidates.push(
        ...(await this.#candidateInSubagents(
          root,
          path.join(bucket, parentSessionId, "subagents"),
          agentId,
        )),
      );
    }
    return candidates;
  }

  async #directoryChainExists(root: string, target: string): Promise<boolean> {
    const relative = path.relative(root, target);
    if (
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`)
    ) {
      throw new LocatorError("subagent_path_unsafe");
    }
    let current = root;
    for (const component of relative.split(path.sep).filter(Boolean)) {
      if (!isSafeComponent(component)) {
        throw new LocatorError("subagent_path_unsafe");
      }
      current = path.join(current, component);
      let stat: fs.Stats;
      try {
        stat = await this.#fs.lstat(current);
      } catch (error) {
        if (isMissing(error)) return false;
        throw new LocatorError("subagent_path_unsafe");
      }
      if (stat.isSymbolicLink()) {
        throw new LocatorError("subagent_path_unsafe");
      }
      if (!stat.isDirectory()) {
        throw new LocatorError("subagent_non_regular_file");
      }
    }
    return true;
  }

  async #candidateInSubagents(
    root: string,
    subagentsPath: string,
    agentId: string,
  ): Promise<CandidatePath[]> {
    if (!(await this.#directoryChainExists(root, subagentsPath))) return [];
    const canonicalDirectory = await this.#fs.realpath(subagentsPath);
    if (!isInside(root, canonicalDirectory)) {
      throw new LocatorError("subagent_path_unsafe");
    }

    const childPath = path.join(subagentsPath, `agent-${agentId}.jsonl`);
    const sidecarPath = path.join(subagentsPath, `agent-${agentId}.meta.json`);
    const childStat = await this.#safeCandidateStat(childPath);
    const sidecarStat = await this.#safeCandidateStat(sidecarPath);
    if (!childStat && !sidecarStat) return [];
    if (!childStat || !sidecarStat) return [];
    const canonicalChildPath = await this.#fs.realpath(childPath);
    const canonicalSidecarPath = await this.#fs.realpath(sidecarPath);
    if (
      !isInside(root, canonicalChildPath) ||
      !isInside(root, canonicalSidecarPath)
    ) {
      throw new LocatorError("subagent_path_unsafe");
    }
    return [{
      root,
      childPath,
      childExpectedIdentity: { dev: childStat.dev, ino: childStat.ino },
      sidecarPath,
      sidecarExpectedIdentity: { dev: sidecarStat.dev, ino: sidecarStat.ino },
    }];
  }

  async #safeCandidateStat(file: string): Promise<fs.Stats | null> {
    try {
      const stat = await this.#fs.lstat(file);
      if (stat.isSymbolicLink()) {
        throw new LocatorError("subagent_path_unsafe");
      }
      if (!stat.isFile()) {
        throw new LocatorError("subagent_non_regular_file");
      }
      return stat;
    } catch (error) {
      if (error instanceof LocatorError) throw error;
      if (isMissing(error)) return null;
      throw new LocatorError("subagent_path_unsafe");
    }
  }

  async #matchCandidate(
    candidate: CandidatePath,
    parentSessionId: string,
    parentToolUseId: string,
    agentId: string,
  ): Promise<MatchedCandidate | null> {
    const sidecar = await this.#openIdentityFile(
      candidate.root,
      candidate.sidecarPath,
      candidate.sidecarExpectedIdentity,
      SIDECAR_IDENTITY_MAX_BYTES,
    );
    const sidecarIdentity = parseSidecar(sidecar.text, parentToolUseId, agentId);
    if (!sidecarIdentity) {
      await sidecar.handle.close();
      return null;
    }

    let child: OpenedIdentityFile;
    try {
      child = await this.#openIdentityFile(
        candidate.root,
        candidate.childPath,
        candidate.childExpectedIdentity,
        CC_SUBAGENT_IDENTITY_MAX_BYTES,
      );
    } catch (error) {
      await sidecar.handle.close().catch(() => undefined);
      throw error;
    }
    const complete = child.identity.size <= Buffer.byteLength(child.text, "utf8");
    if (!childIdentityMatches(child.text, complete, parentSessionId, agentId)) {
      await Promise.all([
        child.handle.close().catch(() => undefined),
        sidecar.handle.close().catch(() => undefined),
      ]);
      return null;
    }
    return {
      root: candidate.root,
      canonicalChildPath: candidate.childPath,
      childHandle: child.handle,
      childIdentity: child.identity,
      childIdentityDigest: child.digest,
      canonicalSidecarPath: candidate.sidecarPath,
      sidecarHandle: sidecar.handle,
      sidecarIdentity: sidecar.identity,
      sidecarIdentityDigest: sidecar.digest,
      childIdentityText: child.text,
      sidecarWorktreePathDeclared: sidecarIdentity.worktreePathDeclared,
      ...(sidecarIdentity.worktreePath
        ? { sidecarWorktreePath: sidecarIdentity.worktreePath }
        : {}),
    };
  }

  async #validateOriginalPath(
    root: string,
    file: string,
    expectedIdentity: LocalFileIdentity,
  ): Promise<void> {
    const relative = path.relative(root, file);
    if (
      path.isAbsolute(relative) ||
      relative === "" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`)
    ) {
      throw new LocatorError("subagent_path_unsafe");
    }
    const components = relative.split(path.sep).filter(Boolean);
    let rootStat: fs.Stats;
    try {
      rootStat = await this.#fs.lstat(root);
    } catch (error) {
      if (isMissing(error)) throw new LocatorError("workspace_removed");
      throw new LocatorError("subagent_path_unsafe");
    }
    if (rootStat.isSymbolicLink()) {
      throw new LocatorError("subagent_path_unsafe");
    }
    if (!rootStat.isDirectory()) {
      throw new LocatorError("workspace_removed");
    }
    let current = root;
    for (let index = 0; index < components.length; index += 1) {
      const component = components[index]!;
      if (!isSafeComponent(component)) {
        throw new LocatorError("subagent_path_unsafe");
      }
      current = path.join(current, component);
      let stat: fs.Stats;
      try {
        stat = await this.#fs.lstat(current);
      } catch (error) {
        if (isMissing(error)) throw new LocatorError("subagent_source_changed");
        throw new LocatorError("subagent_path_unsafe");
      }
      if (stat.isSymbolicLink()) {
        throw new LocatorError("subagent_path_unsafe");
      }
      const final = index === components.length - 1;
      if (final) {
        if (!stat.isFile()) {
          throw new LocatorError("subagent_non_regular_file");
        }
        if (!matchesExpectedIdentity(stat, expectedIdentity)) {
          throw new LocatorError("subagent_source_changed");
        }
      } else if (!stat.isDirectory()) {
        throw new LocatorError("subagent_non_regular_file");
      }
    }
    let canonical: string;
    try {
      canonical = await this.#fs.realpath(file);
    } catch {
      throw new LocatorError("subagent_path_unsafe");
    }
    if (!isInside(root, canonical)) {
      throw new LocatorError("subagent_path_unsafe");
    }
    let canonicalStat: fs.Stats;
    try {
      canonicalStat = await this.#fs.lstat(canonical);
    } catch (error) {
      if (isMissing(error)) throw new LocatorError("subagent_source_changed");
      throw new LocatorError("subagent_path_unsafe");
    }
    if (
      canonicalStat.isSymbolicLink() ||
      !canonicalStat.isFile() ||
      !matchesExpectedIdentity(canonicalStat, expectedIdentity)
    ) {
      throw new LocatorError("subagent_source_changed");
    }
  }

  async #openIdentityFile(
    root: string,
    file: string,
    expectedIdentity: LocalFileIdentity,
    maxBytes: number,
  ): Promise<OpenedIdentityFile> {
    await this.#validateOriginalPath(root, file, expectedIdentity);
    let handle: FileHandle;
    try {
      handle = await this.#fs.open(file, noFollowReadFlags());
    } catch {
      throw new LocatorError("subagent_path_unsafe");
    }
    try {
      const before = await this.#fs.fileIdentity(handle, file);
      if (
        !before.regular ||
        String(before.dev) !== String(expectedIdentity.dev) ||
        String(before.ino) !== String(expectedIdentity.ino)
      ) {
        throw new LocatorError("subagent_source_changed");
      }
      if (!Number.isSafeInteger(before.size) || before.size < 0) {
        throw new LocatorError("subagent_source_changed");
      }
      const length = Math.min(before.size, maxBytes);
      const buffer = await this.#readBytes(handle, file, length, "identity");
      const after = await this.#fs.fileIdentity(handle, file);
      if (!after.regular || !sameFileIdentity(before, after)) {
        throw new LocatorError("subagent_source_changed");
      }
      await this.#validateOriginalPath(root, file, after);
      return {
        handle,
        identity: before,
        text: buffer.toString("utf8"),
        digest: identityDigest(buffer),
      };
    } catch (error) {
      await handle.close().catch(() => undefined);
      if (error instanceof LocatorError) throw error;
      throw new LocatorError("detail_unavailable");
    }
  }

  async #readBytes(
    handle: FileHandle,
    file: string,
    length: number,
    purpose: "identity" | "body",
  ): Promise<Buffer> {
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const result = await this.#fs.read(
        handle,
        buffer,
        offset,
        length - offset,
        offset,
        { filePath: file, purpose },
      );
      if (
        result.bytesRead <= 0 ||
        result.bytesRead > length - offset
      ) {
        throw new LocatorError("subagent_source_changed");
      }
      offset += result.bytesRead;
    }
    return buffer;
  }

  async #revalidateSidecar(
    candidate: MatchedCandidate,
    parentToolUseId: string,
    agentId: string,
  ): Promise<void> {
    const before = await this.#fs.fileIdentity(
      candidate.sidecarHandle,
      candidate.canonicalSidecarPath,
    );
    if (
      !before.regular ||
      !sameFileIdentity(candidate.sidecarIdentity, before) ||
      before.size > SIDECAR_IDENTITY_MAX_BYTES
    ) {
      throw new LocatorError("subagent_source_changed");
    }
    await this.#validateOriginalPath(
      candidate.root,
      candidate.canonicalSidecarPath,
      before,
    );
    const bytes = await this.#readBytes(
      candidate.sidecarHandle,
      candidate.canonicalSidecarPath,
      before.size,
      "identity",
    );
    const after = await this.#fs.fileIdentity(
      candidate.sidecarHandle,
      candidate.canonicalSidecarPath,
    );
    if (!after.regular || !sameFileIdentity(before, after)) {
      throw new LocatorError("subagent_source_changed");
    }
    await this.#validateOriginalPath(
      candidate.root,
      candidate.canonicalSidecarPath,
      after,
    );
    const text = bytes.toString("utf8");
    if (
      identityDigest(bytes) !== candidate.sidecarIdentityDigest ||
      !parseSidecar(text, parentToolUseId, agentId)
    ) {
      throw new LocatorError("subagent_source_changed");
    }
  }

  async #readVerifiedBody(
    candidate: MatchedCandidate,
    parentSessionId: string,
    agentId: string,
    expectedBodyDigest?: string,
  ): Promise<{ text: string; digest: string }> {
    const before = await this.#fs.fileIdentity(
      candidate.childHandle,
      candidate.canonicalChildPath,
    );
    if (
      !before.regular ||
      !Number.isSafeInteger(before.size) ||
      before.size < 0 ||
      !sameFileIdentity(candidate.childIdentity, before) ||
      before.size > CHILD_BODY_MAX_BYTES
    ) {
      throw new LocatorError("subagent_source_changed");
    }
    await this.#validateOriginalPath(
      candidate.root,
      candidate.canonicalChildPath,
      before,
    );
    const body = await this.#readBytes(
      candidate.childHandle,
      candidate.canonicalChildPath,
      before.size,
      "body",
    );
    const after = await this.#fs.fileIdentity(
      candidate.childHandle,
      candidate.canonicalChildPath,
    );
    if (!after.regular || !sameFileIdentity(before, after)) {
      throw new LocatorError("subagent_source_changed");
    }
    await this.#validateOriginalPath(
      candidate.root,
      candidate.canonicalChildPath,
      after,
    );
    const identityBytes = body.subarray(
      0,
      Math.min(body.byteLength, CC_SUBAGENT_IDENTITY_MAX_BYTES),
    );
    const digest = identityDigest(body);
    const text = body.toString("utf8");
    if (
      identityDigest(identityBytes) !== candidate.childIdentityDigest ||
      (expectedBodyDigest !== undefined && digest !== expectedBodyDigest) ||
      !childIdentityMatches(
        text,
        true,
        parentSessionId,
        agentId,
        Number.MAX_SAFE_INTEGER,
      )
    ) {
      throw new LocatorError("subagent_source_changed");
    }
    return { text, digest };
  }
}
