import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type {
  FilePreview,
  FilePreviewEntry,
  FilePreviewFamily,
  FilePreviewKind,
} from "./types.js";

export type ReadFilePreviewInput = {
  path: string;
  cwd?: string;
  /** Set by the workspace-confined readers: `path` is an already verified
   * real path inside this root. The file is opened without following a
   * final symlink and re-verified on the open handle. */
  confinedRoot?: string;
  maxBytes?: number;
  dirLimit?: number;
  archiveLimit?: number;
  metadataOnly?: boolean;
};

export type StreamFilePreviewInput = {
  path: string;
  cwd?: string;
  /** See `ReadFilePreviewInput.confinedRoot`. */
  confinedRoot?: string;
  sourceFingerprint: string;
  maxBytes?: number;
  signal?: AbortSignal;
  onBegin?: (metadata: StreamFilePreviewMetadata) => void | Promise<void>;
  onChunk: (sequence: number, content: Buffer) => Promise<void>;
};

export type CursorReadFilePreviewInput = Omit<ReadFilePreviewInput, "cwd"> & {
  workspaceRoot: string;
};

export type CursorStreamFilePreviewInput = Omit<
  StreamFilePreviewInput,
  "cwd"
> & {
  workspaceRoot: string;
};

/** A phone-initiated read of the open conversation's workspace. */
export type WorkspaceReadFilePreviewInput = Omit<ReadFilePreviewInput, "cwd" | "confinedRoot"> & {
  workspaceRoot?: string;
};
export type WorkspaceStreamFilePreviewInput = Omit<StreamFilePreviewInput, "cwd" | "confinedRoot"> & {
  workspaceRoot?: string;
};

export type StreamFilePreviewMetadata = {
  name: string;
  mimeType: string;
  sizeBytes: number;
};

export type StreamFilePreviewResult = StreamFilePreviewMetadata & {
  bytesSent: number;
};

export class FilePreviewStreamError extends Error {
  readonly name = "FilePreviewStreamError";

  constructor(readonly code: string) {
    super(code);
  }
}

const DEFAULT_MAX_BYTES = 512 * 1024;
const MAX_INLINE_BYTES = 64 * 1024 * 1024;
export const FILE_STREAM_CHUNK_BYTES = 512 * 1024;
export const MAX_FILE_STREAM_BYTES = 1024 * 1024 * 1024;
const DEFAULT_DIR_LIMIT = 100;
const DEFAULT_ARCHIVE_LIMIT = 100;
const MAX_ARCHIVE_LIMIT = 500;
const MAX_CENTRAL_DIRECTORY_BYTES = 4 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".webp": "image/webp",
};

const TEXT_MIME: Record<string, string> = {
  ".c": "text/x-c",
  ".cc": "text/x-c++",
  ".cpp": "text/x-c++",
  ".css": "text/css",
  ".csv": "text/csv",
  ".go": "text/x-go",
  ".h": "text/x-c",
  ".hpp": "text/x-c++",
  ".htm": "text/html",
  ".html": "text/html",
  ".java": "text/x-java-source",
  ".js": "text/javascript",
  ".json": "application/json",
  ".jsx": "text/javascript",
  ".kt": "text/x-kotlin",
  ".log": "text/plain",
  ".m": "text/x-objective-c",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".mdx": "text/markdown",
  ".mm": "text/x-objective-c++",
  ".py": "text/x-python",
  ".rb": "text/x-ruby",
  ".rs": "text/x-rust",
  ".sh": "text/x-shellscript",
  ".sql": "application/sql",
  ".swift": "text/x-swift",
  ".toml": "application/toml",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".txt": "text/plain",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
};

const DOCUMENT_MIME: Record<string, string> = {
  ".csv": "text/csv",
  ".doc": "application/msword",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".key": "application/vnd.apple.keynote",
  ".numbers": "application/vnd.apple.numbers",
  ".pages": "application/vnd.apple.pages",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".rtf": "application/rtf",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".zip": "application/zip",
};

