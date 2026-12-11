import { monitorEventLoopDelay } from "node:perf_hooks";

export const LOOP_LAG_LOG_MS = 500;

/** Logs only when the event loop was blocked past the threshold during the
 * window, with memory at that moment. Evidence for whether large transcript
 * reads or snapshots delay heartbeats and request acknowledgements. */
export function startProcessHealthMonitor(options: {
  log: (line: string) => void;
  intervalMs?: number;
  lagThresholdMs?: number;
}): () => void {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const threshold = options.lagThresholdMs ?? LOOP_LAG_LOG_MS;
  const timer = setInterval(() => {
    const maxMs = histogram.max / 1e6;
    if (maxMs >= threshold) {
      const memory = process.memoryUsage();
      options.log(
        `[loop-lag] max=${Math.round(maxMs)}ms p99=${Math.round(histogram.percentile(99) / 1e6)}ms` +
          ` rss=${Math.round(memory.rss / 1e6)}MB heap=${Math.round(memory.heapUsed / 1e6)}MB`,
      );
    }
    histogram.reset();
  }, options.intervalMs ?? 60_000);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    histogram.disable();
  };
}
