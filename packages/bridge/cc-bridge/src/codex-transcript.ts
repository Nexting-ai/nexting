// Codex rollout JSONL → TranscriptEntry[] — the codex twin of transcript.ts.
// Rollout lines are {timestamp, type, payload}. `response_item` rows are the
// canonical record (message / reasoning / function_call*). Most `event_msg`
// rows duplicate that stream and stay hidden; patch apply events are the
// exception because Codex stores the structured file-change summary there.

import fsp from "node:fs/promises";
import { projectCodexItem, codexToolOutputText, CODEX_PROJECTION_VERSION } from "./engine/codex-item-projection.js";
import { subagentActivities } from "./engine/codex-observation.js";
import os from "node:os";
import path from "node:path";
import type { FileUpdateChange, TranscriptEntry } from "./types.js";
import { officialReasoningSummaries, reasoningSummaryEntry } from "./engine/codex-reasoning-summary.js";
import { officialItemTranscriptEntry } from "./engine/codex-official-items.js";
import { createCodexLineReducer } from "./codex-line-reducer.js";
import {
  buildTranscriptIndex,
  defaultTranscriptIndexPersistDir,
  readIndexedTranscriptWindow,
  createSerialRunner,
  type TranscriptLineReducer,
  type TranscriptIndex,
  type TranscriptLineIndexer,
  type TranscriptWindowOptions,
  type TranscriptWindowResult,
} from "./transcript-window-core.js";
import { createMessageCounter } from "./message-counter.js";
import { mediaFromImageBlock } from "./media-hydrator.js";
import { agentTextImageMedia } from "./agent-text-images.js";
import type { TranscriptEntrySnapshot } from "./transcript-watcher.js";
import { codexAssistantText, codexUserMessage } from "./codex-user-message.js";

const TEXT_CAP = 16 * 1024;

function capText(text: string): { text: string; truncatedChars?: number } {
  if (text.length <= TEXT_CAP) return { text };
  return {
    text: text.slice(0, TEXT_CAP),
    truncatedChars: text.length - TEXT_CAP,
  };
}

/** message content blocks → readable text (input_text / output_text / text). */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (typeof b === "string" ? b : ((b as any)?.text ?? "")))
    .join("");
}

function contentImages(content: unknown) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((block) => block && typeof block === "object")
    .map((block) => mediaFromImageBlock(block as Record<string, unknown>))
    .filter((media): media is NonNullable<typeof media> => media != null);
}

// Share one user projection with Desktop IPC and managed app-server events.
// Role filtering stays here; attachment/media handling remains independent.
function visibleMessageText(role: unknown, content: unknown): string {
  return visibleMessage(role, content).text;
}

function visibleMessage(role: unknown, content: unknown): ReturnType<typeof codexUserMessage> {
  if (role === "user") return codexUserMessage(content);
  return { text: role === "assistant" ? codexAssistantText(contentText(content)) : "" };
}

function patchKind(type: unknown, movePath: unknown) {
  switch (type) {
    case "add":
      return { type: "add" as const };
    case "delete":
      return { type: "delete" as const };
    case "update":
      return {
        type: "update" as const,
        move_path: typeof movePath === "string" ? movePath : null,
      };
    default:
      return { type: "update" as const, move_path: null };
  }
}

