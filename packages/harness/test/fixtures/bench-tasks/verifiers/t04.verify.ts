import { describe, expect, test } from "vitest";
import * as harness from "../../src/index.js";

function rollout(sessionId: string, input: number, cached: number, output: number): string {
  return [
    JSON.stringify({ timestamp: "2024-01-01T00:00:00.000Z", type: "session_meta", payload: { id: sessionId } }),
    JSON.stringify({
      timestamp: "2024-01-01T00:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output },
          last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output },
        },
      },
    }),
  ].join("\n");
}

describe("T04 verify summarizeCodexRolloutSessions", () => {
  test("deduplicates sessions keeping higher weightedTokens and skips empty rollouts", () => {
    const fn = (harness as Record<string, unknown>).summarizeCodexRolloutSessions as
      | ((texts: readonly string[]) => { sessionCount: number; totalWeightedTokens: number; totalTurns: number })
      | undefined;
    expect(typeof fn).toBe("function");

    const r1a = rollout("s-1", 1000, 0, 200);
    const r1b = rollout("s-1", 2000, 0, 300);
    const r2 = rollout("s-2", 500, 0, 100);
    const empty = "";
    const summary = fn!([r1a, r1b, r2, empty]);
    expect(summary).toEqual({
      sessionCount: 2,
      totalWeightedTokens: 2300 + 600,
      totalTurns: 2,
    });
  });
});
