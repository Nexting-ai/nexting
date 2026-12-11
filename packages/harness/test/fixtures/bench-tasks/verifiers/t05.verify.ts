import { describe, expect, test } from "vitest";
import * as harness from "../../src/index.js";

describe("T05 verify budgetWarningMessage", () => {
  test("returns null below threshold or at/above cap, and returns formatted Chinese warning at >=80%", () => {
    const ratio = (harness as Record<string, unknown>).DEFAULT_BUDGET_WARNING_RATIO;
    const fn = (harness as Record<string, unknown>).budgetWarningMessage as
      | ((input: { usedTokens: number; maxTokens: number; warningRatio?: number }) => string | null)
      | undefined;
    expect(ratio).toBe(0.8);
    expect(typeof fn).toBe("function");

    expect(fn!({ usedTokens: 0, maxTokens: 10_000 })).toBeNull();
    expect(fn!({ usedTokens: 7_999, maxTokens: 10_000 })).toBeNull();
    expect(fn!({ usedTokens: 10_000, maxTokens: 10_000 })).toBeNull();
    expect(fn!({ usedTokens: 12_000, maxTokens: 10_000 })).toBeNull();

    const msg80 = fn!({ usedTokens: 8_000, maxTokens: 10_000 });
    expect(typeof msg80).toBe("string");
    expect(msg80!).toContain("8,000");
    expect(msg80!).toContain("10,000");
    expect(msg80!).toContain("2,000");

    const custom = fn!({ usedTokens: 5_000, maxTokens: 10_000, warningRatio: 0.5 });
    expect(typeof custom).toBe("string");
    expect(custom!).toContain("5,000");
  });
});
