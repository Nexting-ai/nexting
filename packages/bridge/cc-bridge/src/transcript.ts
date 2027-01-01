import type { RecentMessage, TranscriptEntry, TranscriptMedia, TitleSource } from "./types.js";
import { mediaFromImageBlock, mediaFromLocalPath } from "./media-hydrator.js";
import { agentTextImageMedia } from "./agent-text-images.js";
import { projectUserAttachments, userTextPreview } from "./cc-user-attachments.js";

const TEXT_CAP = 16 * 1024;
const RECENT_TEXT_CAP = 2000;
const RECENT_LIMIT = 20;

function parseLine(line: string): any | null {
  const s = line.trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function capText(text: string): { text: string; truncatedChars?: number } {
  if (text.length <= TEXT_CAP) return { text };
  return {
    text: text.slice(0, TEXT_CAP),
    truncatedChars: text.length - TEXT_CAP,
  };
}

/** A user message's text with phone attachments moved onto `media` (same
 * entry, so indices never shift). */
function userTextFields(text: string, format: typeof capText): {
  text: string;
  truncatedChars?: number;
  media?: TranscriptEntry["media"];
} {
  const projected = projectUserAttachments(text);
  if (!projected) return format(text);
  return {
    ...format(projected.text),
    media: {
      attachments: projected.attachments,
      ...(projected.attachmentsOnly ? { attachmentsOnly: true } : {}),
    },
  };
}

/** tool_result content can be a string or an array of text blocks. */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === "string" ? b : (b?.text ?? "")))
      .join("");
  }
  return "";
}

const MAX_TOOL_RESULT_IMAGES = 8;

/** The inline-bytes fields of an image block (`data`, `source.data`, a
 * `data:` URL); path and remote-URL fields are dropped. */
function inlineImageFields(block: Record<string, unknown>): Record<string, unknown> {
  const source = block.source && typeof block.source === "object"
    ? block.source as Record<string, unknown> : {};
  const mime = block.mimeType ?? block.mime_type ?? source.media_type ?? source.mimeType;
  const data = typeof block.data === "string" ? block.data
    : typeof source.data === "string" ? source.data : undefined;
  if (data) return { type: "image", source: { type: "base64", data, ...(typeof mime === "string" ? { media_type: mime } : {}) } };
  const url = [block.url, source.url, (block.image_url as Record<string, unknown> | undefined)?.url, block.image_url]
    .find((value): value is string => typeof value === "string");
  return url?.startsWith("data:")
    ? { type: "image", url, ...(typeof mime === "string" ? { mimeType: mime } : {}) }
    : { type: "image" };
}

/** Image blocks inside a tool_result (`{type:"image", source:{base64…}}`).
 * Only bytes the tool returned: a remote `source.url` is not passed through
 * and a `path` field is not uploaded (it would skip the workspace-root check). */
function toolResultImages(content: unknown, fullHistory: boolean): TranscriptMedia[] {
  if (!Array.isArray(content)) return [];
  const out: TranscriptMedia[] = [];
  for (const block of content) {
    if (!fullHistory && out.length >= MAX_TOOL_RESULT_IMAGES) break;
    if (!block || typeof block !== "object" || block.type !== "image") continue;
    const media = mediaFromImageBlock(inlineImageFields(block as Record<string, unknown>));
    if (media && media.source === "data_uri" && media.dataBase64) out.push(media);
  }
  return out;
}

function taskToolResult(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const result = value as Record<string, unknown>;
  if (Array.isArray(result.tasks)) return result;
  if (
    typeof result.task === "object" &&
    result.task !== null &&
    !Array.isArray(result.task) &&
    typeof (result.task as Record<string, unknown>).id === "string"
  )
    return result;
  if (typeof result.taskId === "string") return result;
  return null;
}

/** Claude Code writes a user entry starting with this marker when Esc aborts a
 * turn after output started ("[Request interrupted by user]" / "…for tool use]"). */
export const INTERRUPT_MARKER = "[Request interrupted";

function isInterruptText(text: unknown): boolean {
  return typeof text === "string" && text.startsWith(INTERRUPT_MARKER);
}

/**
 * True when a user message is purely Claude Code's Esc-interrupt marker:
 * string content starting with the marker, or block content whose text block(s)
 * all start with the marker — with NO tool_result blocks (a tool_result means
 * real turn data the phone must still see). Per-line/stateless on purpose so the
 * full-file parse (scanner.readFullTranscript) and the incremental watcher
 * (transcript-watcher consumeChunk) map identical entry sequences and indexes.
 */
