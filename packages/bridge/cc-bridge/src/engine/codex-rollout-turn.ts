import fsp from "node:fs/promises";

/** The last turn boundary Codex wrote to a rollout. The rollout is written by
 * the app-server that runs the turn, so it stays authoritative when Desktop's
 * live stream state is unavailable. */
export type RolloutTurn = {
  status: "running" | "completed" | "interrupted" | "failed";
  turnId?: string;
  startedAt?: string;
  observedAt?: number;
};

/** Boundary rows are small; tool outputs (images, logs) can be megabytes.
 * Never JSON-parse a row that cannot be a boundary. */
const MAX_BOUNDARY_LINE_BYTES = 64 * 1024;
const BOUNDARY_MARKERS = ['"task_started"', '"task_complete"', '"turn_aborted"'];

/** Parse one complete JSONL row; undefined when it is not a turn boundary. */
export function rolloutTurnBoundary(line: string): RolloutTurn | undefined {
  return parseBoundary(line)?.turn;
}

function parseBoundary(line: string): { turn: RolloutTurn; timestamp: number } | undefined {
  if (line.length > MAX_BOUNDARY_LINE_BYTES) return undefined;
  if (!BOUNDARY_MARKERS.some((marker) => line.includes(marker))) return undefined;
  try {
    const value = JSON.parse(line);
    if (value?.type !== "event_msg") return undefined;
    const type = value?.payload?.type;
    const turnId = typeof value.payload?.turn_id === "string" ? value.payload.turn_id : undefined;
    const at = typeof value.timestamp === "string" ? value.timestamp : undefined;
    const timestamp = typeof value.timestamp === "number" ? value.timestamp : at ? Date.parse(at) : NaN;
    let status: RolloutTurn["status"];
    if (type === "task_started") status = "running";
    else if (type === "task_complete") status = value.payload.error ? "failed" : "completed";
    else if (type === "turn_aborted") status = "interrupted";
    else return undefined;
    const turn: RolloutTurn = { status };
    if (turnId) turn.turnId = turnId;
    if (status === "running" && at) turn.startedAt = at;
    return { turn, timestamp };
  } catch {
    // Not a complete row.
  }
  return undefined;
}

type RolloutTurnReaderDeps = {
  stat: (file: string) => Promise<{ size: number; mtimeMs: number; isFile: () => boolean }>;
  read: (file: string, start: number, length: number) => Promise<Buffer>;
};

const defaultDeps: RolloutTurnReaderDeps = {
  stat: (file) => fsp.stat(file),
  read: async (file, start, length) => {
    const handle = await fsp.open(file, "r");
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  },
};

/** Scan backwards from the end of a rollout until the latest turn boundary.
 * A fixed tail is not enough: one turn can append several hundred-KB tool
 * outputs after `task_started`. Bounded by `maxScanBytes`; unchanged files
 * reuse their result; read failures stay unknown. */
export function createRolloutTurnReader(
  deps: RolloutTurnReaderDeps = defaultDeps,
  { chunkBytes = 512 * 1024, maxScanBytes = 64 * 1024 * 1024, now }: {
    chunkBytes?: number; maxScanBytes?: number; now?: () => number;
  } = {},
): (file: string) => Promise<RolloutTurn | undefined> {
  const cache = new Map<string, { fingerprint: string; boundary?: string; turn: RolloutTurn | undefined }>();
  return async (file) => {
    try {
      const stat = await deps.stat(file);
      if (!stat.isFile() || stat.size <= 0) return undefined;
      const fingerprint = `${stat.size}:${stat.mtimeMs}`;
      const cached = cache.get(file);
      if (cached?.fingerprint === fingerprint) return cached.turn;
      let end = stat.size;
      let carry: Buffer = Buffer.alloc(0); // start of a row whose beginning is still unread
      let turn: RolloutTurn | undefined;
      let boundary: string | undefined;
      while (end > 0 && stat.size - end < maxScanBytes && !turn) {
        const start = Math.max(0, end - chunkBytes);
        const chunk = await deps.read(file, start, end - start);
        const buffer = carry.length ? Buffer.concat([chunk, carry]) : chunk;
        // Everything before the first newline may continue in the previous chunk.
        const firstNewline = start > 0 ? buffer.indexOf(0x0a) : -1;
        const complete = start > 0 ? (firstNewline < 0 ? Buffer.alloc(0) : buffer.subarray(firstNewline + 1)) : buffer;
        carry = start > 0 ? (firstNewline < 0 ? buffer : buffer.subarray(0, firstNewline)) : Buffer.alloc(0);
        let lineEnd = complete.length;
        while (lineEnd > 0 && !turn) {
          const lineStart = complete.lastIndexOf(0x0a, lineEnd - 1) + 1;
          if (lineEnd - lineStart <= MAX_BOUNDARY_LINE_BYTES) {
            const line = complete.subarray(lineStart, lineEnd).toString("utf8").trim();
            const parsed = parseBoundary(line);
            turn = parsed?.turn;
            if (parsed && now) {
              // The byte offset distinguishes identical consecutive boundaries. A later
              // metadata append changes the fingerprint but not this boundary.
              const offset = start + buffer.length - complete.length + lineStart;
              const { timestamp, turn } = parsed;
              boundary = JSON.stringify([offset, turn.status, turn.turnId, timestamp]);
              turn.observedAt = cached?.boundary === boundary ? cached.turn?.observedAt :
                Math.min(now(), Number.isFinite(timestamp) ? timestamp : Math.floor(stat.mtimeMs));
            }
          }
          lineEnd = lineStart - 1;
        }
        end = start;
      }
      cache.set(file, { fingerprint, boundary, turn });
      if (cache.size > 256) cache.delete(cache.keys().next().value!);
      return turn;
    } catch {
      return undefined;
    }
  };
}
