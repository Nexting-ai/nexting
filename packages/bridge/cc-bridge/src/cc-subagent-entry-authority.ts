import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  atomicReplaceFile,
  DIRECTORY_SYNC_FLAGS,
  SerialQueue,
} from "./durable-fs.js";
import type {
  ChildWorkspaceAuthorityState,
  ChildWorkspaceRootIdentity,
} from "./cc-subagent-registry.js";
import {
  ccSubagentEntrySources,
  type CCSubagentEntry,
} from "./cc-subagent-window.js";
import type { TranscriptEntry } from "./types.js";

export type CCSubagentWorkspaceAuthority = {
  root: string;
  dev: string;
  ino: string;
  mode?: string;
  mtimeNs?: string;
  ctimeNs?: string;
};

export type CCSubagentEntryAuthority = CCSubagentWorkspaceAuthority & {
  childHandle: string;
  generation: string;
  absoluteIndex: number;
  entryIdentity: string;
};

export type CCSubagentEntryAuthorityDocument = {
  childHandle: string;
  generation: string;
  entries: CCSubagentEntryAuthority[];
};

type PersistedEntryAuthority = readonly [
  indexDelta: number,
  entryRef: string,
  workspace: number,
];

type PersistedAuthorityDocument = {
  version: 2;
  childHandle: string;
  generation: string;
  workspaceRoots: CCSubagentWorkspaceAuthority[];
  entries: PersistedEntryAuthority[];
};

const AUTHORITY_MAX_BYTES = 64 * 1024 * 1024;
// The retired repeated-row format could repeat a maximum 32KiB canonical root
// for every minimum-size path-bearing row in a valid 64MiB child transcript.
// Stream it under a fixed 64GiB compatibility ceiling, then immediately compact.
const LEGACY_AUTHORITY_MAX_BYTES = 64 * 1024 * 1024 * 1024;
const LEGACY_ENTRY_MAX_BYTES = 65 * 1024 * 1024;
const AUTHORITY_MAX_ENTRIES = 1_500_000;
const DOCUMENT_ID_MAX_BYTES = 128;
const ROOT_MAX_BYTES = 32 * 1024;
const METADATA_MAX_BYTES = 64;
const ENTRY_REF_RE = /^[A-Za-z0-9_-]{22}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function byteLengthWithin(value: string, maximum: number): boolean {
  return value.length > 0 && Buffer.byteLength(value, "utf8") <= maximum;
}

function authorityKey(input: { absoluteIndex: number; entryRef: string }): string {
  return JSON.stringify([input.absoluteIndex, input.entryRef]);
}

function entryReference(absoluteIndex: number, entryIdentity: string): string {
  const hash = createHash("sha256");
  hash.update(String(absoluteIndex), "utf8");
  hash.update("\0", "utf8");
  hash.update(entryIdentity, "utf8");
  return hash.digest().subarray(0, 16).toString("base64url");
}

function workspaceKey(workspace: CCSubagentWorkspaceAuthority): string {
  return JSON.stringify([
    workspace.root,
    workspace.dev,
    workspace.ino,
    workspace.mode,
    workspace.mtimeNs,
    workspace.ctimeNs,
  ]);
}

function validDocumentIdentity(value: unknown): value is string {
  return typeof value === "string" && byteLengthWithin(value, DOCUMENT_ID_MAX_BYTES);
}

function validMetadata(value: unknown): value is string {
  return typeof value === "string" && byteLengthWithin(value, METADATA_MAX_BYTES);
}

function parseWorkspace(value: unknown, allowLegacyMetadata: boolean): CCSubagentWorkspaceAuthority | null {
  if (
    !isRecord(value) ||
    typeof value.root !== "string" ||
    !byteLengthWithin(value.root, ROOT_MAX_BYTES) ||
    !path.isAbsolute(value.root) ||
    path.resolve(value.root) !== value.root ||
    !validMetadata(value.dev) ||
    !validMetadata(value.ino)
  ) {
    return null;
  }
  const metadata = [value.mode, value.mtimeNs, value.ctimeNs];
  const hasAllMetadata = metadata.every(validMetadata);
  if (!hasAllMetadata && (!allowLegacyMetadata || metadata.some((item) => item !== undefined))) {
    return null;
  }
  return {
    root: value.root,
    dev: value.dev,
    ino: value.ino,
    ...(hasAllMetadata
      ? {
          mode: value.mode as string,
          mtimeNs: value.mtimeNs as string,
          ctimeNs: value.ctimeNs as string,
        }
      : {}),
  };
}

type AbsolutePersistedAuthority = {
  absoluteIndex: number;
  entryRef: string;
  workspace: number;
};