export function isAbortedUserContent(content: unknown): boolean {
  if (typeof content === "string") return isInterruptText(content);
  if (!Array.isArray(content)) return false;
  let sawInterruptText = false;
  for (const b of content) {
    if (typeof b !== "object" || b === null) continue;
    if (b.type === "tool_result") return false;
    if (b.type === "text") {
      if (!isInterruptText(b.text)) return false;
      sawInterruptText = true;
    }
  }
  return sawInterruptText;
}

/** Claude Code's auto/manual compaction writes the summary of the dropped
 * context as a plain `user` row ("This session is being continued from a
 * previous conversation…") flagged `isCompactSummary`. The person never typed
 * it: official Claude Code shows only "Conversation compacted". Treat it like
 * an isMeta injection everywhere a user row is read as the person's words. */
export function isCompactSummaryRow(o: any): boolean {
  return o?.type === "user" && o.isCompactSummary === true;
}

/** Harness-injected wrapper blocks that are NOT human-typed: background-task
 * completion notices, standalone system reminders, and LOCAL SLASH-COMMAND
 * plumbing (`/login`, `/clear`, … — the `<command-*>` expansion and the
 * `<local-command-*>` output/caveat). The harness emits these as plain `user`
 * turns and — except the caveat — WITHOUT isMeta, so the isMeta filter misses
 * them. Two harms if they leak through as `user_text`:
 *   1. they render as a `>` user bubble, mislabeling harness plumbing as the
 *      user's words (e.g. raw `<command-name>/login</command-name>`);
 *   2. a trailing `<local-command-stdout>` is a `user_text` tail, which the
 *      phone's shape-derived spinner reads as "user spoke, turn still running".
 *      A local command runs NO model turn, so the pty turn-probe never arms (no
 *      "esc to interrupt" marker) and thus never emits `term_turn{running:false}`
 *      — nothing stops the spinner until the phone's 180s no-progress watchdog.
 * Suppressing these rows makes the tail fall back to the real prior entry (the
 * last assistant reply, or empty), so the spinner clears immediately. */
const HARNESS_WRAPPER_RE = new RegExp(
  [
    "<task-notification>[\\s\\S]*?</task-notification>",
    "<system-reminder>[\\s\\S]*?</system-reminder>",
    "<command-(?:name|message|args)>[\\s\\S]*?</command-(?:name|message|args)>",
    "<local-command-(?:stdout|stderr|caveat)>[\\s\\S]*?</local-command-(?:stdout|stderr|caveat)>",
  ].join("|"),
  "g",
);

/** True when a user row is WHOLLY harness wrapper(s) with no human text. A row
 * that mixes real text with an incidental <system-reminder> is KEPT (strip is
 * non-empty); a row that is nothing but wrappers is suppressed. Any non-text
 * block (tool_result/image) means real turn data → never synthetic. */
export function isHarnessSyntheticUserContent(content: unknown): boolean {
  const trimmed = textOnlyUserContent(content)?.trim();
  if (!trimmed) return false;
  if (slashCommandWithArgsText(content) !== null) return false;
  return trimmed.replace(HARNESS_WRAPPER_RE, "").trim().length === 0;
}

/** A slash command typed WITH arguments (`/vibe-video 我想做一个…`) carries the
 * user's own words — often the session's whole opening request. Render it the
 * way the terminal echoes it (`/name args`) instead of dropping it as plumbing;
 * dropping it made the first turn vanish, so the phone looked unable to scroll
 * back to the start. Argless commands (`/login`, `/clear`) stay suppressed. */
export function slashCommandWithArgsText(content: unknown): string | null {
  const text = textOnlyUserContent(content);
  if (!text) return null;
  const name =
    text.match(/<command-name>\s*(\/?[\w:-]+)\s*<\/command-name>/)?.[1] ??
    text.match(/<command-message>\s*([\w:-]+)\s*<\/command-message>/)?.[1];
  const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1];
  if (!name || !args?.trim()) return null;
  return `${name.startsWith("/") ? name : "/" + name} ${args.trim()}`;
}

/** Joined text of a user row made only of text blocks; null when any non-text
 * block (tool_result/image) makes it real turn data. */
