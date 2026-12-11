import { describe, expect, test } from "vitest";
import * as harness from "../../src/index.js";

describe("T11 verify isTaskNearBudget", () => {
  test("returns true at or above warningRatio when not halted, and false otherwise", () => {
    const fn = (harness as Record<string, unknown>).isTaskNearBudget as
      | ((view: { totalTokens: number; maxTokens: number; halted: boolean }, warningRatio?: number) => boolean)
      | undefined;
    expect(typeof fn).toBe("function");

    expect(fn!({ totalTokens: 7_999, maxTokens: 10_000, halted: false })).toBe(false);
    expect(fn!({ totalTokens: 8_000, maxTokens: 10_000, halted: false })).toBe(true);
    expect(fn!({ totalTokens: 9_500, maxTokens: 10_000, halted: false })).toBe(true);
    expect(fn!({ totalTokens: 10_000, maxTokens: 10_000, halted: true })).toBe(false);
    expect(fn!({ totalTokens: 6_000, maxTokens: 10_000, halted: false }, 0.6)).toBe(true);
  });
});