function boundedPersistedEntries(
  base: Omit<PersistedAuthorityDocument, "entries">,
  rows: readonly AbsolutePersistedAuthority[],
): PersistedEntryAuthority[] {
  const entries: PersistedEntryAuthority[] = [];
  const seen = new Set<string>();
  let previousIndex = 0;
  let serializedBytes = Buffer.byteLength(JSON.stringify({ ...base, entries: [] }), "utf8") + 1;
  let accepting = true;
  for (const row of rows) {
    const key = authorityKey(row);
    if (seen.has(key)) throw new Error("subagent entry authority is ambiguous");
    seen.add(key);
    if (!accepting) continue;
    const entry = [
      row.absoluteIndex - previousIndex,
      row.entryRef,
      row.workspace,
    ] as const;
    const addedBytes = Buffer.byteLength(JSON.stringify(entry), "utf8") +
      (entries.length === 0 ? 0 : 1);
    if (serializedBytes + addedBytes > AUTHORITY_MAX_BYTES) {
      accepting = false;
      continue;
    }
    serializedBytes += addedBytes;
    previousIndex = row.absoluteIndex;
    entries.push(entry);
  }
  return entries;
}

function normalizedDocument(document: CCSubagentEntryAuthorityDocument): PersistedAuthorityDocument {
  if (!validDocumentIdentity(document.childHandle) || !validDocumentIdentity(document.generation)) {
    throw new Error("subagent entry authority is invalid");
  }
  const workspaceRoots: CCSubagentWorkspaceAuthority[] = [];
  const workspaceIndexes = new Map<string, number>();
  const normalized = document.entries.map((candidate) => {
    if (
      candidate.childHandle !== document.childHandle ||
      candidate.generation !== document.generation ||
      !Number.isSafeInteger(candidate.absoluteIndex) ||
      candidate.absoluteIndex < 0 ||
      typeof candidate.entryIdentity !== "string" ||
      !candidate.entryIdentity
    ) {
      throw new Error("subagent entry authority is invalid");
    }
    const workspace = parseWorkspace(candidate, true);
    if (!workspace) throw new Error("subagent entry authority is invalid");
    const key = workspaceKey(workspace);
    let workspaceIndex = workspaceIndexes.get(key);
    if (workspaceIndex === undefined) {
      if (workspaceRoots.length >= 1) {
        throw new Error("subagent entry authority has multiple workspace roots");
      }
      workspaceIndex = workspaceRoots.length;
      workspaceRoots.push(workspace);
      workspaceIndexes.set(key, workspaceIndex);
    }
    return {
      absoluteIndex: candidate.absoluteIndex,
      entryRef: entryReference(candidate.absoluteIndex, candidate.entryIdentity),
      workspace: workspaceIndex,
    };
  }).sort((left, right) =>
    left.absoluteIndex - right.absoluteIndex || left.entryRef.localeCompare(right.entryRef));

  const base = {
    version: 2 as const,
    childHandle: document.childHandle,
    generation: document.generation,
    workspaceRoots,
  };
  return {
    ...base,
    entries: boundedPersistedEntries(base, normalized),
  };
}

function parseVersionTwo(value: Record<string, unknown>): PersistedAuthorityDocument | null {
  if (
    value.version !== 2 ||
    !validDocumentIdentity(value.childHandle) ||
    !validDocumentIdentity(value.generation) ||
    !Array.isArray(value.workspaceRoots) ||
    !Array.isArray(value.entries)
  ) {
    return null;
  }
  const workspaceRoots = value.workspaceRoots.map((candidate) =>
    parseWorkspace(candidate, true));
  if (workspaceRoots.some((candidate) => candidate === null)) return null;
  const roots = workspaceRoots as CCSubagentWorkspaceAuthority[];
  if (roots.length > 1) return null;
  const rootKeys = new Set(roots.map(workspaceKey));
  if (rootKeys.size !== roots.length) return null;

  let absoluteIndex = 0;
  const seen = new Set<string>();
  const entries: PersistedEntryAuthority[] = [];
  for (const candidate of value.entries) {
    if (
      !Array.isArray(candidate) ||
      candidate.length !== 3 ||
      !Number.isSafeInteger(candidate[0]) ||
      Number(candidate[0]) < 0 ||
      typeof candidate[1] !== "string" ||
      !ENTRY_REF_RE.test(candidate[1]) ||
      !Number.isSafeInteger(candidate[2]) ||
      Number(candidate[2]) < 0 ||
      Number(candidate[2]) >= roots.length
    ) {
      return null;
    }
    absoluteIndex += Number(candidate[0]);
    if (!Number.isSafeInteger(absoluteIndex)) return null;
    const entry = [
      Number(candidate[0]),
      candidate[1],
      Number(candidate[2]),
    ] as const;
    const key = authorityKey({ absoluteIndex, entryRef: entry[1] });
    if (seen.has(key)) return null;
    seen.add(key);
    entries.push(entry);
  }
  return {
    version: 2,
    childHandle: value.childHandle,
    generation: value.generation,
    workspaceRoots: roots.map((root) => ({ ...root })),
    entries,
  };
}

