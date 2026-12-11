import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import fsp from "node:fs/promises";
import {
  atomicReplaceFile,
  fsyncDirectoryCoalesced,
  SerialQueue,
  type AtomicReplaceOptions,
} from "./durable-fs.js";

export type GenerationManifest = {
  resetEpoch: number;
  generation: string;
  parserRevision: number;
  completeByteLength: number;
  completePrefixDigest: string;
  completeLineBoundary: number;
  revision: number;
  sourceFileIdentity: string;
};

export type PendingSubagentIdentity = { identityState: "pending" };

export type SubagentSourceMetadata = {
  dev: string;
  ino: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
};

export type CompleteSubagentFile = {
  completeBytes: Buffer;
  completeByteLength: number;
  completePrefixDigest: string;
  completeLineBoundary: number;
  sourceFileIdentity: string;
  sourceMetadata: SubagentSourceMetadata;
};

export type ManifestDurabilityPoint =
  | "afterFileFsync"
  | "afterRename"
  | "afterDirectoryFsync";

export type GenerationManifestStoreOptions = {
  manifestPath: string;
  onDurabilityPoint?: (point: ManifestDurabilityPoint) => void;
};

const MANIFEST_MAX_BYTES = 64 * 1024;
const SOURCE_MAX_BYTES = 64 * 1024 * 1024;
const DIGEST_RE = /^[a-f0-9]{64}$/;

function cloneManifest(value: GenerationManifest): GenerationManifest {
  return { ...value };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonnegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function parseManifest(text: string): GenerationManifest {
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    throw new Error("subagent generation manifest is invalid");
  }
  if (
    !isRecord(value) ||
    !isNonnegativeSafeInteger(value.resetEpoch) ||
    value.resetEpoch < 1 ||
    typeof value.generation !== "string" ||
    value.generation.length < 1 ||
    value.generation.length > 128 ||
    !isNonnegativeSafeInteger(value.parserRevision) ||
    !isNonnegativeSafeInteger(value.completeByteLength) ||
    typeof value.completePrefixDigest !== "string" ||
    !DIGEST_RE.test(value.completePrefixDigest) ||
    !isNonnegativeSafeInteger(value.completeLineBoundary) ||
    value.completeLineBoundary !== value.completeByteLength ||
    !isNonnegativeSafeInteger(value.revision) ||
    typeof value.sourceFileIdentity !== "string" ||
    !DIGEST_RE.test(value.sourceFileIdentity)
  ) {
    throw new Error("subagent generation manifest is invalid");
  }
  return {
    resetEpoch: value.resetEpoch,
    generation: value.generation,
    parserRevision: value.parserRevision,
    completeByteLength: value.completeByteLength,
    completePrefixDigest: value.completePrefixDigest,
    completeLineBoundary: value.completeLineBoundary,
    revision: value.revision,
    sourceFileIdentity: value.sourceFileIdentity,
  };
}

function noFollowReadFlags(): number {
  return fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
}

function sameFile(statA: fs.Stats, statB: fs.Stats): boolean {
  return (
    String(statA.dev) === String(statB.dev) &&
    String(statA.ino) === String(statB.ino) &&
    statA.size === statB.size
  );
}

function sameSnapshotMetadata(statA: fs.Stats, statB: fs.Stats): boolean {
  return (
    sameFile(statA, statB) &&
    statA.mtimeMs === statB.mtimeMs &&
    statA.ctimeMs === statB.ctimeMs
  );
}

function sourceMetadata(stat: fs.Stats): SubagentSourceMetadata {
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}

