import { createHash } from "node:crypto";
import { createTranscriptProjector, parseTranscript } from "./transcript.js";
import { withoutLocalAttachmentSources } from "./cc-user-attachments.js";
import type { TranscriptEntry } from "./types.js";

export type CCSubagentEntry = TranscriptEntry & {
  absoluteIndex: number;
  entryIdentity: string;
};

export type CCSubagentPage = {
  childHandle: string;
  resetEpoch: number;
  generation: string;
  revision: number;
  authoritativeReset: boolean;
  startIndex: number;
  total: number;
  entries: CCSubagentEntry[];
};

export type CCSubagentPendingAccumulator = {
  childHandle: string;
  resetEpoch: number;
  generation: string;
  revisionWatermark: number;
  total: number;
  rows: CCSubagentEntry[];
  hasIdentityConflict: boolean;
};

export type CCSubagentWindowState = {
  childHandle: string;
  resetEpoch: number;
  generation: string;
  revisionWatermark: number;
  total: number;
  rows: CCSubagentEntry[];
  requiresAuthoritativeReset: boolean;
  hasAuthoritativeBaseline: boolean;
  pendingAccumulator?: CCSubagentPendingAccumulator;
  protocolConflict?: "same_epoch_different_generation";
};

export type BoundedSubagentPage = {
  entries: CCSubagentEntry[];
  startIndex: number;
  total: number;
};

export type CCSubagentEntrySource = {
  raw: Record<string, unknown> | null;
  rawRowIndex: number;
};

const rawUserTurnBoundaries = new WeakMap<
  readonly CCSubagentEntry[],
  readonly number[]
>();
const rawEntrySources = new WeakMap<
  readonly CCSubagentEntry[],
  readonly CCSubagentEntrySource[]
>();

export function ccSubagentEntrySources(
  entries: readonly CCSubagentEntry[],
): readonly CCSubagentEntrySource[] | undefined {
  return rawEntrySources.get(entries);
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, stableValue(child)]),
    );
  }
  return value;
}

function immutableRawIdentity(
  raw: Record<string, unknown> | null,
): Record<string, unknown> | null {
  return raw;
}

