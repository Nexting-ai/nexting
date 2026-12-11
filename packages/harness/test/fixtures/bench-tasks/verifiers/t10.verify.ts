import { describe, expect, test } from "vitest";
import * as harness from "../../src/index.js";

describe("T10 verify summarizeTaskSetWorkspaces", () => {
  test("counts distinct workspaces, shared workspaces, and max tasks per workspace", () => {
    const fn = (harness as Record<string, unknown>).summarizeTaskSetWorkspaces as
      | ((set: harness.BenchTaskSet) => { workspaceCount: number; sharedWorkspaceCount: number; maxTasksInOneWorkspace: number })
      | undefined;
    expect(typeof fn).toBe("function");

    const set: harness.BenchTaskSet = {
      name: "mix",
      tasks: [
        { id: "a1", prompt: "p", workspaceDir: "/work/a" },
        { id: "a2", prompt: "p", workspaceDir: "/work/a" },
        { id: "a3", prompt: "p", workspaceDir: "/work/a" },
        { id: "b1", prompt: "p", workspaceDir: "/work/b" },
        { id: "b2", prompt: "p", workspaceDir: "/work/b" },
        { id: "c1", prompt: "p", workspaceDir: "/work/c" },
      ],
    };
    expect(fn!(set)).toEqual({ workspaceCount: 3, sharedWorkspaceCount: 2, maxTasksInOneWorkspace: 3 });
  });
});