function textOnlyUserContent(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  for (const b of content) {
    if (typeof b === "object" && b !== null && b.type !== "text") return null;
  }
  return content
    .map((b) =>
      typeof b === "object" && b !== null && b.type === "text"
        ? (b.text ?? "")
        : "",
    )
    .join("");
}

/** A message the user typed while Claude was busy. Claude Code does not write
 * it as a `user` row: once the running turn absorbs it, the session jsonl gets
 * an `attachment` of type `queued_command` (origin `human`) at the point the
 * model read it, and the official TUI shows it there as the user's message.
 * Return it as the equivalent `user` record so every reader (phone transcript,
 * message count, list preview, stats) treats it like any other typed message.
 * Background-task notices, coordinator/peer agent messages and meta rows stay
 * out. Claude does not also write a `user` row for an absorbed command (a
 * prompt still queued when the turn ends becomes an ordinary user row
 * instead), so nothing is projected twice. */
export function queuedHumanCommandAsUser(o: any): any | null {
  if (o?.type !== "attachment" || o.isMeta) return null;
  const a = o.attachment;
  if (a?.type !== "queued_command") return null;
  const origin = a.origin?.kind;
  const human =
    origin === "human" ||
    (origin === undefined && a.commandMode === "prompt");
  if (!human) return null;
  if (a.commandMode !== undefined && a.commandMode !== "prompt") return null;
  const prompt = a.prompt;
  if (typeof prompt !== "string" && !Array.isArray(prompt)) return null;
  const { attachment: _attachment, ...rest } = o;
  return {
    ...rest,
    type: "user",
    message: { role: "user", content: prompt },
  };
}

/** Concatenate the human-readable text from a message's content blocks. */
function blocksToText(content: unknown): string {
  if (typeof content === "string") return userTextPreview(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (typeof b !== "object" || b === null) continue;
    switch (b.type) {
      case "text":
        parts.push(userTextPreview(b.text ?? ""));
        break;
      case "thinking":
        parts.push(b.thinking ?? "");
        break;
      case "tool_use":
        parts.push(`[tool_use: ${b.name}]`);
        break;
      case "tool_result":
        parts.push(toolResultText(b.content));
        break;
      case "image":
        parts.push("[image]");
        break;
    }
  }
  return parts.join(" ").trim();
}

/** Stateful one-pass transcript projector. A projector instance owns ordinary
 * cross-line tool ledgers, so each raw record is consumed exactly once. */
export type TranscriptProjector = {
  projectLine(line: string): TranscriptEntry[];
};

type TranscriptProjectionState = {
  taskToolUses: Map<string, { name: string; input: Record<string, unknown> }>;
};

