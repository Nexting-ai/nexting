import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { CodexObservation, CodexSubagentActivity } from "./codex-observation.js";
import type { CodexParentChildIndex } from "./codex-observer-refs.js";

type ChildObservationSource = {
  observeBriefly: (sessionId: string) => Promise<void>;
  subagentActivitiesFor: (sessionId: string) => CodexSubagentActivity[];
  currentObservation: (sessionId: string) => CodexObservation;
};

/** Proves parent→child from Codex's own on-disk records when no live owner
 * can (Desktop closed / thread on the managed app-server). */
export type CodexChildHistoryVerifier = (
  parentSessionId: string,
  sessionId: string,
) => Promise<boolean>;

/** A child can have a rollout without a Desktop thread owner. Its parent's
 * current state authorizes the read; child observation only adds live status.
 * When Desktop does not host the parent, the parent's own rollout record of
 * the spawn (verified once, then remembered in `index`) authorizes it. */
export async function observeAuthorizedCodexChild(
  source: ChildObservationSource,
  parentSessionId: string,
  sessionId: string,
  prepareChildKey: () => Promise<unknown>,
  index?: CodexParentChildIndex,
  verifyHistory?: CodexChildHistoryVerifier,
): Promise<CodexObservation> {
  let parentObserved = true;
  try {
    await source.observeBriefly(parentSessionId);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "subagent_unavailable") {
      throw error;
    }
    parentObserved = false;
  }
  const inWindow = parentObserved && source.subagentActivitiesFor(parentSessionId).some(
    (activity) => activity.agentThreadId === sessionId,
  );
  let historical = index?.authorize(parentSessionId, sessionId).allowed === true;
  if (!inWindow && !historical && verifyHistory) {
    historical = await verifyHistory(parentSessionId, sessionId).catch(() => false);
    if (historical) {
      index?.rememberEdge({
        parentThreadId: parentSessionId,
        childThreadId: sessionId,
        evidence: "verified-history",
      });
    }
  }
  if (!inWindow && !historical) {
    throw new Error(parentObserved ? "subagent_not_authorized" : "subagent_unavailable");
  }
  await prepareChildKey();
  try {
    await source.observeBriefly(sessionId);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "subagent_unavailable") {
      throw error;
    }
    // Never turn a missing owner into an inferred turn or interrupt target.
    const observation = source.currentObservation(sessionId);
    if (observation.observationState === "observing") return observation;
    return {
      generationId: observation.generationId,
      connectionEpoch: observation.connectionEpoch,
      observationState: "unavailable",
      status: "unknown",
    };
  }
  return source.currentObservation(sessionId);
}

type Json = Record<string, unknown>;
const asRecord = (value: unknown): Json | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;

/** True when the PARENT rollout records spawning exactly this child (a
 * SubAgentActivity item on the parent's own thread naming the child thread)
 * AND the child rollout's session_meta names exactly this parent. Both files
 * are written by Codex itself; one side alone is not enough. */
export async function codexRolloutsRecordChild(
  parentFile: string,
  childFile: string,
  parentSessionId: string,
  sessionId: string,
): Promise<boolean> {
  if (!parentSessionId || !sessionId || parentSessionId === sessionId) return false;
  const childMeta = await firstLine(childFile);
  const meta = asRecord(asRecord(parseJson(childMeta))?.payload);
  const spawn = asRecord(asRecord(asRecord(meta?.source)?.subagent)?.thread_spawn);
  if (meta?.id !== sessionId) return false;
  const declaredParent = spawn?.parent_thread_id ?? meta?.parent_thread_id;
  if (declaredParent !== parentSessionId) return false;
  return await someLine(parentFile, sessionId, (line) => {
    const row = asRecord(parseJson(line));
    const payload = asRecord(row?.payload);
    if (!payload) return false;
    if (payload.type === "subAgentActivity") {
      return payload.parentThreadId === parentSessionId && payload.agentThreadId === sessionId;
    }
    if (row?.type !== "event_msg" || payload.type !== "item_completed") return false;
    if (payload.thread_id !== parentSessionId) return false;
    const item = asRecord(payload.item);
    if (item?.type !== "SubAgentActivity" && item?.type !== "subAgentActivity") return false;
    return (item.agent_thread_id ?? item.agentThreadId) === sessionId;
  });
}

function parseJson(line: string | null): unknown {
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

async function firstLine(file: string): Promise<string | null> {
  let found: string | null = null;
  await someLine(file, null, (line) => {
    found = line;
    return true;
  });
  return found;
}

/** Stream a jsonl file; only lines containing `needle` reach `match`. */
async function someLine(
  file: string,
  needle: string | null,
  match: (line: string) => boolean,
): Promise<boolean> {
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (needle !== null && !line.includes(needle)) continue;
      if (match(line)) return true;
    }
    return false;
  } finally {
    lines.close();
    stream.destroy();
  }
}
