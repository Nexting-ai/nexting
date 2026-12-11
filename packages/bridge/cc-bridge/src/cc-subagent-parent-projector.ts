import {
  ClaudeCodeSubagentCompatV1,
  type ClaudeCodeSubagentEvidence,
} from "./cc-subagent-compat-v1.js";
import type {
  CCSubagentFailureEvidence,
  CCSubagentProjection,
} from "./cc-subagent-types.js";
import type { CCSubagentSummary } from "./protocol.js";
import type { TranscriptEntry } from "./types.js";
import { createTranscriptProjector } from "./transcript.js";

type MutableProjection = Omit<CCSubagentProjection, "showsSpinner">;
type SupportedTerminalStatus = "completed" | "failed" | "killed";
type TerminalEvidenceProvenance = "exact_tool_use" | "agent_id";

function applyTerminal(
  projection: MutableProjection,
  auxiliaryTerminalToolUseIds: Set<string>,
  provenance: TerminalEvidenceProvenance,
  status: SupportedTerminalStatus,
  failure?: CCSubagentFailureEvidence,
): void {
  if (provenance === "exact_tool_use") {
    auxiliaryTerminalToolUseIds.delete(projection.toolUseId);
  }
  if (projection.status !== "running") return;
  projection.status = status;
  if (provenance === "agent_id") {
    auxiliaryTerminalToolUseIds.add(projection.toolUseId);
  }
  if (!failure) return;
  projection.failureCode = failure.metadata.failureCode;
  projection.nextAction = failure.metadata.nextAction;
  projection.failureSummary = failure.protected.failureSummary;
}

function resetAuxiliaryTerminal(
  projection: MutableProjection,
  auxiliaryTerminalToolUseIds: Set<string>,
): void {
  if (!auxiliaryTerminalToolUseIds.has(projection.toolUseId)) return;
  projection.status = "running";
  auxiliaryTerminalToolUseIds.delete(projection.toolUseId);
  delete projection.failureCode;
  delete projection.nextAction;
  delete projection.failureSummary;
}

function markAgentIdAmbiguous(
  projections: Map<string, MutableProjection>,
  toolUseIdByAgentId: Map<string, string | null>,
  auxiliaryTerminalToolUseIds: Set<string>,
  agentId: string,
): void {
  const mappedToolUseId = toolUseIdByAgentId.get(agentId);
  if (mappedToolUseId) {
    const mappedProjection = projections.get(mappedToolUseId);
    if (mappedProjection) {
      resetAuxiliaryTerminal(mappedProjection, auxiliaryTerminalToolUseIds);
    }
  }
  toolUseIdByAgentId.set(agentId, null);
}

