import fs from "node:fs";
import path from "node:path";
import type { GrokActivity, GrokDiskSession } from "./occupancy.js";

const SKIP_UPDATES = new Set(["session_recap"]);
const IDLE_UPDATES = new Set(["turn_completed"]);
const WORKING_UPDATES = new Set([
  "user_message_chunk",
  "agent_thought_chunk",
  "agent_message_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "hook_execution",
  "retry_state",
  "image_compressed",
]);

export function grokTurnActivity(updatesJsonl: string): GrokActivity {
  const lines = updatesJsonl.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const params = (parsed.params ?? {}) as Record<string, unknown>;
    const update = (params.update ?? params) as Record<string, unknown>;
    const kind = String(update.sessionUpdate ?? "").trim();
    if (!kind || SKIP_UPDATES.has(kind)) continue;
    if (IDLE_UPDATES.has(kind)) return "idle";
    if (WORKING_UPDATES.has(kind)) return "working";
  }
  return "idle";
}

export function readUtf8Tail(filePath: string, maxBytes = 65_536): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    if (start === 0) return text;
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(nl + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

export function grokLastTurn(
  updatesJsonl: string,
): { kind: string; timestamp: number } | null {
  const lines = updatesJsonl.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const params = (parsed.params ?? {}) as Record<string, unknown>;
    const update = (params.update ?? params) as Record<string, unknown>;
    const kind = String(update.sessionUpdate ?? "").trim();
    if (!IDLE_UPDATES.has(kind) && !WORKING_UPDATES.has(kind)) continue;
    const raw = parsed.timestamp;
    const timestamp =
      typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
    return { kind, timestamp };
  }
  return null;
}

export function grokUnreadSessionIdsFromDisk(input: {
  disk: GrokDiskSession[];
  sessionRoot: string;
  onlySessionIds: Iterable<string>;
  seenAt?: Record<string, number>;
  readTail?: (filePath: string) => string;
}): string[] {
  const wanted = new Set(input.onlySessionIds);
  const seenAt = input.seenAt ?? {};
  const readTail = input.readTail ?? ((filePath) => readUtf8Tail(filePath));
  const unread: string[] = [];
  for (const row of input.disk) {
    if (!wanted.has(row.sessionId)) continue;
    const filePath = path.join(
      input.sessionRoot,
      encodeURIComponent(row.cwd),
      row.sessionId,
      "updates.jsonl",
    );
    try {
      const last = grokLastTurn(readTail(filePath));
      if (!last || !IDLE_UPDATES.has(last.kind)) continue;
      if ((last.timestamp || 1) > (seenAt[row.sessionId] ?? 0)) {
        unread.push(row.sessionId);
      }
    } catch {
      /* missing log stays read */
    }
  }
  return unread;
}

export function grokWorkingSessionIdsFromDisk(input: {
  disk: GrokDiskSession[];
  sessionRoot: string;
  onlySessionIds: Iterable<string>;
  readTail?: (filePath: string) => string;
}): string[] {
  const wanted = new Set(input.onlySessionIds);
  const readTail = input.readTail ?? ((filePath) => readUtf8Tail(filePath));
  const working: string[] = [];
  for (const row of input.disk) {
    if (!wanted.has(row.sessionId)) continue;
    const filePath = path.join(
      input.sessionRoot,
      encodeURIComponent(row.cwd),
      row.sessionId,
      "updates.jsonl",
    );
    try {
      if (grokTurnActivity(readTail(filePath)) === "working") {
        working.push(row.sessionId);
      }
    } catch {
      /* missing log stays idle */
    }
  }
  return working;
}
