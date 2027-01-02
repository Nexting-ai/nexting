import path from "node:path";
import { isWindowsWorkspacePath, normalizeWorkspacePath } from "./snapshot.js";
import {
  compatibleNormalizedWorkspaces,
  createRelevanceScorer,
  type RelevanceSessionLike,
} from "./portable/relevance.js";

export { buildPoolIdf, extractMentionedFiles, stemEnglish, stripProvenanceBanner } from "./portable/relevance.js";
export type {
  CandidateFeatureAnalysis, PromptAnalysis, PromptRelevanceQuery, RelevanceScoreDetail, RelevanceSessionLike,
} from "./portable/relevance.js";

function hasParentTraversalSegment(p: string): boolean {
  const isWin = isWindowsWorkspacePath(p);
  return (isWin ? p.replace(/\\/g, "/") : p).split("/").some(seg => (isWin ? seg.trim() : seg) === "..");
}

/** Checks directory compatibility across normalized workspace strings while isolating separate worktrees. */
export function workspaceDirsCompatible(sessionDir: string, requestDir?: string): boolean {
  if (requestDir === undefined) return true;
  if (!requestDir.trim() || !sessionDir || !sessionDir.trim()) return false;
  if (hasParentTraversalSegment(sessionDir) || hasParentTraversalSegment(requestDir)) return false;
  return compatibleNormalizedWorkspaces(normalizeWorkspacePath(sessionDir), normalizeWorkspacePath(requestDir));
}

function isExplicitSyntheticSessionLike(s: RelevanceSessionLike): boolean {
  if (s.synthetic === true) return true;
  if (/^(?:__synthetic__|synthetic-|test-harness-|harness-test-)/i.test(s.sessionId.trim())) return true;
  if (/\/__synthetic__(?:\/|$)/i.test(s.workspaceDir.replace(/\\/g, "/"))) return true;
  return typeof s.lastHumanMessage === "string" && /^\[(?:synthetic-test|test-harness)\b/i.test(s.lastHumanMessage.trim());
}

export const {
  analyzePromptRelevance,
  analyzeSessionFeatures,
  filesMatchForSession,
  scoreCandidateRelevance,
  hasAmbiguousRelevanceTie,
} = createRelevanceScorer({
  basename: path.posix.basename,
  normalizeForComparison: path.posix.normalize,
  normalizeAbsolute(file) {
    return isWindowsWorkspacePath(file) ? path.win32.normalize(file).replace(/\\/g, "/") : path.posix.normalize(file);
  },
  resolveRelative(workspaceDir, file) {
    const root = normalizeWorkspacePath(workspaceDir);
    return isWindowsWorkspacePath(workspaceDir) ? path.win32.resolve(root, file).replace(/\\/g, "/") : path.posix.resolve(root, file);
  },
  isSynthetic: isExplicitSyntheticSessionLike,
});
