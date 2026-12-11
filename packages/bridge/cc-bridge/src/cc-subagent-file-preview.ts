import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  ccSubagentEntryCwd,
  recognizeCCSubagentEntryPaths,
  verifyCCSubagentWorkspaceAuthority,
  type CCSubagentEntryAuthority,
  type CCSubagentWorkspaceAuthority,
} from "./cc-subagent-entry-authority.js";
import { inspectCompleteSubagentFile, type GenerationManifest } from "./cc-subagent-manifest.js";
import type { CCSubagentRegistry } from "./cc-subagent-registry.js";
import {
  createCCSubagentEntryProjector,
  mergeCCSubagentEntries,
  type CCSubagentEntry,
} from "./cc-subagent-window.js";
import type {
  CCSubagentFilePreviewError,
  CCSubagentFilePreviewPayload,
  CCSubagentRpcError,
  OwnershipFence,
} from "./protocol.js";

export type CCSubagentFilePreviewRequestCore = {
  ownership: OwnershipFence;
  parentHandle: string;
  childHandle: string;
  cardAnchor: string;
  toolUseId: string;
  resetEpoch: number;
  generation: string;
  absoluteIndex: number;
  entryIdentity: string;
  pathOrdinal: number;
};

export type CCSubagentFilePreviewContext = {
  registry: Pick<
    CCSubagentRegistry,
    "lookupParent" | "lookupChild" | "cardAnchor"
  >;
  manifest: GenerationManifest;
  entryAuthority: CCSubagentEntryAuthority | null;
  maxBytes?: number;
  yieldToEventLoop?: () => Promise<void>;
};