export function sameSubagentSourceMetadata(
  left: SubagentSourceMetadata,
  right: SubagentSourceMetadata,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

function assertNoSymlinkComponents(
  target: string,
  options: { allowMissingTail: boolean; finalKind?: "file" | "directory" },
): fs.Stats | null {
  const absolute = path.resolve(target);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  const components = absolute
    .slice(parsed.root.length)
    .split(path.sep)
    .filter(Boolean);
  for (let index = 0; index < components.length; index += 1) {
    current = path.join(current, components[index]!);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (
        options.allowMissingTail &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
      ) {
        return null;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error("subagent generation path contains a symlink component");
    }
    const final = index === components.length - 1;
    if (!final && !stat.isDirectory()) {
      throw new Error("subagent generation path directory is unsafe");
    }
    if (final && options.finalKind === "file" && !stat.isFile()) {
      throw new Error("subagent generation target is not a regular file");
    }
    if (final && options.finalKind === "directory" && !stat.isDirectory()) {
      throw new Error("subagent generation directory is unsafe");
    }
    if (final) return stat;
  }
  return null;
}

function ensureSafeDirectory(directory: string): void {
  const absolute = path.resolve(directory);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  for (const component of absolute
    .slice(parsed.root.length)
    .split(path.sep)
    .filter(Boolean)) {
    current = path.join(current, component);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        fs.mkdirSync(current, { mode: 0o700 });
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") {
          throw mkdirError;
        }
      }
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink()) {
      throw new Error("subagent generation path contains a symlink component");
    }
    if (!stat.isDirectory()) {
      throw new Error("subagent generation path directory is unsafe");
    }
  }
}

class RetryableSourceDriftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryableSourceDriftError";
  }
}

function readSourceExact(descriptor: number, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const read = fs.readSync(descriptor, bytes, offset, length - offset, offset);
    if (read <= 0 || read > length - offset) {
      throw new RetryableSourceDriftError(
        "subagent transcript changed while reading",
      );
    }
    offset += read;
  }
  return bytes;
}

function readExact(descriptor: number, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const read = fs.readSync(descriptor, bytes, offset, length - offset, offset);
    if (read <= 0 || read > length - offset) {
      throw new Error("subagent generation file changed while reading");
    }
    offset += read;
  }
  return bytes;
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sourceIdentity(stat: fs.Stats): string {
  return createHash("sha256")
    .update(`${String(stat.dev)}:${String(stat.ino)}`)
    .digest("hex");
}

export function pendingSubagentIdentity(): PendingSubagentIdentity {
  return { identityState: "pending" };
}

type SourceInspectionAttempt =
  | { ok: true; snapshot: CompleteSubagentFile }
  | { ok: false; error: RetryableSourceDriftError };

function isRetryableSourceDrift(error: unknown): boolean {
  if (error instanceof RetryableSourceDriftError) return true;
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ESTALE";
}

function attemptInspectCompleteSubagentFile(
  absolute: string,
): SourceInspectionAttempt {
  const pathBefore = assertNoSymlinkComponents(absolute, {
    allowMissingTail: false,
    finalKind: "file",
  });
  if (!pathBefore) throw new Error("subagent transcript is unavailable");
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(absolute, noFollowReadFlags());
    const before = fs.fstatSync(descriptor);
    if (
      !before.isFile() ||
      !Number.isSafeInteger(before.size) ||
      before.size < 0 ||
      before.size > SOURCE_MAX_BYTES
    ) {
      throw new Error("subagent transcript is unsafe or too large");
    }
    if (!sameFile(pathBefore, before)) {
      throw new RetryableSourceDriftError(
        "subagent transcript changed while opening",
      );
    }
    const bytes = readSourceExact(descriptor, before.size);
    const after = fs.fstatSync(descriptor);
    const pathAfter = assertNoSymlinkComponents(absolute, {
      allowMissingTail: false,
      finalKind: "file",
    });
    if (
      !pathAfter ||
      !sameSnapshotMetadata(before, after) ||
      !sameSnapshotMetadata(after, pathAfter)
    ) {
      throw new RetryableSourceDriftError(
        "subagent transcript changed while reading",
      );
    }
    const lastNewline = bytes.lastIndexOf(0x0a);
    const completeByteLength = lastNewline < 0 ? 0 : lastNewline + 1;
    const completeBytes = Buffer.from(bytes.subarray(0, completeByteLength));
    return {
      ok: true,
      snapshot: {
        completeBytes,
        completeByteLength,
        completePrefixDigest: digest(completeBytes),
        completeLineBoundary: completeByteLength,
        sourceFileIdentity: sourceIdentity(after),
        sourceMetadata: sourceMetadata(after),
      },
    };
  } catch (error) {
    if (isRetryableSourceDrift(error)) {
      return {
        ok: false,
        error:
          error instanceof RetryableSourceDriftError
            ? error
            : new RetryableSourceDriftError(
                "subagent transcript changed while opening or reading",
              ),
      };
    }
    throw error;
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
}