const AUDIO_MIME: Record<string, string> = {
  ".aac": "audio/aac",
  ".aiff": "audio/aiff",
  ".caf": "audio/x-caf",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

const VIDEO_MIME: Record<string, string> = {
  ".m4v": "video/x-m4v",
  ".mov": "video/quicktime",
  ".mp4": "video/mp4",
};

const SPECIAL_MIME: Record<string, string> = {
  ".epub": "application/epub+zip",
  ".usdz": "model/vnd.usdz+zip",
};

export async function readFilePreview(
  input: ReadFilePreviewInput,
): Promise<FilePreview> {
  const parsed = resolvePreviewTarget(input.path, input.cwd);
  if ("error" in parsed) {
    return errorPreview(
      input.path,
      parsed.resolvedPath,
      parsed.kind,
      parsed.error,
    );
  }

  let stat;
  try {
    stat = input.confinedRoot
      ? await fs.lstat(parsed.resolvedPath)
      : await fs.stat(parsed.resolvedPath);
  } catch (err) {
    return errorPreview(
      input.path,
      parsed.resolvedPath,
      "missing",
      nodeFileError(err),
      parsed.lineStart,
    );
  }

  const common = {
    path: input.path,
    resolvedPath: parsed.resolvedPath,
    name: path.basename(parsed.resolvedPath),
    sizeBytes: stat.size,
    mtimeMs: stat.mtimeMs,
    lineStart: parsed.lineStart,
    sourceFingerprint: sourceFingerprint(
      parsed.resolvedPath,
      stat.size,
      stat.mtimeMs,
    ),
  };

  if (stat.isDirectory()) {
    try {
      const names = await fs.readdir(parsed.resolvedPath);
      const sortedNames = names.sort((a, b) =>
        a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }),
      );
      const entries = (
        await Promise.all(
          sortedNames
            .slice(0, input.dirLimit ?? DEFAULT_DIR_LIMIT)
            .map(async (name) => {
              const childPath = path.join(parsed.resolvedPath, name);
              try {
                const child = await fs.stat(childPath);
                return {
                  name,
                  path: childPath,
                  kind: child.isDirectory()
                    ? ("directory" as const)
                    : ("file" as const),
                };
              } catch {
                return null;
              }
            }),
        )
      )
        .filter((entry) => entry != null)
        .sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
          return a.name.localeCompare(b.name, undefined, {
            numeric: true,
            sensitivity: "base",
          });
        });
      return {
        ...common,
        kind: "directory",
        family: "directory",
        mimeType: "inode/directory",
        entries,
        truncated: names.length > entries.length,
      };
    } catch (err) {
      return {
        ...common,
        kind: "directory",
        family: "directory",
        mimeType: "inode/directory",
        entries: [],
        error: nodeFileError(err),
      };
    }
  }

  if (!stat.isFile() || (input.confinedRoot && stat.isSymbolicLink())) {
    return {
      ...common,
      kind: "unsupported",
      family: "unsupported",
      mimeType: "application/octet-stream",
      error: "unsupported_file_type",
    };
  }

  const maxBytes = requestedMaxBytes(input.maxBytes);
  const kind = kindForPath(parsed.resolvedPath);
  const family = familyForPath(parsed.resolvedPath, kind);
  const mimeType = mimeTypeForPath(parsed.resolvedPath, kind);
  if (family === "archive" && input.metadataOnly) {
    try {
      const archive = await readZipEntries(
        parsed.resolvedPath,
        stat.size,
        requestedArchiveLimit(input.archiveLimit),
      );
      return {
        ...common,
        kind,
        family,
        mimeType,
        entries: archive.entries,
        truncated: archive.truncated,
      };
    } catch {
      return {
        ...common,
        kind,
        family,
        mimeType,
        entries: [],
        truncated: false,
        error: "invalid_archive",
      };
    }
  }
  if (input.metadataOnly) {
    return {
      ...common,
      kind,
      family,
      mimeType,
      truncated: false,
    };
  }
  const overLimit = stat.size > maxBytes;

  if (overLimit && kind !== "text") {
    return {
      ...common,
      kind,
      family,
      mimeType,
      truncated: true,
    };
  }

  let buffer: Buffer;
  try {
    buffer = await readCapped(parsed.resolvedPath, maxBytes, input.confinedRoot);
  } catch (err) {
    return errorPreview(input.path, parsed.resolvedPath, "unsupported", nodeFileError(err), parsed.lineStart);
  }
  const truncated = stat.size > buffer.length;

  if (kind === "text" || (family === "binary" && isLikelyText(buffer))) {
    return {
      ...common,
      kind: "text",
      family: family === "binary" ? "text" : family,
      mimeType: kind === "text" ? mimeType : "text/plain",
      text: buffer.toString("utf8"),
      truncated,
    };
  }

  return {
    ...common,
    kind,
    family,
    mimeType,
    contentBase64: buffer.toString("base64"),
    truncated,
  };
}

