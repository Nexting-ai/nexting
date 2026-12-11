// Windowed byte-level transcript reader for Claude Code sessions.
//
// Thin CC wrapper over the engine-neutral core (transcript-window-core.ts,
// shared with the Codex reader): the only CC-specific parts are the session
// file finder, the parser, and this engine's index cache. Before this existed,
// opening a CC session on the phone read the WHOLE jsonl into memory and
// parsed every line — a 26MB session cost ~seconds of bridge CPU and a
// multi-second phone wait, on every open.
//
// Index identity contract: the core builds the index with the SAME parser
// (parseTranscript) as the full reader, one line at a time, so index positions
// are exactly the full-parse positions and absolute startIndex/total semantics
// match the architecture doc contract.

import { findSessionFile, projectsDir } from "./scanner.js";
import type { CCSubagentRegistry } from "./cc-subagent-registry.js";
import { parseTranscript } from "./transcript.js";
import {
  defaultTranscriptIndexPersistDir,
  readIndexedTranscriptWindow,
  transcriptWindowBounds,
  type TranscriptIndex,
  type TranscriptLineIndexEntry,
  type TranscriptWindowOptions,
  type TranscriptWindowResult,
} from "./transcript-window-core.js";
import type { TranscriptEntry } from "./types.js";
import path from "node:path";

/** Bump whenever parseTranscript changes how a jsonl line projects into
 * entries. The persisted index stores per-line entry counts, so a parser fix
 * would otherwise keep serving the old numbering after an upgrade (v2: slash
 * commands with args became user_text; v3: tool-result image
 * blocks and inline `![](path)` in assistant text became image rows; v4:
 * messages typed while Claude was busy — `queued_command` attachments —
 * became user_text rows). */
export const CC_PROJECTION_VERSION = 4;

export function ccProjectionIndexDir(): string {
  return path.join(
    defaultTranscriptIndexPersistDir(),
    `cc-projection-${CC_PROJECTION_VERSION}`,
  );
}

/** The live follower indexes full parsed entries (a different record shape
 * than the HTTP window index), so it keeps its own versioned directory. */
export function ccFollowerIndexDir(): string {
  return path.join(
    defaultTranscriptIndexPersistDir(),
    `cc-follower-projection-${CC_PROJECTION_VERSION}`,
  );
}

const ccTranscriptIndexCache = new Map<string, TranscriptIndex>();

const taskContextKey = (toolUseId: string): string => `cc-task:${toolUseId}`;

function indexCcTranscriptLine(line: Buffer): TranscriptLineIndexEntry[] {
  return parseTranscript([line.toString("utf8")]).map((entry) => ({
    kind: entry.kind,
    ...(entry.kind === "tool_use" &&
    entry.name?.startsWith("Task") &&
    entry.uuid
      ? { providesContextKey: taskContextKey(entry.uuid) }
      : {}),
    ...(entry.kind === "task_result" && entry.toolUseId
      ? { requiresContextKey: taskContextKey(entry.toolUseId) }
      : {}),
  }));
}

export type CCParentTranscriptWindowError =
  | "unknown_parent_handle"
  | "parent_identity_conflict";

export type CCParentTranscriptWindowResult = TranscriptWindowResult<TranscriptEntry> & {
  error?: CCParentTranscriptWindowError;
};

export type ReadCCParentTranscriptWindowInput = {
  parentHandle: string;
  sessionId: string;
  opts?: TranscriptWindowOptions;
  registry: Pick<CCSubagentRegistry, "lookupParent" | "readVerifiedParentSource">;
  allowedProjectRoot?: string;
};

function parentWindowError(
  error: CCParentTranscriptWindowError,
): CCParentTranscriptWindowResult {
  return { entries: [], startIndex: 0, total: 0, notFound: true, error };
}

/** Resolve the opaque registry binding before touching any transcript path. */
export async function readCcTranscriptWindowByParentHandle(
  input: ReadCCParentTranscriptWindowInput,
): Promise<CCParentTranscriptWindowResult> {
  const lookup = input.registry.lookupParent(input.parentHandle);
  if (!lookup.ok) return parentWindowError(lookup.error);
  if (lookup.binding.parentSessionId !== input.sessionId) {
    return parentWindowError("parent_identity_conflict");
  }

  try {
    const snapshot = input.registry.readVerifiedParentSource(
      input.parentHandle,
      input.allowedProjectRoot ?? projectsDir(),
    );
    const entries = snapshot.toString("utf8").split("\n").flatMap((line) =>
      parseTranscript([line]));
    const bounds = transcriptWindowBounds(entries.length, input.opts ?? {}, () =>
      entries.flatMap((entry, index) => entry.kind === "user_text" ? [index] : []));
    return {
      entries: entries.slice(bounds.start, bounds.end),
      startIndex: bounds.start,
      total: entries.length,
      notFound: false,
    };
  } catch {
    return parentWindowError("parent_identity_conflict");
  }
}

/** Read only the requested window of a CC session transcript. Falls back to
 * the caller's full-read path on ANY inconsistency (never silently wrong). */
export async function readCcTranscriptWindow(
  sessionId: string,
  opts: TranscriptWindowOptions = {},
  dir = projectsDir(),
): Promise<TranscriptWindowResult<TranscriptEntry>> {
  const file = await findSessionFile(sessionId, dir);
  if (!file) {
    return { entries: [], startIndex: 0, total: 0, notFound: true };
  }
  return readIndexedTranscriptWindow(
    file,
    opts,
    ccTranscriptIndexCache,
    parseTranscript,
    indexCcTranscriptLine,
    ccProjectionIndexDir(),
  );
}

export function __resetCcTranscriptWindowForTests(): void {
  ccTranscriptIndexCache.clear();
}