function upgradedWorkspace(
  workspace: CCSubagentWorkspaceAuthority,
): CCSubagentWorkspaceAuthority | null {
  return verifyCCSubagentWorkspaceAuthority(workspace.root, workspace);
}

function workspaceMatchesAuthority(
  candidate: CCSubagentWorkspaceAuthority,
  authority: CCSubagentWorkspaceAuthority,
): boolean {
  return candidate.root === authority.root &&
    candidate.dev === authority.dev &&
    candidate.ino === authority.ino &&
    (candidate.mode === undefined || candidate.mode === authority.mode) &&
    (candidate.mtimeNs === undefined || candidate.mtimeNs === authority.mtimeNs) &&
    (candidate.ctimeNs === undefined || candidate.ctimeNs === authority.ctimeNs);
}

function parseLegacy(value: Record<string, unknown>): PersistedAuthorityDocument | null {
  if (
    !validDocumentIdentity(value.childHandle) ||
    !validDocumentIdentity(value.generation) ||
    !Array.isArray(value.entries) ||
    value.entries.length > AUTHORITY_MAX_ENTRIES
  ) {
    return null;
  }
  const entries: CCSubagentEntryAuthority[] = [];
  let authoritativeWorkspace: CCSubagentWorkspaceAuthority | null = null;
  for (const candidate of value.entries) {
    if (
      !isRecord(candidate) ||
      candidate.childHandle !== value.childHandle ||
      candidate.generation !== value.generation ||
      !Number.isSafeInteger(candidate.absoluteIndex) ||
      Number(candidate.absoluteIndex) < 0 ||
      typeof candidate.entryIdentity !== "string" ||
      !candidate.entryIdentity
    ) {
      return null;
    }
    const workspace = parseWorkspace(candidate, true);
    if (!workspace) return null;
    if (!authoritativeWorkspace) {
      authoritativeWorkspace = upgradedWorkspace(workspace);
      if (!authoritativeWorkspace) return null;
    } else if (!workspaceMatchesAuthority(workspace, authoritativeWorkspace)) {
      return null;
    }
    entries.push({
      childHandle: value.childHandle,
      generation: value.generation,
      absoluteIndex: Number(candidate.absoluteIndex),
      entryIdentity: candidate.entryIdentity,
      ...authoritativeWorkspace,
    });
  }
  try {
    return normalizedDocument({
      childHandle: value.childHandle,
      generation: value.generation,
      entries,
    });
  } catch {
    return null;
  }
}

type ParsedAuthorityDocument = {
  document: PersistedAuthorityDocument;
  needsMigration: boolean;
};

function upgradeVersionTwoRoots(
  document: PersistedAuthorityDocument,
): ParsedAuthorityDocument | null {
  const needsMigration = document.workspaceRoots.some((root) =>
    root.mode === undefined || root.mtimeNs === undefined || root.ctimeNs === undefined);
  if (!needsMigration) return { document, needsMigration: false };
  const roots = document.workspaceRoots.map(upgradedWorkspace);
  if (roots.some((root) => root === null)) return null;
  return {
    document: {
      ...document,
      workspaceRoots: roots as CCSubagentWorkspaceAuthority[],
    },
    needsMigration: true,
  };
}

function parseCCSubagentEntryAuthorityDocument(text: string): ParsedAuthorityDocument {
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    throw new Error("subagent entry authority is invalid");
  }
  if (!isRecord(value)) throw new Error("subagent entry authority is invalid");
  if (value.version === 2) {
    const parsed = parseVersionTwo(value);
    const upgraded = parsed ? upgradeVersionTwoRoots(parsed) : null;
    if (!upgraded) throw new Error("subagent entry authority is invalid");
    return upgraded;
  }
  const legacy = parseLegacy(value);
  if (!legacy) throw new Error("subagent entry authority is invalid");
  return { document: legacy, needsMigration: true };
}


class LegacyJsonCursor {
  readonly #descriptor: number;
  readonly #size: number;
  readonly #buffer = Buffer.allocUnsafe(64 * 1024);
  #bufferOffset = 0;
  #bufferLength = 0;
  #position = 0;
  #peeked: number | null = null;

  constructor(descriptor: number, size: number) {
    this.#descriptor = descriptor;
    this.#size = size;
  }

  #nextRaw(): number {
    if (this.#position >= this.#size) return -1;
    if (this.#bufferOffset >= this.#bufferLength) {
      const remaining = this.#size - this.#position;
      this.#bufferLength = fs.readSync(
        this.#descriptor,
        this.#buffer,
        0,
        Math.min(this.#buffer.byteLength, remaining),
        this.#position,
      );
      this.#bufferOffset = 0;
      if (this.#bufferLength <= 0) {
        throw new Error("subagent entry authority read was incomplete");
      }
    }
    this.#position += 1;
    return this.#buffer[this.#bufferOffset++]!;
  }

