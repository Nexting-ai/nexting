import type { CodexExecution, LocalTranscriptEntry } from "../../../electron/shared/local-transcript";
import { decodeErrorInfo, type ComputerErrorInfo } from "./error-info";
import { decodeChatGPTFailure, type ChatGPTFailure } from "./chatgpt-failure";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import { readDesktopLocale } from "../../lib/preferences";
import {
  DSH_KERNEL_FAILED,
  isFilePathListing,
  isInfrastructureDump,
  toolReceiptFailed,
} from "./tool-presentation";

export type PaperEvent = {
  eventId: string;
  kind: string;
  revision: number;
  kernelEpoch?: string;
  nativeSeq?: number;
  sentAt?: number;
  payload: unknown;
};
export type PaperRow = {
  startedAt?: number;
  at?: number;
  collaborationState?: string;
  id: string;
  role: "user" | "assistant" | "tool" | "system" | "thinking";
  text: string;
  /** Native turn identity on the final answer of a completed turn. */
  resultTurnId?: string;
  /** An assistant path list folds like a tool, but is not a search receipt. */
  assistantFileList?: true;
  name?: string;
  failed?: boolean;
  images?: string[];
  /** Tool call arguments as JSON text (Task 13 reads image paths from here). */
  parameters?: string;
  /** Tool output text, set only for a successful result. */
  result?: string;
  /** Tool failure text, raw (display rewrite lives in tool-presentation). */
  error?: string;
  /** Number of calls folded into a collapsed group row. */
  count?: number;
  failedCount?: number;
  /** Native result receipt, independent of whether the output contains text. */
  toolStatus?: "running" | "completed" | "failed" | "interrupted" | "unknown";
  groupedNames?: string[];
  questionReplies?: LocalTranscriptEntry["questionReplies"];
  questionText?: string;
  /** Native identity of a Codex question, shared with its open panel. */
  questionItemId?: string;
  /** Sent by Codex while its turn continued, so folding must keep it. */
  asyncMessage?: boolean;
  /** A Codex heading for the tool work just before it. */
  headline?: string;
  codexSubagent?: LocalTranscriptEntry["codexSubagent"];
  codexExecution?: CodexExecution;
  codexWork?: LocalTranscriptEntry["codexWork"];
  codexDisclosure?: { ms: number; expanded: boolean };
  commandAction?: "read" | "listFiles" | "search";
  /** Original calls retain argument/result ownership inside a collapsed group. */
  toolCalls?: PaperRow[];
  // Assigned only when decoding a local, authenticated transcript.
  detailImage?: { engine: "cc" | "codex"; sessionId: string; digest: string; read: () => Promise<string> };
  detailInput?: () => Promise<string>;
  detailOutput?: () => Promise<string>;
  appOperation?: { id: string; status: string; expiresAt: number };
  appAuthorization?: {
    app: string;
    url: string;
    expiresAt: string;
    appId?: string;
    connectionId?: string;
    authorizationId?: string;
    status?: string;
  };
  errorInfo?: ComputerErrorInfo;
  chatgptFailure?: ChatGPTFailure;
  sourceKind?: "turn-error";
  /** Native slash commands have their own lifecycle, outside Agent turns. */
  activityKind?: "command";
  /** Assistant text was a DSH infrastructure dump; shown as the fixed DSH failure copy. */
  kernelFailed?: boolean;
  /** Harness attachment ids on user messages and tool events (paper thumbnails). */
  attachmentIds?: string[];
  /** Native deliverables/presented evidence, never inferred from model text or arguments. */
  files?: PresentedFile[];
};