function projectTranscriptRecord(
  o: any,
  state: TranscriptProjectionState,
  fullHistory: boolean,
): TranscriptEntry[] {
  const format = fullHistory ? (text: string) => ({ text }) : capText;
  const out: TranscriptEntry[] = [];
  o = queuedHumanCommandAsUser(o) ?? o;
  const ts = o.timestamp ?? null;
  const nativeErrorFields = o.isApiErrorMessage === true ? {
    isApiErrorMessage: true,
    ...(typeof o.uuid === "string" ? { uuid: o.uuid } : {}),
    ...(typeof o.sessionId === "string" ? { sessionId: o.sessionId } : typeof o.session_id === "string" ? { sessionId: o.session_id } : {}),
  } : {};

  if (
    o.type === "attachment" &&
    o.attachment?.type === "task_reminder" &&
    Array.isArray(o.attachment.content)
  ) {
    out.push({
      kind: "task_snapshot",
      timestamp: ts,
      inputJson: JSON.stringify({
        itemCount:
          typeof o.attachment.itemCount === "number"
            ? o.attachment.itemCount
            : o.attachment.content.length,
        tasks: o.attachment.content,
      }),
    });
    return out;
  }
  if (o.type === "system") {
    out.push({ kind: "system", subtype: o.subtype, timestamp: ts });
    return out;
  }
  if (o.type !== "user" && o.type !== "assistant") return out;

  const role = o.type;
  const content = o.message?.content;
  if (role === "user" && isAbortedUserContent(content)) {
    out.push({ kind: "system", subtype: "turn_aborted", timestamp: ts });
    return out;
  }
  const metaUser =
    role === "user" &&
    (!!o.isMeta ||
      isCompactSummaryRow(o) ||
      isHarnessSyntheticUserContent(content));
  const slashCommand =
    role === "user" && !o.isMeta ? slashCommandWithArgsText(content) : null;
  if (slashCommand !== null) {
    out.push({ kind: "user_text", timestamp: ts, ...format(slashCommand) });
    return out;
  }
  // Inline `![](path)` in Agent prose: phones strip the markup and render the
  // media rows, so each embedded image becomes its own image row.
  const assistantTextImages = (text: unknown): TranscriptEntry[] =>
    role === "assistant" && typeof text === "string"
      ? agentTextImageMedia(text, {
          cwd: typeof o.cwd === "string" ? o.cwd : undefined,
        }).map((media) => ({ kind: "image" as const, timestamp: ts, media }))
      : [];
  if (typeof content === "string") {
    if (metaUser) return out;
    const c = role === "user" ? userTextFields(content, format) : format(content);
    out.push({
      kind: role === "user" ? "user_text" : "assistant_text",
      timestamp: ts,
      ...(role === "user" && o.entrypoint === "sdk-cli"
        ? { hiddenOnOfficialWindow: true }
        : {}),
      ...(role === "assistant" ? nativeErrorFields : {}),
      ...c,
    });
    out.push(...assistantTextImages(content));
    return out;
  }
  if (!Array.isArray(content)) return out;

  const outputTokens =
    role === "assistant" ? o.message?.usage?.output_tokens : undefined;
  for (const b of content) {
    if (typeof b !== "object" || b === null) continue;
    switch (b.type) {
      case "text":
        if (metaUser) break;
        out.push({
          kind: role === "user" ? "user_text" : "assistant_text",
          timestamp: ts,
          ...(typeof outputTokens === "number" ? { outputTokens } : {}),
          ...(role === "user" && o.entrypoint === "sdk-cli"
            ? { hiddenOnOfficialWindow: true }
            : {}),
          ...(role === "assistant" ? nativeErrorFields : {}),
          ...(role === "user" ? userTextFields(b.text ?? "", format) : format(b.text ?? "")),
        });
        out.push(...assistantTextImages(b.text));
        break;
      case "thinking":
        out.push({
          kind: "thinking",
          timestamp: ts,
          ...format(b.thinking ?? ""),
        });
        break;
      case "tool_use": {
        const toolInput =
          typeof b.input === "object" &&
          b.input !== null &&
          !Array.isArray(b.input)
            ? (b.input as Record<string, unknown>)
            : {};
        if (
          typeof b.id === "string" &&
          typeof b.name === "string" &&
          b.name.startsWith("Task")
        ) {
          state.taskToolUses.set(b.id, { name: b.name, input: toolInput });
        }
        out.push({
          kind: "tool_use",
          timestamp: ts,
          ...(typeof b.id === "string" ? { uuid: b.id } : {}),
          name: b.name,
          inputJson: JSON.stringify(toolInput),
        });
        break;
      }
      case "tool_result": {
        const c = format(toolResultText(b.content));
        const toolUseId =
          typeof b.tool_use_id === "string" ? b.tool_use_id : undefined;
        out.push({
          kind: "tool_result",
          timestamp: ts,
          toolUseId,
          isError: !!b.is_error,
          ...c,
        });
        const filePath = (o.toolUseResult ?? o.tool_use_result)?.file?.filePath;
        const fileMedia =
          typeof filePath === "string" ? mediaFromLocalPath(filePath) : null;
        if (fileMedia) {
          out.push({
            kind: "image",
            timestamp: ts,
            toolUseId,
            media: fileMedia,
          });
        } else {
          // Read of an image and MCP/tool image results carry the pixels as
          // content blocks; they are Agent output the phone must show.
          for (const media of toolResultImages(b.content, fullHistory)) {
            out.push({ kind: "image", timestamp: ts, toolUseId, media });
          }
        }
        break;
      }
      case "image": {
        const media = mediaFromImageBlock(b);
        out.push({
          kind: "image",
          timestamp: ts,
          ...(media ? { media } : {}),
        });
        break;
      }
    }
  }
  const structuredTaskResult = taskToolResult(o.toolUseResult);
  if (structuredTaskResult) {
    const resultBlock = content.find(
      (block) =>
        typeof block === "object" &&
        block !== null &&
        block.type === "tool_result" &&
        typeof block.tool_use_id === "string",
    );
    if (resultBlock) {
      const taskTool = state.taskToolUses.get(resultBlock.tool_use_id);
      out.push({
        kind: "task_result",
        timestamp: ts,
        toolUseId: resultBlock.tool_use_id,
        isError:
          !!resultBlock.is_error || structuredTaskResult.success === false,
        inputJson: JSON.stringify({
          ...structuredTaskResult,
          ...(taskTool ? { _taskTool: taskTool } : {}),
        }),
      });
    }
  }
  return out;
}