function applyEvidence(
  projections: Map<string, MutableProjection>,
  asyncToolUseIds: Set<string>,
  toolUseIdByAgentId: Map<string, string | null>,
  auxiliaryTerminalToolUseIds: Set<string>,
  evidence: ClaudeCodeSubagentEvidence,
): void {
  if (evidence.kind === "agent_tool_use") {
    if (!projections.has(evidence.toolUseId)) {
      if (projections.size >= CC_PARENT_AGENT_IDENTITY_LEDGER_MAX) {
        throw new Error("CC parent Agent identity ledger exceeds source-derived bound");
      }
      projections.set(evidence.toolUseId, {
        toolUseId: evidence.toolUseId,
        ...(evidence.agentType ? { agentType: evidence.agentType } : {}),
        status: "running",
      });
    }
    return;
  }

  if (evidence.kind === "agent_launch") {
    const projection = projections.get(evidence.toolUseId);
    if (!projection) return;
    if (projection.agentId && projection.agentId !== evidence.agentId) {
      markAgentIdAmbiguous(
        projections,
        toolUseIdByAgentId,
        auxiliaryTerminalToolUseIds,
        projection.agentId,
      );
      markAgentIdAmbiguous(
        projections,
        toolUseIdByAgentId,
        auxiliaryTerminalToolUseIds,
        evidence.agentId,
      );
      resetAuxiliaryTerminal(projection, auxiliaryTerminalToolUseIds);
      return;
    }

    projection.agentId = evidence.agentId;
    asyncToolUseIds.add(evidence.toolUseId);
    const mappedToolUseId = toolUseIdByAgentId.get(evidence.agentId);
    if (mappedToolUseId === undefined) {
      toolUseIdByAgentId.set(evidence.agentId, evidence.toolUseId);
    } else if (mappedToolUseId !== evidence.toolUseId) {
      markAgentIdAmbiguous(
        projections,
        toolUseIdByAgentId,
        auxiliaryTerminalToolUseIds,
        evidence.agentId,
      );
      resetAuxiliaryTerminal(projection, auxiliaryTerminalToolUseIds);
    }
    return;
  }

  if (evidence.kind === "agent_result") {
    const projection = projections.get(evidence.toolUseId);
    if (!projection || asyncToolUseIds.has(evidence.toolUseId)) return;
    applyTerminal(
      projection,
      auxiliaryTerminalToolUseIds,
      "exact_tool_use",
      evidence.status,
      evidence.failure,
    );
    return;
  }

  if (evidence.kind === "task_output") {
    if (evidence.status === "running") return;
    const toolUseId = toolUseIdByAgentId.get(evidence.taskId);
    if (!toolUseId) return;
    const projection = projections.get(toolUseId);
    if (!projection || projection.agentId !== evidence.taskId) return;
    applyTerminal(
      projection,
      auxiliaryTerminalToolUseIds,
      "agent_id",
      evidence.status,
      evidence.failure,
    );
    return;
  }

  if (evidence.kind === "task_notification") {
    if (evidence.source !== "terminal") return;
    const projection = projections.get(evidence.toolUseId);
    if (!projection || projection.agentId !== evidence.taskId) return;
    applyTerminal(
      projection,
      auxiliaryTerminalToolUseIds,
      "exact_tool_use",
      evidence.status,
      evidence.failure,
    );
  }
}

export function projectParentSubagents(
  rawParentLines: readonly string[],
): CCSubagentProjection[] {
  const compat = new ClaudeCodeSubagentCompatV1();
  const projections = new Map<string, MutableProjection>();
  const asyncToolUseIds = new Set<string>();
  const toolUseIdByAgentId = new Map<string, string | null>();
  const auxiliaryTerminalToolUseIds = new Set<string>();
  for (const line of rawParentLines) {
    for (const evidence of compat.readLine(line)) {
      applyEvidence(
        projections,
        asyncToolUseIds,
        toolUseIdByAgentId,
        auxiliaryTerminalToolUseIds,
        evidence,
      );
    }
  }
  return Array.from(projections.values(), (projection) => ({
    ...projection,
    showsSpinner: projection.status === "running",
  }));
}

export type CCParentSubagentCoordinate = {
  toolUseId: string;
  rawRecordIndex: number;
  absoluteIndex: number;
  placementIndex: number;
};

export const CC_PARENT_SUBAGENT_SUMMARY_MAX = 240;
const CC_PARENT_SOURCE_MAX_BYTES = 64 * 1024 * 1024;
const MIN_AGENT_IDENTITY_RECORD_BYTES = Buffer.byteLength(
  `${JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "a", name: "Agent" }],
    },
  })}\n`,
  "utf8",
);
export const CC_PARENT_AGENT_IDENTITY_LEDGER_MAX = Math.floor(
  CC_PARENT_SOURCE_MAX_BYTES / MIN_AGENT_IDENTITY_RECORD_BYTES,
);

export type ProjectParentSubagentSummariesOptions = {
  parentHandle: string;
  parentSessionId: string;
  cardAnchorFor: (toolUseId: string) => string;
  presentationWindow?: { startIndex: number; endIndex: number };
  presentationToolUseIds?: ReadonlySet<string>;
};