export type PresentedFile = { path: string; description?: string };
const absoluteFilePath = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;
function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) <= 0x1f) return true;
  }
  return false;
}
function isPresentedPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Boolean(value.trim()) &&
    !hasAsciiControlChar(value) &&
    (absoluteFilePath.test(value) || !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value))
  );
}
function presentedFiles(value: unknown): PresentedFile[] {
  if (!Array.isArray(value)) return [];
  const files = new Map<string, PresentedFile>();
  for (const item of value) {
    const file = record(item);
    if (!isPresentedPath(file.path)) continue;
    if (!files.has(file.path))
      files.set(file.path, {
        path: file.path,
        ...(typeof file.description === "string" ? { description: file.description } : {}),
      });
  }
  return [...files.values()];
}
export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textContent).join("");
  const v = record(value);
  if (v.type && !["text", "text-delta", "tool-result"].includes(String(v.type))) return "";
  if (typeof v.text === "string") return v.text;
  return textContent(v.content ?? v.message ?? v.chunk ?? "");
}
function imageContent(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(imageContent);
  const part = record(value);
  if (part.type === "image") {
    const mediaType = String(part.mediaType ?? "");
    const data = part.data;
    if (
      ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mediaType) &&
      typeof data === "string" &&
      data.length <= 14 * 1024 * 1024 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(data)
    )
      return [`data:${mediaType};base64,${data}`];
    return [];
  }
  return imageContent(part.content ?? part.message ?? []);
}
function imagePartIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    const part = record(raw);
    const own =
      part.type === "image" ? [part.attachmentId, record(part.attachment).attachmentId] : [];
    return [
      ...own.filter((id): id is string => typeof id === "string" && id !== ""),
      ...imagePartIds(part.content),
    ];
  });
}
/** NextingAgentV2JSON.attachmentIds (NextingAgentRuntimeState.swift:1316). */
export function payloadAttachmentIds(payload: Record<string, unknown>): string[] {
  const listed = Array.isArray(payload.attachmentIds)
    ? payload.attachmentIds.filter((id): id is string => typeof id === "string" && id !== "")
    : [];
  return [
    ...new Set([
      ...listed,
      ...imagePartIds(payload.content),
      ...imagePartIds(record(payload.message).content),
    ]),
  ];
}

export function paperEventOrder(event: PaperEvent): number {
  return event.nativeSeq ?? event.revision;
}

export function mergePaperEvents(current: PaperEvent[], incoming: PaperEvent[]): PaperEvent[] {
  const map = new Map(current.map((e) => [e.eventId, e]));
  for (const event of incoming) map.set(event.eventId, event);
  return [...map.values()].sort((a, b) => paperEventOrder(a) - paperEventOrder(b));
}
/** Shared identity for paper rows and the live tool count, including native nested results. */
export function toolEventId(event: PaperEvent): string {
  const p = record(event.payload);
  const call = record(p.call ?? p.toolCall);
  const message = record(p.message);
  const blocks = Array.isArray(message.content) ? message.content.map(record) : [];
  const block = blocks.find((part) => part.type === "tool-result");
  return String(
    p.callId ??
      p.toolCallId ??
      block?.toolCallId ??
      call.id ??
      p.name ??
      p.toolName ??
      event.eventId,
  );
}