export async function streamFilePreview(
  input: StreamFilePreviewInput,
): Promise<StreamFilePreviewResult> {
  const parsed = resolvePreviewTarget(input.path, input.cwd);
  if ("error" in parsed) throw new FilePreviewStreamError(parsed.error);
  throwIfAborted(input.signal);

  let handle;
  try {
    handle = await openConfined(parsed.resolvedPath, input.confinedRoot);
  } catch (error) {
    throw new FilePreviewStreamError(
      (error as NodeJS.ErrnoException)?.code === "outside_workspace" ? "outside_workspace" : nodeFileError(error));
  }

  try {
    const initial = await handle.stat();
    if (!initial.isFile()) {
      throw new FilePreviewStreamError("unsupported_file_type");
    }
    if (
      sourceFingerprint(parsed.resolvedPath, initial.size, initial.mtimeMs) !==
      input.sourceFingerprint
    ) {
      throw new FilePreviewStreamError("file_changed");
    }
    const maxBytes = requestedStreamBytes(input.maxBytes);
    if (initial.size > maxBytes) {
      throw new FilePreviewStreamError("file_too_large");
    }

    const kind = kindForPath(parsed.resolvedPath);
    const metadata = {
      name: path.basename(parsed.resolvedPath),
      mimeType: mimeTypeForPath(parsed.resolvedPath, kind),
      sizeBytes: initial.size,
    };
    await input.onBegin?.(metadata);

    let bytesSent = 0;
    let sequence = 0;
    while (bytesSent < initial.size) {
      throwIfAborted(input.signal);
      const size = Math.min(FILE_STREAM_CHUNK_BYTES, initial.size - bytesSent);
      const buffer = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(buffer, 0, size, bytesSent);
      if (bytesRead === 0) throw new FilePreviewStreamError("file_changed");
      await input.onChunk(sequence, buffer.subarray(0, bytesRead));
      throwIfAborted(input.signal);
      bytesSent += bytesRead;
      sequence += 1;
    }

    const final = await handle.stat();
    if (
      final.size !== initial.size ||
      final.mtimeMs !== initial.mtimeMs ||
      sourceFingerprint(parsed.resolvedPath, final.size, final.mtimeMs) !==
        input.sourceFingerprint
    ) {
      throw new FilePreviewStreamError("file_changed");
    }
    return { ...metadata, bytesSent };
  } finally {
    await handle.close();
  }
}

/**
 * Cursor requests are remotely initiated, so unlike the legacy CC preview
 * API they are constrained to the ACP session's verified workspace. Both the
 * lexical path and the current real path are checked to block `..`, absolute
 * outside paths, and symlink escapes before any content is read.
 */
export async function readCursorFilePreview(
  input: CursorReadFilePreviewInput,
): Promise<FilePreview> {
  const boundary = await resolveCursorWorkspaceTarget(
    input.path,
    input.workspaceRoot,
  );
  if (!boundary.ok) return outsideWorkspacePreview(input.path, boundary.path);
  const { workspaceRoot: _workspaceRoot, ...previewInput } = input;
  const preview = await readFilePreview({
    ...previewInput,
    path: boundary.path,
    cwd: boundary.root,
  });
  if (preview.kind !== "directory" || !preview.entries) return preview;
  const allowedEntries = (
    await Promise.all(
      preview.entries.map(async (entry) => {
        try {
          const realEntry = await fs.realpath(entry.path);
          return isWithinRoot(boundary.root, realEntry) ? entry : null;
        } catch {
          return null;
        }
      }),
    )
  ).filter((entry): entry is FilePreviewEntry => entry !== null);
  return {
    ...preview,
    entries: allowedEntries,
    truncated: preview.truncated || allowedEntries.length !== preview.entries.length,
  };
}