// Codex expresses file changes in TWO wire shapes and we must accept both:
//   • app-server `fileChange` items: an ARRAY of { path, kind:{type,move_path}, diff }
//   • patch events / `patchUpdated`: an OBJECT keyed by path → { type, move_path, unified_diff|content }
// The rollout JSONL and the live app-server stream disagree on which they use
// (verified against a real session: patch_apply_end + item/fileChange/patchUpdated
// both arrive object-keyed), so a single tolerant normalizer is the source of
// truth for both the persisted parser and the live adapter. A shape mismatch
// here silently yields an empty array → the phone renders a blank file-change
// card, so keep this shape-agnostic.
export function normalizeFileChanges(value: unknown): FileUpdateChange[] {
  if (Array.isArray(value)) {
    return value
      .map((raw) => {
        const change =
          raw && typeof raw === "object"
            ? (raw as Record<string, unknown>)
            : {};
        const kind =
          change.kind && typeof change.kind === "object"
            ? (change.kind as Record<string, unknown>)
            : null;
        return {
          path: String(change.path ?? ""),
          kind: kind
            ? patchKind(kind.type, kind.move_path)
            : patchKind(change.kind, null),
          diff: String(
            change.diff ?? change.unified_diff ?? change.content ?? "",
          ),
        };
      })
      .filter((change) => change.path.length > 0);
  }
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .map(([pathName, raw]) => {
        const change =
          raw && typeof raw === "object"
            ? (raw as Record<string, unknown>)
            : {};
        return {
          path: pathName,
          kind: patchKind(change.type, change.move_path),
          diff: String(
            change.unified_diff ?? change.content ?? change.diff ?? "",
          ),
        };
      })
      .filter((change) => change.path.length > 0);
  }
  return [];
}

type PendingCompaction = {
  timestamp: string | null;
  replacementHistoryItems?: number;
  compactionId?: string;
  totalTokens?: number;
  contextWindow?: number;
};

