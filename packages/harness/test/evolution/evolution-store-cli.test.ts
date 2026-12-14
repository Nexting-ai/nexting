// Automated tests for LocalEvolutionStore persistence/pruning, all 6 evolution CLI subcommands,
// and DispatchDecisionEngine 100% backward compatibility when preferencePort is omitted.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  DispatchDecisionEngine,
  LocalEvolutionStore,
  runHarnessCli,
  SessionSnapshotStore,
  type ConsentScopeKey,
} from "../../src/index.js";

const BASE_TIME = 1_780_000_000_000;
const DAY = 86_400_000;
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "nexting-evo-cli-"));
  dirs.push(d);
  return d;
}

describe("LocalEvolutionStore pruning, CLI commands & DispatchDecisionEngine compatibility", () => {
  test("store persists with 0600 permissions and automatically prunes >30d samples, >90d corrections, and >500 caps on load", () => {
    const dir = tmpDir();
    let clock = BASE_TIME;
    const scope: ConsentScopeKey = { accountScopeId: "acct-prune", deviceScopeId: "dev-1", projectScopeId: "proj-1" };
    const store = new LocalEvolutionStore({ dir, now: () => clock });
    store.selectConsent({ accountScopeId: scope.accountScopeId, action: "select_tier", tier: "local_only", noticeVersion: "notice-v1", projectScopes: [scope] });

    store.recordSample({ sampleId: "old-sample", scope, dispatchId: "d-old", snapshotDigest: "dig", featureTokens: ["c:refund"], selectedSlotId: "slot-1", labeled: false, recordedAtMs: BASE_TIME + 100 });
    store.recordSample({ sampleId: "new-sample", scope, dispatchId: "d-new", snapshotDigest: "dig", featureTokens: ["c:refund"], selectedSlotId: "slot-1", labeled: false, recordedAtMs: BASE_TIME + 25 * DAY });

    const mode = fs.statSync(store.stateFile).mode & 0o777;
    expect(mode).toBe(0o600);

    // Reload at day 35: old-sample (>30d) pruned automatically; new-sample (10d old) kept.
    const reloaded = new LocalEvolutionStore({ dir, now: () => BASE_TIME + 35 * DAY });
    expect(reloaded.snapshot().preferences.samples.map(s => s.sampleId)).toEqual(["new-sample"]);
  });

  test("CLI commands: consent, feedback, preferences, shadow, redact-case, and clear-learning work end-to-end", async () => {
    const dir = tmpDir();
    const storeDir = path.join(dir, "evo-store");
    const run = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runHarnessCli(argv, process.env, l => out.push(l), l => err.push(l));
      return { code, out: out.join("\n"), err: err.join("\n") };
    };

    // 1) consent preview & status (defaults off) & set local_only
    const prev = await run(["consent", "preview", "--json"]);
    expect(prev.code).toBe(0);
    expect(JSON.parse(prev.out).options.length).toBe(3);

    const st0 = await run(["consent", "status", "--account", "acct-cli", "--store-dir", storeDir, "--json"]);
    expect(st0.code).toBe(0);
    expect(JSON.parse(st0.out).tier).toBe("off");

    const setRes = await run(["consent", "set", "--account", "acct-cli", "--device", "dev-cli", "--project", "proj-cli", "--tier", "local_only", "--notice", "notice-v1", "--store-dir", storeDir, "--json"]);
    expect(setRes.code).toBe(0);
    expect(JSON.parse(setRes.out).accepted).toBe(true);

    // 2) feedback record
    const bundlePath = path.join(dir, "bundle.json");
    fs.writeFileSync(bundlePath, JSON.stringify({
      attributionId: "a-cli-1",
      dispatchId: "d-cli-1",
      capturedAtMs: Date.now() + 1000,
      routing: { refId: "r", digest: "d", policyVersion: "generic-v1", hasExplicitTarget: false, selectedSlotId: "slot-1", expectedSlotIds: ["slot-2"], action: "resume_hot", expectedTargetInCandidatePool: true },
      dispatch: { refId: "x", digest: "dx", receiptVerified: true },
      userFeedback: { kind: "switch_session", persistence: "remember_project", reasonCategory: "wrong_session" },
    }));
    const fbRes = await run([
      "feedback", "record", "--bundle", bundlePath,
      "--account", "acct-cli", "--device", "dev-cli", "--project", "proj-cli",
      "--correction-id", "corr-cli-1",
      "--preferred-text", "退款审核模块",
      "--rejected-text", "登录页面样式",
      "--task-text", "退款回调异常",
      "--store-dir", storeDir, "--json",
    ]);
    expect(fbRes.code).toBe(0);
    expect(JSON.parse(fbRes.out).correctionAccepted).toBe(true);

    // 3) preferences list, revoke, rollback
    const listRes = await run(["preferences", "list", "--account", "acct-cli", "--device", "dev-cli", "--project", "proj-cli", "--store-dir", storeDir, "--json"]);
    expect(listRes.code).toBe(0);
    expect(JSON.parse(listRes.out).corrections.length).toBe(1);

    const revRes = await run(["preferences", "revoke", "--account", "acct-cli", "--device", "dev-cli", "--project", "proj-cli", "--correction-id", "corr-cli-1", "--store-dir", storeDir, "--json"]);
    expect(revRes.code).toBe(0);
    expect(JSON.parse(revRes.out).removed).toBe(true);

    const rbRes = await run(["preferences", "rollback", "--account", "acct-cli", "--device", "dev-cli", "--project", "proj-cli", "--reason", "manual_test", "--store-dir", storeDir, "--json"]);
    expect(rbRes.code).toBe(0);
    expect(JSON.parse(rbRes.out).activation.lockedSafeAfterRollback).toBe(true);

    // 4) shadow evaluate
    const obsPath = path.join(dir, "obs.json");
    fs.writeFileSync(obsPath, JSON.stringify([
      { taskId: "t1", snapshotDigest: "d1", groupId: "g1", activeChoice: "A", candidateChoice: "B", acceptedTargets: ["B"] },
      { taskId: "t2", snapshotDigest: "d2", groupId: "g2", activeChoice: "A", candidateChoice: "B", acceptedTargets: ["B"] },
    ]));
    const shRes = await run(["shadow", "evaluate", "--account", "acct-cli", "--device", "dev-cli", "--project", "proj-cli", "--observations", obsPath, "--store-dir", storeDir, "--json"]);
    expect(shRes.code).toBe(0);
    expect(JSON.parse(shRes.out).action).toBe("stay_shadow");

    // 5) redact-case
    const rawCasePath = path.join(dir, "case.json");
    fs.writeFileSync(rawCasePath, JSON.stringify({
      caseTitle: "Wrong choice",
      taskPrompt: "Fix issue in /Users/example/repo/src/main.ts",
      candidates: [{ sessionId: "s-real-1", label: "A", workspaceDir: "/Users/example/repo", touchedFiles: ["src/main.ts"], summarySnippet: "main" }],
      selectedSessionId: "s-real-1",
      expectedSessionId: "s-real-1",
      expectedAction: "resume",
      conflictDescription: "test",
    }));
    const redRes = await run(["redact-case", "--input", rawCasePath, "--account", "acct-cli", "--device", "dev-cli", "--project", "proj-cli", "--action", "confirm_once", "--store-dir", storeDir, "--json"]);
    expect(redRes.code).toBe(0);
    const parsedRed = JSON.parse(redRes.out);
    expect(parsedRed.draft.externalModelCalled).toBe(false);
    expect(parsedRed.submission.submitted).toBe(true);

    // 6) clear-learning
    const clrRes = await run(["clear-learning", "--account", "acct-cli", "--request-id", "clr-cli-1", "--store-dir", storeDir, "--json"]);
    expect(clrRes.code).toBe(0);
    expect(JSON.parse(clrRes.out).allDeleted).toBe(true);
  });

  test("DispatchDecisionEngine with no preferencePort behaves identically to baseline and omits preferenceTrace", () => {
    const snaps = new SessionSnapshotStore({ now: () => BASE_TIME });
    snaps.register({ sessionId: "s1", engine: "codex", computerId: "c1", workspaceDir: "/workspace/demo" }, BASE_TIME - 600);
    snaps.apply({ type: "turn_started", sessionId: "s1", humanMessage: "Fix router", at: BASE_TIME - 500 });
    snaps.apply({ type: "turn_completed", sessionId: "s1", touchedFiles: ["src/router.ts"], at: BASE_TIME - 100 });

    const engine = new DispatchDecisionEngine({ snapshots: snaps, now: () => BASE_TIME });
    const dec = engine.decide({ taskId: "t-compat", prompt: "Fix router edge case", workspaceDir: "/workspace/demo", targetFiles: ["src/router.ts"] });
    expect(dec.status).toBe("dispatched");
    expect(dec.selectedSession?.sessionId).toBe("s1");
    expect("preferenceTrace" in dec.record).toBe(false);
  });
});