  peek(): number {
    if (this.#peeked === null) this.#peeked = this.#nextRaw();
    return this.#peeked;
  }

  next(): number {
    if (this.#peeked !== null) {
      const value = this.#peeked;
      this.#peeked = null;
      return value;
    }
    return this.#nextRaw();
  }

  skipWhitespace(): void {
    while (true) {
      const byte = this.peek();
      if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) return;
      this.next();
    }
  }

  expect(byte: number): void {
    this.skipWhitespace();
    if (this.next() !== byte) throw new Error("subagent entry authority is invalid");
  }

  jsonString(maximumBytes: number): string {
    this.skipWhitespace();
    if (this.next() !== 0x22) throw new Error("subagent entry authority is invalid");
    const bytes: number[] = [0x22];
    let escaped = false;
    while (bytes.length <= maximumBytes) {
      const byte = this.next();
      if (byte < 0) throw new Error("subagent entry authority is invalid");
      bytes.push(byte);
      if (!escaped && byte === 0x22) {
        const value: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
        if (typeof value !== "string") throw new Error("subagent entry authority is invalid");
        return value;
      }
      if (!escaped && byte === 0x5c) escaped = true;
      else escaped = false;
    }
    throw new Error("subagent entry authority is invalid");
  }

  jsonObject(maximumBytes: number): Record<string, unknown> {
    this.skipWhitespace();
    if (this.next() !== 0x7b) throw new Error("subagent entry authority is invalid");
    const chunks: Buffer[] = [];
    let chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maximumBytes));
    let chunkLength = 0;
    let total = 0;
    const append = (byte: number): void => {
      if (total >= maximumBytes) throw new Error("subagent entry authority is invalid");
      if (chunkLength === chunk.byteLength) {
        chunks.push(chunk);
        chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maximumBytes - total));
        chunkLength = 0;
      }
      chunk[chunkLength++] = byte;
      total += 1;
    };
    append(0x7b);
    let depth = 1;
    let inString = false;
    let escaped = false;
    while (depth > 0) {
      const byte = this.next();
      if (byte < 0) throw new Error("subagent entry authority is invalid");
      append(byte);
      if (inString) {
        if (!escaped && byte === 0x22) inString = false;
        if (!escaped && byte === 0x5c) escaped = true;
        else escaped = false;
        continue;
      }
      if (byte === 0x22) inString = true;
      else if (byte === 0x7b) depth += 1;
      else if (byte === 0x7d) depth -= 1;
    }
    chunks.push(chunk.subarray(0, chunkLength));
    const value: unknown = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
    if (!isRecord(value)) throw new Error("subagent entry authority is invalid");
    return value;
  }

  done(): boolean {
    this.skipWhitespace();
    return this.peek() === -1;
  }
}

type CompactLegacyRow = AbsolutePersistedAuthority;

function compactLegacyRows(
  childHandle: string,
  generation: string,
  workspace: CCSubagentWorkspaceAuthority | null,
  rows: CompactLegacyRow[],
): PersistedAuthorityDocument {
  rows.sort((left, right) =>
    left.absoluteIndex - right.absoluteIndex || left.entryRef.localeCompare(right.entryRef));
  const base = {
    version: 2 as const,
    childHandle,
    generation,
    workspaceRoots: workspace ? [workspace] : [],
  };
  return {
    ...base,
    entries: boundedPersistedEntries(base, rows),
  };
}