type SourceMetadataInspectionAttempt =
  | { ok: true; metadata: SubagentSourceMetadata }
  | { ok: false; error: RetryableSourceDriftError };

function attemptInspectSubagentFileMetadata(
  absolute: string,
): SourceMetadataInspectionAttempt {
  const pathBefore = assertNoSymlinkComponents(absolute, {
    allowMissingTail: false,
    finalKind: "file",
  });
  if (!pathBefore) throw new Error("subagent transcript is unavailable");
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(absolute, noFollowReadFlags());
    const before = fs.fstatSync(descriptor);
    if (
      !before.isFile() ||
      !Number.isSafeInteger(before.size) ||
      before.size < 0 ||
      before.size > SOURCE_MAX_BYTES
    ) {
      throw new Error("subagent transcript is unsafe or too large");
    }
    const pathAfter = assertNoSymlinkComponents(absolute, {
      allowMissingTail: false,
      finalKind: "file",
    });
    const after = fs.fstatSync(descriptor);
    if (
      !pathAfter ||
      !sameSnapshotMetadata(pathBefore, before) ||
      !sameSnapshotMetadata(before, after) ||
      !sameSnapshotMetadata(after, pathAfter)
    ) {
      throw new RetryableSourceDriftError(
        "subagent transcript changed while inspecting metadata",
      );
    }
    return { ok: true, metadata: sourceMetadata(after) };
  } catch (error) {
    if (isRetryableSourceDrift(error)) {
      return {
        ok: false,
        error:
          error instanceof RetryableSourceDriftError
            ? error
            : new RetryableSourceDriftError(
                "subagent transcript changed while inspecting metadata",
              ),
      };
    }
    throw error;
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
}

export function inspectSubagentFileMetadata(
  file: string,
): SubagentSourceMetadata {
  const absolute = path.resolve(file);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = attemptInspectSubagentFileMetadata(absolute);
    if (result.ok) return result.metadata;
    if (attempt === 1) throw result.error;
  }
  throw new Error("subagent transcript metadata inspection did not complete");
}

export function inspectCompleteSubagentFile(file: string): CompleteSubagentFile {
  const absolute = path.resolve(file);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = attemptInspectCompleteSubagentFile(absolute);
    if (result.ok) return result.snapshot;
    if (attempt === 1) throw result.error;
  }
  throw new Error("subagent transcript inspection did not complete");
}

export function digestCommittedPrefix(
  snapshot: CompleteSubagentFile,
  byteLength: number,
): string | null {
  if (
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0 ||
    byteLength > snapshot.completeByteLength
  ) {
    return null;
  }
  return digest(snapshot.completeBytes.subarray(0, byteLength));
}

export class GenerationManifestStore {
  readonly #manifestPath: string;
  readonly #onDurabilityPoint: (point: ManifestDurabilityPoint) => void;
  #current: GenerationManifest | null;
  #uncertain = false;
  readonly #writes = new SerialQueue();

  constructor(options: GenerationManifestStoreOptions) {
    this.#manifestPath = path.resolve(options.manifestPath);
    this.#onDurabilityPoint = options.onDurabilityPoint ?? (() => {});
    this.#current = this.#load();
  }

  current(): GenerationManifest | null {
    if (this.#uncertain) {
      throw new Error("subagent generation manifest durability is uncertain");
    }
    return this.#current ? cloneManifest(this.#current) : null;
  }

