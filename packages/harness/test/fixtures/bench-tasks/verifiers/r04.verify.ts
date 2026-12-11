import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import * as harness from "../../src/index.js";

describe("R04 verify mergeTestRegistries and formatTestRegistrySummary", () => {
  test("merges, normalizes, and deduplicates registries without mutating inputs, and formats summary", () => {
    const merge = (harness as Record<string, unknown>).mergeTestRegistries as
      | ((registries: readonly harness.TestRegistry[]) => harness.TestRegistry)
      | undefined;
    const format = (harness as Record<string, unknown>).formatTestRegistrySummary as
      | ((registry: harness.TestRegistry) => string)
      | undefined;
    expect(typeof merge).toBe("function");
    expect(typeof format).toBe("function");

    const r1: harness.TestRegistry = {
      roots: [" /tmp/a/ ", "/", "", "/tmp/b///"],
      sessionIds: [" s1 ", "s2", ""],
    };
    const r2: harness.TestRegistry = {
      roots: ["/tmp/b", "/tmp/c/", "///"],
      sessionIds: ["s2", "s3", " s1 "],
    };
    const merged = merge!([r1, r2]);
    expect(merged).toEqual({
      roots: ["/tmp/a", "/", "/tmp/b", "/tmp/c"],
      sessionIds: ["s1", "s2", "s3"],
    });
    // Must not mutate input registries.
    expect(r1.roots).toEqual([" /tmp/a/ ", "/", "", "/tmp/b///"]);
    expect(r1.sessionIds).toEqual([" s1 ", "s2", ""]);

    expect(merge!([])).toEqual({ roots: [], sessionIds: [] });
    expect(format!(merged)).toBe("4 roots, 3 sessions");
    expect(format!({ roots: [], sessionIds: [] })).toBe("0 roots, 0 sessions");

    // Ensure the requested unit test file was created in the workspace.
    expect(fs.existsSync(path.resolve("test/test-registry-merge.test.ts"))).toBe(true);
  });
});
