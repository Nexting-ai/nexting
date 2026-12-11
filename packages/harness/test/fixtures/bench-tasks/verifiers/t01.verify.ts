import { describe, expect, test } from "vitest";
import * as harness from "../../src/index.js";

describe("T01 verify summarizeRedLineStatus", () => {
  test("passes on clean results, fails on violations, and gates unchecked only when requireVendorUsage is true", () => {
    const fn = (harness as Record<string, unknown>).summarizeRedLineStatus as
      | ((results: harness.RedLineResult[], opts?: { requireVendorUsage?: boolean }) => {
        passed: boolean; totalViolations: number; totalUnchecked: number;
      })
      | undefined;
    expect(typeof fn).toBe("function");

    const clean: harness.RedLineResult[] = [
      { line: 1, name: "dup", violations: [], unchecked: [] },
      { line: 5, name: "ledger", violations: [], unchecked: [] },
    ];
    expect(fn!(clean)).toEqual({ passed: true, totalViolations: 0, totalUnchecked: 0 });
    expect(fn!(clean, { requireVendorUsage: true })).toEqual({ passed: true, totalViolations: 0, totalUnchecked: 0 });

    const withUnchecked: harness.RedLineResult[] = [
      { line: 1, name: "dup", violations: [], unchecked: [] },
      { line: 5, name: "ledger", violations: [], unchecked: ["t1", "t2"] },
    ];
    expect(fn!(withUnchecked)).toEqual({ passed: true, totalViolations: 0, totalUnchecked: 2 });
    expect(fn!(withUnchecked, { requireVendorUsage: true })).toEqual({ passed: false, totalViolations: 0, totalUnchecked: 2 });

    const withViolation: harness.RedLineResult[] = [
      { line: 2, name: "false", violations: [{ taskId: "t1", ids: ["t1"], message: "bad" }], unchecked: [] },
    ];
    expect(fn!(withViolation)).toEqual({ passed: false, totalViolations: 1, totalUnchecked: 0 });
  });
});
