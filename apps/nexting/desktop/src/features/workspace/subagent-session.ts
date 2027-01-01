import { invoke } from "../../lib/native";
import { matchesQuestionReplies, type CursorHistoryBoundary, type LocalTranscriptResult } from "../../../electron/shared/local-transcript";
import { decodeErrorInfo } from "./error-info";
import type { PaperRow } from "./workspace-model";

export const SUBAGENT_PAGE_SIZE = 160;

export type CCTranscriptEntry = {
  detailDigest?: string;
  kind: string;
  uuid?: string;
  text?: string;
  timestamp?: string | number | null;
  subtype?: string;
  name?: string;
  inputJson?: string;
  questionReplies?: PaperRow["questionReplies"];
  questionText?: string;
  messageText?: string;
  codexSubagent?: PaperRow["codexSubagent"];
  codexExecution?: PaperRow["codexExecution"];
  codexWork?: PaperRow["codexWork"];
  commandActions?: { type: string }[];
  toolUseId?: string;
  isError?: boolean;
  isApiErrorMessage?: boolean;
  hiddenOnOfficialWindow?: boolean;
  fileChanges?: { path: string; kind?: { type?: string; move_path?: string | null } | string }[];
  fileChangeStatus?: string;
  errorInfo?: unknown;
};

// Codex titles finished browser work with a message that holds only this mark.
const browserHeadline = (text: string) =>
  /^\s*::browser-complete\{title="((?:[^"\\\r\n]|\\.)+)"\}\s*$/.exec(text)?.[1].replace(/\\(.)/g, "$1").trim();

function transcriptTime(value: CCTranscriptEntry["timestamp"]): number | undefined {
  const at = typeof value === "number" ? value : typeof value === "string" && value.trim()
    ? (/^[+-]?\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : Date.parse(value)) : NaN;
  return Number.isFinite(new Date(at).getTime()) ? at : undefined;
}

export type LocalSource = { sessionId: string; engine: "codex" | "cc" };

export function continuousQuery(engine: string | null | undefined, prior?: TranscriptPage) {
  if (engine !== "cc" && engine !== "claude" && engine !== "codex") return {};
  if (!prior) return { continuous: true };
  return prior.epoch ? { continuous: true, epoch: prior.epoch, beforeIndex: prior.startIndex } : {};
}

export function incrementalContinuousQuery(engine: string | null | undefined, prior?: TranscriptPage | null) {
  if (engine !== "cc" && engine !== "claude" && engine !== "codex") return {};
  if (prior?.epoch && prior.entries.length > 0) {
    return {
      continuous: true as const,
      epoch: prior.epoch,
      afterIndex: prior.startIndex + prior.entries.length,
    };
  }
  return { continuous: true as const };
}

/** Apply an unchanged or incremental local transcript reply onto an existing page without re-allocating unchanged entries. */
export function applyIncrementalTranscript(
  previous: TranscriptPage | undefined | null,
  page: LocalTranscriptResult,
  extra?: { local?: boolean; protectedFrame?: boolean },
): TranscriptPage {
  if (previous && page.unchanged === true && page.epoch && previous.epoch === page.epoch &&
      (page.total === undefined || previous.total === page.total)) {
    const nextCwd = page.cwd ?? previous.cwd;
    const displaySame = JSON.stringify(previous.codexDisplay) === JSON.stringify(page.codexDisplay);
    const protectedFrame = extra?.protectedFrame ?? previous.protectedFrame;
    if (displaySame && nextCwd === previous.cwd && protectedFrame === previous.protectedFrame) {
      return previous;
    }
    return {
      ...previous,
      cwd: nextCwd,
      codexDisplay: page.codexDisplay,
      ...(extra?.protectedFrame !== undefined ? { protectedFrame: extra.protectedFrame } : {}),
    };
  }
  if (
    previous &&
    page.incremental === true &&
    page.epoch &&
    previous.epoch === page.epoch &&
    page.startIndex >= previous.startIndex &&
    page.startIndex <= previous.startIndex + previous.entries.length
  ) {
    const prefixLen = page.startIndex - previous.startIndex;
    const entries =
      prefixLen === previous.entries.length
        ? [...previous.entries, ...(page.entries as CCTranscriptEntry[])]
        : [...previous.entries.slice(0, prefixLen), ...(page.entries as CCTranscriptEntry[])];
    return {
      ...previous,
      entries,
      total: page.total,
      cwd: page.cwd ?? previous.cwd,
      codexDisplay: page.codexDisplay,
      ...(extra?.local !== undefined ? { local: extra.local } : {}),
      ...(extra?.protectedFrame !== undefined ? { protectedFrame: extra.protectedFrame } : {}),
    };
  }
  return {
    kind: "transcript",
    ...(extra?.local !== undefined ? { local: extra.local } : {}),
    cwd: page.cwd,
    epoch: page.epoch,
    codexDisplay: page.codexDisplay,
    entries: page.entries as CCTranscriptEntry[],
    startIndex: page.startIndex,
    total: page.total,
    before: page.before,
    ...(extra?.protectedFrame !== undefined ? { protectedFrame: extra.protectedFrame } : {}),
  };
}

