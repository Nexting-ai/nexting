import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ManagedPtyError } from "@nexting/managed-pty";
import { ensurePrivateDirectory, safeUnlink } from "./endpoint.js";

/**
 * Lightweight, atomic, symlink-safe `0600` persistence for verified OSC 7577
 * resume records stored at `<baseDir>/resume-journal.json`.
 *
 * Only stores the explicit, whitelisted session resume fields — never stores
 * `OSC7577_TOKEN` or terminal output.
 */

export const DEFAULT_RESUME_JOURNAL_MAX_ENTRIES = 128;
export const DEFAULT_RESUME_JOURNAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const JOURNAL_SCHEMA_VERSION = 1;
const MAX_ARGV_ITEMS = 256;
const MAX_PTY_ID_LENGTH = 128;

export interface ResumableSessionEntry {
  ptyId: string;
  pid: number;
  argv: string[];
  cwd?: string;
  reportedAt: number;
  updatedAt: number;
  engine?: string;
  label?: string;
  workspaceId?: string;
  matterId?: string;
  nativeSessionId?: string;
}

export interface ResumeJournalOptions {
  baseDir: string;
  maxEntries?: number;
  maxAgeMs?: number;
  clock?: () => number;
}

interface PersistedJournalFile {
  version: typeof JOURNAL_SCHEMA_VERSION;
  entries: ResumableSessionEntry[];
}

function optionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cloneEntry(entry: ResumableSessionEntry): ResumableSessionEntry {
  return {
    ptyId: entry.ptyId,
    pid: entry.pid,
    argv: [...entry.argv],
    reportedAt: entry.reportedAt,
    updatedAt: entry.updatedAt,
    ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
    ...(entry.engine !== undefined ? { engine: entry.engine } : {}),
    ...(entry.label !== undefined ? { label: entry.label } : {}),
    ...(entry.workspaceId !== undefined ? { workspaceId: entry.workspaceId } : {}),
    ...(entry.matterId !== undefined ? { matterId: entry.matterId } : {}),
    ...(entry.nativeSessionId !== undefined ? { nativeSessionId: entry.nativeSessionId } : {}),
  };
}

function validateRecordInput(
  entry: Omit<ResumableSessionEntry, "updatedAt">,
  updatedAt: number,
): ResumableSessionEntry {
  const ptyId = typeof entry.ptyId === "string" ? entry.ptyId.trim() : "";
  if (!ptyId || ptyId.length > MAX_PTY_ID_LENGTH || /[\r\n\0]/.test(ptyId)) {
    throw new ManagedPtyError("invalid_resume_entry", "Resume entry requires a valid ptyId");
  }

  if (typeof entry.pid !== "number" || !Number.isSafeInteger(entry.pid) || entry.pid <= 0) {
    throw new ManagedPtyError("invalid_resume_entry", "Resume entry requires a positive integer pid");
  }

  if (
    !Array.isArray(entry.argv) ||
    entry.argv.length === 0 ||
    entry.argv.length > MAX_ARGV_ITEMS ||
    !entry.argv.every((item) => typeof item === "string") ||
    entry.argv[0]!.trim().length === 0
  ) {
    throw new ManagedPtyError("invalid_resume_entry", "Resume entry requires a non-empty argv array");
  }

  if (typeof entry.reportedAt !== "number" || !Number.isFinite(entry.reportedAt)) {
    throw new ManagedPtyError("invalid_resume_entry", "Resume entry requires a finite reportedAt");
  }

  const cwd = optionalNonEmptyString(entry.cwd);
  const engine = optionalNonEmptyString(entry.engine);
  const label = optionalNonEmptyString(entry.label);
  const workspaceId = optionalNonEmptyString(entry.workspaceId);
  const matterId = optionalNonEmptyString(entry.matterId);
  const nativeSessionId = optionalNonEmptyString(entry.nativeSessionId);

  return {
    ptyId,
    pid: entry.pid,
    argv: [...entry.argv],
    reportedAt: entry.reportedAt,
    updatedAt,
    ...(cwd ? { cwd } : {}),
    ...(engine ? { engine } : {}),
    ...(label ? { label } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(matterId ? { matterId } : {}),
    ...(nativeSessionId ? { nativeSessionId } : {}),
  };
}

function parsePersistedEntry(raw: unknown): ResumableSessionEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const ptyId = typeof obj.ptyId === "string" ? obj.ptyId.trim() : "";
  const pid = obj.pid;
  const argv = obj.argv;
  const reportedAt = obj.reportedAt;
  const updatedAt = obj.updatedAt;

  if (!ptyId || ptyId.length > MAX_PTY_ID_LENGTH || /[\r\n\0]/.test(ptyId)) {
    return null;
  }
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    argv.length > MAX_ARGV_ITEMS ||
    !argv.every((item): item is string => typeof item === "string") ||
    argv[0]!.trim().length === 0
  ) {
    return null;
  }
  if (typeof reportedAt !== "number" || !Number.isFinite(reportedAt)) {
    return null;
  }
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) {
    return null;
  }

  const cwd = optionalNonEmptyString(obj.cwd);
  const engine = optionalNonEmptyString(obj.engine);
  const label = optionalNonEmptyString(obj.label);
  const workspaceId = optionalNonEmptyString(obj.workspaceId);
  const matterId = optionalNonEmptyString(obj.matterId);
  const nativeSessionId = optionalNonEmptyString(obj.nativeSessionId);

  return {
    ptyId,
    pid,
    argv: [...argv],
    reportedAt,
    updatedAt,
    ...(cwd ? { cwd } : {}),
    ...(engine ? { engine } : {}),
    ...(label ? { label } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(matterId ? { matterId } : {}),
    ...(nativeSessionId ? { nativeSessionId } : {}),
  };
}