function parseLargeLegacyAuthority(
  descriptor: number,
  size: number,
): PersistedAuthorityDocument {
  if (size > LEGACY_AUTHORITY_MAX_BYTES) {
    throw new Error("subagent entry authority is too large");
  }
  const cursor = new LegacyJsonCursor(descriptor, size);
  cursor.expect(0x7b);
  if (cursor.jsonString(1_024) !== "childHandle") {
    throw new Error("subagent entry authority is invalid");
  }
  cursor.expect(0x3a);
  const childHandle = cursor.jsonString(1_024);
  cursor.expect(0x2c);
  if (cursor.jsonString(1_024) !== "generation") {
    throw new Error("subagent entry authority is invalid");
  }
  cursor.expect(0x3a);
  const generation = cursor.jsonString(1_024);
  if (!validDocumentIdentity(childHandle) || !validDocumentIdentity(generation)) {
    throw new Error("subagent entry authority is invalid");
  }
  cursor.expect(0x2c);
  if (cursor.jsonString(1_024) !== "entries") {
    throw new Error("subagent entry authority is invalid");
  }
  cursor.expect(0x3a);
  cursor.expect(0x5b);
  const rows: CompactLegacyRow[] = [];
  let workspace: CCSubagentWorkspaceAuthority | null = null;
  let first = true;
  while (true) {
    cursor.skipWhitespace();
    if (cursor.peek() === 0x5d) {
      cursor.next();
      break;
    }
    if (!first) cursor.expect(0x2c);
    first = false;
    if (rows.length >= AUTHORITY_MAX_ENTRIES) {
      throw new Error("subagent entry authority is invalid");
    }
    const candidate = cursor.jsonObject(LEGACY_ENTRY_MAX_BYTES);
    if (
      candidate.childHandle !== childHandle ||
      candidate.generation !== generation ||
      !Number.isSafeInteger(candidate.absoluteIndex) ||
      Number(candidate.absoluteIndex) < 0 ||
      typeof candidate.entryIdentity !== "string" ||
      !candidate.entryIdentity
    ) {
      throw new Error("subagent entry authority is invalid");
    }
    const candidateWorkspace = parseWorkspace(candidate, true);
    if (!candidateWorkspace) throw new Error("subagent entry authority is invalid");
    if (!workspace) {
      workspace = upgradedWorkspace(candidateWorkspace);
      if (!workspace) throw new Error("subagent entry authority is invalid");
    } else if (!workspaceMatchesAuthority(candidateWorkspace, workspace)) {
      throw new Error("subagent entry authority is invalid");
    }
    rows.push({
      absoluteIndex: Number(candidate.absoluteIndex),
      entryRef: entryReference(Number(candidate.absoluteIndex), candidate.entryIdentity),
      workspace: 0,
    });
  }
  cursor.expect(0x7d);
  if (!cursor.done()) throw new Error("subagent entry authority is invalid");
  if (workspace && !verifyCCSubagentWorkspaceAuthority(workspace.root, workspace)) {
    throw new Error("subagent entry authority is invalid");
  }
  return compactLegacyRows(childHandle, generation, workspace, rows);
}

function pathText(entry: TranscriptEntry): string {
  return [entry.text, entry.inputJson]
    .filter((value): value is string => typeof value === "string")
    .join("\n");
}

