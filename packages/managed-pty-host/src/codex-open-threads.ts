import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";

export interface CodexOpenFile {
  pid: number;
  sessionId: string;
  file: string;
}

export type CodexRolloutParentInspectResult =
  | { ok: false }
  | { ok: true; parentSessionId?: string };

export type CodexRolloutParentReader =
  (file: string, thread: string) => CodexRolloutParentInspectResult | string | undefined;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const FIRST_LINE_BYTES = 64 * 1024;
const MAX_INSPECTIONS = 64;
const malformed = { ok: false } as const;
const object = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

// Only examine the leading metadata record of a file held open by this PID.
// Never follow the last path component, block on a pipe or parse the transcript.
function metadata(file: string): unknown {
  const before = lstatSync(file);
  if (!before.isFile() || before.size === 0 || !(before.mode & 0o444)) return;
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || before.dev !== opened.dev || before.ino !== opened.ino) return;
    const buf = Buffer.allocUnsafe(Math.min(FIRST_LINE_BYTES, opened.size));
    let offset = 0;
    while (offset < buf.length) {
      const size = readSync(fd, buf, offset, Math.min(4096, buf.length - offset), offset);
      if (!size) return;
      const end = offset + size;
      const first = buf.subarray(0, end);
      const newline = first.indexOf(10, offset);
      if (newline !== -1) {
        const line = new TextDecoder("utf-8", { fatal: true }).decode(first.subarray(0, newline));
        return JSON.parse(line);
      }
      offset = end;
    }
  } finally {
    closeSync(fd);
  }
}

// Missing, corrupt or contradictory evidence must stay distinct from a root.
// Legacy children can carry the parent in session_id. An explicit declaration
// always has to validate; never recover from a bad one using a fallback.
export function inspectCodexRolloutParent(file: string, thread: string): CodexRolloutParentInspectResult {
  try {
    const row = metadata(file);
    if (!object(row) || row.type !== "session_meta" || !object(row.payload)) return malformed;
    const data = row.payload;
    if (!UUID.test(thread) || data.id !== thread) return malformed;
    const parents = new Set<unknown>();
    const explicitRoot = data.parent_thread_id === null;
    if (!explicitRoot && Object.hasOwn(data, "parent_thread_id")) parents.add(data.parent_thread_id);
    if (object(data.source) && Object.hasOwn(data.source, "subagent")) {
      const child = data.source.subagent;
      if (!object(child)) return malformed;
      if (Object.hasOwn(child, "thread_spawn")) {
        if (!object(child.thread_spawn)) return malformed;
        parents.add(child.thread_spawn.parent_thread_id);
      } else if (!parents.size) return malformed;
    }
    if (Object.hasOwn(data, "session_id") && data.session_id !== thread) parents.add(data.session_id);
    if (!parents.size) return { ok: true };
    const [parent] = parents;
    if (explicitRoot || parents.size !== 1 || typeof parent !== "string" || !UUID.test(parent) ||
        parent.toLowerCase() === thread.toLowerCase()) return malformed;
    return { ok: true, parentSessionId: parent };
  } catch {
    return malformed;
  }
}

export function readCodexRolloutParentId(file: string, thread: string): string | undefined {
  const result = inspectCodexRolloutParent(file, thread);
  return result.ok ? result.parentSessionId : undefined;
}

export interface ThreadIdentity {
  pid: number;
  sessionId: string;
  parentSessionId?: string;
  parentMetadataInvalid?: boolean;
}

// Keep child IDs in the occupancy snapshot. Only a caller that has already
// verified process ancestry may use this result to select a primary thread.
export function primaryThread(records: readonly ThreadIdentity[]): string | undefined {
  const parent = new Map<string, string | undefined>();
  let root: string | undefined;
  for (const item of records) {
    const { sessionId: id, parentSessionId: owner } = item;
    if (!id || item.parentMetadataInvalid || (parent.has(id) && parent.get(id) !== owner)) return;
    if (owner === undefined) {
      if (root && id !== root) return;
      root = id;
    } else if (!owner || owner === id || item.pid !== records[0]!.pid) return;
    parent.set(id, owner);
  }
  if (!root) return;
  if (parent.size === 1) return root;
  if (records.some(item => item.pid !== records[0]!.pid)) return;
  for (const start of parent.keys()) {
    let current = start;
    for (let depth = 0; current !== root; depth++) {
      if (depth >= 16) return;
      const next = parent.get(current);
      if (!next) return;
      current = next;
    }
  }
  return root;
}

function parentInfo(item: CodexOpenFile, inspect: CodexRolloutParentReader): ThreadIdentity {
  const { pid, sessionId } = item;
  let proof;
  try { proof = inspect(item.file, sessionId); }
  catch { proof = malformed; }
  if (typeof proof === "string") return { pid, sessionId, parentSessionId: proof };
  if (!proof?.ok) return { pid, sessionId, parentMetadataInvalid: true };
  return proof.parentSessionId === undefined ? { pid, sessionId } :
    { pid, sessionId, parentSessionId: proof.parentSessionId };
}

// A filesystem relationship is only a disambiguator for a live process. This
// function never creates a receipt or supplies evidence from a different PID.
export function codexProcessThreads(
  opened: readonly CodexOpenFile[],
  reader: CodexRolloutParentReader = inspectCodexRolloutParent,
): ThreadIdentity[] {
  const byPid = new Map<number, Map<string, CodexOpenFile>>();
  for (const item of opened) {
    const group = byPid.get(item.pid) ?? new Map<string, CodexOpenFile>();
    group.set(item.file, item);
    byPid.set(item.pid, group);
  }
  let budget = MAX_INSPECTIONS;
  const records: ThreadIdentity[] = [];
  // The convenience reader uses undefined for both roots and unreadable
  // files. Retain the full result where a verified root is required.
  const inspect = reader === readCodexRolloutParentId ? inspectCodexRolloutParent : reader;
  for (const [pid, files] of byPid) {
    if (files.size === 1) {
      records.push({ pid, sessionId: files.values().next().value!.sessionId });
    } else if (files.size <= budget) {
      budget -= files.size;
      const seen = new Set<string>();
      for (const item of files.values()) {
        const record = parentInfo(item, inspect);
        if (seen.has(record.sessionId)) record.parentMetadataInvalid = true;
        records.push(record);
        seen.add(record.sessionId);
      }
    } else {
      for (const { sessionId } of files.values()) {
        records.push({ pid, sessionId, parentMetadataInvalid: true });
      }
    }
  }
  return records;
}