export type ProjectedParentSubagents = {
  coordinates: CCParentSubagentCoordinate[];
  subagents: CCSubagentSummary[];
  total: number;
};

/**
 * Full-file identity/evidence pass. It retains only immutable identities,
 * lifecycle metadata, and projected-prefix coordinates; visible transcript
 * entries remain the responsibility of the bounded transcript reader.
 */
export type CCParsedParentLine = {
  raw: string;
  entries: readonly TranscriptEntry[];
};

export function projectParentSubagentSummaries(
  rawParentLines: Iterable<string | CCParsedParentLine>,
  options: ProjectParentSubagentSummariesOptions,
): ProjectedParentSubagents {
  const compat = new ClaudeCodeSubagentCompatV1();
  const projections = new Map<string, MutableProjection>();
  const asyncToolUseIds = new Set<string>();
  const toolUseIdByAgentId = new Map<string, string | null>();
  const auxiliaryTerminalToolUseIds = new Set<string>();
  const coordinates = new Map<string, CCParentSubagentCoordinate>();
  const resultOnlyPlacement = new Map<string, number>();
  const isRelevant = (toolUseId: string): boolean => {
    if (options.presentationToolUseIds?.has(toolUseId)) return true;
    const coordinate = coordinates.get(toolUseId);
    const fallback = resultOnlyPlacement.get(toolUseId);
    const window = options.presentationWindow;
    return !!window && (
      (!!coordinate &&
        coordinate.absoluteIndex >= window.startIndex &&
        coordinate.absoluteIndex < window.endIndex) ||
      (fallback !== undefined &&
        fallback >= window.startIndex &&
        fallback <= window.endIndex)
    );
  };
  let projectedPrefix = 0;

  const transcriptProjector = createTranscriptProjector();
  let rawRecordIndex = 0;
  for (const source of rawParentLines) {
    const line = typeof source === "string" ? source : source.raw;
    const lineEntries = typeof source === "string"
      ? transcriptProjector.projectLine(line)
      : source.entries;
    const evidences = compat.readLine(line);
    for (const evidence of evidences) {
      if (evidence.kind === "agent_tool_use" && !coordinates.has(evidence.toolUseId)) {
        const entryOrdinal = lineEntries.findIndex(
          (entry) =>
            entry.kind === "tool_use" &&
            entry.uuid === evidence.toolUseId &&
            entry.name === "Agent",
        );
        if (entryOrdinal >= 0) {
          const absoluteIndex = projectedPrefix + entryOrdinal;
          coordinates.set(evidence.toolUseId, {
            toolUseId: evidence.toolUseId,
            rawRecordIndex,
            absoluteIndex,
            placementIndex: absoluteIndex,
          });
        }
      }
      const affectedToolUseId =
        "toolUseId" in evidence
          ? evidence.toolUseId
          : toolUseIdByAgentId.get(evidence.taskId) ?? undefined;
      const previousStatus = affectedToolUseId
        ? projections.get(affectedToolUseId)?.status
        : undefined;
      applyEvidence(
        projections,
        asyncToolUseIds,
        toolUseIdByAgentId,
        auxiliaryTerminalToolUseIds,
        evidence,
      );
      const nextStatus = affectedToolUseId
        ? projections.get(affectedToolUseId)?.status
        : undefined;
      if (
        affectedToolUseId &&
        evidence.kind === "agent_result" &&
        previousStatus === "running" &&
        nextStatus !== undefined &&
        nextStatus !== "running"
      ) {
        const resultOrdinal = lineEntries.findIndex(
          (entry) =>
            entry.kind === "tool_result" &&
            entry.toolUseId === affectedToolUseId,
        );
        if (resultOrdinal >= 0) {
          resultOnlyPlacement.set(
            affectedToolUseId,
            projectedPrefix + resultOrdinal,
          );
        }
      }
      if (
        affectedToolUseId &&
        evidence.kind === "task_notification" &&
        lineEntries.length === 0 &&
        previousStatus === "running" &&
        nextStatus !== undefined &&
        nextStatus !== "running"
      ) {
        resultOnlyPlacement.set(affectedToolUseId, projectedPrefix);
      }
    }
    projectedPrefix += lineEntries.length;
    rawRecordIndex += 1;
  }

  const orderedToolUseIds = Array.from(projections.keys()).filter((toolUseId) =>
    coordinates.has(toolUseId)
  );
  const relevantToolUseIds = orderedToolUseIds.filter(isRelevant);
  const selected = new Set(
    relevantToolUseIds.slice(-CC_PARENT_SUBAGENT_SUMMARY_MAX),
  );
  for (
    let index = orderedToolUseIds.length - 1;
    index >= 0 && selected.size < CC_PARENT_SUBAGENT_SUMMARY_MAX;
    index -= 1
  ) {
    selected.add(orderedToolUseIds[index]!);
  }

  const subagents: CCSubagentSummary[] = [];
  for (const toolUseId of orderedToolUseIds) {
    if (!selected.has(toolUseId)) continue;
    const projection = projections.get(toolUseId)!;
    const coordinate = coordinates.get(toolUseId)!;
    subagents.push({
      parentHandle: options.parentHandle,
      parentSessionId: options.parentSessionId,
      toolUseId,
      toolUsePlacementIndex: coordinate.absoluteIndex,
      ...(resultOnlyPlacement.has(toolUseId)
        ? { resultOnlyPlacementIndex: resultOnlyPlacement.get(toolUseId)! }
        : {}),
      cardAnchor: options.cardAnchorFor(toolUseId),
      ...(projection.agentId ? { agentId: projection.agentId } : {}),
      ...(projection.agentType ? { agentType: projection.agentType } : {}),
      identityState: "pending",
      status: projection.status,
      detailAvailable: false,
      ...(projection.failureCode ? { failureCode: projection.failureCode } : {}),
      ...(projection.failureSummary
        ? { failureSummary: projection.failureSummary }
        : {}),
      ...(projection.nextAction ? { nextAction: projection.nextAction } : {}),
    });
  }
  return {
    coordinates: orderedToolUseIds
      .filter((toolUseId) => selected.has(toolUseId))
      .map((toolUseId) => coordinates.get(toolUseId)!),
    subagents,
    total: projectedPrefix,
  };
}

