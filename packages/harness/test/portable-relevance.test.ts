import { posix } from "node:path";
import { expect, test } from "vitest";
import {
  buildPoolIdf,
  compatibleNormalizedWorkspaces,
  createRelevanceScorer,
  type RelevanceSessionLike,
} from "../src/portable/index.js";
import * as local from "../src/relevance.js";

function scorer(root: string) {
  return createRelevanceScorer({
    basename: posix.basename,
    normalizeForComparison: posix.normalize,
    normalizeAbsolute: posix.normalize,
    resolveRelative: (dir, file) => posix.resolve(root, dir, file),
    isSynthetic: session => session.synthetic === true,
  });
}

const session: RelevanceSessionLike = {
  sessionId: "synthetic-a",
  workspaceDir: "/project",
  lastHumanMessage: "Retry a disconnected upload",
  touchedFiles: ["src/upload.ts"],
  cacheState: "hot",
  lifecycle: "idle_open",
  lastActivityAt: 200,
};

test("each scorer retains its own path resolver and preserves absolute target paths", () => {
  const left = scorer("/left");
  const right = scorer("/right");
  const query = { prompt: "upload", workspaceDir: "app", targetFiles: ["src/upload.ts", "/other/a.ts"] };
  expect(left.analyzePromptRelevance(query).resolvedTargetAbsFiles).toEqual(["/left/app/src/upload.ts", "/other/a.ts"]);
  expect(right.analyzePromptRelevance(query).resolvedTargetAbsFiles).toEqual(["/right/app/src/upload.ts", "/other/a.ts"]);
  expect(left.filesMatchForSession("src/upload.ts", "/left/app/src/upload.ts", false, "app")).toBe(true);
  expect(right.filesMatchForSession("src/upload.ts", "/left/app/src/upload.ts", false, "app")).toBe(false);
});

test("the local entry still handles drive paths and rejects traversal and separate worktrees", () => {
  expect(local.analyzePromptRelevance({
    prompt: "upload", workspaceDir: "C:\\app", targetFiles: ["src\\upload.ts"],
  }).resolvedTargetAbsFiles).toEqual(["C:/app/src/upload.ts"]);
  expect(local.workspaceDirsCompatible("C:\\app", "C:\\app\\src")).toBe(true);
  expect(local.workspaceDirsCompatible("C:\\app", "C:\\app\\.. \\app")).toBe(false);
  expect(local.workspaceDirsCompatible("/project")).toBe(true);
  expect(local.workspaceDirsCompatible("/project", " ")).toBe(false);
  expect(compatibleNormalizedWorkspaces("/repo", "/repo/.worktrees/feature")).toBe(false);
  expect(compatibleNormalizedWorkspaces("/repo/.worktrees/a", "/repo/.worktrees/a/lib")).toBe(true);
  expect(compatibleNormalizedWorkspaces("/repo", "/repo2")).toBe(false);
});

test("ranking prioritizes a work item and keeps equal real sessions ambiguous", () => {
  const core = scorer("/");
  const features = core.analyzeSessionFeatures(session);
  const input = {
    session, features, poolIdf: buildPoolIdf([features]), sameWorkspace: true, sameWorkItem: false,
    eligibleWorkspaceCount: 1,
    promptAnalysis: core.analyzePromptRelevance({ prompt: "retry upload", targetFiles: ["src/upload.ts"] }),
  };
  const rank = core.scoreCandidateRelevance(input);
  expect(rank?.matchedFiles).toEqual(["src/upload.ts"]);
  expect(core.scoreCandidateRelevance({ ...input, sameWorkItem: true })!.relevanceScore)
    .toBeGreaterThan(rank!.relevanceScore);
  const first = { session, features, relevanceScore: rank!.relevanceScore };
  const second = { ...first, session: { ...session, sessionId: "synthetic-b" } };
  expect(core.hasAmbiguousRelevanceTie(first, second)).toBe(true);
  expect(local.hasAmbiguousRelevanceTie(first, second)).toBe(false);
  const twins = [first, second].map(item => ({ ...item, session: { ...item.session, synthetic: true } }));
  expect(core.hasAmbiguousRelevanceTie(twins[0]!, twins[1]!)).toBe(false);
  expect(core.hasAmbiguousRelevanceTie(twins[0]!, {
    ...twins[1]!, session: { ...twins[1]!.session, lastActivityAt: 201 },
  })).toBe(true);
});