function disclosure(source: LocalSource | undefined, entry: CCTranscriptEntry, index: number) {
  if (!source || !entry.detailDigest) return undefined;
  const { sessionId, engine } = source;
  const digest = entry.detailDigest;
  return async () => {
    const result = await invoke<LocalTranscriptResult>("session_snapshot_transcript", {
      sessionId, engine, continuous: true, detail: { index, digest },
    });
    const row = result.entries[0];
    const text = entry.kind === "tool_use" ? row?.inputJson : row?.text;
    if (!result.found || result.engine !== engine || result.sessionId !== sessionId ||
        result.startIndex !== index || row?.kind !== entry.kind || typeof text !== "string")
      throw new Error("session_source_mismatch");
    return text;
  };
}

export function decodeTranscriptToPaperRows(
  entries: CCTranscriptEntry[],
  startIndex = 0,
  terminal: boolean | "running" | "unknown" | "interrupted" = false,
  source?: LocalSource,
): PaperRow[] {
  const rows: PaperRow[] = [];
  type Call = { row: PaperRow; paired: boolean };
  const calls = new Map<string, Call>();
  const unpaired: Call[] = [];
  const running = new Set<PaperRow>();
  const finishRunning = () => {
    // A later prompt is not a receipt for an unpaired native tool call.
    for (const row of running)
      row.toolStatus = typeof terminal === "string" ? "unknown" : "completed";
    running.clear();
  };

  for (const [index, entry] of entries.entries()) {
    if (!entry || entry.hiddenOnOfficialWindow) continue;
    const text = typeof entry.text === "string" ? entry.text : "";
    // The slice offset stays stable when earlier pages are prepended. UUIDs
    // alone can repeat across blocks of the same original engine message.
    const base = { id: `transcript-${startIndex + index}`, at: transcriptTime(entry.timestamp), text };
    switch (entry.kind) {
      case "user_text":
      case "assistant_text":
        if (!text.trim()) break;
        finishRunning();
        if (entry.kind === "assistant_text" && source?.engine === "codex") {
          const headline = browserHeadline(text);
          if (headline) {
            rows.push({ ...base, role: "assistant", text: headline, headline });
            break;
          }
        }
        rows.push({ ...base, role: entry.kind === "user_text" ? "user" : entry.isApiErrorMessage ? "system" : "assistant",
          ...(entry.kind === "user_text" && matchesQuestionReplies(text, entry.questionReplies)
            ? { questionReplies: entry.questionReplies } : {}),
          ...(source?.engine === "codex" && entry.codexWork && entry.codexWork.start >= startIndex
            ? { codexWork: entry.codexWork } : {}),
          ...(entry.isApiErrorMessage ? { failed: true } : {}) });
        break;
      case "thinking":
      case "reasoning_summary":
        if (text.trim()) rows.push({ ...base, role: "thinking" });
        break;
      case "tool_use": {
        // Codex records one MCP call twice, first as the request and then as the
        // typed item. Only its own ID, never a shared message UUID, can join them.
        const same = !entry.toolUseId && entry.uuid && entry.name === "mcp_tool" ? calls.get(entry.uuid) : undefined;
        if (same?.row.name === "mcp_tool") {
          if (!same.paired) {
            same.row.parameters = entry.inputJson;
            same.row.detailInput = entry.detailDigest ? disclosure(source, entry, startIndex + index) : undefined;
          }
          break;
        }
        if (entry.name === "send_message_to_user_async" && entry.messageText?.trim()) {
          rows.push({ ...base, role: "assistant", text: entry.messageText, asyncMessage: true });
          // Its receipt only says the message was accepted.
          if (entry.uuid) calls.set(entry.uuid, { row: { ...base, role: "tool" }, paired: false });
          break;
        }
        const row: PaperRow = { ...base, role: "tool", name: entry.name || "tool", parameters: entry.inputJson, toolStatus: "running" };
        if (entry.name === "request_user_input_async" && typeof entry.questionText === "string")
          Object.assign(row, { questionText: entry.questionText, ...(entry.uuid ? { questionItemId: entry.uuid } : {}) });
        if (entry.codexExecution) row.codexExecution = entry.codexExecution;
        // A single native action kind can name a command without parsing shell text.
        if (Array.isArray(entry.commandActions) && entry.commandActions.length) {
          const kind = entry.commandActions[0]?.type;
          if ((kind === "read" || kind === "listFiles" || kind === "search") &&
              entry.commandActions.every(action => action?.type === kind)) row.commandAction = kind;
        }
        if (entry.detailDigest) row.detailInput = disclosure(source, entry, startIndex + index);
        const call = { row, paired: false };
        rows.push(row);
        unpaired.push(call);
        if (entry.uuid) calls.set(entry.uuid, call);
        if (entry.toolUseId) calls.set(entry.toolUseId, call);
        running.add(row);
        break;
      }
      case "tool_result": {
        // Older Codex rollouts carry the call ID in the result UUID.
        const key = entry.toolUseId || (entry.uuid?.startsWith("tool-result-") ? entry.uuid.slice("tool-result-".length) : "");
        while (unpaired.at(-1)?.paired) unpaired.pop();
        const call = key ? calls.get(key) : unpaired.at(-1);
        // The typed item already carried this result.
        if (call?.paired && !entry.toolUseId && call.row.name === "mcp_tool") break;
        const row = call && !call.paired ? call.row : { ...base, role: "tool" as const, name: entry.name || "tool" };
        if (call && !call.paired) {
          call.paired = true;
          running.delete(row);
        } else rows.push(row);
        if (entry.detailDigest) row.detailOutput = disclosure(source, entry, startIndex + index);
        if (entry.subtype === "grok_read" && !entry.isError) row.commandAction = "read";
        if (entry.isError) Object.assign(row, { error: text, failed: true, toolStatus: "failed" });
        else Object.assign(row, { result: text, toolStatus: "completed" });
        break;
      }
      case "file_change": {
        const changes = Array.isArray(entry.fileChanges) ? entry.fileChanges.flatMap(change => {
          if (typeof change?.path !== "string" || !change.path) return [];
          const kind = typeof change.kind === "string" ? change.kind : change.kind?.type;
          const moveTo = typeof change.kind === "object" ? change.kind?.move_path : undefined;
          return [{ path: change.path, ...(kind ? { kind } : {}), ...(moveTo ? { moveTo } : {}) }];
        }) : [];
        const status = entry.fileChangeStatus?.toLowerCase();
        const failed = entry.isError === true || ["failed", "failure", "rejected", "declined", "denied"].includes(status ?? "");
        const summary = changes.map(change => [change.kind,
          change.moveTo ? `${change.path} → ${change.moveTo}` : change.path].filter(Boolean).join(" ")).join("\n");
        if (!changes.length && !text.trim() && !status && !failed) break;
        rows.push({ ...base, role: "tool", name: "edit",
          parameters: changes.length ? JSON.stringify({ changes }) : undefined,
          ...(failed ? { failed, error: text || summary } : { result: text || summary }),
          toolStatus: failed ? "failed" : status === "inprogress" ? "running" : "completed" });
        break;
      }
      case "image":
        if (source && entry.subtype !== "inline_image") {
          const read = disclosure(source, entry, startIndex + index);
          rows.push({ ...base, role: "system", ...(read && entry.detailDigest
            ? { detailImage: { ...source, digest: entry.detailDigest, read } }
            : !text ? { collaborationState: "image_unavailable" } : {}) });
        }
        break;
      case "system": {
        if (entry.codexSubagent) {
          const row: PaperRow = { ...base, role: "system", codexSubagent: entry.codexSubagent };
          // The start replaces the spawn call it reports.
          const spawn = entry.uuid ? calls.get(entry.uuid) : undefined;
          const place = spawn && !spawn.row.failed ? rows.indexOf(spawn.row) : -1;
          if (spawn && place >= 0) {
            running.delete(spawn.row);
            rows[place] = { ...row, id: spawn.row.id };
          } else rows.push(row);
          break;
        }
        if ((entry.subtype === "image_unavailable" || entry.subtype === "grok_notice") && text) {
          rows.push({ ...base, role: "system" });
          break;
        }
        const errorInfo = decodeErrorInfo(entry.errorInfo);
        if (errorInfo) rows.push({ ...base, role: "system", failed: true, errorInfo });
        else if (entry.subtype === "context_compacted") {
          rows.push({ ...base, role: "system", text: "", collaborationState: entry.subtype });
        } else if (entry.subtype === "turn_aborted") {
          for (const row of running) row.toolStatus = "interrupted";
          running.clear();
          rows.push({ ...base, role: "system", collaborationState: entry.subtype });
        }
        break;
      }
    }
  }
  if (terminal === true) finishRunning();
  if (terminal === "interrupted" || terminal === "unknown") {
    for (const row of running) row.toolStatus = terminal;
  }
  return rows;
}