export function createPaperProjection(
  childTimeline = false,
  { t } = desktopI18n(readDesktopLocale()),
) {
  const rows: PaperRow[] = [];
  const rowIndex = new Map<string, number>();
  const duplicateIds = new Set<string>();
  const runningTools = new Set<number>();
  const completed = new Set<string>();
  const finishedTurns = new Set<string>();
  const answerByTurn = new Map<string, { id: string; order: number }>();
  // A canonical ID can appear on more than one turn. Replay gives its marker
  // to the most recently recorded answer among completed turns.
  const resultTurnsByRow = new Map<string, Map<string, number>>();
  let answerOrder = 0;
  let version = 0;
  let eventAt: number | undefined;

  const reindex = () => {
    rowIndex.clear();
    duplicateIds.clear();
    runningTools.clear();
    rows.forEach((row, index) => {
      if (rowIndex.has(row.id)) duplicateIds.add(row.id);
      else rowIndex.set(row.id, index);
      if (row.toolStatus === "running" && row.activityKind !== "command") runningTools.add(index);
    });
  };
  const findRow = (id: string) => {
    const index = rowIndex.get(id);
    return index === undefined ? undefined : rows[index];
  };
  const resultTurnFor = (id: string) => {
    const turns = resultTurnsByRow.get(id);
    if (!turns) return undefined;
    let result: string | undefined;
    let newest = 0;
    for (const [turn, order] of turns) {
      if (order <= newest) continue;
      result = turn;
      newest = order;
    }
    return result;
  };
  const writeRow = (index: number, row: PaperRow) => {
    const turn = row.role === "assistant" ? resultTurnFor(row.id) : undefined;
    if (turn) row.resultTurnId = turn;
    else delete row.resultTurnId;
    rows[index] = row;
    version++;
    if (row.toolStatus === "running" && row.activityKind !== "command") runningTools.add(index);
    else runningTools.delete(index);
  };
  const setResultTurn = (id: string, turn: string, order?: number) => {
    const previous = resultTurnFor(id);
    let turns = resultTurnsByRow.get(id);
    if (order !== undefined) {
      if (!turns) resultTurnsByRow.set(id, (turns = new Map()));
      turns.set(turn, order);
    } else if (turns) {
      turns.delete(turn);
      if (!turns.size) resultTurnsByRow.delete(id);
    }
    if (previous === resultTurnFor(id)) return;
    const update = (row: PaperRow, index: number) => {
      if (row.id === id && row.role === "assistant") writeRow(index, { ...row });
    };
    const index = rowIndex.get(id);
    if (duplicateIds.has(id)) rows.forEach(update);
    else if (index !== undefined) update(rows[index], index);
  };
  const clearAnswer = (turn: string) => {
    const answer = answerByTurn.get(turn);
    if (!answer) return;
    answerByTurn.delete(turn);
    if (finishedTurns.has(turn)) setResultTurn(answer.id, turn);
  };
  const removeRow = (id: string, all = false) => {
    const index = rowIndex.get(id);
    if (index === undefined) return;
    if (duplicateIds.size) {
      if (all && duplicateIds.has(id)) {
        for (let i = rows.length - 1; i > index; i--) {
          if (rows[i].id === id) rows.splice(i, 1);
        }
      }
      rows.splice(index, 1);
      reindex();
    } else {
      rowIndex.delete(id);
      rows.splice(index, 1);
      runningTools.delete(rows.length);
      for (let i = index; i < rows.length; i++) {
        const row = rows[i];
        rowIndex.set(row.id, i);
        if (row.toolStatus === "running" && row.activityKind !== "command") runningTools.add(i);
        else runningTools.delete(i);
      }
    }
    version++;
  };
  const attempts = new Map<string, { id?: string; retrying: boolean; retired: Set<string> }>();
  const streamAttempt = (stream: string) => {
    let attempt = attempts.get(stream);
    if (!attempt) {
      attempt = { retrying: false, retired: new Set<string>() };
      attempts.set(stream, attempt);
    }
    return attempt;
  };
  const acceptStreamOutput = (stream: string, thinking: string, attemptId?: string) => {
    const attempt = streamAttempt(stream);
    if (
      attemptId &&
      (attempt.retired.has(attemptId) || (attempt.retrying && attempt.id === attemptId))
    )
      return false;
    if (attempt.retrying || (attemptId && attempt.id && attemptId !== attempt.id)) {
      if (attempt.id) attempt.retired.add(attempt.id);
      // Keep interrupted output until the new attempt produces output. Tool rows stay in place.
      removeRow(stream, true);
      removeRow(thinking, true);
      attempt.id = undefined;
    }
    if (attemptId) attempt.id = attemptId;
    attempt.retrying = false;
    return true;
  };
  const timing = (previous?: PaperRow) => {
    if (eventAt === undefined)
      return previous?.at === undefined ? {} : { startedAt: previous.startedAt, at: previous.at };
    return {
      startedAt: Math.min(previous?.startedAt ?? eventAt, eventAt),
      at: Math.max(previous?.at ?? eventAt, eventAt),
    };
  };
  const put = (row: PaperRow, append = false) => {
    const index = rowIndex.get(row.id);
    Object.assign(row, timing(index === undefined ? undefined : rows[index]));
    if (index === undefined) {
      rowIndex.set(row.id, rows.length);
      writeRow(rows.length, row);
    } else {
      const previous = rows[index];
      writeRow(index, { ...previous, ...row, text: append ? previous.text + row.text : row.text });
    }
  };
  const append = (event: PaperEvent) => {
    eventAt = event.sentAt;
    const p = record(event.payload),
      m = record(p.message),
      chunk = record(p.chunk);
    const turn = String(p.turnId ?? p.turn ?? m.turnId ?? "");
    const stream = `asst-${turn}-${p.step ?? ""}`;
    const thinking = `think-${turn}-${p.step ?? ""}`;
    const id = String(m.id ?? p.messageId ?? p.id ?? event.eventId);
    if (childTimeline) {
      const lifecycle: Record<string, string> = {
        "turn/start": "running",
        "approval/requested": "waiting:approval",
        "question/requested": "waiting:question",
        "approval/resolved": p.decision === "deny" ? "permission_denied" : "running",
        "question/resolved": "running",
        "llm/retry": "llm_retry",
        "llm/retry-started": "llm_retry",
      };
      if (lifecycle[event.kind])
        put({
          id: event.eventId,
          role: "system",
          text: event.kind,
          collaborationState: lifecycle[event.kind],
          failed: lifecycle[event.kind] === "permission_denied",
        });
    }
    if (["turn/start", "turn/end", "turn/failed"].includes(event.kind)) {
      const interrupted = ["aborted", "interrupted"].includes(String(record(p.reason).kind));
      if (event.kind === "turn/end" && record(p.reason).kind === "completed" && turn) {
        finishedTurns.add(turn);
        const answer = answerByTurn.get(turn);
        if (answer) setResultTurn(answer.id, turn, answer.order);
      }
      for (const index of runningTools) {
        writeRow(index, { ...rows[index], toolStatus: interrupted ? "interrupted" : "unknown" });
      }
    }
    if (event.kind === "llm/retry" || event.kind === "llm/retry-started") {
      if (
        turn &&
        typeof p.step === "number" &&
        Number.isSafeInteger(p.step) &&
        !completed.has(stream)
      )
        streamAttempt(stream).retrying = true;
    } else if (event.kind === "user/message") {
      const source = record(m.source ?? p.source);
      if (source.kind && !["user", "compaction"].includes(String(source.kind))) return;
      const attachmentIds = payloadAttachmentIds(p);
      put({
        id,
        role: "user",
        text: textContent(p),
        images: imageContent(p),
        ...(attachmentIds.length ? { attachmentIds } : {}),
      });
    } else if (event.kind === "assistant/chunk") {
      if (completed.has(stream)) return;
      const text = chunk.type === "reasoning-delta" ? String(chunk.text ?? "") : textContent(p);
      if (
        !text ||
        !acceptStreamOutput(
          stream,
          thinking,
          typeof p.attemptId === "string" ? p.attemptId : undefined,
        )
      )
        return;
      if (chunk.type === "reasoning-delta")
        put(
          {
            id: thinking,
            role: "thinking",
            text,
          },
          true,
        );
      else {
        if (turn) clearAnswer(turn);
        put({ id: stream, role: "assistant", text }, true);
      }
    } else if (event.kind === "assistant/message") {
      acceptStreamOutput(stream, thinking);
      completed.add(stream);
      const text = textContent(p);
      // A progress row cannot stand in for a later answer which is missing or filtered.
      if (turn) clearAnswer(turn);
      if (isInfrastructureDump(text)) {
        removeRow(stream);
        put({
          id,
          role: "system",
          text: DSH_KERNEL_FAILED,
          failed: true,
          kernelFailed: true,
        });
        return;
      }
      if (isFilePathListing(text)) {
        removeRow(stream);
        put({
          id,
          role: "tool",
          name: "glob",
          assistantFileList: true,
          text,
          result: text,
          groupedNames: ["glob"],
          toolStatus: "completed",
        });
        return;
      }
      const index = rowIndex.get(stream);
      if (index !== undefined) {
        writeRow(index, {
          id,
          role: "assistant",
          text,
          ...timing(rows[index]),
        });
        if (id !== stream) {
          if (rowIndex.has(id) || duplicateIds.has(stream)) reindex();
          else {
            rowIndex.delete(stream);
            rowIndex.set(id, index);
          }
        }
      } else if (text) put({ id, role: "assistant", text });
      if (turn && text.trim()) {
        const order = ++answerOrder;
        answerByTurn.set(turn, { id, order });
        if (finishedTurns.has(turn)) setResultTurn(id, turn, order);
      }
    } else if (event.kind === "command/run" || event.kind === "command/done") {
      if (typeof p.commandId !== "string" || !p.commandId) return;
      const commandId = `command-${p.commandId}`;
      const previous = findRow(commandId);
      const done = event.kind === "command/done";
      const failed = done && p.kind === "error";
      const output = typeof p.text === "string" ? p.text : "";
      put({
        id: commandId,
        role: "tool",
        activityKind: "command",
        name: typeof p.name === "string" ? p.name : (previous?.name ?? "command"),
        text: output,
        parameters: previous?.parameters ?? "",
        toolStatus: done ? (failed ? "failed" : "completed") : "running",
        failed,
        result: done && !failed ? output : "",
        error: failed ? output : "",
      });
    } else if (event.kind === "apps/operation") {
      if (
        typeof p.callId !== "string" ||
        typeof p.operationId !== "string" ||
        typeof p.status !== "string" ||
        typeof p.expiresAt !== "number"
      )
        return;
      const id = `tool-${p.callId}`,
        previous = findRow(id);
      put({
        id,
        role: "tool",
        name: "apps_call",
        text: "",
        toolStatus: "running",
        ...previous,
        appOperation: { id: p.operationId, status: p.status, expiresAt: p.expiresAt },
      });
    } else if (event.kind === "apps/authorization") {
      if (
        typeof p.callId !== "string" ||
        typeof p.app !== "string" ||
        typeof p.url !== "string" ||
        typeof p.expiresAt !== "string"
      )
        return;
      let url: URL;
      try {
        url = new URL(p.url);
      } catch {
        return;
      }
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.pathname !== "/api/v1/apps/authorize" ||
        !Number.isFinite(Date.parse(p.expiresAt))
      )
        return;
      const id = `tool-${p.callId}`,
        previous = findRow(id);
      put({
        id,
        role: "tool",
        name: "apps_connect",
        text: "",
        toolStatus: "running",
        ...previous,
        appAuthorization: {
          app: p.app,
          url: p.url,
          expiresAt: p.expiresAt,
          ...Object.fromEntries(
            ["appId", "connectionId", "authorizationId", "status"].flatMap((key) =>
              typeof p[key] === "string" ? [[key, p[key]]] : [],
            ),
          ),
        },
      });
    } else if (event.kind === "deliverables/presented") {
      if (typeof p.callId !== "string" || !p.callId) return;
      const files = presentedFiles(p.files);
      if (!files.length) return;
      const id = `tool-${p.callId}`;
      const previous = findRow(id);
      put({ id, role: "tool", name: "present", text: "", ...previous, files });
    } else if (event.kind === "tool/call" || event.kind === "tool/result") {
      const call = record(p.call ?? p.toolCall),
        result = record(p.result);
      const blocks = Array.isArray(m.content) ? m.content.map(record) : [];
      const block = blocks.find((b) => b.type === "tool-result") ?? {};
      const callId = toolEventId(event);
      const previous = findRow(`tool-${callId}`);
      const name = String(
        p.name ?? p.toolName ?? call.name ?? previous?.name ?? t("workspace-core.tool"),
      );
      const output = textContent(p.result ?? p.content ?? p.output ?? p.message ?? "");
      const failed =
        p.isError === true ||
        result.isError === true ||
        block.isError === true ||
        Boolean(p.error) ||
        (event.kind === "tool/result" && toolReceiptFailed(name, output));
      const nativeError = record(p.error ?? result.error);
      const interrupted = nativeError.code === "ABORTED" || nativeError.name === "AbortError";
      const args = p.arguments ?? call.arguments ?? p.input;
      const parameters =
        args === undefined
          ? (previous?.parameters ?? "")
          : typeof args === "string"
            ? args
            : JSON.stringify(args);
      const isResult = event.kind === "tool/result";
      const carried = payloadAttachmentIds(p);
      const attachmentIds = carried.length ? carried : previous?.attachmentIds;
      put({
        id: `tool-${callId}`,
        role: "tool",
        name,
        text: output || JSON.stringify(p.arguments ?? call.arguments ?? p.input ?? {}, null, 2),
        failed: failed && !interrupted,
        toolStatus: isResult
          ? interrupted
            ? "interrupted"
            : failed
              ? "failed"
              : "completed"
          : "running",
        parameters,
        result: isResult && !failed ? output : (previous?.result ?? ""),
        error: failed ? output || textContent(p.error ?? "") : (previous?.error ?? ""),
        ...(attachmentIds?.length ? { attachmentIds } : {}),
        ...(previous?.files ? { files: previous.files } : {}),
        ...(previous?.appAuthorization ? { appAuthorization: previous.appAuthorization } : {}),
        ...(previous?.appOperation ? { appOperation: previous.appOperation } : {}),
      });
    } else if (
      event.kind === "turn/failed" ||
      (event.kind === "turn/end" && ["error", "failed"].includes(String(record(p.reason).kind)))
    ) {
      const error = record(p.error ?? record(p.reason).error ?? p.reason);
      const errorInfo = decodeErrorInfo(p.error ?? record(p.reason).error);
      const chatgptFailure = decodeChatGPTFailure(error);
      put({
        id,
        role: "system",
        text: String(error.message ?? error.reason ?? error.code ?? ""),
        failed: true,
        sourceKind: "turn-error",
        ...(errorInfo ? { errorInfo } : {}),
        ...(chatgptFailure ? { chatgptFailure } : {}),
      });
    }
  };
  return {
    rows,
    append,
    get version() {
      return version;
    },
  };
}

export function paperFromEvents(
  events: PaperEvent[],
  childTimeline = false,
  i18n = desktopI18n(readDesktopLocale()),
): PaperRow[] {
  const paper = createPaperProjection(childTimeline, i18n);
  for (const event of events) paper.append(event);
  return paper.rows;
}