export async function streamCursorFilePreview(
  input: CursorStreamFilePreviewInput,
): Promise<StreamFilePreviewResult> {
  const boundary = await resolveCursorWorkspaceTarget(
    input.path,
    input.workspaceRoot,
  );
  if (!boundary.ok) throw new FilePreviewStreamError("outside_workspace");
  const { workspaceRoot: _workspaceRoot, ...streamInput } = input;
  return streamFilePreview({
    ...streamInput,
    path: boundary.path,
    cwd: boundary.root,
  });
}

/**
 * Opens `filePath` for reading. Under a confined root the final component is
 * never followed (O_NOFOLLOW) and the open handle must be the same file as the
 * current real path inside the root, so a path swapped between the boundary
 * check and the open is refused.
 */
async function openConfined(filePath: string, confinedRoot?: string) {
  if (!confinedRoot) return fs.open(filePath, "r");
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const [opened, real] = await Promise.all([handle.stat(), fs.realpath(filePath)]);
    const current = await fs.stat(real);
    if (!isWithinRoot(confinedRoot, real) || opened.dev !== current.dev || opened.ino !== current.ino) {
      throw Object.assign(new Error("outside_workspace"), { code: "outside_workspace" });
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * Phone-initiated reads of a conversation's files (`cc_read_file`,
 * `cc_file_stream_start`) are confined to its workspace: a missing workspace
 * is refused (no home fallback), `~` and `..` are refused, absolute paths
 * and file URLs must resolve inside the root, and a symlink whose real path
 * leaves the root is refused. The verified real path is what gets opened.
 */
export async function readWorkspaceFilePreview(
  input: WorkspaceReadFilePreviewInput,
): Promise<FilePreview> {
  const { workspaceRoot, ...rest } = input;
  const boundary = await resolveWorkspaceTarget(input.path, workspaceRoot, true);
  if (!boundary.ok) return outsideWorkspacePreview(input.path, boundary.path, boundary.error);
  const preview = await readFilePreview({ ...rest, path: boundary.path, cwd: boundary.root, confinedRoot: boundary.root });
  return preview.kind === "directory" && preview.entries ? confineEntries(boundary.root, preview) : preview;
}

export async function streamWorkspaceFilePreview(
  input: WorkspaceStreamFilePreviewInput,
): Promise<StreamFilePreviewResult> {
  const { workspaceRoot, ...rest } = input;
  const boundary = await resolveWorkspaceTarget(input.path, workspaceRoot, true);
  if (!boundary.ok) throw new FilePreviewStreamError(boundary.error);
  return streamFilePreview({ ...rest, path: boundary.path, cwd: boundary.root, confinedRoot: boundary.root });
}

async function confineEntries(root: string, preview: FilePreview): Promise<FilePreview> {
  const entries = preview.entries ?? [];
  const allowed = (
    await Promise.all(entries.map(async (entry) => {
      try {
        return isWithinRoot(root, await fs.realpath(entry.path)) ? entry : null;
      } catch {
        return null;
      }
    }))
  ).filter((entry): entry is FilePreviewEntry => entry !== null);
  return { ...preview, entries: allowed, truncated: preview.truncated || allowed.length !== entries.length };
}

type CursorWorkspaceBoundary =
  | { ok: true; root: string; path: string }
  | { ok: false; path: string; error: string };

async function resolveCursorWorkspaceTarget(
  requestedPath: string,
  workspaceRoot: string,
): Promise<CursorWorkspaceBoundary> {
  return resolveWorkspaceTarget(requestedPath, workspaceRoot, false);
}

/** `strict`: also refuse `~`, `..` segments and a missing/relative root. */
async function resolveWorkspaceTarget(
  requestedPath: string,
  workspaceRoot: string | undefined,
  strict: boolean,
): Promise<CursorWorkspaceBoundary> {
  if (!workspaceRoot || (strict && !path.isAbsolute(workspaceRoot))) {
    return { ok: false, path: "", error: "missing_workspace" };
  }
  if (strict) {
    const trimmed = requestedPath.trim();
    const segments = trimmed.split(/[\\/]/);
    if (trimmed.startsWith("~") || segments.includes("..") ||
        /%2e%2e/i.test(trimmed)) {
      return { ok: false, path: "", error: "outside_workspace" };
    }
  }
  let root: string;
  try {
    root = await fs.realpath(workspaceRoot);
  } catch {
    return { ok: false, path: requestedPath, error: strict ? "missing_workspace" : "outside_workspace" };
  }
  const parsed = resolvePreviewTarget(requestedPath, root);
  if ("error" in parsed) return { ok: false, path: parsed.resolvedPath, error: "outside_workspace" };
  // An absolute path written against the workspace as named (for example
  // /tmp/x while its real path is /private/tmp/x) is the same location.
  const named = path.resolve(workspaceRoot);
  if (!isWithinRoot(root, parsed.resolvedPath) && named !== root && isWithinRoot(named, parsed.resolvedPath)) {
    parsed.resolvedPath = path.join(root, path.relative(named, parsed.resolvedPath));
  }
  if (!isWithinRoot(root, parsed.resolvedPath)) {
    return { ok: false, path: parsed.resolvedPath, error: "outside_workspace" };
  }
  try {
    const realTarget = await fs.realpath(parsed.resolvedPath);
    if (!isWithinRoot(root, realTarget)) {
      return { ok: false, path: parsed.resolvedPath, error: "outside_workspace" };
    }
    // Read the verified target itself, not the original symlink path. This
    // closes the check/use gap where a symlink could be retargeted after the
    // boundary check but before readFilePreview opens it.
    return { ok: true, root, path: realTarget };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return { ok: false, path: parsed.resolvedPath, error: "outside_workspace" };
    }
  }
  return { ok: true, root, path: parsed.resolvedPath };
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

function outsideWorkspacePreview(
  requestedPath: string,
  resolvedPath: string,
  error = "outside_workspace",
): FilePreview {
  return {
    path: requestedPath,
    resolvedPath,
    name: resolvedPath ? path.basename(resolvedPath) : "",
    kind: "unsupported",
    family: "unsupported",
    mimeType: "application/octet-stream",
    sizeBytes: 0,
    mtimeMs: 0,
    error,
  };
}

type ResolvedTarget =
  | { resolvedPath: string; lineStart?: number }
  | {
      error: string;
      kind: "unsupported";
      resolvedPath: string;
    };

function resolvePreviewTarget(raw: string, cwd?: string): ResolvedTarget {
  let target = raw.trim();
  if (target.startsWith("<") && target.endsWith(">") && target.length >= 2) {
    target = target.slice(1, -1).trim();
  }
  if (!target) {
    return { error: "missing_path", kind: "unsupported", resolvedPath: "" };
  }

  const fragmentLine = lineFromFragment(target);
  target = target.split("#", 1)[0];

  let decodedTarget = target;
  let lineStart = fragmentLine;
  const suffixed = stripLineSuffix(decodedTarget);
  decodedTarget = suffixed.path;
  lineStart = lineStart ?? suffixed.lineStart;

  const scheme = schemeOf(decodedTarget);
  if (scheme && scheme !== "file") {
    return {
      error: "unsupported_scheme",
      kind: "unsupported",
      resolvedPath: decodedTarget,
    };
  }

  if (scheme === "file") {
    try {
      const url = new URL(decodedTarget);
      decodedTarget = decodeURIComponent(url.pathname);
    } catch {
      return {
        error: "invalid_file_url",
        kind: "unsupported",
        resolvedPath: decodedTarget,
      };
    }
  } else {
    decodedTarget = decodedTarget.replace(/^~(?=$|\/)/, os.homedir());
    decodedTarget = decodedTarget.replace(/%([0-9a-fA-F]{2})/g, (_m, hex) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  }

  const base = cwd && path.isAbsolute(cwd) ? cwd : os.homedir();
  const resolvedPath = path.isAbsolute(decodedTarget)
    ? path.normalize(decodedTarget)
    : path.resolve(base, decodedTarget);
  return { resolvedPath, lineStart };
}

function lineFromFragment(target: string): number | undefined {
  const idx = target.indexOf("#");
  if (idx < 0) return undefined;
  const fragment = target.slice(idx + 1);
  const match = fragment.match(/(?:^|[^\d])L?(\d+)(?:$|[^\d])/i);
  if (!match) return undefined;
  const line = Number.parseInt(match[1], 10);
  return Number.isFinite(line) && line > 0 ? line : undefined;
}

function stripLineSuffix(target: string): { path: string; lineStart?: number } {
  const match = target.match(/^(.*):(\d+)(?::\d+)?$/);
  if (!match || !match[1]) return { path: target };
  const line = Number.parseInt(match[2], 10);
  return {
    path: match[1],
    lineStart: Number.isFinite(line) && line > 0 ? line : undefined,
  };
}

function schemeOf(target: string): string | null {
  // A single letter before ":" is a Windows drive (C:\... / C:/...), not a URL
  // scheme — real schemes (file:, http:, vscode:) are all 2+ chars.
  const match = target.match(/^([a-z][a-z0-9+.-]+):/i);
  return match ? match[1].toLowerCase() : null;
}

function requestedMaxBytes(value: number | undefined): number {
  if (!Number.isFinite(value ?? NaN)) return DEFAULT_MAX_BYTES;
  return Math.max(1, Math.min(Math.floor(value!), MAX_INLINE_BYTES));
}

function requestedStreamBytes(value: number | undefined): number {
  if (!Number.isFinite(value ?? NaN)) return MAX_FILE_STREAM_BYTES;
  return Math.max(1, Math.min(Math.floor(value!), MAX_FILE_STREAM_BYTES));
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new FilePreviewStreamError("cancelled");
}

function requestedArchiveLimit(value: number | undefined): number {
  if (!Number.isFinite(value ?? NaN)) return DEFAULT_ARCHIVE_LIMIT;
  return Math.max(1, Math.min(Math.floor(value!), MAX_ARCHIVE_LIMIT));
}

async function readCapped(filePath: string, maxBytes: number, confinedRoot?: string): Promise<Buffer> {
  const handle = await openConfined(filePath, confinedRoot);
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function kindForPath(filePath: string): FilePreviewKind {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".pdf") return "pdf";
  if (IMAGE_MIME[ext]) return "image";
  if (TEXT_MIME[ext]) return "text";
  return "binary";
}

function familyForPath(
  filePath: string,
  kind: FilePreviewKind,
): FilePreviewFamily {
  const ext = path.extname(filePath).toLowerCase();
  if (kind === "pdf") return "pdf";
  if (kind === "image") return "image";
  if (ext === ".html" || ext === ".htm") return "html";
  if (ext === ".md" || ext === ".mdx" || ext === ".markdown") {
    return "markdown";
  }
  if (kind === "text") return "text";
  if (AUDIO_MIME[ext]) return "audio";
  if (VIDEO_MIME[ext]) return "video";
  if (ext === ".zip") return "archive";
  if (ext === ".epub") return "ebook";
  if (ext === ".usdz") return "model";
  if (DOCUMENT_MIME[ext]) return "document";
  return "binary";
}

function mimeTypeForPath(filePath: string, kind: FilePreviewKind): string {
  const ext = path.extname(filePath).toLowerCase();
  if (kind === "image") return IMAGE_MIME[ext] ?? "image/*";
  if (kind === "pdf") return "application/pdf";
  if (kind === "text") return TEXT_MIME[ext] ?? "text/plain";
  if (AUDIO_MIME[ext]) return AUDIO_MIME[ext];
  if (VIDEO_MIME[ext]) return VIDEO_MIME[ext];
  if (SPECIAL_MIME[ext]) return SPECIAL_MIME[ext];
  if (DOCUMENT_MIME[ext]) return DOCUMENT_MIME[ext];
  return "application/octet-stream";
}

function sourceFingerprint(
  resolvedPath: string,
  sizeBytes: number,
  mtimeMs: number,
): string {
  return createHash("sha256")
    .update(resolvedPath)
    .update("\0")
    .update(String(sizeBytes))
    .update("\0")
    .update(String(mtimeMs))
    .digest("hex");
}

async function readZipEntries(
  filePath: string,
  sizeBytes: number,
  limit: number,
): Promise<{ entries: FilePreviewEntry[]; truncated: boolean }> {
  const handle = await fs.open(filePath, "r");
  try {
    const tailLength = Math.min(sizeBytes, 65_557);
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tailLength, sizeBytes - tailLength);
    const eocd = findSignatureFromEnd(tail, 0x06054b50);
    if (eocd < 0 || eocd + 22 > tail.length) throw new Error("invalid_zip");

    const totalEntries = tail.readUInt16LE(eocd + 10);
    const directorySize = tail.readUInt32LE(eocd + 12);
    const directoryOffset = tail.readUInt32LE(eocd + 16);
    if (
      totalEntries === 0xffff ||
      directorySize === 0xffffffff ||
      directoryOffset === 0xffffffff
    ) {
      throw new Error("zip64_unsupported");
    }
    if (directoryOffset + directorySize > sizeBytes) {
      throw new Error("invalid_zip_directory");
    }

    const bytesToRead = Math.min(directorySize, MAX_CENTRAL_DIRECTORY_BYTES);
    const directory = Buffer.alloc(bytesToRead);
    const { bytesRead } = await handle.read(
      directory,
      0,
      bytesToRead,
      directoryOffset,
    );
    const entries: FilePreviewEntry[] = [];
    let cursor = 0;
    while (cursor + 46 <= bytesRead && entries.length < limit) {
      if (directory.readUInt32LE(cursor) !== 0x02014b50) break;
      const nameLength = directory.readUInt16LE(cursor + 28);
      const extraLength = directory.readUInt16LE(cursor + 30);
      const commentLength = directory.readUInt16LE(cursor + 32);
      const end = cursor + 46 + nameLength;
      if (end > bytesRead) break;
      const name = directory.subarray(cursor + 46, end).toString("utf8");
      entries.push({
        name,
        path: name,
        kind: name.endsWith("/") ? "directory" : "file",
        sizeBytes: directory.readUInt32LE(cursor + 24),
        unsafe: unsafeArchivePath(name),
      });
      cursor = end + extraLength + commentLength;
    }
    return {
      entries,
      truncated:
        directorySize > MAX_CENTRAL_DIRECTORY_BYTES ||
        totalEntries > entries.length,
    };
  } finally {
    await handle.close();
  }
}

function findSignatureFromEnd(buffer: Buffer, signature: number): number {
  for (let index = buffer.length - 4; index >= 0; index -= 1) {
    if (buffer.readUInt32LE(index) === signature) return index;
  }
  return -1;
}

function unsafeArchivePath(name: string): boolean {
  if (/^(?:[a-z]:[\\/]|[\\/])/i.test(name)) return true;
  return name.split(/[\\/]+/).some((component) => component === "..");
}

function isLikelyText(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  if (sample.includes(0)) return false;
  return !sample.toString("utf8").includes("\uFFFD");
}

function errorPreview(
  rawPath: string,
  resolvedPath: string,
  kind: "missing" | "unsupported",
  error: string,
  lineStart?: number,
): FilePreview {
  return {
    path: rawPath,
    resolvedPath,
    name: resolvedPath ? path.basename(resolvedPath) : rawPath,
    kind,
    family: kind,
    mimeType: "application/octet-stream",
    sizeBytes: 0,
    mtimeMs: 0,
    lineStart,
    truncated: false,
    error,
  };
}

function nodeFileError(err: unknown): string {
  const code = (err as { code?: unknown }).code;
  if (code === "ENOENT") return "not_found";
  if (code === "EACCES" || code === "EPERM") return "permission_denied";
  return "read_failed";
}

/** Phone-initiated file reads (`cc_read_file`, `cc_file_stream_start`): the
 * request's `cwd` is the conversation's workspace root and the read never
 * leaves it. A request without one is refused. */
export function confinedReadFilePreview(input: ReadFilePreviewInput): Promise<FilePreview> {
  const { cwd, confinedRoot: _ignored, ...rest } = input;
  return readWorkspaceFilePreview({ ...rest, workspaceRoot: cwd });
}
export function confinedStreamFilePreview(input: StreamFilePreviewInput): Promise<StreamFilePreviewResult> {
  const { cwd, confinedRoot: _ignored, ...rest } = input;
  return streamWorkspaceFilePreview({ ...rest, workspaceRoot: cwd });
}

/** The fields of `value` that are set; a protocol frame never carries `undefined`. */
export function definedFields<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}