function numberFrom(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function pendingCompactionFrom(
  payload: Record<string, unknown>,
  timestamp: string | null,
): PendingCompaction {
  const history = Array.isArray(payload.replacement_history)
    ? payload.replacement_history
    : [];
  const compaction = history.find(
    (item) =>
      item &&
      typeof item === "object" &&
      (item as Record<string, unknown>).type === "compaction",
  ) as Record<string, unknown> | undefined;
  return {
    timestamp,
    replacementHistoryItems: history.length,
    compactionId:
      typeof compaction?.id === "string" ? compaction.id : undefined,
  };
}

function fillCompactionTokenInfo(
  pending: PendingCompaction,
  payload: Record<string, unknown>,
): void {
  const info =
    payload.info && typeof payload.info === "object"
      ? (payload.info as Record<string, unknown>)
      : {};
  const last =
    info.last_token_usage && typeof info.last_token_usage === "object"
      ? (info.last_token_usage as Record<string, unknown>)
      : {};
  pending.totalTokens = numberFrom(last.total_tokens) ?? pending.totalTokens;
  pending.contextWindow =
    numberFrom(info.model_context_window) ?? pending.contextWindow;
}

function compactionEntry(pending: PendingCompaction): TranscriptEntry {
  return {
    kind: "system",
    subtype: "context_compacted",
    uuid: pending.compactionId,
    timestamp: pending.timestamp,
    text: "Codex compacted context",
    totalTokens: pending.totalTokens,
    contextWindow: pending.contextWindow,
    replacementHistoryItems: pending.replacementHistoryItems,
    compactionId: pending.compactionId,
  };
}

/** Rebuild the kind-tagged timeline from raw rollout JSONL lines. */
export function parseCodexTranscript(lines: string[]): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  let pendingCompaction: PendingCompaction | null = null;

  function flushCompaction() {
    if (!pendingCompaction) return;
    out.push(compactionEntry(pendingCompaction));
    pendingCompaction = null;
  }

  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    let o: any;
    try {
      o = JSON.parse(s);
    } catch {
      continue;
    }
    const p = o.payload;
    if (!p || typeof p !== "object") continue;
    const ts = o.timestamp ?? null;
    if (p.type === "subAgentActivity" && typeof p.parentThreadId === "string" && typeof p.parentTurnId === "string") {
      const activity = subagentActivities({ turns: [{ turnId: p.parentTurnId, items: [p] }] }, p.parentThreadId)[0];
      if (activity) out.push({ kind: "system", subtype: "codex_subagent_activity", uuid: activity.id, timestamp: ts, codexSubagent: activity });
      continue;
    }
    if (o?.type === "compacted") {
      flushCompaction();
      pendingCompaction = pendingCompactionFrom(p, ts);
      continue;
    }
    if (o?.type === "event_msg") {
      switch (p.type) {
        case "task_complete": {
          if (p.error && typeof p.error.message === "string" && typeof p.turn_id === "string") {
            flushCompaction();
            out.push(...projectCodexItem({ type: "error", id: `codex-turn-error:${p.turn_id}`,
              message: p.error.message, willRetry: false }, { timestamp: ts, turnId: p.turn_id }));
          }
          break;
        }
        case "item_completed": {
          if (p.item && typeof p.item === "object") {
            // Official rollout stores snake_case identities inside item_completed.
            // Keep one typed row per event so paged/offline history owns the card,
            // rather than depending on a full Desktop replay to reconstruct it.
            const item = p.item;
            if ((item.type === "SubAgentActivity" || item.type === "subAgentActivity")
                && typeof p.thread_id === "string" && p.thread_id
                && typeof p.turn_id === "string" && p.turn_id) {
              const normalized = { ...item, type: "subAgentActivity",
                agentThreadId: item.agentThreadId ?? item.agent_thread_id,
                agentPath: item.agentPath ?? item.agent_path };
              const activity = subagentActivities({ turns: [{turnId: p.turn_id, items: [normalized]}] }, p.thread_id)[0];
              if (activity) {
                // An isolated JSONL page cannot infer the item's position in the
                // Desktop turn. Canonical row order is authoritative until live
                // evidence supplies the real coordinate; never fabricate index 0.
                delete activity.itemIndex;
                flushCompaction();
                out.push({kind: "system", subtype: "codex_subagent_activity", uuid: activity.id,
                  timestamp: ts, codexSubagent: activity});
                break;
              }
            }
            const projected = projectCodexItem(p.item, { timestamp: ts,
              ...(typeof p.turn_id === "string" ? { turnId: p.turn_id } : {}) });
            if (projected.length) { flushCompaction(); out.push(...projected); }
          }
          break;
        }
        case "token_count":
          if (pendingCompaction) fillCompactionTokenInfo(pendingCompaction, p);
          break;
        case "context_compacted":
          flushCompaction();
          break;
        case "patch_apply_begin":
        case "patch_apply_end": {
          flushCompaction();
          const fileChanges = normalizeFileChanges(p.changes);
          if (fileChanges.length === 0) break;
          out.push({
            kind: "file_change",
            uuid: p.call_id,
            timestamp: ts,
            fileChanges,
            fileChangeStatus:
              p.status ??
              (p.type === "patch_apply_begin" ? "inProgress" : "completed"),
            isError: p.success === false || p.status === "failed",
          });
          break;
        }
        default:
          break;
      }
      continue;
    }
    if (pendingCompaction && o?.type === "turn_context") continue;
    flushCompaction();
    if (o?.type !== "response_item") continue;

    switch (p.type) {
      case "message": {
        const { text, questionReplies } = visibleMessage(p.role, p.content);
        const images = contentImages(p.content);
        if (text) {
          out.push({
            kind: p.role === "user" ? "user_text" : "assistant_text",
            timestamp: ts,
            ...(typeof p.id === "string" ? { uuid: p.id } : {}),
            text,
            ...(questionReplies ? { questionReplies } : {}),
          });
        }
        if (p.role === "user" || p.role === "assistant") {
          for (const media of images) {
            out.push({ kind: "image", timestamp: ts,
              media: p.role === "user" ? { ...media, sourceRole: "user" } : media });
          }
        }
        // Inline `![](path)` in the answer: phones strip the markup, so the
        // picture needs its own row.
        if (p.role === "assistant") {
          for (const media of agentTextImageMedia(contentText(p.content))) {
            out.push({ kind: "image", timestamp: ts, media });
          }
        }
        break;
      }
      case "reasoning": {
        // Official gray box = reasoning.summary only. content / encrypted
        // content is chain-of-thought and is never a transcript row.
        for (const summary of officialReasoningSummaries(p as Record<string, unknown>)) {
          const entry = reasoningSummaryEntry(summary, ts);
          out.push({ ...entry, ...capText(entry.text) });
        }
        break;
      }
      case "McpToolCall":
      case "mcpToolCall":
      case "custom_tool_call":
      case "custom_tool_call_output":
        out.push(...projectCodexItem(p, { timestamp: ts }));
        break;
      case "function_call":
        if (typeof p.namespace === "string" && p.namespace.startsWith("mcp__")) {
          out.push(...projectCodexItem(p, { timestamp: ts }));
          break;
        }
        out.push({
          kind: "tool_use",
          ...(typeof p.call_id === "string" ? { uuid: p.call_id } : {}),
          timestamp: ts,
          name: p.name ?? "tool",
          inputJson:
            typeof p.arguments === "string"
              ? p.arguments
              : JSON.stringify(p.arguments ?? {}),
          ...(Array.isArray(p.commandActions)
            ? { commandActions: p.commandActions }
            : {}),
          ...(typeof p.commandSource === "string"
            ? { commandSource: p.commandSource }
            : typeof p.source === "string"
              ? { commandSource: p.source }
              : {}),
        });
        break;
      case "commandExecution":
        out.push({
          kind: "tool_use",
          ...(typeof p.id === "string" ? { uuid: p.id } : {}),
          timestamp: ts,
          name: "shell",
          inputJson: JSON.stringify({ command: p.command ?? "" }),
          ...(Array.isArray(p.commandActions)
            ? { commandActions: p.commandActions }
            : {}),
          ...(typeof p.source === "string" ? { commandSource: p.source } : {}),
        });
        break;
      case "fileChange": {
        const fileChanges = normalizeFileChanges(p.changes);
        if (fileChanges.length === 0) break;
        out.push({
          kind: "file_change",
          uuid: p.id,
          timestamp: ts,
          fileChanges,
          fileChangeStatus: p.status,
          isError: p.status === "failed",
        });
        break;
      }
      case "function_call_output": {
        const raw = p.output;
        const text = codexToolOutputText(raw);
        out.push({
          kind: "tool_result",
          timestamp: ts,
          isError: false,
          ...(typeof p.call_id === "string" ? { uuid: `tool-result-${p.call_id}` } : {}),
          ...capText(text),
        });
        break;
      }
      default: {
        const leftover = officialItemTranscriptEntry(
          p as Record<string, unknown>,
          ts,
        );
        if (leftover) out.push(leftover);
        else out.push(...projectCodexItem(p, { timestamp: ts }));
        break;
      }
    }
  }
  flushCompaction();
  return out;
}