export function createTranscriptProjector(fullHistory = false): TranscriptProjector {
  const state: TranscriptProjectionState = { taskToolUses: new Map() };
  return {
    projectLine(line: string): TranscriptEntry[] {
      const record = parseLine(line);
      return record ? projectTranscriptRecord(record, state, fullHistory) : [];
    },
  };
}

/** Rebuild the full kind-tagged timeline from raw JSONL lines (for the read-only viewer). */
export function parseTranscript(lines: string[]): TranscriptEntry[] {
  const projector = createTranscriptProjector();
  return lines.flatMap((line) => projector.projectLine(line));
}

// TitleSource is defined in types.ts to avoid a circular import; re-exported here
// so callers that import from transcript.ts continue to work.
export type { TitleSource };

export type SessionSummary = {
  title: string | null;
  titleSource: TitleSource | null;
  titleRevision?: string;
  titleUpdatedAt?: string;
  cwd: string | null;
  firstMessageAt: string | null;
  lastAgentMessageAt: string | null;
  /** User-visible message count: real user messages + assistant turns.
   * NOT raw jsonl rows — tool_result rows are stored as `user` entries and one
   * assistant turn spans many entries, so row-counting showed "12 条消息" for a
   * single question. */
  totalMessages: number;
  summary: string | null;
  recap: string | null;
  recentMessages: RecentMessage[];
};

/** True when a user row only carries tool_result blocks back to the model —
 * turn internals, not a message the user typed. */
export function isToolResultCarrier(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (b) => typeof b === "object" && b !== null && b.type === "tool_result",
    )
  );
}

/** THE counting rule, shared by summarize() (windowed fallback) and the exact
 * incremental message counter — one parsed jsonl entry advances the state.
 * A message = a real user message (not tool_result carrier / Esc-interrupt /
 * isMeta injection) or the start of an assistant turn (chunks merge; meta and
 * tool_result rows do not break a turn). */
export function ccCountEntry(
  o: any,
  st: import("./message-counter.js").CountState,
): void {
  o = queuedHumanCommandAsUser(o) ?? o;
  if (o?.type === "user") {
    const c = o.message?.content;
    if (
      !o.isMeta &&
      !isCompactSummaryRow(o) &&
      !isToolResultCarrier(c) &&
      !isAbortedUserContent(c) &&
      !isHarnessSyntheticUserContent(c)
    ) {
      st.messages++;
      st.inAssistantTurn = false;
    }
  } else if (o?.type === "assistant") {
    if (!st.inAssistantTurn) {
      st.messages++;
      st.inAssistantTurn = true;
    }
  }
}

/** Raw-line reducer for createMessageCounter (claude engine). */
export function ccCountReducer(
  line: string,
  st: import("./message-counter.js").CountState,
): void {
  const o = parseLine(line);
  if (o) ccCountEntry(o, st);
}

/** Slice by Unicode code points — safer than UTF-16 .slice (no split surrogates).
 *  Grapheme clusters (e.g. ZWJ emoji sequences) may still split; acceptable for titles. */
function sliceCodePoints(text: string, max: number): string {
  return [...text].slice(0, max).join("");
}

/** Strip Claude Code's UI hint suffix from an away_summary recap. */
function cleanRecap(content: string): string {
  return content.replace(/\s*\(disable recaps in \/config\)\s*$/, "").trim();
}

/**
 * Derive a list-row title from a user message, together with its source kind.
 * Slash-command wrappers become "/name" with source "command";
 * local-command caveats yield null so the next real message is tried;
 * plain text returns the text with source "user-text".
 */
export function titleFromUserText(
  text: string,
): { title: string; source: "command" | "user-text" } | null {
  const name =
    text.match(/<command-name>\s*(\/?[\w:-]+)\s*<\/command-name>/)?.[1] ??
    text.match(/<command-message>\s*([\w:-]+)/)?.[1];
  if (name)
    return {
      title: name.startsWith("/") ? name : "/" + name,
      source: "command",
    };
  if (text.startsWith("<local-command-caveat>")) return null;
  return { title: text, source: "user-text" };
}

