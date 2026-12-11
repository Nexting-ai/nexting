// Outbound frame accounting for the Cloud socket. Callers pass the wire string
// they already serialized; only its length is read (UTF-16 code units, equal
// to bytes for the ASCII/base64 envelopes that dominate). No payload content
// is ever logged.

export const LARGE_FRAME_BYTES = 1024 * 1024;
export const FRAME_STATS_INTERVAL_MS = 60_000;

type Bucket = { n: number; bytes: number; max: number };
type Options = {
  log: (line: string) => void;
  intervalMs?: number;
  largeBytes?: number;
};

export function frameStatsKey(frame: unknown): { key: string; sessionId?: string } {
  if (!frame || typeof frame !== "object") return { key: "unknown" };
  const value = frame as { type?: unknown; kind?: unknown; sessionId?: unknown };
  const type = typeof value.type === "string" ? value.type : "unknown";
  const kind = typeof value.kind === "string" ? `:${value.kind}` : "";
  return {
    key: type + kind,
    ...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
  };
}

export function createFrameStats(options: Options) {
  const intervalMs = options.intervalMs ?? FRAME_STATS_INTERVAL_MS;
  const largeBytes = options.largeBytes ?? LARGE_FRAME_BYTES;
  let buckets = new Map<string, Bucket>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush(): void {
    timer = undefined;
    if (buckets.size === 0) return;
    const rows = [...buckets].sort((a, b) => b[1].bytes - a[1].bytes);
    buckets = new Map();
    const totalBytes = rows.reduce((sum, [, b]) => sum + b.bytes, 0);
    const totalFrames = rows.reduce((sum, [, b]) => sum + b.n, 0);
    const detail = rows
      .map(([key, b]) => `${key}=${String(b.n)}/${String(b.bytes)}B/max${String(b.max)}`)
      .join(" ");
    options.log(
      `[frame-stats] window=${String(Math.round(intervalMs / 1000))}s frames=${String(totalFrames)} bytes=${String(totalBytes)} ${detail}`,
    );
  }

  return {
    record(frame: unknown, bytes: number): void {
      const { key, sessionId } = frameStatsKey(frame);
      if (bytes > largeBytes) {
        options.log(
          `[frame-size] kind=${key} bytes=${String(bytes)} session=${sessionId ? sessionId.slice(0, 8) : "-"}`,
        );
      }
      const bucket = buckets.get(key) ?? { n: 0, bytes: 0, max: 0 };
      bucket.n += 1;
      bucket.bytes += bytes;
      bucket.max = Math.max(bucket.max, bytes);
      buckets.set(key, bucket);
      // Armed only by traffic, so an idle bridge logs nothing.
      if (!timer) {
        timer = setTimeout(flush, intervalMs);
        timer.unref?.();
      }
    },
    flush,
  };
}