const LARGE_INDEX_LINE_BYTES = 64 * 1024;
const RESPONSE_ITEM_TOKEN = Buffer.from('"type":"response_item"');
const PAYLOAD_TOKEN = Buffer.from('"payload":{');
const MESSAGE_PAYLOAD_TOKEN = Buffer.from(
  '"payload":{"type":"message","role":"',
);
const CONTENT_TOKEN = Buffer.from('"content":[');
const TEXT_TOKEN = Buffer.from('"text":"');
const MEDIA_VALUE_TOKENS = [
  Buffer.from('"url":'),
  Buffer.from('"image_url":'),
  Buffer.from('"path":'),
  Buffer.from('"filePath":'),
  Buffer.from('"data":'),
] as const;

/** Oversized instruction injections dominate cold-index cost but never render.
 * Recognize only the canonical compact rollout shape. Any structural ambiguity
 * or possible media falls back to the full parser so index totals cannot drift. */
function isOversizedHiddenMessage(line: Buffer): boolean {
  if (line.length <= LARGE_INDEX_LINE_BYTES) return false;

  const responseType = line.indexOf(RESPONSE_ITEM_TOKEN);
  const payload = line.indexOf(PAYLOAD_TOKEN);
  if (
    responseType < 0 ||
    payload < responseType ||
    line.indexOf(MESSAGE_PAYLOAD_TOKEN) !== payload
  ) {
    return false;
  }

  const roleStart = payload + MESSAGE_PAYLOAD_TOKEN.length;
  const roleEnd = line.indexOf(0x22, roleStart);
  if (roleEnd < 0) return false;
  const role = line.subarray(roleStart, roleEnd).toString("utf8");
  if (role !== "user") return role !== "assistant";

  const content = line.indexOf(CONTENT_TOKEN, roleEnd);
  const text = line.indexOf(TEXT_TOKEN, Math.max(content, roleEnd));
  if (content < 0 || text < content) return false;
  const textStart = text + TEXT_TOKEN.length;
  const start = line
    .subarray(textStart, Math.min(line.length, textStart + 512))
    .toString("utf8")
    .replace(/^(?:[ \t]|\\[nrt])*/, "");
  // Only skip a single complete environment/instruction envelope. Looking at
  // its first 512 bytes alone used to drop a real request further down the line.
  const tag = /^<(environment_context|user_instructions|recommended_plugins)>/.exec(start)?.[1];
  if (!tag || line.indexOf(TEXT_TOKEN, textStart) >= 0) return false;
  const close = Buffer.from(`</${tag}>`);
  const end = line.indexOf(close, textStart);
  if (end < 0 || !/^(?:\\[nrt]|[ \t])*"}\]}}\s*$/.test(
    line.subarray(end + close.length).toString("utf8"))) return false;
  return !MEDIA_VALUE_TOKENS.some((token) => line.includes(token));
}

