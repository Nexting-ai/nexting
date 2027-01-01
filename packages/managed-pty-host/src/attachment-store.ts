import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { ManagedPtyError } from "@nexting/managed-pty";
import { ensurePrivateDirectory } from "./endpoint.js";

export const DEFAULT_MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const DEFAULT_ATTACHMENT_TTL_MS = 6 * 60 * 60 * 1000;

const PTY_ID_RE = /^pty_[A-Za-z0-9_-]{1,64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const TRAILING_EXT_RE = /\.([A-Za-z0-9]{1,10})$/;

const SAFE_EXTENSIONS = new Set<string>([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "pdf",
  "txt",
  "md",
  "json",
  "csv",
  "log",
  "bin",
]);

const MIME_TO_EXT: Readonly<Record<string, string>> = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "application/json": "json",
  "text/csv": "csv",
});

export interface StagedAttachment {
  attachmentId: string;
  path: string;
  sizeBytes: number;
  mimeType?: string;
}

export interface AttachmentStoreOptions {
  baseDir: string;
  maxBytes?: number;
  ttlMs?: number;
  clock?: () => number;
}

export interface StageAttachmentInput {
  ptyId: string;
  filename?: string;
  mimeType?: string;
  dataBase64: string;
}

export interface AttachmentSweepResult {
  removedDirs: number;
  removedFiles: number;
}

function resolveSafeExtension(filename?: string, mimeType?: string): string {
  if (typeof filename === "string") {
    const trimmed = filename.trim();
    const match = TRAILING_EXT_RE.exec(trimmed);
    const candidate = match?.[1]?.toLowerCase();
    if (candidate && SAFE_EXTENSIONS.has(candidate)) {
      return candidate;
    }
  }

  if (typeof mimeType === "string") {
    const mediaType = mimeType.split(";")[0]?.trim().toLowerCase();
    if (mediaType && Object.prototype.hasOwnProperty.call(MIME_TO_EXT, mediaType)) {
      return MIME_TO_EXT[mediaType]!;
    }
  }

  return "bin";
}

function decodeStrictBase64(dataBase64: unknown, maxBytes: number): Buffer {
  if (typeof dataBase64 !== "string") {
    throw new ManagedPtyError("invalid_base64", "Attachment dataBase64 must be a string");
  }

  const normalized = dataBase64.replace(/\s+/g, "");
  if (normalized.length === 0) {
    throw new ManagedPtyError("empty_attachment", "Attachment payload must not be empty");
  }

  if (normalized.length % 4 !== 0 || !BASE64_RE.test(normalized)) {
    throw new ManagedPtyError("invalid_base64", "Attachment dataBase64 is not valid base64");
  }

  const padding = normalized.endsWith("==") ? 2 : normalized.endsWith("=") ? 1 : 0;
  const expectedBytes = (normalized.length / 4) * 3 - padding;
  if (expectedBytes === 0) {
    throw new ManagedPtyError("empty_attachment", "Attachment payload must not be empty");
  }
  if (expectedBytes > maxBytes) {
    throw new ManagedPtyError(
      "attachment_too_large",
      `Attachment size ${expectedBytes} bytes exceeds limit of ${maxBytes} bytes`,
    );
  }

  const bytes = Buffer.from(normalized, "base64");
  if (bytes.length === 0) {
    throw new ManagedPtyError("empty_attachment", "Attachment payload must not be empty");
  }
  if (bytes.length > maxBytes) {
    throw new ManagedPtyError(
      "attachment_too_large",
      `Attachment size ${bytes.length} bytes exceeds limit of ${maxBytes} bytes`,
    );
  }

  return bytes;
}

function isRealDirectory(dirPath: string): boolean {
  try {
    const stat = lstatSync(dirPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

export class AttachmentStore {
  readonly rootDir: string;

  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly clock: () => number;

  constructor(options: AttachmentStoreOptions) {
    this.rootDir = path.join(path.resolve(options.baseDir), "attachments");
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    this.ttlMs = options.ttlMs ?? DEFAULT_ATTACHMENT_TTL_MS;
    this.clock = options.clock ?? (() => Date.now());
  }

  stage(opts: StageAttachmentInput): StagedAttachment {
    if (typeof opts.ptyId !== "string" || !PTY_ID_RE.test(opts.ptyId)) {
      throw new ManagedPtyError("invalid_pty_id", `Invalid PTY identifier: ${String(opts.ptyId)}`);
    }

    const bytes = decodeStrictBase64(opts.dataBase64, this.maxBytes);
    const cleanMime = typeof opts.mimeType === "string" ? opts.mimeType.trim() : "";
    const ext = resolveSafeExtension(opts.filename, cleanMime || undefined);

    ensurePrivateDirectory(this.rootDir);
    const ptyDir = path.join(this.rootDir, opts.ptyId);
    ensurePrivateDirectory(ptyDir);

    const attachmentId = randomUUID().replace(/-/g, "");
    const finalPath = path.join(ptyDir, `${attachmentId}.${ext}`);
    const tmpPath = path.join(ptyDir, `.tmp-${attachmentId}-${randomBytes(4).toString("hex")}`);

    try {
      writeFileSync(tmpPath, bytes, { mode: 0o600 });
      if (process.platform !== "win32") {
        chmodSync(tmpPath, 0o600);
      }
      renameSync(tmpPath, finalPath);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure for partial temp file
      }
      throw err;
    }

    return {
      attachmentId,
      path: finalPath,
      sizeBytes: bytes.length,
      ...(cleanMime ? { mimeType: cleanMime } : {}),
    };
  }

  cleanupPty(ptyId: string): boolean {
    if (typeof ptyId !== "string" || !PTY_ID_RE.test(ptyId)) {
      return false;
    }
    if (!isRealDirectory(this.rootDir)) {
      return false;
    }

    const ptyDir = path.join(this.rootDir, ptyId);
    if (!isRealDirectory(ptyDir)) {
      return false;
    }

    rmSync(ptyDir, { recursive: true, force: true });
    return true;
  }

  sweep(activePtyIds: ReadonlySet<string>): AttachmentSweepResult {
    if (!existsSync(this.rootDir) || !isRealDirectory(this.rootDir)) {
      return { removedDirs: 0, removedFiles: 0 };
    }

    const cutoffMs = this.clock() - this.ttlMs;
    let removedDirs = 0;
    let removedFiles = 0;

    for (const entry of readdirSync(this.rootDir, { withFileTypes: true })) {
      const entryPath = path.join(this.rootDir, entry.name);
      let entryStat;
      try {
        entryStat = lstatSync(entryPath);
      } catch {
        continue;
      }

      if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
        continue;
      }

      if (!activePtyIds.has(entry.name)) {
        rmSync(entryPath, { recursive: true, force: true });
        removedDirs += 1;
        continue;
      }

      for (const child of readdirSync(entryPath, { withFileTypes: true })) {
        const filePath = path.join(entryPath, child.name);
        let fileStat;
        try {
          fileStat = lstatSync(filePath);
        } catch {
          continue;
        }
        if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
          continue;
        }
        if (fileStat.mtimeMs < cutoffMs) {
          try {
            unlinkSync(filePath);
            removedFiles += 1;
          } catch {
            // Ignore concurrent removal
          }
        }
      }
    }

    return { removedDirs, removedFiles };
  }

  cleanupAll(): void {
    if (!existsSync(this.rootDir) || !isRealDirectory(this.rootDir)) {
      return;
    }
    rmSync(this.rootDir, { recursive: true, force: true });
  }
}
