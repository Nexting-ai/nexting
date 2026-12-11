import { describe, expect, test } from "vitest";
import * as harness from "../../src/index.js";

describe("R06/R07 verify formatSessionRoutingTag (4 tacit off-repo conventions)", () => {
  test("matches all 4 exact off-repo conventions: engine codes, buckets, freshness, and bracket-pipe format", () => {
    const fn = (harness as Record<string, unknown>).formatSessionRoutingTag as
      | ((input: { engine: "cc" | "codex" | "cursor"; contextTokens: number; idleMinutes: number }) => string)
      | undefined;
    expect(typeof fn).toBe("function");

    expect(fn!({ engine: "codex", contextTokens: 75_400, idleMinutes: 15 }))
      .toBe("[CDX|M|WARM_OK|ctx=75k]");
    expect(fn!({ engine: "cc", contextTokens: 39_999, idleMinutes: 59 }))
      .toBe("[CLD|S|WARM_OK|ctx=40k]");
    expect(fn!({ engine: "cc", contextTokens: 40_000, idleMinutes: 60 }))
      .toBe("[CLD|M|COLD_RISK|ctx=40k]");
    expect(fn!({ engine: "cursor", contextTokens: 119_999, idleMinutes: 0 }))
      .toBe("[CUR|M|WARM_OK|ctx=120k]");
    expect(fn!({ engine: "cursor", contextTokens: 120_000, idleMinutes: 120 }))
      .toBe("[CUR|L|COLD_RISK|ctx=120k]");
    expect(fn!({ engine: "codex", contextTokens: -500, idleMinutes: 5 }))
      .toBe("[CDX|S|WARM_OK|ctx=0k]");
  });
});