export const indexCodexTranscriptLine: TranscriptLineIndexer = (line) =>
  isOversizedHiddenMessage(line) ? [] : parseCodexTranscript([line.toString("utf8")]);

// Image-only prompts changed row counts; tool-content decoding changed cached
// row text; generated images replaced blank activity rows; async answers gained
// their quoted questions; MCP result images, viewed images and inline answer
// images became image rows; user images now retain their source ownership;
// commands gained their argv text and inter-agent traffic lost its rows.
// Both HTTP history and the follower must rebuild the old projection.
export function codexProjectionIndexDir(): string {
  return path.join(defaultTranscriptIndexPersistDir(), `codex-projection-${CODEX_PROJECTION_VERSION}-user-display-4-tool-content-2-generated-image-1-subagent-history-1-agent-images-1-turn-error-1-user-images-1-command-argv-1`);
}

export type CodexSummary = {
  title: string | null;
  /** User-visible count: visible user messages + assistant turns — mirrors the
   * CC summarize() semantic so both engines' list rows read the same way. */
  totalMessages: number;
  firstMessageAt: string | null;
  lastAgentMessageAt: string | null;
  summary: string | null;
};

/** Slice by Unicode code points — no split surrogates (mirrors transcript.ts). */
function sliceCodePoints(text: string, max: number): string {
  return [...text].slice(0, max).join("");
}

/** THE codex counting rule, shared by summarizeCodexLines (windowed fallback)
 * and the exact incremental counter. A message = a visible user message or the
 * start of an assistant turn; hidden injections neither count nor break a turn. */
export function codexCountEntry(
  o: any,
  st: import("./message-counter.js").CountState,
): void {
  if (o?.type !== "response_item") return;
  const p = o.payload;
  if (!p || typeof p !== "object" || p.type !== "message") return;
  const text = visibleMessageText(p.role, p.content);
  if (!text) return;
  if (p.role === "user") {
    st.messages++;
    st.inAssistantTurn = false;
  } else if (!st.inAssistantTurn) {
    st.messages++;
    st.inAssistantTurn = true;
  }
}

/** Raw-line reducer for createMessageCounter (codex engine). */
export function codexCountReducer(
  line: string,
  st: import("./message-counter.js").CountState,
): void {
  const s = line.trim();
  if (!s) return;
  let o: any;
  try {
    o = JSON.parse(s);
  } catch {
    return;
  }
  codexCountEntry(o, st);
}

/** Shared exact counter for codex rollout files (scanner disk fallback +
 * thread-source both feed it; per-file incremental, see message-counter.ts). */
export const codexMessageCounter = createMessageCounter(codexCountReducer);

/** Derive list-row fields from rollout lines. Hidden injections (developer/
 * system roles, env-context user prefixes) neither count nor break a turn. */