function fallbackIdentity(
  raw: Record<string, unknown> | null,
  ordinal: number,
  kind: string,
): string {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify([stableValue(immutableRawIdentity(raw)), ordinal, kind]))
    .digest("hex")}`;
}

function rawRecord(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function identitiesForRawLine(
  raw: Record<string, unknown> | null,
  entries: readonly TranscriptEntry[],
): string[] {
  const rawUuid = typeof raw?.uuid === "string" && raw.uuid ? raw.uuid : undefined;
  return entries.map((entry, ordinal) => {
    if (rawUuid && entries.length === 1) return rawUuid;
    return fallbackIdentity(raw, ordinal, entry.kind);
  });
}

function isRawUserTurn(
  raw: Record<string, unknown> | null,
  entries: readonly TranscriptEntry[],
): boolean {
  if (raw?.type !== "user") return false;
  if (entries.some((entry) => entry.kind === "user_text")) return true;
  const message =
    raw.message !== null &&
    typeof raw.message === "object" &&
    !Array.isArray(raw.message)
      ? (raw.message as Record<string, unknown>)
      : null;
  return (
    Array.isArray(message?.content) &&
    message.content.some(
      (block) =>
        block !== null &&
        typeof block === "object" &&
        !Array.isArray(block) &&
        (block as Record<string, unknown>).type === "image",
    ) &&
    entries.some((entry) => entry.kind === "image")
  );
}

function withoutPrivateMedia(entry: TranscriptEntry): TranscriptEntry {
  if (entry.kind !== "image" || !entry.media) return entry;
  const {
    source: _source, localPath: _localPath, dataBase64: _dataBase64,
    sourceUrl: _sourceUrl, localPathOrigin: _origin, ...media
  } = entry.media;
  return { ...entry, media };
}

export type CCSubagentEntryProjector = {
  projectLines(lines: readonly string[], absoluteOffset?: number): CCSubagentEntry[];
};

export function createCCSubagentEntryProjector(): CCSubagentEntryProjector {
  const projector = createTranscriptProjector();
  let nextRawRowIndex = 0;
  return {
    projectLines(lines, absoluteOffset = 0): CCSubagentEntry[] {
      const result: CCSubagentEntry[] = [];
      const sources: CCSubagentEntrySource[] = [];
      const userTurnBoundaries: number[] = [];
      for (const line of lines) {
        const rawRowIndex = nextRawRowIndex;
        nextRawRowIndex += 1;
        // Subagent detail frames are not media-hydrated: an image row keeps
        // its position but never ships its private bytes or local path.
        const lineEntries = projector.projectLine(line).map(withoutPrivateMedia);
        const raw = rawRecord(line);
        const identities = identitiesForRawLine(raw, lineEntries);
        if (isRawUserTurn(raw, lineEntries)) {
          userTurnBoundaries.push(result.length);
        }
        for (let ordinal = 0; ordinal < lineEntries.length; ordinal += 1) {
          result.push({
            ...withoutLocalAttachmentSources(lineEntries[ordinal]!),
            absoluteIndex: absoluteOffset + result.length,
            entryIdentity: identities[ordinal]!,
          });
          sources.push({ raw, rawRowIndex });
        }
      }
      rawUserTurnBoundaries.set(result, userTurnBoundaries);
      rawEntrySources.set(result, sources);
      return result;
    },
  };
}

export function projectCCSubagentEntries(
  lines: readonly string[],
  parse: (lines: string[]) => TranscriptEntry[] = parseTranscript,
): CCSubagentEntry[] {
  const normalizedLines = Array.from(lines);
  if (parse !== parseTranscript) {
    const projected = parse(normalizedLines);
    const rawProjectionIdentity = {
      type: "custom_projection",
      records: normalizedLines.map((line) => immutableRawIdentity(rawRecord(line))),
    };
    return projected.map((entry, absoluteIndex) => ({
      ...entry,
      absoluteIndex,
      entryIdentity: fallbackIdentity(
        rawProjectionIdentity,
        absoluteIndex,
        entry.kind,
      ),
    }));
  }
  return createCCSubagentEntryProjector().projectLines(normalizedLines);
}

export function mergeCCSubagentEntries(
  current: readonly CCSubagentEntry[],
  appended: readonly CCSubagentEntry[],
): CCSubagentEntry[] {
  const combined = [...current, ...appended];
  const previousBoundaries = rawUserTurnBoundaries.get(current) ?? [];
  const appendedBoundaries = rawUserTurnBoundaries.get(appended) ?? [];
  rawUserTurnBoundaries.set(combined, [
    ...previousBoundaries,
    ...appendedBoundaries.map((index) => index + current.length),
  ]);
  const previousSources = rawEntrySources.get(current) ?? [];
  const appendedSources = rawEntrySources.get(appended) ?? [];
  rawEntrySources.set(combined, [...previousSources, ...appendedSources]);
  return combined;
}

export function appendCCSubagentEntries(
  current: readonly CCSubagentEntry[],
  lines: readonly string[],
  parse: (lines: string[]) => TranscriptEntry[] = parseTranscript,
): CCSubagentEntry[] {
  if (lines.length === 0) return Array.from(current);
  const projected = projectCCSubagentEntries(lines, parse).map((entry) => ({
    ...entry,
    absoluteIndex: entry.absoluteIndex + current.length,
  }));
  return mergeCCSubagentEntries(current, projected);
}

export function ccSubagentRowId(input: {
  childHandle: string;
  generation: string;
  entry: Pick<CCSubagentEntry, "absoluteIndex" | "entryIdentity">;
}): string {
  return JSON.stringify([
    input.childHandle,
    input.generation,
    input.entry.absoluteIndex,
    input.entry.entryIdentity,
  ]);
}

function rowKey(entry: CCSubagentEntry): string {
  return JSON.stringify([entry.absoluteIndex, entry.entryIdentity]);
}

function sorted(entries: readonly CCSubagentEntry[]): CCSubagentEntry[] {
  return Array.from(entries)
    .map((entry) => ({ ...entry }))
    .sort(
      (left, right) =>
        left.absoluteIndex - right.absoluteIndex ||
        left.entryIdentity.localeCompare(right.entryIdentity),
    );
}

function hasIdentityConflict(entries: readonly CCSubagentEntry[]): boolean {
  const identityByIndex = new Map<number, string>();
  for (const entry of entries) {
    const existing = identityByIndex.get(entry.absoluteIndex);
    if (existing !== undefined && existing !== entry.entryIdentity) return true;
    identityByIndex.set(entry.absoluteIndex, entry.entryIdentity);
  }
  return false;
}

function pendingAccumulatorFromPage(
  page: CCSubagentPage,
): CCSubagentPendingAccumulator {
  const rows = sorted(page.entries);
  return {
    childHandle: page.childHandle,
    resetEpoch: page.resetEpoch,
    generation: page.generation,
    revisionWatermark: page.revision,
    total: page.total,
    rows,
    hasIdentityConflict: hasIdentityConflict(rows),
  };
}

function pendingAccumulatorFromState(
  state: CCSubagentWindowState,
): CCSubagentPendingAccumulator {
  return {
    childHandle: state.childHandle,
    resetEpoch: state.resetEpoch,
    generation: state.generation,
    revisionWatermark: state.revisionWatermark,
    total: state.total,
    rows: sorted(state.rows),
    hasIdentityConflict: hasIdentityConflict(state.rows),
  };
}

function mergePendingAccumulator(
  current: CCSubagentPendingAccumulator,
  page: CCSubagentPage,
): CCSubagentPendingAccumulator {
  const rows = new Map(current.rows.map((entry) => [rowKey(entry), { ...entry }]));
  const identityByIndex = new Map(
    current.rows.map((entry) => [entry.absoluteIndex, entry.entryIdentity]),
  );
  let hasConflict = current.hasIdentityConflict;
  for (const incoming of page.entries) {
    const existingIdentity = identityByIndex.get(incoming.absoluteIndex);
    if (
      existingIdentity !== undefined &&
      existingIdentity !== incoming.entryIdentity
    ) {
      hasConflict = true;
    }
    const key = rowKey(incoming);
    if (!rows.has(key)) rows.set(key, { ...incoming });
    if (existingIdentity === undefined) {
      identityByIndex.set(incoming.absoluteIndex, incoming.entryIdentity);
    }
  }
  return {
    ...current,
    revisionWatermark: Math.max(current.revisionWatermark, page.revision),
    total: Math.max(current.total, page.total),
    rows: sorted(Array.from(rows.values())),
    hasIdentityConflict: hasConflict,
  };
}

function stateFromReset(page: CCSubagentPage): CCSubagentWindowState {
  const rows = sorted(page.entries);
  return {
    childHandle: page.childHandle,
    resetEpoch: page.resetEpoch,
    generation: page.generation,
    revisionWatermark: page.revision,
    total: page.total,
    rows,
    requiresAuthoritativeReset: hasIdentityConflict(rows),
    hasAuthoritativeBaseline: true,
  };
}

function stateFromPending(page: CCSubagentPage): CCSubagentWindowState {
  return {
    childHandle: page.childHandle,
    resetEpoch: page.resetEpoch,
    generation: page.generation,
    revisionWatermark: page.revision,
    total: page.total,
    rows: sorted(page.entries),
    requiresAuthoritativeReset: true,
    hasAuthoritativeBaseline: false,
  };
}

function mergeOrdinaryPage(
  current: CCSubagentWindowState,
  page: CCSubagentPage,
): CCSubagentWindowState {
  const rows = new Map(current.rows.map((entry) => [rowKey(entry), { ...entry }]));
  const identityByIndex = new Map(
    current.rows.map((entry) => [entry.absoluteIndex, entry.entryIdentity]),
  );
  let requiresAuthoritativeReset = current.requiresAuthoritativeReset;
  for (const incoming of page.entries) {
    const existingIdentity = identityByIndex.get(incoming.absoluteIndex);
    if (
      existingIdentity !== undefined &&
      existingIdentity !== incoming.entryIdentity
    ) {
      requiresAuthoritativeReset = true;
    }
    const key = rowKey(incoming);
    if (!rows.has(key)) rows.set(key, { ...incoming });
    if (existingIdentity === undefined) {
      identityByIndex.set(incoming.absoluteIndex, incoming.entryIdentity);
    }
  }
  return {
    ...current,
    revisionWatermark: Math.max(current.revisionWatermark, page.revision),
    total: Math.max(current.total, page.total),
    rows: sorted(Array.from(rows.values())),
    requiresAuthoritativeReset:
      requiresAuthoritativeReset || !current.hasAuthoritativeBaseline,
  };
}

function installResetWithPending(
  page: CCSubagentPage,
  pending: CCSubagentPendingAccumulator | undefined,
): CCSubagentWindowState {
  const next = stateFromReset(page);
  if (
    !pending ||
    pending.childHandle !== page.childHandle ||
    pending.resetEpoch !== page.resetEpoch ||
    pending.generation !== page.generation
  ) {
    return next;
  }

  next.revisionWatermark = Math.max(
    next.revisionWatermark,
    pending.revisionWatermark,
  );
  next.total = Math.max(next.total, pending.total);
  const rows = new Map(next.rows.map((entry) => [rowKey(entry), { ...entry }]));
  const identityByIndex = new Map(
    next.rows.map((entry) => [entry.absoluteIndex, entry.entryIdentity]),
  );
  let requiresAuthoritativeReset =
    next.requiresAuthoritativeReset || pending.hasIdentityConflict;
  for (const incoming of pending.rows) {
    const existingIdentity = identityByIndex.get(incoming.absoluteIndex);
    if (
      existingIdentity !== undefined &&
      existingIdentity !== incoming.entryIdentity
    ) {
      requiresAuthoritativeReset = true;
      continue;
    }
    const key = rowKey(incoming);
    if (!rows.has(key)) rows.set(key, { ...incoming });
    if (existingIdentity === undefined) {
      identityByIndex.set(incoming.absoluteIndex, incoming.entryIdentity);
    }
  }
  next.rows = sorted(Array.from(rows.values()));
  next.requiresAuthoritativeReset = requiresAuthoritativeReset;
  return next;
}

export function applySubagentPage(
  current: CCSubagentWindowState | undefined,
  page: CCSubagentPage,
): CCSubagentWindowState {
  if (!current) {
    return page.authoritativeReset ? stateFromReset(page) : stateFromPending(page);
  }
  if (page.childHandle !== current.childHandle) return current;
  const highestSeenEpoch =
    current.pendingAccumulator?.resetEpoch ?? current.resetEpoch;
  if (page.resetEpoch < highestSeenEpoch) return current;
  if (
    page.resetEpoch === current.resetEpoch &&
    page.generation !== current.generation
  ) {
    return { ...current, protocolConflict: "same_epoch_different_generation" };
  }
  if (page.resetEpoch > current.resetEpoch) {
    const pending = current.pendingAccumulator;
    if (
      pending?.resetEpoch === page.resetEpoch &&
      pending.generation !== page.generation
    ) {
      return { ...current, protocolConflict: "same_epoch_different_generation" };
    }
    if (page.authoritativeReset) {
      return installResetWithPending(page, pending);
    }
    const pendingAccumulator =
      page.resetEpoch > highestSeenEpoch || !pending
        ? pendingAccumulatorFromPage(page)
        : mergePendingAccumulator(pending, page);
    return {
      ...current,
      requiresAuthoritativeReset: true,
      pendingAccumulator,
    };
  }
  if (page.authoritativeReset) {
    if (!current.hasAuthoritativeBaseline) {
      return installResetWithPending(page, pendingAccumulatorFromState(current));
    }
    return page.revision >= current.revisionWatermark
      ? stateFromReset(page)
      : current;
  }

  return mergeOrdinaryPage(current, page);
}

export function initialSubagentPage(
  source: readonly CCSubagentEntry[],
): BoundedSubagentPage {
  const projectedUserTurns = rawUserTurnBoundaries.get(source) ?? [];
  const entries = sorted(source);
  const total = entries.length;
  const userTurns =
    projectedUserTurns.length > 0
      ? Array.from(projectedUserTurns)
      : entries
          .filter((entry) => entry.kind === "user_text")
          .map((entry) => entry.absoluteIndex);
  const turnBoundary = userTurns.at(-2) ?? userTurns[0] ?? 0;
  const startIndex = Math.max(turnBoundary, Math.max(0, total - 240));
  return {
    entries: entries.filter((entry) => entry.absoluteIndex >= startIndex),
    startIndex,
    total,
  };
}

export function olderSubagentPage(
  source: readonly CCSubagentEntry[],
  beforeIndex: number,
): BoundedSubagentPage {
  const all = sorted(source);
  const eligible = all.filter((entry) => entry.absoluteIndex < beforeIndex);
  const entries = eligible.slice(Math.max(0, eligible.length - 120));
  return {
    entries,
    startIndex: entries[0]?.absoluteIndex ?? Math.max(0, beforeIndex),
    total: all.length,
  };
}
