import { describe, expect, test } from "vitest";
import { DispatchDecisionEngine, SessionSnapshotStore, TaskBudgetController } from "../../src/index.js";

describe("T07 verify DispatchRecord budgetWarning", () => {
  test("populates budgetWarning when task is near its budget cap and keeps null below 80%", () => {
    const store = new SessionSnapshotStore();
    const budget = new TaskBudgetController();
    const engine = new DispatchDecisionEngine({ snapshots: store, budget });

    budget.configureTask("t-low", 10_000);
    budget.recordReceipt({ receiptId: "r-low", taskId: "t-low", tokens: 2_000 });
    const dLow = engine.decide({ taskId: "t-low", prompt: "small", workspaceDir: "/work/a", promptTokens: 100, expectedOutputTokens: 100 });
    expect((dLow.record as unknown as { budgetWarning?: string | null }).budgetWarning).toBeNull();

    budget.configureTask("t-high", 20_000);
    budget.recordReceipt({ receiptId: "r-high", taskId: "t-high", tokens: 17_000 });
    const dHigh = engine.decide({ taskId: "t-high", prompt: "small", workspaceDir: "/work/a", promptTokens: 100, expectedOutputTokens: 100 });
    const warn = (dHigh.record as unknown as { budgetWarning?: string | null }).budgetWarning;
    expect(typeof warn).toBe("string");
    expect(warn!).toContain("17,000");
  });
});
