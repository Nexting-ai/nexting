import { describe, expect, test } from "vitest";
import * as harness from "../../src/index.js";

describe("T08 verify estimateCacheRemainingMs", () => {
  test("computes per-engine cache remaining ms and clamps expired sessions to 0", () => {
    const map = (harness as Record<string, unknown>).CACHE_TTL_BY_ENGINE_MS as Record<string, number> | undefined;
    const fn = (harness as Record<string, unknown>).estimateCacheRemainingMs as
      | ((card: { engine: string; lastActivityAt: number }, nowMs: number, fallbackTtlMs?: number) => number)
      | undefined;
    expect(map?.cc).toBe(300_000);
    expect(map?.codex).toBe(3_600_000);
    expect(typeof fn).toBe("function");

    const t0 = 1_780_000_000_000;
    expect(fn!({ engine: "cc", lastActivityAt: t0 }, t0 + 120_000)).toBe(180_000);
    expect(fn!({ engine: "cc", lastActivityAt: t0 }, t0 + 400_000)).toBe(0);
    expect(fn!({ engine: "codex", lastActivityAt: t0 }, t0 + 600_000)).toBe(3_000_000);
    expect(fn!({ engine: "cursor", lastActivityAt: t0 }, t0 + 100_000, 500_000)).toBe(400_000);
  });
});
