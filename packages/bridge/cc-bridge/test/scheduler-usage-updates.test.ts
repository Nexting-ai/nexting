import { afterEach, expect, test, vi } from "vitest";
import { followUsage, localReserve } from "../src/selfhost/usage-updates.js";
import { Tide, Ledger, type SchedulerEngineId } from "../src/scheduler/index.js";

afterEach(() => { vi.useRealTimers(); });

test("visible boards refresh only enabled stale readings and expire without renewal", async () => {
  vi.useFakeTimers();
  let on = true;
  const read = vi.fn(async () => ({ engine: "codex" as const, observedAt: Date.now(), sourceAt: Date.now(),
    windows: [{ id: "five_hour", label: "5h", lengthMinutes: 300, usedPercent: 40, resetsAt: null }] }));
  const tide = new Tide(new Ledger(null), { codex: read });
  const notify = vi.fn();
  const board = followUsage(tide, () => on, Date.now, notify, null);
  try {
    board.add(["codex"], true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(read).toHaveBeenCalledTimes(2);
    board.add(["codex"]);
    on = false;
    await vi.advanceTimersByTimeAsync(60_000);
    on = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(2);
    board.stop();
    board.add(["codex"], true);
    expect(read).toHaveBeenCalledTimes(2);
  } finally { board.stop(); tide.stop(); }
});

test("reserve sampling is bounded, shared, and never counts overlapping sessions twice", async () => {
  vi.useFakeTimers();
  let finish!: (rows: SchedulerEngineId[]) => void;
  const sample = vi.fn(() => new Promise<SchedulerEngineId[]>(resolve => { finish = resolve; }));
  const reserve = localReserve(sample, Date.now);
  const ready = Promise.all([reserve.prepare(), reserve.prepare()]);
  await vi.advanceTimersByTimeAsync(1_500);
  await ready;
  expect(reserve.current()).toEqual([]);
  expect(sample).toHaveBeenCalledOnce();
  finish(["codex", "codex"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(reserve.current()).toEqual(["codex"]);
  sample.mockRejectedValue(new Error("unavailable"));
  await vi.advanceTimersByTimeAsync(16_000);
  await reserve.prepare();
  expect(reserve.current()).toEqual(["codex"]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reserve.current()).toEqual([]);
});
