import { describe, expect, it } from "vitest";
import { parseSelfHostedConnection } from "../src/selfhost/config.js";
import { installedSchedulerAgents } from "../src/selfhost/scheduler-local.js";
import { createSchedulerRuntime, schedulerScope } from "../src/selfhost/scheduler-runtime.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const bridge = (engine: string) => ({ engine, bridgeId: engine, accountDeviceId: engine, token: "fixture" });
const grants = {version:1, serverUrl:"http://127.0.0.1:4334", accountScope:"test", bridges:{ scheduler:bridge("scheduler") }};

describe("explicit scheduler scope", () => {
  it("marks an empty scope as view only and never creates a task", async () => {
    const root = mkdtempSync(join(tmpdir(),"scope-"));
    const runtime = createSchedulerRuntime(root, {
      allowedEngines: [], quotaSources: {}, allowedRoots: [root], planningMode: "v2",
    }, { canAskForTools: () => false });
    try {
      expect(runtime.buildSnapshot().scope).toEqual({ engines: [], canPlan: false });
      expect(runtime.buildSnapshot().tide).toEqual([]);
      expect(await runtime.executeCommand({
        type: "scheduler_work_create", requestId: "disabled", text: "Test", cwd: root,
      }, () => false)).toEqual({ ok: false, error: "scheduler_planner_disabled" });
      expect(runtime.buildSnapshot().works).toEqual([]);
    } finally {
      await runtime.stop();
      rmSync(root,{recursive:true, force:true});
    }
  });
  it("has no CLI or launch authority when only the scheduler is selected", () => {
    const conn = parseSelfHostedConnection({...grants, schedulerScope:"configured"}, "scheduler");
    const scope = schedulerScope(conn.schedulerEngines);
    expect(conn.schedulerEngines).toEqual([]);
    expect(installedSchedulerAgents(scope.permits)).toEqual([]);
    expect(()=>scope.check("cc")).toThrow("scheduler_engine_not_enabled");
    expect(()=>scope.check("codex")).toThrow("scheduler_engine_not_enabled");
  });
  it("only trusts configured siblings, and validates their engine identity", () => {
    const config = {...grants, schedulerScope:"configured", bridges:{ ...grants.bridges, codex:bridge("codex") }};
    const scope = schedulerScope(parseSelfHostedConnection(config,"scheduler").schedulerEngines);
    expect(scope.permits("codex")).toBe(true);
    expect(scope.permits("cc")).toBe(false);
    config.bridges.codex.engine = "cc";
    expect(()=>parseSelfHostedConnection(config,"scheduler")).toThrow("selfhost_engine_mismatch");
    expect(()=>parseSelfHostedConnection({...grants, schedulerScope:"wrong"},"scheduler")).toThrow("selfhost_scheduler_scope_invalid");
  });
  it("preserves standalone self-hosted service behavior", () => {
    const conn = parseSelfHostedConnection(grants,"scheduler");
    expect(conn.schedulerEngines).toBeUndefined();
    expect(schedulerScope(conn.schedulerEngines).permits("codex")).toBe(true);
  });
});