export function summarizeCodexLines(lines: string[]): CodexSummary {
  let title: string | null = null;
  const countState = { messages: 0, inAssistantTurn: false };
  let firstMessageAt: string | null = null;
  let lastAgentMessageAt: string | null = null;
  let summary: string | null = null;

  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    let o: any;
    try {
      o = JSON.parse(s);
    } catch {
      continue;
    }
    if (o?.type !== "response_item") continue;
    codexCountEntry(o, countState); // shared rule with the incremental counter
    const p = o.payload;
    if (!p || typeof p !== "object" || p.type !== "message") continue;
    const text = visibleMessageText(p.role, p.content);
    if (!text) continue;

    const ts = o.timestamp ?? null;
    if (firstMessageAt === null) firstMessageAt = ts;
    if (p.role === "user") {
      if (title === null) title = sliceCodePoints(text, 120);
    } else if (ts) {
      lastAgentMessageAt = ts;
    }
    summary = text.replace(/\s+/g, " ").slice(0, 200);
  }

  return {
    title,
    totalMessages: countState.messages,
    firstMessageAt,
    lastAgentMessageAt,
    summary,
  };
}

/** Combine head- and tail-window summaries of one rollout file (windows may
 * overlap or miss the middle — counts use max, like CC's combineSummaries). */
export function combineCodexSummaries(
  head: CodexSummary,
  tail: CodexSummary,
): CodexSummary {
  return {
    title: head.title ?? tail.title,
    totalMessages: Math.max(head.totalMessages, tail.totalMessages),
    firstMessageAt: head.firstMessageAt ?? tail.firstMessageAt,
    lastAgentMessageAt: tail.lastAgentMessageAt ?? head.lastAgentMessageAt,
    summary: tail.summary ?? head.summary,
  };
}

const SUM_HEAD_BYTES = 64 * 1024;
const SUM_TAIL_BYTES = 128 * 1024;

/** Summarize one rollout file from head+tail windows (no full-file read).
 * Self-contained on purpose — scanner.ts and codex-thread-source.ts both call
 * this, and importing scanner helpers here would create a cycle. */
export async function summarizeCodexFile(file: string): Promise<CodexSummary> {
  const fh = await fsp.open(file, "r");
  try {
    const { size } = await fh.stat();
    const headLen = Math.min(SUM_HEAD_BYTES, size);
    const headBuf = Buffer.alloc(headLen);
    await fh.read(headBuf, 0, headLen, 0);
    const head = headBuf.toString("utf8");

    let tail = "";
    let cleanStart = true;
    if (size > headLen) {
      const tailLen = Math.min(SUM_TAIL_BYTES, size);
      const start = size - tailLen;
      cleanStart = start === 0;
      const tailBuf = Buffer.alloc(tailLen);
      await fh.read(tailBuf, 0, tailLen, start);
      tail = tailBuf.toString("utf8");
    }

    const headLines = head.split("\n").filter((l) => l.trim());
    if (tail) headLines.pop(); // last head line may be cut mid-record
    let tailLines: string[] = [];
    if (tail) {
      const parts = tail.split("\n");
      if (!cleanStart) parts.shift(); // first tail line may be partial
      tailLines = parts.filter((l) => l.trim());
    }
    const headSum = summarizeCodexLines(headLines);
    return tailLines.length
      ? combineCodexSummaries(headSum, summarizeCodexLines(tailLines))
      : headSum;
  } finally {
    await fh.close();
  }
}

function codexSessionsRoot(): string {
  return path.join(os.homedir(), ".codex", "sessions");
}

const sessionPathCache = new Map<string, string>();

function sessionPathCacheKey(sessionId: string, root: string): string {
  return `${path.resolve(root)}\0${sessionId.toLowerCase()}`;
}

export function rememberCodexSessionPath(
  sessionId: string,
  file: string,
  root = codexSessionsRoot(),
): void {
  if (!sessionId || !file) return;
  sessionPathCache.set(sessionPathCacheKey(sessionId, root), file);
}

export function resetCodexSessionPathCacheForTests(): void {
  sessionPathCache.clear();
}

async function pathIfPresent(file: string | undefined): Promise<string | null> {
  if (!file) return null;
  try {
    await fsp.access(file);
    return file;
  } catch {
    return null;
  }
}