/** Title candidate for one `user` row: what the person typed, or the
 * `/name` of a slash command. Never tool output, isMeta injections or harness
 * notifications. */
export function userTitleCandidate(
  o: any,
  text: string,
): { title: string; source: "command" | "user-text" } | null {
  const c = o?.message?.content;
  if (
    o?.type !== "user" ||
    o.isMeta ||
    isCompactSummaryRow(o) ||
    isToolResultCarrier(c) ||
    isAbortedUserContent(c)
  ) {
    return null;
  }
  const derived = titleFromUserText(text);
  if (!derived) return null;
  if (derived.source !== "command" && isHarnessSyntheticUserContent(c)) {
    return null;
  }
  return derived;
}

/** The list title one raw jsonl line contributes, if it is the session's
 * opening user turn. Used to find a first message larger than the head
 * window (a pasted screenshot makes it hundreds of KB). */
export function userTitleFromLine(
  line: string,
): { title: string; source: "command" | "user-text" } | null {
  const parsed = parseLine(line) as any;
  if (!parsed) return null;
  const o = queuedHumanCommandAsUser(parsed) ?? parsed;
  if (o?.type !== "user") return null;
  const text = blocksToText(o.message?.content);
  if (!text) return null;
  const derived = userTitleCandidate(o, text);
  return derived
    ? { title: sliceCodePoints(derived.title, 120), source: derived.source }
    : null;
}

/** Derive the lightweight list-row fields from JSONL lines. */
export function summarize(lines: string[]): SessionSummary {
  const entries = (lines.map(parseLine).filter(Boolean) as any[]).map(
    (o) => queuedHumanCommandAsUser(o) ?? o,
  );

  // Titles come from two independent kinds of entry, tracked separately so
  // file order can't bury one under the other: Claude Code appends `ai-title`
  // lines late in the transcript, while the first user message sits at the top.
  // The `ai-title` (freshest wins) always outranks the raw first user message.
  let aiTitle: string | null = null;
  let customTitle: string | null = null;
  let customTitleRevision: string | undefined;
  let customTitleUpdatedAt: string | undefined;
  let userTitle: string | null = null;
  let userSource: TitleSource | null = null;
  let cwd: string | null = null;
  let firstMessageAt: string | null = null;
  let lastAgentMessageAt: string | null = null;
  const countState = { messages: 0, inAssistantTurn: false };
  let recap: string | null = null;
  const recent: RecentMessage[] = [];

  for (const o of entries) {
    if (o.type === "ai-title" && o.aiTitle) aiTitle = o.aiTitle; // latest wins
    if (o.type === "custom-title" && typeof o.customTitle === "string") {
      const normalized = o.customTitle.trim();
      if (normalized) {
        customTitle = sliceCodePoints(normalized, 120);
        customTitleUpdatedAt =
          typeof o.timestamp === "string" && o.timestamp
            ? o.timestamp
            : undefined;
        customTitleRevision =
          customTitleUpdatedAt && typeof o.uuid === "string" && o.uuid
            ? `${customTitleUpdatedAt}|${o.uuid}`
            : typeof o.uuid === "string" && o.uuid
              ? o.uuid
              : undefined;
      }
    }
    if (cwd === null && typeof o.cwd === "string") cwd = o.cwd;
    if (
      o.type === "system" &&
      o.subtype === "away_summary" &&
      typeof o.content === "string"
    ) {
      const cleaned = cleanRecap(o.content);
      if (cleaned) recap = cleaned; // latest one wins
    }

    if (o.type === "user" || o.type === "assistant") {
      ccCountEntry(o, countState);
      const ts = o.timestamp ?? null;
      if (firstMessageAt === null) firstMessageAt = ts;
      if (o.type === "assistant" && ts) lastAgentMessageAt = ts;

      const text = blocksToText(o.message?.content);
      // Only words the person typed name a session: a tool_result carrier
      // (`PID PPID…`, `<persisted-output>`) or a task notification is turn
      // plumbing and changes every time the tail window moves.
      if (userTitle === null && text && o.type === "user") {
        const derived = userTitleCandidate(o, text);
        if (derived) {
          userTitle = sliceCodePoints(derived.title, 120);
          userSource = derived.source;
        }
      }
      if (!isCompactSummaryRow(o)) {
        recent.push({
          role: o.message?.role ?? o.type,
          text: text.slice(0, RECENT_TEXT_CAP),
          timestamp: ts,
        });
      }
    }
  }

  const recentMessages = recent.slice(-RECENT_LIMIT);
  const summary =
    recentMessages.length > 0
      ? recentMessages[recentMessages.length - 1].text
          .replace(/\s+/g, " ")
          .slice(0, 200)
      : null;

  // Within a single window: ai-title beats the first user message.
  // (recap/away_summary precedence is resolved across windows in combineSummaries.)
  const title = customTitle ?? aiTitle ?? userTitle;
  const titleSource: TitleSource | null = customTitle
    ? "custom-title"
    : aiTitle
      ? "ai-title"
      : userSource;

  return {
    title,
    titleSource,
    ...(customTitleRevision ? { titleRevision: customTitleRevision } : {}),
    ...(customTitleUpdatedAt ? { titleUpdatedAt: customTitleUpdatedAt } : {}),
    cwd,
    firstMessageAt,
    lastAgentMessageAt,
    totalMessages: countState.messages,
    summary,
    recap,
    recentMessages,
  };
}

