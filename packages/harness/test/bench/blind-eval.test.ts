import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  DispatchDecisionEngine,
  auditBlindDatasetPrivacy,
  computeSelectionInputHash,
  formatBlindEvalFeishuSummary,
  loadBlindDataset,
  redactSessionSelectionTrace,
  runBlindEvaluation,
  runHarnessCli,
  validateBlindDataset,
  type BlindEvalDataset,
} from "../../src/index.js";

const PILOT_DATASET = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../fixtures/bench-tasks/session-selection-blind-v1.json",
);
const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("blind labeling & cluster bootstrap evaluation", () => {
  test("checked-in pilot dataset passes privacy audit, split integrity, and achieves full pass under redlines", async () => {
    const dataset = loadBlindDataset(PILOT_DATASET);
    const validation = validateBlindDataset(dataset);
    expect(validation.ok).toBe(true);
    expect(validation.clusterCount).toBeGreaterThanOrEqual(14);
    expect(auditBlindDatasetPrivacy(dataset)).toEqual([]);

    // Paired check using a deliberately naive baseline (always picks first idle session / never clarifies)
    class NaiveThermalBaseline {
      private readonly snapshots: ConstructorParameters<typeof DispatchDecisionEngine>[0]["snapshots"];
      private readonly now: () => number;
      constructor(opts: ConstructorParameters<typeof DispatchDecisionEngine>[0]) {
        this.snapshots = opts.snapshots;
        this.now = opts.now ?? Date.now;
      }
      async decideAsync(req: Parameters<DispatchDecisionEngine["decideAsync"]>[0]) {
        const list = this.snapshots.list({ includeArchived: false });
        const hot = list.find(s => s.cacheState === "hot" && s.lifecycle === "idle_open") ?? null;
        if (req.deliver) req.deliver({ dispatchId: req.dispatchId ?? "d1", taskId: req.taskId, sessionId: hot?.sessionId ?? null, computerId: req.computerId ?? null, engine: "codex", action: hot ? "resume_hot" : "open_new", decoratedPrompt: req.prompt });
        return {
          status: "dispatched" as const,
          admission: "dispatch_now" as const,
          selectedSession: hot,
          engine: "codex" as const,
          action: hot ? ("resume_hot" as const) : ("open_new" as const),
          candidates: hot ? [{ session: hot, score: 50, matchedFiles: [], matchedKeywords: [], estimate: { action: "resume_hot" as const, estimatedTokens: 1000, contextReadTokens: 400, promptTokens: 100, expectedOutputTokens: 500 } }] : [],
          decoratedPrompt: req.prompt,
          reason: "naive",
          record: {
            dispatchId: req.dispatchId ?? "d1",
            taskId: req.taskId,
            createdAt: this.now(),
            snapshotDigest: "0",
            candidates: hot ? [{ sessionId: hot.sessionId, engine: hot.engine, computerId: hot.computerId, lifecycle: hot.lifecycle, cacheState: hot.cacheState, contextTokens: hot.contextTokens, turnCount: hot.turnCount, lastActivityAt: hot.lastActivityAt, score: 50, matchedFiles: [], matchedKeywords: [], action: "resume_hot" as const, estimatedTokens: 1000 }] : [],
            requestedSessionId: req.targetSessionId ?? null,
            requestedEngine: req.engine ?? null,
            selectedSessionId: hot?.sessionId ?? null,
            computerId: req.computerId ?? null,
            engine: "codex" as const,
            action: hot ? ("resume_hot" as const) : ("open_new" as const),
            admission: "dispatch_now" as const,
            status: "dispatched" as const,
            reasonCode: "resume" as const,
            reason: "naive",
            estimatedTokens: 1000,
            estimate: null,
            actualTokens: null,
            actualBillingTokens: null,
            estimateRelativeError: null,
            shadowAdvice: null,
            outcome: null,
            provenanceBanner: "",
          },
        };
      }
    }

    const report = await runBlindEvaluation({
      dataset,
      baselineEngine: NaiveThermalBaseline,
      candidateEngine: DispatchDecisionEngine,
      baselineLabel: "naive-thermal",
      candidateLabel: "current",
      bootstrapIterations: 500,
      seed: 123,
    });

    expect(report.sampleMaturity).toBe("pilot_10_to_99");
    expect(report.holdoutClusterCount).toBe(10);
    expect(report.isSelfCheck).toBe(false);
    expect(report.candidate.explicitPinExcludedCount).toBe(1);
    expect(report.candidate.autoResumeTop5Recall).toBe(1);
    expect(report.candidate.offlineFirstChoiceHitRate).toBe(1);
    expect(report.candidate.freshNewFalseResumeRate).toBe(0);
    expect(report.candidate.clarifyAccuracy).toBe(1);
    expect(report.candidate.overallPassRate).toBe(1);
    expect(report.candidate.criticalGuardrailViolations).toBe(0);
    expect(report.pairedCounts.regressed).toBe(0);
    expect(report.pairedCounts.fixed).toBeGreaterThanOrEqual(8);
    expect(report.allRedlinesPassed).toBe(true);
    // Offline suite must never fabricate E2E continuation or user correction rates.
    expect(report.candidate.onceCorrectResumeRate).toBeNull();
    expect(report.candidate.userCorrectionRate).toBeNull();
    expect(report.pairedDiff.offlineFirstChoiceHitRate.ci95Low).toBeGreaterThan(0);

    const md = formatBlindEvalFeishuSummary(report);
    expect(md).toContain("版本成绩汇总");
    expect(md).toContain("逐题配对对照");
    expect(md).toContain("未测");
  });

  test("validation blocks PII paths/secrets, public regression hash contamination, and split/temporal leakage", async () => {
    const base = loadBlindDataset(PILOT_DATASET);
    const taintedHash = computeSelectionInputHash(base.cases[0]!.input);
    const leaking: BlindEvalDataset = {
      ...base,
      bannedPublicInputHashes: [taintedHash],
      cases: [
        base.cases[0]!,
        {
          ...base.cases[1]!,
          clusterGroupId: base.cases[0]!.clusterGroupId,
          split: "blind_holdout",
          capturedAt: "2026-11-20T00:00:00Z",
          input: {
            ...base.cases[1]!.input,
            request: {
              ...base.cases[1]!.input.request,
              workspaceDir: "/Users/alice/private-repo",
              prompt: "email alice@secretcorp.example or token sk-abcdefghijkl1234",
            },
          },
        },
      ],
    };
    const res = validateBlindDataset(leaking);
    expect(res.ok).toBe(false);
    expect(res.privacyIssues.some(i => i.rule === "personal_macos_home_path")).toBe(true);
    expect(res.privacyIssues.some(i => i.rule === "email_address")).toBe(true);
    expect(res.privacyIssues.some(i => i.rule === "api_secret_token")).toBe(true);
    expect(res.errors.some(e => e.includes("banned public regression"))).toBe(true);
    expect(res.errors.some(e => e.includes("spans multiple splits"))).toBe(true);
    expect(res.errors.some(e => e.includes("temporal split leak"))).toBe(true);

    // Reject self-check by default, reject empty split, detect nested gitContext paths, split taskChain, and solo annotators
    await expect(runBlindEvaluation({ dataset: { ...base, cases: base.cases.filter(c => c.split === "blind_holdout") }, baselineEngine: DispatchDecisionEngine })).rejects.toThrow(/independent baselineEngine/);
    await expect(runBlindEvaluation({ dataset: { ...base, cases: base.cases.filter(c => c.split === "blind_holdout") }, baselineEngine: DispatchDecisionEngine, split: "dev", allowSelfCheck: true })).rejects.toThrow(/matched split/);
    const nestedLeak: BlindEvalDataset = {
      ...base,
      cases: base.cases.map((c, idx) => idx === 0 ? {
        ...c,
        taskChainId: "shared_chain",
        annotation: { ...c.annotation, annotators: ["solo_only"] },
        input: { ...c.input, sessions: [{ ...c.input.sessions[0]!, gitContext: { repoRoot: "/Users/alice/secret", branch: "main" } }] },
      } : idx === 1 ? { ...c, taskChainId: "shared_chain" } : c),
    };
    const nestedRes = validateBlindDataset(nestedLeak);
    expect(nestedRes.ok).toBe(false);
    expect(nestedRes.privacyIssues.some(i => i.field.includes("gitContext.repoRoot"))).toBe(true);
    expect(nestedRes.errors.some(e => e.includes("mapped to multiple clusterGroupIds"))).toBe(true);
    expect(nestedRes.errors.some(e => e.includes(">= 2 distinct independent annotators"))).toBe(true);
  });

  test("redactSessionSelectionTrace anonymizes paths, secrets, and IDs and CLI commands run end-to-end", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blind-cli-"));
    tmpDirs.push(dir);
    const rawFile = path.join(dir, "raw.json");
    const redactedFile = path.join(dir, "redacted.json");
    const evalOut = path.join(dir, "eval-out");

    const redacted = redactSessionSelectionTrace({
      id: "tr_1",
      now: 1800000000000,
      request: {
        prompt: "fix /Users/alice/app/billing.ts for bob@company.org with sk-1234567890abcdef",
        workspaceDir: "/Users/alice/app",
        computerId: "MacBook-Alice",
        targetSessionId: "secret-real-id-99",
      },
      sessions: [
        {
          sessionId: "secret-real-id-99",
          engine: "codex",
          computerId: "MacBook-Alice",
          workspaceDir: "/Users/alice/app",
          gitContext: { repoRoot: "/Users/alice/private-repo", branch: "feat/test", worktree: "/Users/alice/private-wt" },
          activeTurnId: "turn-secret-99",
          ambiguousFiles: [{ path: "/Users/alice/app/secret.ts", candidateSessionIds: ["secret-real-id-99"] }],
          lastHumanMessage: "created by ou_0123456789abcdef012345",
          touchedFiles: ["/Users/alice/app/billing.ts"],
          linkedPullRequests: ["PR-901"],
          turnCount: 3,
          contextTokens: 5000,
          cacheState: "hot",
          lastActivityAt: 1799999990000,
          lifecycle: "idle_open",
        },
      ],
    });
    expect(redacted.request.prompt).not.toContain("/Users/alice");
    expect(redacted.request.prompt).not.toContain("bob@company.org");
    expect(redacted.request.prompt).not.toContain("sk-1234567890abcdef");
    expect(redacted.request.targetSessionId).toBe("sess_01");
    expect(redacted.sessions[0]!.sessionId).toBe("sess_01");
    expect(redacted.sessions[0]!.lastHumanMessage).toContain("<redacted-open-id>");
    expect(redacted.sessions[0]!.gitContext?.repoRoot).toBe("/Users/anon/private-repo");
    expect(redacted.sessions[0]!.gitContext?.worktree).toBe("/Users/anon/private-wt");
    expect((redacted.sessions[0] as Record<string, unknown>).activeTurnId).toBeUndefined();
    expect((redacted.sessions[0] as Record<string, unknown>).ambiguousFiles).toBeUndefined();

    fs.writeFileSync(rawFile, JSON.stringify({
      id: "tr_cli",
      now: 1800000000000,
      request: { prompt: "check /Users/alice/proj/app.ts", workspaceDir: "/Users/alice/proj", computerId: "mac-a" },
      sessions: [],
    }));

    const outLines: string[] = [];
    const redactCode = await runHarnessCli(["bench", "redact", "--in", rawFile, "--out", redactedFile], {}, l => outLines.push(l), l => outLines.push(l));
    expect(redactCode).toBe(0);
    expect(fs.existsSync(redactedFile)).toBe(true);

    // Without --baseline or --allow-self-check CLI rejects unbacked paired gate claim
    const missingBaseCode = await runHarnessCli(["bench", "blind-eval", "--dataset", PILOT_DATASET], {}, () => {}, () => {});
    expect(missingBaseCode).toBe(2);

    const evalLines: string[] = [];
    const evalCode = await runHarnessCli(["bench", "blind-eval", "--dataset", PILOT_DATASET, "--allow-self-check", "--out", evalOut, "--bootstrap", "200", "--json"], {}, l => evalLines.push(l), l => evalLines.push(l));
    expect(evalCode).toBe(1);
    const parsedEval = JSON.parse(evalLines.join("\n"));
    expect(parsedEval.isSelfCheck).toBe(true);
    expect(parsedEval.allRedlinesPassed).toBe(false);
    expect(fs.existsSync(path.join(evalOut, "blind-eval-report.json"))).toBe(true);
    expect(fs.existsSync(path.join(evalOut, "blind-eval-summary.md"))).toBe(true);
  });
});