export type CCParentSubagentCardPlacement = {
  cardAnchor: string;
  placementIndex: number;
  source: "tool_use" | "result_only";
};

/** Resolves one card per immutable anchor for the currently loaded parent page. */
export function placeParentSubagentCards(
  summaries: readonly CCSubagentSummary[],
  window: { startIndex: number; total: number; endIndex?: number },
): CCParentSubagentCardPlacement[] {
  const endIndex = Math.min(window.endIndex ?? window.total, window.total);
  const seen = new Set<string>();
  const placements: CCParentSubagentCardPlacement[] = [];
  for (const summary of summaries) {
    if (seen.has(summary.cardAnchor)) continue;
    const toolLoaded =
      summary.toolUsePlacementIndex >= window.startIndex &&
      summary.toolUsePlacementIndex < endIndex;
    const fallback = summary.resultOnlyPlacementIndex;
    if (!toolLoaded && (fallback === undefined || fallback < window.startIndex || fallback > endIndex)) {
      continue;
    }
    seen.add(summary.cardAnchor);
    placements.push({
      cardAnchor: summary.cardAnchor,
      placementIndex: toolLoaded ? summary.toolUsePlacementIndex : fallback!,
      source: toolLoaded ? "tool_use" : "result_only",
    });
    if (placements.length >= CC_PARENT_SUBAGENT_SUMMARY_MAX) break;
  }
  return placements;
}
