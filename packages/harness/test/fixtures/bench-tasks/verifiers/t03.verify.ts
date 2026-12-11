import { describe, expect, test } from "vitest";
import { parseTestRegistry } from "../../src/index.js";

describe("T03 verify parseTestRegistry deduplication and root normalization", () => {
  test("deduplicates roots and sessionIds preserving first-seen order and strips trailing slashes", () => {
    const obj = parseTestRegistry(JSON.stringify({
      roots: ["/tmp/work/", "/tmp/work", "/var/demo///", "/", "/tmp/work/"],
      sessionIds: ["s-1", "s-2", "s-1", "s-3", "s-2"],
    }));
    expect(obj.roots).toEqual(["/tmp/work", "/var/demo", "/"]);
    expect(obj.sessionIds).toEqual(["s-1", "s-2", "s-3"]);

    const arr = parseTestRegistry(JSON.stringify(["a", "b", "a"]));
    expect(arr.sessionIds).toEqual(["a", "b"]);

    const lines = parseTestRegistry("# comment\nx\ny\nx\n\n");
    expect(lines.sessionIds).toEqual(["x", "y"]);
  });
});