export type TranscriptPage = {
  epoch?: string;
  kind: "transcript";
  entries: CCTranscriptEntry[];
  startIndex: number;
  total?: number;
  before?: CursorHistoryBoundary;
  local?: boolean;
  cwd?: string | null;
  codexDisplay?: LocalTranscriptResult["codexDisplay"];
  protectedFrame?: boolean;
};

// Cursor offsets refer to records, not display rows. Only retain previously
// loaded pages if the incoming window actually overlaps the displayed tail.
export function mergeCursorWindow(previous: TranscriptPage | undefined | null, tail: TranscriptPage): TranscriptPage {
  if (!previous || !tail.before || !tail.entries[0]?.uuid) return tail;
  const start = previous.entries.findIndex(entry => entry.uuid === tail.entries[0].uuid);
  if (start < 0 || previous.entries.length - start > tail.entries.length) return tail;
  if (previous.entries.slice(start).some((entry, i) => entry.uuid !== tail.entries[i].uuid ||
      entry.text !== tail.entries[i].text || entry.name !== tail.entries[i].name)) return tail;
  const entries = [...previous.entries.slice(0, start), ...tail.entries];
  return { ...tail, entries, total: entries.length, before: previous.before };
}
export type TranscriptRead = TranscriptPage | { kind: "e2e_protected" };