function isOwnedByCurrentUser(uid: number): boolean {
  if (process.platform === "win32") return true;
  const currentUid = process.getuid?.();
  return currentUid === undefined || uid === currentUid;
}

export class ResumeJournal {
  readonly filePath: string;

  private readonly baseDir: string;
  private readonly maxEntries: number;
  private readonly maxAgeMs: number;
  private readonly clock: () => number;
  private entries = new Map<string, ResumableSessionEntry>();

  constructor(options: ResumeJournalOptions) {
    this.baseDir = path.resolve(options.baseDir);
    this.filePath = path.join(this.baseDir, "resume-journal.json");
    this.maxEntries =
      typeof options.maxEntries === "number" &&
      Number.isInteger(options.maxEntries) &&
      options.maxEntries > 0
        ? options.maxEntries
        : DEFAULT_RESUME_JOURNAL_MAX_ENTRIES;
    this.maxAgeMs =
      typeof options.maxAgeMs === "number" &&
      Number.isFinite(options.maxAgeMs) &&
      options.maxAgeMs > 0
        ? options.maxAgeMs
        : DEFAULT_RESUME_JOURNAL_MAX_AGE_MS;
    this.clock = options.clock ?? (() => Date.now());

    this.entries = this.loadFromDisk();
  }

  record(entry: Omit<ResumableSessionEntry, "updatedAt">): ResumableSessionEntry {
    const validated = validateRecordInput(entry, this.clock());
    const next = new Map(this.entries);

    // Delete before set so insertion order reflects most-recent update for tie-breaking.
    next.delete(validated.ptyId);
    next.set(validated.ptyId, validated);

    this.evictExcess(next);
    this.persistEntries(next);
    this.entries = next;

    return cloneEntry(validated);
  }

  remove(ptyId: string): boolean {
    if (typeof ptyId !== "string" || !this.entries.has(ptyId)) {
      return false;
    }

    const next = new Map(this.entries);
    next.delete(ptyId);
    this.persistEntries(next);
    this.entries = next;
    return true;
  }

  pruneExpired(): number {
    if (this.entries.size === 0) return 0;

    const cutoff = this.clock() - this.maxAgeMs;
    const next = new Map<string, ResumableSessionEntry>();
    let removed = 0;

    for (const [ptyId, entry] of this.entries.entries()) {
      if (entry.updatedAt < cutoff) {
        removed += 1;
      } else {
        next.set(ptyId, entry);
      }
    }

    if (removed > 0) {
      this.persistEntries(next);
      this.entries = next;
    }

    return removed;
  }