/** Codex moves archived rollouts from ~/.codex/sessions to the sibling
 * ~/.codex/archived_sessions. The session list shows archived rows, so their
 * transcript must stay readable. Only a real `sessions` root has that sibling;
 * an arbitrary test root does not borrow its parent's directory. */
function codexArchivedRootFor(root: string): string | null {
  return path.basename(path.resolve(root)) === "sessions"
    ? path.join(path.dirname(path.resolve(root)), "archived_sessions")
    : null;
}

/** Scan each rollout directory at most once and stop when every requested id is resolved. */
async function walkRollouts(roots: string[], visit: (name: string, file: string) => Promise<boolean>,
  maxDirectories = Infinity) {
  let readError: Error | undefined;
  const pending = [...roots].reverse();
  while (pending.length) {
    if (--maxDirectories < 0) return readError ?? new Error("rollout_scan_limit");
    const dir = pending.pop()!;
    try {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) pending.push(file);
        else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl") && await visit(entry.name, file)) return;
      }
    } catch (error) {
      if (!isMissingPathError(error) && error instanceof Error) readError ??= error;
    }
  }
  return readError;
}

export async function indexCodexSessionFiles(ids: ReadonlySet<string>, root = codexSessionsRoot()) {
  const index = new Map<string, string | Error>();
  if (!ids.size) return index;
  const roots = [root, codexArchivedRootFor(root)].filter((value): value is string => !!value);
  const safeRoots = await Promise.all(roots.map(dir => fsp.realpath(dir).catch(() => null)));
  const missing = new Map<string, string[]>();
  async function accept(id: string, file: string) {
    try {
      const canonical = await fsp.realpath(file);
      if (!safeRoots.some(dir => dir && canonical.startsWith(dir + path.sep)) || !(await fsp.lstat(file)).isFile()) return false;
      index.set(id, canonical);
      rememberCodexSessionPath(id, canonical, root);
      return true;
    } catch (error) {
      if (!isMissingPathError(error) && error instanceof Error) index.set(id, error);
      return false;
    }
  }
  for (const id of ids) {
    const file = sessionPathCache.get(sessionPathCacheKey(id, root));
    const suffix = "-" + id.toLowerCase() + ".jsonl";
    if (file && path.basename(file).toLowerCase().endsWith(suffix) && await accept(id, file)) continue;
    const group = missing.get(suffix) ?? [];
    group.push(id);
    missing.set(suffix, group);
  }
  if (!missing.size) return index;
  const error = await walkRollouts(roots, async (name, file) => {
    const lower = name.toLowerCase();
    for (let i = lower.indexOf("-"); i >= 0; i = lower.indexOf("-", i + 1)) {
      const suffix = lower.slice(i);
      const group = missing.get(suffix);
      if (!group) continue;
      for (const id of group) await accept(id, file);
      if (group.every(id => typeof index.get(id) === "string")) missing.delete(suffix);
      break;
    }
    return !missing.size;
  }, 4096);
  if (error) for (const group of missing.values()) for (const id of group) if (!index.has(id)) index.set(id, error);
  return index;
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Locate a rollout file by session id across the active and archived roots.
 * Once the phone has identified the session, later opens use the remembered
 * path — they must not walk ~/.codex/sessions again.
 *
 * `null` means the rollout provably does not exist in either root. A root or
 * subdirectory that exists but cannot be read is NOT "no file": one unreadable
 * folder must not hide a readable rollout elsewhere, so the walk continues
 * through both roots and throws the first read error only when nothing was
 * found — the transcript RPC then reports a read failure, not an empty session. */
export async function findCodexSessionFile(
  sessionId: string,
  root = codexSessionsRoot(),
  archivedRoot: string | null = codexArchivedRootFor(root),
): Promise<string | null> {
  const key = sessionPathCacheKey(sessionId, root);
  const cached = await pathIfPresent(sessionPathCache.get(key));
  if (cached) return cached;

  const suffix = `-${sessionId}.jsonl`;
  let found: string | null = null;
  const readError = await walkRollouts(archivedRoot ? [root, archivedRoot] : [root], async (name, file) => {
    if (!name.endsWith(suffix)) return false;
    found = file;
    return true;
  });
  if (found) {
    rememberCodexSessionPath(sessionId, found, root);
    return found;
  }
  if (readError) throw readError;
  return null;
}

export type CodexTranscriptWindowOptions = TranscriptWindowOptions;
export type CodexTranscriptWindowResult =
  TranscriptWindowResult<TranscriptEntry>;

// The windowed-reader machinery (byte-range index, incremental append
// extension, window bounds, range read) lives in the engine-neutral
// transcript-window-core.ts — shared with the CC reader, no engine state here.
const codexTranscriptIndexCache = new Map<string, TranscriptIndex>();

/** Reads above this many source bytes run one at a time. */
const CODEX_HEAVY_READ_BYTES = 16 * 1024 * 1024;
/** Reads above this many source bytes are logged as evidence. */
const CODEX_LARGE_READ_LOG_BYTES = 20 * 1024 * 1024;
const codexHeavyReads = createSerialRunner();
const codexInflightWindows = new Map<string, Promise<CodexTranscriptWindowResult>>();
let codexLineReducer: { dir: string; reducer: TranscriptLineReducer } | undefined;
function codexLineReducerFor(dir: string): TranscriptLineReducer {
  if (codexLineReducer?.dir !== dir) {
    codexLineReducer = { dir, reducer: createCodexLineReducer({ parse: parseCodexTranscript, dir }) };
  }
  return codexLineReducer.reducer;
}

export async function readCodexTranscriptWindow(
  sessionId: string,
  opts: CodexTranscriptWindowOptions = {},
  root = codexSessionsRoot(),
): Promise<CodexTranscriptWindowResult> {
  const file = await findCodexSessionFile(sessionId, root);
  if (!file) {
    return { entries: [], startIndex: 0, total: 0, notFound: true };
  }
  // Concurrent identical windows (phone refresh, reconnect, question lookup)
  // share one read; every caller gets its own copies of the entries.
  const key = `${file}\0${JSON.stringify(opts)}`;
  let read = codexInflightWindows.get(key);
  if (!read) {
    const dir = codexProjectionIndexDir();
    read = readIndexedTranscriptWindow(
      file,
      opts,
      codexTranscriptIndexCache,
      parseCodexTranscript,
      indexCodexTranscriptLine,
      dir,
      {
        lineReducer: codexLineReducerFor(dir),
        heavyRead: { bytes: CODEX_HEAVY_READ_BYTES, run: codexHeavyReads },
        onRead: (stats) => {
          if (stats.sourceBytes < CODEX_LARGE_READ_LOG_BYTES) return;
          console.log(`${new Date().toISOString()} [transcript-read] session=${sessionId.slice(0, 8)} source=${Math.round(stats.sourceBytes / 1e6)}MB read=${Math.round(stats.readBytes / 1e6)}MB substituted=${stats.substitutedLines} ms=${stats.ms}`);
        },
      },
    ).finally(() => codexInflightWindows.delete(key));
    codexInflightWindows.set(key, read);
  }
  const result = await read;
  return { ...result, entries: result.entries.map((entry) => ({ ...entry })) };
}

/** Entry count from the persisted/incremental window index. Watch baselines
 * use this so a 27MB rollout is not `readFile`'d and JSON-parsed on the
 * worker event loop. */
export async function countCodexTranscriptEntries(
  file: string,
): Promise<TranscriptEntrySnapshot> {
  const index = await buildTranscriptIndex(
    file,
    codexTranscriptIndexCache,
    indexCodexTranscriptLine,
    codexProjectionIndexDir(),
  );
  return { size: index.size, entryCount: index.entries.length };
}

/** Read one codex session's full transcript by id (viewer fetch / slices). */
export async function readCodexTranscript(
  sessionId: string,
  root = codexSessionsRoot(),
): Promise<TranscriptEntry[] | null> {
  const file = await findCodexSessionFile(sessionId, root);
  if (!file) return null;
  const raw = await fsp.readFile(file, "utf8");
  return parseCodexTranscript(raw.split("\n"));
}