const DEFAULT_MAX_BYTES = 512 * 1024;
const MAX_MAX_BYTES = 64 * 1024 * 1024;
const CHILD_PARSE_YIELD_BYTES = 256 * 1024;
const TEXT_EXTENSIONS = new Set([
  ".c", ".cc", ".cpp", ".css", ".csv", ".go", ".h", ".hpp", ".html",
  ".java", ".js", ".json", ".jsx", ".kt", ".log", ".m", ".md", ".mm",
  ".py", ".rb", ".rs", ".sh", ".sql", ".swift", ".toml", ".ts", ".tsx",
  ".txt", ".xml", ".yaml", ".yml",
]);
const IMAGE_MIME = new Map([
  [".gif", "image/gif"],
  [".heic", "image/heic"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);

function failure(error: CCSubagentRpcError): CCSubagentFilePreviewPayload {
  return { ok: false, error };
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`))
  );
}

function rawLines(snapshot: ReturnType<typeof inspectCompleteSubagentFile>): string[] {
  if (snapshot.completeByteLength === 0) return [];
  return snapshot.completeBytes
    .subarray(0, snapshot.completeByteLength - 1)
    .toString("utf8")
    .split("\n");
}

async function projectChildLines(
  lines: readonly string[],
  yieldToEventLoop: () => Promise<void>,
): Promise<CCSubagentEntry[]> {
  const projector = createCCSubagentEntryProjector();
  let projected: CCSubagentEntry[] = [];
  let chunk: string[] = [];
  let chunkBytes = 0;
  const flush = (): void => {
    if (chunk.length === 0) return;
    projected = mergeCCSubagentEntries(
      projected,
      projector.projectLines(chunk, projected.length),
    );
    chunk = [];
    chunkBytes = 0;
  };
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (chunkBytes + lineBytes >= CHILD_PARSE_YIELD_BYTES) {
      flush();
      await yieldToEventLoop();
    }
    chunk.push(line);
    chunkBytes += lineBytes;
  }
  flush();
  return projected;
}

function defaultYieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function stripLineLocation(raw: string): string {
  const fragment = raw.indexOf("#");
  const withoutFragment = fragment >= 0 ? raw.slice(0, fragment) : raw;
  const match = withoutFragment.match(/^(.*):(\d+)(?::\d+)?$/);
  return match?.[1] || withoutFragment;
}

type PinnedWorkspace = {
  root: string;
  handle: fsp.FileHandle;
  identity: fs.BigIntStats;
};

function sameWorkspaceMetadata(
  left: fs.BigIntStats,
  right: fs.BigIntStats,
): boolean {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs;
}

function matchesPersistedWorkspace(
  authority: CCSubagentWorkspaceAuthority,
  stat: fs.BigIntStats,
): boolean {
  return stat.isDirectory() &&
    String(stat.dev) === authority.dev &&
    String(stat.ino) === authority.ino &&
    (authority.mode === undefined || String(stat.mode) === authority.mode) &&
    (authority.mtimeNs === undefined || String(stat.mtimeNs) === authority.mtimeNs) &&
    (authority.ctimeNs === undefined || String(stat.ctimeNs) === authority.ctimeNs);
}

async function pinnedWorkspace(
  authority: CCSubagentWorkspaceAuthority,
): Promise<{ ok: true; workspace: PinnedWorkspace } | {
  ok: false;
  error: CCSubagentFilePreviewError;
}> {
  let handle: fsp.FileHandle | undefined;
  try {
    const resolved = path.resolve(authority.root);
    const pathBefore = await fsp.lstat(resolved, { bigint: true });
    if (pathBefore.isSymbolicLink() || !matchesPersistedWorkspace(authority, pathBefore)) {
      return { ok: false, error: "workspace_removed" };
    }
    handle = await fsp.open(
      resolved,
      fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) |
        (fs.constants.O_NOFOLLOW ?? 0),
    );
    const descriptor = await handle.stat({ bigint: true });
    const canonical = await fsp.realpath(resolved);
    const pathAfter = await fsp.lstat(resolved, { bigint: true });
    if (
      canonical !== resolved ||
      !matchesPersistedWorkspace(authority, descriptor) ||
      !sameWorkspaceMetadata(pathBefore, descriptor) ||
      !sameWorkspaceMetadata(descriptor, pathAfter)
    ) {
      return { ok: false, error: "workspace_removed" };
    }
    const workspace = { root: resolved, handle, identity: descriptor };
    handle = undefined;
    return { ok: true, workspace };
  } catch {
    return { ok: false, error: "workspace_removed" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function workspaceStillPinned(workspace: PinnedWorkspace): Promise<boolean> {
  try {
    const descriptor = await workspace.handle.stat({ bigint: true });
    const pathStat = await fsp.lstat(workspace.root, { bigint: true });
    return !pathStat.isSymbolicLink() &&
      pathStat.isDirectory() &&
      await fsp.realpath(workspace.root) === workspace.root &&
      sameWorkspaceMetadata(workspace.identity, descriptor) &&
      sameWorkspaceMetadata(descriptor, pathStat);
  } catch {
    return false;
  }
}

function previewKind(file: string): {
  kind: "text" | "image" | "pdf" | "binary";
  mimeType: string;
} {
  const extension = path.extname(file).toLowerCase();
  if (TEXT_EXTENSIONS.has(extension)) return { kind: "text", mimeType: extension === ".txt" ? "text/plain" : "text/plain" };
  const imageMime = IMAGE_MIME.get(extension);
  if (imageMime) return { kind: "image", mimeType: imageMime };
  if (extension === ".pdf") return { kind: "pdf", mimeType: "application/pdf" };
  return { kind: "binary", mimeType: "application/octet-stream" };
}

function sameFile(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs;
}

async function assertNoSymlinkComponents(root: string, target: string): Promise<boolean> {
  const relative = path.relative(root, target);
  if (!isInside(root, target) || relative === "") return false;
  let current = root;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      const stat = await fsp.lstat(current);
      if (stat.isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function openAuthorizedPreview(
  workspace: PinnedWorkspace,
  target: string,
  maxBytes: number,
): Promise<CCSubagentFilePreviewPayload> {
  if (!isInside(workspace.root, target) ||
      !(await assertNoSymlinkComponents(workspace.root, target))) {
    return failure("file_access_denied");
  }
  let handle: fsp.FileHandle | undefined;
  try {
    const pathBefore = await fsp.lstat(target, { bigint: true });
    if (pathBefore.isSymbolicLink()) return failure("file_access_denied");
    if (!pathBefore.isFile()) return failure("unsupported_file_type");
    if (!(await workspaceStillPinned(workspace))) {
      return failure("workspace_removed");
    }
    const relative = path.relative(workspace.root, target);
    const openPath = process.platform === "linux"
      ? path.posix.join("/proc/self/fd", String(workspace.handle.fd), ...relative.split(path.sep))
      : target;
    handle = await fsp.open(
      openPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
    );
    if (!(await workspaceStillPinned(workspace))) {
      return failure("workspace_removed");
    }
    const descriptorBefore = await handle.stat({ bigint: true });
    const canonical = await fsp.realpath(target);
    const pathAfterOpen = await fsp.lstat(target, { bigint: true });
    if (
      canonical !== target ||
      !descriptorBefore.isFile() ||
      !sameFile(pathBefore, descriptorBefore) ||
      !sameFile(descriptorBefore, pathAfterOpen) ||
      descriptorBefore.size > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      return failure("file_changed");
    }
    const sizeBytes = Number(descriptorBefore.size);
    const cap = Math.max(1, Math.min(maxBytes, MAX_MAX_BYTES));
    const buffer = Buffer.alloc(Math.min(sizeBytes, cap));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const descriptorAfter = await handle.stat({ bigint: true });
    const pathAfterRead = await fsp.lstat(target, { bigint: true });
    if (!(await workspaceStillPinned(workspace))) {
      return failure("workspace_removed");
    }
    if (
      !sameFile(descriptorBefore, descriptorAfter) ||
      !sameFile(descriptorAfter, pathAfterRead)
    ) {
      return failure("file_changed");
    }
    const bytes = buffer.subarray(0, bytesRead);
    const type = previewKind(target);
    const common = {
      ok: true,
      name: path.basename(target),
      kind: type.kind,
      mimeType: type.mimeType,
      sizeBytes,
      truncated: sizeBytes > bytesRead,
    } as const;
    return type.kind === "text"
      ? { ...common, text: bytes.toString("utf8") }
      : { ...common, contentBase64: bytes.toString("base64") };
  } catch (error) {
    if (!(await workspaceStillPinned(workspace))) {
      return failure("workspace_removed");
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return failure("file_not_found");
    if (code === "ELOOP") return failure("file_access_denied");
    return failure("file_access_denied");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Reopens the registry-bound child and authoritative raw entry. The request
 * never supplies a path or cwd; both are recovered and revalidated locally.
 */
export async function readCCSubagentFilePreview(
  request: CCSubagentFilePreviewRequestCore,
  context: CCSubagentFilePreviewContext,
): Promise<CCSubagentFilePreviewPayload> {
  const parent = context.registry.lookupParent(request.parentHandle);
  if (!parent.ok) return failure(parent.error);
  const child = context.registry.lookupChild(request.childHandle);
  if (!child.ok) return failure(child.error);
  if (
    child.binding.parentHandle !== request.parentHandle ||
    child.binding.parentToolUseId !== request.toolUseId ||
    context.registry.cardAnchor(
      request.parentHandle,
      child.binding.parentToolUseId,
    ) !== request.cardAnchor
  ) {
    return failure("subagent_identity_conflict");
  }
  if (
    request.resetEpoch !== context.manifest.resetEpoch ||
    request.generation !== context.manifest.generation ||
    !Number.isSafeInteger(request.absoluteIndex) ||
    request.absoluteIndex < 0 ||
    !Number.isSafeInteger(request.pathOrdinal) ||
    request.pathOrdinal < 0
  ) {
    return failure("subagent_entry_conflict");
  }

  if (
    child.binding.workspaceAuthorityState === "declared_unavailable"
  ) {
    return failure("workspace_removed");
  }
  if (
    child.binding.workspaceAuthority !== undefined ||
    child.binding.workspaceRootIdentity !== undefined
  ) {
    if (
      !child.binding.workspaceAuthority ||
      !child.binding.workspaceRootIdentity ||
      !verifyCCSubagentWorkspaceAuthority(
        child.binding.workspaceAuthority,
        {
          root: child.binding.workspaceAuthority,
          ...child.binding.workspaceRootIdentity,
        },
      )
    ) {
      return failure("workspace_removed");
    }
  }

  let snapshot: ReturnType<typeof inspectCompleteSubagentFile>;
  try {
    snapshot = inspectCompleteSubagentFile(child.binding.canonicalChildPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return failure(code === "ENOENT" || code === "ENOTDIR"
      ? "workspace_removed"
      : "detail_unavailable");
  }
  if (
    snapshot.sourceFileIdentity !== context.manifest.sourceFileIdentity ||
    snapshot.completeByteLength !== context.manifest.completeByteLength ||
    snapshot.completePrefixDigest !== context.manifest.completePrefixDigest
  ) {
    return failure("subagent_entry_conflict");
  }
  const lines = rawLines(snapshot);
  const entries = await projectChildLines(
    lines,
    context.yieldToEventLoop ?? defaultYieldToEventLoop,
  );
  const entry = entries[request.absoluteIndex];
  if (!entry || entry.entryIdentity !== request.entryIdentity) {
    return failure("subagent_entry_conflict");
  }
  const paths = recognizeCCSubagentEntryPaths(entry);
  const rawPath = paths[request.pathOrdinal];
  if (!rawPath) return failure("subagent_entry_conflict");

  const decodedPath = stripLineLocation(rawPath.trim());
  if (!decodedPath || /^[A-Za-z][A-Za-z0-9+.-]+:/.test(decodedPath)) {
    return failure("entry_path_mismatch");
  }
  const cwd = ccSubagentEntryCwd(entries, request.absoluteIndex);
  if (!path.isAbsolute(decodedPath) && !cwd) {
    return failure("relative_path_context_missing");
  }
  const authority = context.entryAuthority;
  if (!authority) return failure("file_access_denied");
  if (
    authority.childHandle !== request.childHandle ||
    authority.generation !== request.generation ||
    authority.absoluteIndex !== request.absoluteIndex ||
    authority.entryIdentity !== request.entryIdentity
  ) {
    return failure("subagent_entry_conflict");
  }
  const pinned = await pinnedWorkspace(authority);
  if (!pinned.ok) return failure(pinned.error);
  try {
    if (cwd && !isInside(pinned.workspace.root, path.resolve(cwd))) {
      return failure("file_access_denied");
    }
    const target = path.isAbsolute(decodedPath)
      ? path.normalize(decodedPath)
      : path.resolve(cwd!, decodedPath);
    if (!isInside(pinned.workspace.root, target)) return failure("file_access_denied");
    return await openAuthorizedPreview(
      pinned.workspace,
      target,
      context.maxBytes ?? DEFAULT_MAX_BYTES,
    );
  } finally {
    await pinned.workspace.handle.close().catch(() => undefined);
  }
}