/** Reconcile only contiguous ranges. A reset or a gap larger than the tail
 * returns a pageable current window instead of silently splicing a gap. */
export function mergeTranscriptTail(previous: TranscriptPage | undefined, tail: TranscriptPage): TranscriptPage {
  if (previous && previous.epoch !== tail.epoch) return tail;
  if (previous && tail.epoch && tail.total === previous.total &&
      JSON.stringify(previous.codexDisplay) === JSON.stringify(tail.codexDisplay) &&
      previous.entries.at(-1)?.codexWork?.ms === tail.entries.at(-1)?.codexWork?.ms &&
      previous.entries.at(-1)?.codexWork?.answerStartedAt === tail.entries.at(-1)?.codexWork?.answerStartedAt) return previous;
  if (!previous || tail.startIndex + tail.entries.length < previous.startIndex + previous.entries.length ||
      tail.startIndex <= previous.startIndex ||
      tail.startIndex > previous.startIndex + previous.entries.length) return tail;
  return { ...tail, startIndex: previous.startIndex,
    entries: [...previous.entries.slice(0, tail.startIndex - previous.startIndex), ...tail.entries] };
}

export function prependTranscript(previous: TranscriptPage, earlier: TranscriptPage): TranscriptPage {
  const count = previous.startIndex - earlier.startIndex;
  if (earlier.epoch !== previous.epoch || count <= 0 || earlier.entries.length < count ||
      (earlier.total !== undefined && previous.total !== undefined && earlier.total < previous.total))
    throw new Error("transcript_window_changed");
  return { ...previous, startIndex: earlier.startIndex,
    entries: [...earlier.entries.slice(0, count), ...previous.entries] };
}
