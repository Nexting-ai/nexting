import { describe, expect, test } from "vitest";
import * as harness from "../../src/index.js";

describe("R01 verify formatRemainingBudgetRatio", () => {
  test("formats remaining budget percentage cleanly and handles edge cases", () => {
    const fn = (harness as Record<string, unknown>).formatRemainingBudgetRatio as
      | ((usedTokens: number, maxTokens: number) => string)
      | undefined;
    expect(typeof fn).toBe("function");

    expect(fn!(0, 100_000)).toBe("100.0%");
    expect(fn!(25_000, 100_000)).toBe("75.0%");
    expect(fn!(33_333, 100_000)).toBe("66.7%");
    expect(fn!(100_000, 100_000)).toBe("0.0%");
    expect(fn!(120_000, 100_000)).toBe("0.0%");
    expect(fn!(-500, 100_000)).toBe("100.0%");
    expect(fn!(100, 0)).toBe("n/a");
    expect(fn!(100, -10)).toBe("n/a");
    expect(fn!(Number.NaN, 1000)).toBe("n/a");
    expect(fn!(100, Number.POSITIVE_INFINITY)).toBe("n/a");
  });
});
