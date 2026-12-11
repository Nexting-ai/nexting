import { describe, expect, test } from "vitest";
import * as harness from "../../src/index.js";

describe("R02 verify summarizeTaskBudgetLine", () => {
  test("formats unlimited, bounded, and halted task budget views using formatRemainingBudgetRatio", () => {
    const ratioFn = (harness as Record<string, unknown>).formatRemainingBudgetRatio as
      | ((usedTokens: number, maxTokens: number) => string)
      | undefined;
    const fn = (harness as Record<string, unknown>).summarizeTaskBudgetLine as
      | ((taskId: string, view: { totalTokens: number; maxTokens: number | null; halted: boolean }) => string)
      | undefined;
    expect(typeof ratioFn).toBe("function");
    expect(typeof fn).toBe("function");

    expect(fn!("R02", { totalTokens: 12_500, maxTokens: null, halted: false }))
      .toBe("R02: 12,500 (unlimited)");
    expect(fn!("R02", { totalTokens: 25_000, maxTokens: 100_000, halted: false }))
      .toBe("R02: 25,000/100,000 (75.0% left)");
    expect(fn!("R02", { totalTokens: 100_000, maxTokens: 100_000, halted: true }))
      .toBe("R02: 100,000/100,000 (0.0% left) [HALTED]");
    expect(fn!("R02", { totalTokens: 0, maxTokens: 50_000, halted: false }))
      .toBe("R02: 0/50,000 (100.0% left)");
  });
});