/** Deterministic recognizer shared by authority projection and file preview. */
export function recognizeCCSubagentEntryPaths(entry: TranscriptEntry): string[] {
  const text = pathText(entry);
  const matches: Array<{ index: number; value: string }> = [];
  const patterns = [
    /`([^`\r\n]+)`/g,
    /"([^"\r\n]+)"/g,
    /(?:^|[\s(])((?:\.{0,2}\/|~\/|\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,16})(?=$|[\s),:;])/gm,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const value = (match[1] ?? "").trim();
      if (!value || /^https?:\/\//i.test(value)) continue;
      matches.push({ index: match.index ?? 0, value });
    }
  }
  matches.sort((left, right) =>
    left.index - right.index || left.value.localeCompare(right.value));
  const seen = new Set<string>();
  return matches.flatMap(({ value }) => {
    if (seen.has(value)) return [];
    seen.add(value);
    return [value];
  });
}

function sourceCwd(raw: Record<string, unknown> | null): string | undefined {
  return typeof raw?.cwd === "string" && path.isAbsolute(raw.cwd)
    ? path.resolve(raw.cwd)
    : undefined;
}

type ToolUseSource = {
  raw: Record<string, unknown>;
  row: number;
  cwd?: string;
};

function toolUseSources(
  sources: readonly { raw: Record<string, unknown> | null; rawRowIndex: number }[],
): Map<string, ToolUseSource[]> {
  const byToolUseId = new Map<string, ToolUseSource[]>();
  const visitedRows = new Set<number>();
  for (const source of sources) {
    if (!source.raw || visitedRows.has(source.rawRowIndex)) continue;
    visitedRows.add(source.rawRowIndex);
    const message = isRecord(source.raw.message) ? source.raw.message : undefined;
    const content = Array.isArray(message?.content) ? message.content : [];
    const cwd = sourceCwd(source.raw);
    for (const block of content) {
      if (!isRecord(block) || block.type !== "tool_use" || typeof block.id !== "string") {
        continue;
      }
      const matches = byToolUseId.get(block.id) ?? [];
      matches.push({
        raw: source.raw,
        row: source.rawRowIndex,
        ...(cwd ? { cwd } : {}),
      });
      byToolUseId.set(block.id, matches);
    }
  }
  return byToolUseId;
}

function sameChildAssociation(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
): boolean {
  return typeof source.uuid === "string" &&
    source.uuid.length > 0 &&
    target.parentUuid === source.uuid &&
    typeof target.sessionId === "string" &&
    source.sessionId === target.sessionId &&
    typeof target.agentId === "string" &&
    source.agentId === target.agentId &&
    target.isSidechain === true &&
    source.isSidechain === true;
}

function exactAssociatedToolUseCwd(
  sourcesByToolUseId: ReadonlyMap<string, readonly ToolUseSource[]>,
  targetRaw: Record<string, unknown>,
  targetRawRowIndex: number,
  entry: CCSubagentEntry,
): string | undefined {
  const linkedToolUseId = typeof targetRaw.tool_use_id === "string"
    ? targetRaw.tool_use_id
    : entry.toolUseId;
  if (!linkedToolUseId ||
      (entry.toolUseId !== undefined && entry.toolUseId !== linkedToolUseId)) {
    return undefined;
  }
  const matches = sourcesByToolUseId.get(linkedToolUseId) ?? [];
  if (matches.length !== 1) return undefined;
  const match = matches[0]!;
  return match.row < targetRawRowIndex &&
      match.cwd !== undefined &&
      sameChildAssociation(match.raw, targetRaw)
    ? match.cwd
    : undefined;
}

export function ccSubagentEntryCwd(
  entries: readonly CCSubagentEntry[],
  index: number,
): string | undefined {
  const sources = ccSubagentEntrySources(entries);
  const source = sources?.[index];
  if (!sources || !source?.raw) return undefined;
  return sourceCwd(source.raw) ?? exactAssociatedToolUseCwd(
    toolUseSources(sources),
    source.raw,
    source.rawRowIndex,
    entries[index]!,
  );
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

function sameDirectoryMetadata(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs;
}

function matchesWorkspaceMetadata(
  expected: CCSubagentWorkspaceAuthority,
  actual: fs.BigIntStats,
): boolean {
  return actual.isDirectory() &&
    String(actual.dev) === expected.dev &&
    String(actual.ino) === expected.ino &&
    (expected.mode === undefined || String(actual.mode) === expected.mode) &&
    (expected.mtimeNs === undefined || String(actual.mtimeNs) === expected.mtimeNs) &&
    (expected.ctimeNs === undefined || String(actual.ctimeNs) === expected.ctimeNs);
}

function directoryChainIsSafe(candidate: string): boolean {
  const parsed = path.parse(candidate);
  let current = parsed.root;
  for (const component of candidate.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const stat = fs.lstatSync(current, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  }
  return true;
}

/** Canonicalizes and pins one local directory through its nofollow root fd. */
export function verifyCCSubagentWorkspaceAuthority(
  candidate: string,
  expected?: CCSubagentWorkspaceAuthority,
): CCSubagentWorkspaceAuthority | null {
  let descriptor: number | null = null;
  try {
    const resolved = path.resolve(candidate);
    if (resolved === path.parse(resolved).root || !directoryChainIsSafe(resolved)) return null;
    const before = fs.lstatSync(resolved, { bigint: true });
    if (before.isSymbolicLink() || !before.isDirectory()) return null;
    const root = fs.realpathSync(resolved);
    if (root !== resolved) return null;
    descriptor = fs.openSync(
      root,
      fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) |
        (fs.constants.O_NOFOLLOW ?? 0),
    );
    const pinned = fs.fstatSync(descriptor, { bigint: true });
    const after = fs.lstatSync(root, { bigint: true });
    if (
      !pinned.isDirectory() ||
      after.isSymbolicLink() ||
      !after.isDirectory() ||
      fs.realpathSync(root) !== root ||
      !sameDirectoryMetadata(before, pinned) ||
      !sameDirectoryMetadata(pinned, after) ||
      (expected !== undefined && !matchesWorkspaceMetadata(expected, pinned))
    ) {
      return null;
    }
    return {
      root,
      dev: String(pinned.dev),
      ino: String(pinned.ino),
      mode: String(pinned.mode),
      mtimeNs: String(pinned.mtimeNs),
      ctimeNs: String(pinned.ctimeNs),
    };
  } catch {
    return null;
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
}

function canonicalDirectory(candidate: string): CCSubagentWorkspaceAuthority | null {
  return verifyCCSubagentWorkspaceAuthority(candidate);
}

export function projectCCSubagentEntryAuthorities(input: {
  childHandle: string;
  generation: string;
  entries: readonly CCSubagentEntry[];
  workspaceAuthority?: string;
  workspaceRootIdentity?: ChildWorkspaceRootIdentity;
  workspaceAuthorityState?: ChildWorkspaceAuthorityState;
}): CCSubagentEntryAuthority[] {
  if (
    input.workspaceAuthorityState === "declared_unavailable" ||
    (input.workspaceAuthorityState === "declared_available" &&
      (!input.workspaceAuthority || !input.workspaceRootIdentity)) ||
    (input.workspaceRootIdentity !== undefined &&
      input.workspaceAuthority === undefined)
  ) {
    return [];
  }
  const sources = ccSubagentEntrySources(input.entries);
  if (!sources || sources.length !== input.entries.length) return [];
  const sourcesByToolUseId = toolUseSources(sources);
  const directoryCache = new Map<string, ReturnType<typeof canonicalDirectory>>();
  const canonicalFor = (candidate: string) => {
    const resolved = path.resolve(candidate);
    if (!directoryCache.has(resolved)) {
      directoryCache.set(resolved, canonicalDirectory(resolved));
    }
    return directoryCache.get(resolved) ?? null;
  };
  const hasConfiguredAuthority = input.workspaceAuthority !== undefined;
  const configured = hasConfiguredAuthority
    ? input.workspaceRootIdentity
      ? verifyCCSubagentWorkspaceAuthority(input.workspaceAuthority!, {
          root: path.resolve(input.workspaceAuthority!),
          ...input.workspaceRootIdentity,
        })
      : canonicalFor(input.workspaceAuthority!)
    : null;
  if (hasConfiguredAuthority && !configured) return [];

  const authorities: CCSubagentEntryAuthority[] = [];
  let inferred: CCSubagentWorkspaceAuthority | null = null;
  for (let index = 0; index < input.entries.length; index += 1) {
    const entry = input.entries[index]!;
    if (recognizeCCSubagentEntryPaths(entry).length === 0) continue;
    const source = sources[index]!;
    if (!source.raw) continue;
    const cwd = sourceCwd(source.raw) ?? exactAssociatedToolUseCwd(
      sourcesByToolUseId,
      source.raw,
      source.rawRowIndex,
      entry,
    );
    const canonicalCwd = cwd ? canonicalFor(cwd) : null;
    if (cwd && !canonicalCwd) continue;
    if (configured && canonicalCwd && !isInside(configured.root, canonicalCwd.root)) {
      continue;
    }
    if (!configured && canonicalCwd) {
      if (!inferred) inferred = canonicalCwd;
      else if (!isInside(inferred.root, canonicalCwd.root)) continue;
    }
    const workspace = configured ?? inferred;
    if (!workspace) continue;
    authorities.push({
      childHandle: input.childHandle,
      generation: input.generation,
      absoluteIndex: entry.absoluteIndex,
      entryIdentity: entry.entryIdentity,
      ...workspace,
    });
  }
  return authorities;
}

function persistedEntryAt(
  document: PersistedAuthorityDocument,
  targetIndex: number,
  targetRef: string,
): PersistedEntryAuthority | null {
  let absoluteIndex = 0;
  for (const entry of document.entries) {
    absoluteIndex += entry[0];
    if (absoluteIndex > targetIndex) return null;
    if (absoluteIndex === targetIndex && entry[1] === targetRef) return entry;
  }
  return null;
}

export class CCSubagentEntryAuthorityStore {
  readonly #file: string;
  #document: PersistedAuthorityDocument | null;
  readonly #writes = new SerialQueue();

  constructor(file: string) {
    this.#file = path.resolve(file);
    this.#document = this.#load();
  }

  lookup(input: {
    childHandle: string;
    generation: string;
    absoluteIndex: number;
    entryIdentity: string;
  }): CCSubagentEntryAuthority | null {
    if (
      this.#document?.childHandle !== input.childHandle ||
      this.#document.generation !== input.generation ||
      !Number.isSafeInteger(input.absoluteIndex) ||
      input.absoluteIndex < 0
    ) return null;
    const entryRef = entryReference(input.absoluteIndex, input.entryIdentity);
    const match = persistedEntryAt(this.#document, input.absoluteIndex, entryRef);
    if (!match) return null;
    const workspace = this.#document.workspaceRoots[match[2]];
    if (!workspace) return null;
    return {
      childHandle: input.childHandle,
      generation: input.generation,
      absoluteIndex: input.absoluteIndex,
      entryIdentity: input.entryIdentity,
      ...workspace,
    };
  }

  /**
   * Durably replaces this child's authority document without blocking the
   * event loop. Commits on one store run one at a time; `lookup()` only sees
   * the new document once its directory fsync has completed.
   */
  commit(document: CCSubagentEntryAuthorityDocument): Promise<void> {
    return this.#writes.run(() => this.#persist(normalizedDocument(document)));
  }

  async #persist(document: PersistedAuthorityDocument): Promise<void> {
    const directory = path.dirname(this.#file);
    this.#ensureDirectory(directory);
    this.#safeTarget(true);
    await atomicReplaceFile(this.#file, this.#encode(document), {
      beforeRename: () => {
        this.#safeTarget(true);
      },
      verifyInstalled: (written) => this.#verifyInstalled(written),
    });
    this.#document = document;
  }

  #encode(document: PersistedAuthorityDocument): Buffer {
    const bytes = Buffer.from(`${JSON.stringify(document)}\n`, "utf8");
    if (bytes.byteLength > AUTHORITY_MAX_BYTES) {
      throw new Error("subagent entry authority exceeds source bound");
    }
    return bytes;
  }

  #verifyInstalled(written: fs.Stats): void {
    const installed = this.#safeTarget(false);
    if (!installed || String(installed.dev) !== String(written.dev) ||
        String(installed.ino) !== String(written.ino) || installed.size !== written.size) {
      throw new Error("subagent entry authority install is unsafe");
    }
  }

  /**
   * Constructor-only legacy migration, which must finish before any lookup is
   * exposed. One-time per legacy file, so it stays synchronous.
   */
  #persistSync(document: PersistedAuthorityDocument): void {
    const directory = path.dirname(this.#file);
    this.#ensureDirectory(directory);
    this.#safeTarget(true);
    const temp = path.join(
      directory,
      `.${path.basename(this.#file)}.${process.pid}.${randomUUID()}.tmp`,
    );
    const bytes = this.#encode(document);
    let descriptor: number | null = null;
    let renamed = false;
    try {
      descriptor = fs.openSync(
        temp,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
          (fs.constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      fs.fchmodSync(descriptor, 0o600);
      fs.writeFileSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
      const written = fs.fstatSync(descriptor);
      if (!written.isFile() || written.size !== bytes.byteLength ||
          (process.platform !== "win32" && (written.mode & 0o777) !== 0o600)) {
        throw new Error("subagent entry authority write is unsafe");
      }
      fs.closeSync(descriptor);
      descriptor = null;
      this.#safeTarget(true);
      fs.renameSync(temp, this.#file);
      renamed = true;
      this.#verifyInstalled(written);
      const directoryFd = fs.openSync(directory, DIRECTORY_SYNC_FLAGS);
      try {
        fs.fsyncSync(directoryFd);
      } finally {
        fs.closeSync(directoryFd);
      }
      this.#document = document;
    } finally {
      if (descriptor !== null) fs.closeSync(descriptor);
      if (!renamed) {
        try {
          fs.unlinkSync(temp);
        } catch {
          // Temp cleanup is best effort; reload ignores temporary files.
        }
      }
    }
  }

  #load(): PersistedAuthorityDocument | null {
    const pathStat = this.#safeTarget(true);
    if (!pathStat) return null;
    const descriptor = fs.openSync(
      this.#file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
    );
    let parsed: ParsedAuthorityDocument;
    try {
      const before = fs.fstatSync(descriptor);
      if (!before.isFile() || !Number.isSafeInteger(before.size) || before.size < 0 ||
          String(before.dev) !== String(pathStat.dev) ||
          String(before.ino) !== String(pathStat.ino) || before.size !== pathStat.size) {
        throw new Error("subagent entry authority changed while opening");
      }
      if (before.size > LEGACY_AUTHORITY_MAX_BYTES) {
        throw new Error("subagent entry authority is too large");
      }
      if (before.size <= AUTHORITY_MAX_BYTES) {
        const bytes = Buffer.alloc(before.size);
        let offset = 0;
        while (offset < bytes.length) {
          const count = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
          if (count <= 0 || count > bytes.length - offset) {
            throw new Error("subagent entry authority read was incomplete");
          }
          offset += count;
        }
        parsed = parseCCSubagentEntryAuthorityDocument(bytes.toString("utf8"));
      } else {
        parsed = {
          document: parseLargeLegacyAuthority(descriptor, before.size),
          needsMigration: true,
        };
      }
      const after = fs.fstatSync(descriptor);
      const pathAfter = this.#safeTarget(false);
      if (!pathAfter || String(before.dev) !== String(after.dev) ||
          String(before.ino) !== String(after.ino) || before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
          String(after.dev) !== String(pathAfter.dev) ||
          String(after.ino) !== String(pathAfter.ino) || after.size !== pathAfter.size ||
          after.mtimeMs !== pathAfter.mtimeMs || after.ctimeMs !== pathAfter.ctimeMs) {
        throw new Error("subagent entry authority changed while reading");
      }
    } finally {
      fs.closeSync(descriptor);
    }
    if (parsed.needsMigration) this.#persistSync(parsed.document);
    return parsed.document;
  }

  #safeTarget(allowMissing: boolean): fs.Stats | null {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(this.#file);
    } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile() ||
        (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600)) {
      throw new Error("subagent entry authority file is unsafe");
    }
    return stat;
  }

  #ensureDirectory(directory: string): void {
    const parsed = path.parse(directory);
    let current = parsed.root;
    for (const component of directory.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, component);
      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new Error("subagent entry authority directory is unsafe");
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        fs.mkdirSync(current, { mode: 0o700 });
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new Error("subagent entry authority directory is unsafe");
        }
      }
    }
  }
}