  /**
   * Durably installs `next` (temp write → fsync → rename → directory fsync)
   * without blocking the event loop. Commits on one store run one at a time;
   * `current()` only advances once the directory fsync has completed.
   */
  commit(next: GenerationManifest): Promise<GenerationManifest> {
    return this.#writes.run(() => this.#commitNow(next));
  }

  async #commitNow(next: GenerationManifest): Promise<GenerationManifest> {
    if (this.#uncertain) {
      throw new Error("subagent generation manifest durability is uncertain");
    }
    const validated = parseManifest(JSON.stringify(next));
    const directory = path.dirname(this.#manifestPath);
    ensureSafeDirectory(directory);
    assertNoSymlinkComponents(this.#manifestPath, {
      allowMissingTail: true,
      finalKind: "file",
    });
    let renamed = false;
    try {
      await this.#replace(validated, "tmp", {
        onRenamed: () => {
          renamed = true;
        },
        onDurabilityPoint: this.#onDurabilityPoint,
      });
      this.#current = cloneManifest(validated);
      return cloneManifest(validated);
    } catch (error) {
      if (renamed) {
        try {
          await this.#restorePrevious(this.#current, directory);
        } catch {
          this.#uncertain = true;
        }
      }
      throw error;
    }
  }

  #replace(
    manifest: GenerationManifest,
    tempSuffix: "tmp" | "recovery",
    hooks: Pick<AtomicReplaceOptions, "onRenamed" | "onDurabilityPoint"> = {},
  ): Promise<fs.Stats> {
    const directory = path.dirname(this.#manifestPath);
    return atomicReplaceFile(
      this.#manifestPath,
      Buffer.from(`${JSON.stringify(manifest)}\n`, "utf8"),
      {
        tempSuffix,
        ...hooks,
        beforeRename: () => {
          assertNoSymlinkComponents(directory, {
            allowMissingTail: false,
            finalKind: "directory",
          });
          assertNoSymlinkComponents(this.#manifestPath, {
            allowMissingTail: tempSuffix === "tmp",
            finalKind: "file",
          });
        },
        verifyInstalled: (written) => {
          const installed = assertNoSymlinkComponents(this.#manifestPath, {
            allowMissingTail: false,
            finalKind: "file",
          });
          if (!installed || !sameFile(written, installed)) {
            throw new Error("subagent generation manifest changed during rename");
          }
        },
      },
    );
  }

  async #restorePrevious(
    previous: GenerationManifest | null,
    directory: string,
  ): Promise<void> {
    if (!previous) {
      assertNoSymlinkComponents(this.#manifestPath, {
        allowMissingTail: false,
        finalKind: "file",
      });
      await fsp.unlink(this.#manifestPath);
      await fsyncDirectoryCoalesced(directory);
      return;
    }
    await this.#replace(previous, "recovery");
  }

  #load(): GenerationManifest | null {
    const pathBefore = assertNoSymlinkComponents(this.#manifestPath, {
      allowMissingTail: true,
      finalKind: "file",
    });
    if (!pathBefore) return null;
    const descriptor = fs.openSync(this.#manifestPath, noFollowReadFlags());
    try {
      const before = fs.fstatSync(descriptor);
      if (
        !before.isFile() ||
        !Number.isSafeInteger(before.size) ||
        before.size < 0 ||
        before.size > MANIFEST_MAX_BYTES ||
        !sameFile(pathBefore, before)
      ) {
        throw new Error("subagent generation manifest is unsafe or too large");
      }
      if (process.platform !== "win32" && (before.mode & 0o777) !== 0o600) {
        throw new Error("subagent generation manifest mode is not 0600");
      }
      const text = readExact(descriptor, before.size).toString("utf8");
      const after = fs.fstatSync(descriptor);
      const pathAfter = assertNoSymlinkComponents(this.#manifestPath, {
        allowMissingTail: false,
        finalKind: "file",
      });
      if (!pathAfter || !sameSnapshotMetadata(before, after) || !sameFile(after, pathAfter)) {
        throw new Error("subagent generation manifest changed while reading");
      }
      return parseManifest(text);
    } finally {
      fs.closeSync(descriptor);
    }
  }
}
