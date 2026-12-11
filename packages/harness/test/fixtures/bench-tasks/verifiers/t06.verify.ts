import { describe, expect, test } from "vitest";
import { TaskBudgetController } from "../../src/index.js";

describe("T06 verify TaskBudgetController warningMessage integration", () => {
  test("exposes warningMessage on taskView and warningMessage(taskId) between 80% and 100%", () => {
    const ctrl = new TaskBudgetController();
    ctrl.configureTask("t-warn", 10_000);
    const asAny = ctrl as unknown as { warningMessage?: (id: string) => string | null };
    expect(typeof asAny.warningMessage).toBe("function");

    ctrl.recordReceipt({ receiptId: "r1", taskId: "t-warn", tokens: 5_000 });
    expect((ctrl.taskView("t-warn") as unknown as { warningMessage?: string | null }).warningMessage).toBeNull();
    expect(asAny.warningMessage!("t-warn")).toBeNull();

    ctrl.recordReceipt({ receiptId: "r2", taskId: "t-warn", tokens: 3_500 });
    const view85 = ctrl.taskView("t-warn") as unknown as { warningMessage?: string | null };
    expect(typeof view85.warningMessage).toBe("string");
    expect(view85.warningMessage).toContain("8,500");
    expect(asAny.warningMessage!("t-warn")).toBe(view85.warningMessage);

    ctrl.recordReceipt({ receiptId: "r3", taskId: "t-warn", tokens: 2_000 });
    const view105 = ctrl.taskView("t-warn") as unknown as { halted: boolean; warningMessage?: string | null };
    expect(view105.halted).toBe(true);
    expect(view105.warningMessage).toBeNull();
    expect(asAny.warningMessage!("t-warn")).toBeNull();
  });
});