/** Title-source strength for cross-window tie-breaking, highest wins. Only
 *  `ai-title` is elevated: it's Claude Code's own generated title and always
 *  beats a raw first message. `command` and `user-text` rank equal so a later
 *  slash-command in the tail window can't displace the head's first real
 *  question. recap is handled separately (it always wins); "app-title"/"preview"
 *  are codex-only and never reach this claude path. */
const TITLE_RANK: Partial<Record<TitleSource, number>> = {
  "custom-title": 3,
  "ai-title": 2,
  command: 1,
  "user-text": 1,
};
function titleRank(s: TitleSource | null): number {
  return (s && TITLE_RANK[s]) ?? 0;
}

/**
 * Merge head- and tail-window summaries of one session file.
 * The freshest recap (Claude Code's live away_summary) wins the title slot —
 * it tracks the whole conversation, unlike the first user message. Absent a
 * recap, the strongest-sourced title across the two windows wins (ai-title >
 * command > user-text) so a late ai-title isn't buried by the first message.
 */
export function combineSummaries(
  headSum: SessionSummary,
  tailSum: SessionSummary,
): SessionSummary {
  const recap = tailSum.recap ?? headSum.recap;
  // Pick the stronger-sourced title across the two windows. The head window
  // always carries the first user message, so a plain `head ?? tail` would bury a
  // fresher ai-title that Claude Code appended near the file tail — the phone would
  // then show the user's own words (or a "会话进行中，暂无摘要" placeholder on Home).
  // Ties keep the head title (its first user message is the stable identifier).
  let title = headSum.title;
  let titleSource = headSum.titleSource;
  let titleRevision = headSum.titleRevision;
  let titleUpdatedAt = headSum.titleUpdatedAt;
  const tailIsNewerCustomTitle =
    tailSum.titleSource === "custom-title" &&
    headSum.titleSource === "custom-title" &&
    tailSum.titleRevision !== headSum.titleRevision &&
    (!headSum.titleUpdatedAt ||
      !tailSum.titleUpdatedAt ||
      tailSum.titleUpdatedAt >= headSum.titleUpdatedAt);
  if (
    tailSum.title &&
    (title === null ||
      titleRank(tailSum.titleSource) > titleRank(headSum.titleSource) ||
      tailIsNewerCustomTitle)
  ) {
    title = tailSum.title;
    titleSource = tailSum.titleSource;
    titleRevision = tailSum.titleRevision;
    titleUpdatedAt = tailSum.titleUpdatedAt;
  }
  const manualTitle = titleSource === "custom-title";
  return {
    title: manualTitle ? title : (recap ?? title),
    titleSource: manualTitle ? titleSource : recap ? "recap" : titleSource,
    ...(manualTitle && titleRevision ? { titleRevision } : {}),
    ...(manualTitle && titleUpdatedAt ? { titleUpdatedAt } : {}),
    cwd: headSum.cwd ?? tailSum.cwd,
    firstMessageAt: headSum.firstMessageAt,
    lastAgentMessageAt:
      tailSum.lastAgentMessageAt ?? headSum.lastAgentMessageAt,
    totalMessages: Math.max(headSum.totalMessages, tailSum.totalMessages),
    summary: tailSum.summary ?? headSum.summary,
    recap,
    recentMessages: tailSum.recentMessages.length
      ? tailSum.recentMessages
      : headSum.recentMessages,
  };
}