  list(): ResumableSessionEntry[] {
    this.pruneExpired();

    // Reverse insertion order first so ties in updatedAt prefer the most recently recorded entry.
    const ordered = [...this.entries.values()].reverse();
    ordered.sort((a, b) => b.updatedAt - a.updatedAt);
    return ordered.map(cloneEntry);
  }

  clear(): void {
    this.assertBaseDirNotSymlinkIfExists();
    this.assertJournalPathSafeIfExists();
    this.entries.clear();
    safeUnlink(this.filePath);
  }

  private evictExcess(map: Map<string, ResumableSessionEntry>): void {
    if (map.size <= this.maxEntries) return;

    const byAgeAsc = [...map.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    const excessCount = map.size - this.maxEntries;
    for (let i = 0; i < excessCount; i++) {
      const victim = byAgeAsc[i];
      if (victim) {
        map.delete(victim[0]);
      }
    }
  }

  private loadFromDisk(): Map<string, ResumableSessionEntry> {
    const empty = new Map<string, ResumableSessionEntry>();

    try {
      const dirStat = lstatSync(this.baseDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || !isOwnedByCurrentUser(dirStat.uid)) {
        return empty;
      }
    } catch {
      return empty;
    }

    let fileStat;
    try {
      fileStat = lstatSync(this.filePath);
    } catch {
      return empty;
    }

    if (fileStat.isSymbolicLink() || !fileStat.isFile() || !isOwnedByCurrentUser(fileStat.uid)) {
      return empty;
    }

    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return empty;
      }
      const doc = parsed as Record<string, unknown>;
      if (doc.version !== JOURNAL_SCHEMA_VERSION || !Array.isArray(doc.entries)) {
        return empty;
      }

      const loaded = new Map<string, ResumableSessionEntry>();
      for (const rawItem of doc.entries) {
        const entry = parsePersistedEntry(rawItem);
        if (!entry) continue;
        loaded.delete(entry.ptyId);
        loaded.set(entry.ptyId, entry);
      }

      this.evictExcess(loaded);
      return loaded;
    } catch {
      return empty;
    }
  }

  private assertBaseDirNotSymlinkIfExists(): void {
    let dirStat;
    try {
      dirStat = lstatSync(this.baseDir);
    } catch {
      return;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new ManagedPtyError(
        "insecure_journal_dir",
        `Refusing non-directory or symlink journal directory: ${this.baseDir}`,
      );
    }
    if (!isOwnedByCurrentUser(dirStat.uid)) {
      throw new ManagedPtyError(
        "insecure_journal_owner",
        `Journal directory not owned by current user: ${this.baseDir}`,
      );
    }
  }

  private assertJournalPathSafeIfExists(): void {
    let fileStat;
    try {
      fileStat = lstatSync(this.filePath);
    } catch {
      return;
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new ManagedPtyError(
        "insecure_journal_path",
        `Refusing symlink or non-file resume journal path: ${this.filePath}`,
      );
    }
    if (!isOwnedByCurrentUser(fileStat.uid)) {
      throw new ManagedPtyError(
        "insecure_journal_owner",
        `Resume journal file not owned by current user: ${this.filePath}`,
      );
    }
  }

  private persistEntries(map: Map<string, ResumableSessionEntry>): void {
    ensurePrivateDirectory(this.baseDir);
    this.assertJournalPathSafeIfExists();

    const payload: PersistedJournalFile = {
      version: JOURNAL_SCHEMA_VERSION,
      entries: [...map.values()].map(cloneEntry),
    };

    const tmpPath = path.join(
      this.baseDir,
      `.resume-journal.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );

    try {
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      if (process.platform !== "win32") {
        chmodSync(tmpPath, 0o600);
      }
      renameSync(tmpPath, this.filePath);
    } catch (err) {
      safeUnlink(tmpPath);
      throw err;
    }
  }
}
