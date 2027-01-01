import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CursorProtectedEvent } from "./acp-events.js";
import { mediaFromImageBlock } from "../media-hydrator.js";
import {
  extractCursorImageFileMedia,
  extractMarkdownImageMedia,
} from "../image-refs.js";
import { openTranscriptWindowBounds } from "../transcript-window-core.js";

const MAX_PROJECTS = 512;
const MAX_TRANSCRIPTS = 4_096;
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const MAX_TITLE_LENGTH = 160;
const MAX_PAGE_BYTES = 512 * 1024;
const MAX_PAGE_EVENTS = 500;
const OPEN_WINDOW_CHUNK_BYTES = 256 * 1024;
const MAX_OPEN_WINDOW_SCAN_BYTES = 2 * 1024 * 1024;
const OPEN_WINDOW_EVENTS = 240;
const OPEN_WINDOW_PAGE = 40;
const OPEN_WINDOW_USER_TURNS = 2;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type CursorDesktopTranscriptDiscoveryOptions = {
  projectsRoot?: string;
  ownerUid?: number;
  /** When false, skip cwd and official-title overlays. Never read jsonl bodies
   * for list titles. */
  includeDisplayMetadata?: boolean;
  /** Match an opaque desktop identity against directory names before touching files. */
  matchesThread?: (nativeThreadId: string) => boolean;
};

export type CursorDesktopTranscriptEntry = {
  nativeThreadId: string;
  transcriptPath: string;
  projectKey: string;
  title?: string;
  cwd?: string;
  updatedAt: string;
  controllable: false;
  historyKind: "cursor_desktop";
};

export type CursorDesktopHistoryCursor = {
  inode: string | null;
  offset: number;
};

export type CursorDesktopHistoryPage = {
  inode: string;
  nextOffset: number;
  reset: boolean;
  eof: boolean;
  events: CursorProtectedEvent[];
  windowStart?: CursorDesktopHistoryCursor;
  reconcile?: { before: CursorDesktopHistoryCursor | null };
  historyError?: boolean;
  /** Source error code for `historyError`; absent means a transient failure. */
  historyErrorCode?: string;
};

export type CursorDesktopTranscriptReadOptions = {
  /** Local transcript display only. Compact previews keep their one-line form. */
  preservePromptLayout?: boolean;
  ownerUid?: number;
  endOffset?: number;
  /** Whole-file guard. Window/page readers that never replay from byte 0 may
   * raise it: every read is still bounded by the page and window scan limits. */
  maxFileBytes?: number;
};

export type CursorDesktopOpenWindowOptions = CursorDesktopTranscriptReadOptions & {
  /** Explicit legacy override; production always applies the row window. */
  smallFileBytes?: number;
  olderPage?: boolean;
};

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  return typeof value === "string" && value.length <= maxLength ? value : undefined;
}

function safeJson(value: unknown, depth = 0): JsonValue | undefined {
  if (depth > 8) return undefined;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") return value.slice(0, 100_000);
  if (Array.isArray(value)) {
    return value.slice(0, 200).flatMap((item) => {
      const mapped = safeJson(item, depth + 1);
      return mapped === undefined ? [] : [mapped];
    });
  }
  if (!isRecord(value)) return undefined;
  const mapped: Record<string, JsonValue> = {};
  for (const key of Object.keys(value).sort().slice(0, 200)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const field = safeJson(value[key], depth + 1);
    if (field !== undefined) mapped[key] = field;
  }
  return mapped;
}

function inodeOf(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}`;
}

async function readWorkspaceTrusted(
  projectDir: string,
  ownerUid: number | undefined,
): Promise<string | undefined> {
  const trusted = await ownedRegularFile(path.join(projectDir, ".workspace-trusted"), ownerUid);
  if (!trusted) return undefined;
  try {
    const raw = JSON.parse(await fsp.readFile(path.join(projectDir, ".workspace-trusted"), "utf8")) as {
      workspacePath?: unknown;
    };
    const workspacePath = boundedString(raw.workspacePath, 8_192);
    if (!workspacePath || !path.isAbsolute(workspacePath)) return undefined;
    const resolved = await fsp.realpath(workspacePath);
    const stat = await fsp.stat(resolved);
    if (!stat.isDirectory()) return undefined;
    if (ownerUid !== undefined && stat.uid !== ownerUid) return undefined;
    return resolved;
  } catch {
    return undefined;
  }
}

async function ownedRegularFile(
  file: string,
  ownerUid: number | undefined,
): Promise<fs.Stats | undefined> {
  try {
    const resolved = path.resolve(file);
    const stat = await fsp.lstat(resolved);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    if (ownerUid !== undefined && stat.uid !== ownerUid) return undefined;
    return stat;
  } catch {
    return undefined;
  }
}

// Cursor Desktop context-stripping.ts LVu, plus jsonl wrappers the
// official Agents pane never paints as a composer bubble.
const CURSOR_INJECTION_BLOCKS = [
  "user_info",
  "project_layout",
  "rules",
  "always_applied_workspace_rules",
  "agent_requestable_workspace_rules",
  "user_rules",
  "agent_skills",
  "available_skills",
  "cloud_instructions",
  "cloud_task_instructions",
  "open_and_recently_viewed_files",
  "system_reminder",
  "system-reminder",
  "mcp_instructions",
  "mcp_file_system",
  "mcp_file_system_servers",
  "git_status",
  "agent_transcripts",
  "cursor_rules_context",
  "attached_files",
  "system_notification",
  "task_notification",
  "agent_notification",
  "mcp_meta_tools",
  "mcp_meta_tool_servers",
  "mcp_meta_tool_server",
  "hooks_context",
  "EXTREMELY_IMPORTANT",
  "EXTREMELY-IMPORTANT",
  "SUBAGENT-STOP",
  "image_files",
  "dynamic_tools",
  "dynamic_tool_namespaces",
  "manually_attached_skills",
  "external_links",
] as const;

function withoutImagePrefix(raw: string): string {
  return raw.replace(/^\[Image\]\s*/u, "").trim();
}

export function stripCursorInjections(raw: string): string {
  let text = raw;
  for (const name of CURSOR_INJECTION_BLOCKS) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(
      new RegExp("<" + escaped + "(?:\\s[^>]*)?>[\\s\\S]*?</" + escaped + ">", "g"),
      "",
    );
    text = text.replace(new RegExp("<" + escaped + "(?:\\s[^>]*)?/>", "g"), "");
  }
  return withoutImagePrefix(text);
}

export function isStandaloneCursorContext(raw: string): boolean {
  const body = withoutImagePrefix(raw);
  return CURSOR_INJECTION_BLOCKS.some((name) => body.startsWith(`<${name}`));
}

export function isHiddenCursorInjection(text: string): boolean {
  const body = text.trim();
  if (!body) return true;
  if (
    body.includes("You have access to MCP (Model Context Protocol)") &&
    body.includes("GetMcpTools")
  ) {
    return true;
  }
  if (
    body.includes("You have access to tools through dynamic namespaces") &&
    body.includes("GetDynamicTools")
  ) {
    return true;
  }
  return (
    body.startsWith("If the available MCP tools do not fully support") ||
    body.startsWith("If the available dynamic tools do not fully support") ||
    body.startsWith("This is the git status at the start of the conversation") ||
    body.startsWith("The user has manually attached the following skills")
  );
}

export function cleanCursorUserText(raw: string, preservePromptLayout = false): string {
  const queries = [...raw.matchAll(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/gi)]
    .map((match) => match[1]?.trim() ?? "")
    .filter((body) => body.length > 0);
  const query = queries.length > 0 ? queries.join(preservePromptLayout ? "\n" : " ") : undefined;
  if (!query && isStandaloneCursorContext(raw)) return "";
  let text = query ?? stripCursorInjections(raw);
  if (!query && isHiddenCursorInjection(text)) return "";
  text = text.replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, " ");
  text = text.replace(/\[REDACTED[^\]]*\]/g, " ");
  text = text.replace(/<[^>]+>/g, " ");
  text = text.replace(/❯/g, " ");
  const collapsed = text.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  if (!query && isHiddenCursorInjection(collapsed)) return "";
  // Make the same redaction and injection decisions as the compact reader.
  // Only retain printable content, line breaks and tabs in the local view.
  return preservePromptLayout
    ? text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim()
    : collapsed;
}

function isCursorUserContent(event: { kind: string; block?: unknown }): boolean {
  return (
    event.kind === "content" &&
    isRecord(event.block) &&
    event.block.sessionUpdate === "user_message_chunk"
  );
}

async function officialConversationTitles(
  ids: string[],
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  if (ids.length === 0) return titles;
  const dbPath = path.join(
    os.homedir(),
    "Library",
    "Application Support",
    "Cursor",
    "User",
    "globalStorage",
    "conversation-search.db",
  );
  try {
    await fsp.access(dbPath);
  } catch {
    return titles;
  }
  try {
    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const statement = db.prepare(
        "SELECT id, title FROM conversations WHERE id = ? AND length(trim(title)) > 0 LIMIT 1",
      );
      for (const id of ids) {
        const row = statement.get(id) as { id?: string; title?: string } | undefined;
        const title = typeof row?.title === "string" ? row.title.trim() : "";
        if (title) titles.set(id, title.slice(0, MAX_TITLE_LENGTH));
      }
    } finally {
      db.close();
    }
  } catch {
    // Official titles are a display overlay. Missing sqlite or a locked DB
    // must not hide the agent-transcript list.
  }
  return titles;
}

export async function discoverCursorDesktopTranscripts(
  options: CursorDesktopTranscriptDiscoveryOptions = {},
): Promise<CursorDesktopTranscriptEntry[]> {
  const projectsRoot =
    options.projectsRoot ?? path.join(os.homedir(), ".cursor", "projects");
  const ownerUid = options.ownerUid ?? process.getuid?.();
  const includeDisplayMetadata = options.includeDisplayMetadata ?? true;
  let projects: fs.Dirent[];
  try {
    projects = await fsp.readdir(projectsRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const entries: CursorDesktopTranscriptEntry[] = [];
  const boundedProjects = projects
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name))
    .slice(0, MAX_PROJECTS);
  for (const project of boundedProjects) {
    if (entries.length >= MAX_TRANSCRIPTS) break;
    const projectDir = path.join(projectsRoot, project.name);
    const cwd = includeDisplayMetadata
      ? await readWorkspaceTrusted(projectDir, ownerUid)
      : undefined;
    const transcriptRoot = path.join(projectDir, "agent-transcripts");
    let tasks: fs.Dirent[];
    try {
      tasks = await fsp.readdir(transcriptRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      continue;
    }
    for (const task of tasks
      .filter((entry) => entry.isDirectory() && UUID_PATTERN.test(entry.name))
      .sort((left, right) => left.name.localeCompare(right.name))) {
      if (entries.length >= MAX_TRANSCRIPTS) break;
      const nativeThreadId = task.name.toLowerCase();
      if (options.matchesThread && !options.matchesThread(nativeThreadId)) continue;
      const transcriptPath = path.join(
        transcriptRoot,
        task.name,
        `${task.name}.jsonl`,
      );
      const stat = await ownedRegularFile(transcriptPath, ownerUid);
      if (!stat) continue;
      entries.push({
        nativeThreadId,
        transcriptPath,
        projectKey: project.name,
        ...(cwd ? { cwd } : {}),
        updatedAt: stat.mtime.toISOString(),
        controllable: false,
        historyKind: "cursor_desktop",
      });
    }
  }
  if (includeDisplayMetadata) {
    const official = await officialConversationTitles(
      entries.map((entry) => entry.nativeThreadId),
    );
    for (const entry of entries) {
      const officialTitle = official.get(entry.nativeThreadId);
      if (officialTitle) entry.title = officialTitle;
    }
  }
  return entries.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

/** Find one Desktop transcript by uuid. Probe each project's exact path and
 * stop at the first hit. List discovery is a different job. */
export async function locateCursorDesktopTranscript(
  nativeThreadId: string,
  options: CursorDesktopTranscriptDiscoveryOptions = {},
): Promise<CursorDesktopTranscriptEntry | undefined> {
  const id = nativeThreadId.trim().toLowerCase();
  if (!UUID_PATTERN.test(id)) return undefined;
  const projectsRoot =
    options.projectsRoot ?? path.join(os.homedir(), ".cursor", "projects");
  const ownerUid = options.ownerUid ?? process.getuid?.();
  const names = id === nativeThreadId.trim() ? [id] : [nativeThreadId.trim(), id];
  let projects: fs.Dirent[];
  try {
    projects = await fsp.readdir(projectsRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const dirs = projects
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name))
    .slice(0, MAX_PROJECTS);
  for (const project of dirs) {
    for (const name of names) {
      const transcriptPath = path.join(
        projectsRoot,
        project.name,
        "agent-transcripts",
        name,
        `${name}.jsonl`,
      );
      const stat = await ownedRegularFile(transcriptPath, ownerUid);
      if (!stat) continue;
      return {
        nativeThreadId: id,
        transcriptPath,
        projectKey: project.name,
        updatedAt: stat.mtime.toISOString(),
        controllable: false,
        historyKind: "cursor_desktop",
      };
    }
  }
  return undefined;
}

type OpenWindowRecord = {
  offset: number;
  events: number;
  user: boolean;
};

function parseOpenWindowRecords(
  body: Buffer,
  bodyFileStart: number,
  sessionId: string,
): OpenWindowRecord[] {
  const records: OpenWindowRecord[] = [];
  let lineStart = 0;
  while (lineStart < body.length) {
    const newline = body.indexOf(0x0a, lineStart);
    const lineEnd = newline < 0 ? body.length : newline;
    const line = body.subarray(lineStart, lineEnd).toString("utf8");
    const offset = bodyFileStart + lineStart;
    lineStart = newline < 0 ? body.length : newline + 1;
    if (!line) continue;
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch {
      continue;
    }
    const mapped = mapTranscriptRecord(decoded, sessionId, offset);
    if (mapped.length === 0) continue;
    records.push({
      offset,
      events: mapped.length,
      user: mapped.some((event) => isCursorUserContent(event)),
    });
  }
  return records;
}

function haveOpenWindowTail(records: OpenWindowRecord[]): boolean {
  let events = 0;
  let users = 0;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (!record) continue;
    events += record.events;
    if (record.user) users += 1;
    if (events >= OPEN_WINDOW_EVENTS && users >= 1) return true;
    if (events >= OPEN_WINDOW_PAGE && users >= OPEN_WINDOW_USER_TURNS) {
      return true;
    }
  }
  return false;
}

/** Byte offset of this file's openWindow. Scan at most 2 MiB backwards
 * for the last page / last user turns, regardless of total file size. */
export function cursorDesktopOpenWindowCursor(
  file: string,
  options: CursorDesktopOpenWindowOptions = {},
): CursorDesktopHistoryCursor | undefined {
  const scanned = scanOpenWindow(file, options);
  return scanned && "tooLarge" in scanned ? scanned.cursor : scanned;
}

/** Same window start for history reads: a newest record with no line
 * boundary inside the whole scan budget cannot fit one window, so it fails
 * explicitly (`cursor_desktop_history_too_large`) instead of returning an
 * empty window at the file end that would read as an empty conversation. */
export function cursorDesktopOpenWindowStart(
  file: string,
  options: CursorDesktopOpenWindowOptions = {},
): CursorDesktopHistoryCursor {
  const scanned = scanOpenWindow(file, options);
  if (!scanned) throw new Error("cursor_desktop_history_unavailable");
  if ("tooLarge" in scanned) throw new Error("cursor_desktop_history_too_large");
  return scanned;
}

function scanOpenWindow(
  file: string,
  options: CursorDesktopOpenWindowOptions,
): CursorDesktopHistoryCursor | { tooLarge: true; cursor: CursorDesktopHistoryCursor } | undefined {
  const ownerUid = options.ownerUid ?? process.getuid?.();
  const smallFileBytes = options.smallFileBytes ?? 0;
  try {
    const resolvedFile = path.resolve(file);
    const pathStat = fs.lstatSync(resolvedFile);
    if (
      !pathStat.isFile() ||
      pathStat.isSymbolicLink() ||
      (ownerUid !== undefined && pathStat.uid !== ownerUid)
    ) {
      return undefined;
    }
    if (pathStat.size > (options.maxFileBytes ?? MAX_TRANSCRIPT_BYTES)) return undefined;
    const endOffset = options.endOffset ?? pathStat.size;
    if (!Number.isSafeInteger(endOffset) || endOffset < 0 || endOffset > pathStat.size) return undefined;
    const inode = inodeOf(pathStat);
    if (endOffset <= 0) return { inode, offset: 0 };
    if (endOffset <= smallFileBytes) return { inode, offset: 0 };

    const sessionId = nativeThreadIdFromPath(resolvedFile);
    const fd = fs.openSync(resolvedFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== pathStat.dev || opened.ino !== pathStat.ino ||
          (ownerUid !== undefined && opened.uid !== ownerUid)) return undefined;
      const records: OpenWindowRecord[] = [];
      let pos = endOffset;
      let suffix = Buffer.alloc(0);
      // Whether any whole line (not just the file's trailing newline) was
      // found inside the scan budget.
      let sawLine = false;
      // Earliest whole-line boundary read so far. An older page whose scanned
      // span holds only records with no visible events still moves back to it
      // instead of answering a cursor equal to the request (a stale loop).
      let oldestLineStart = endOffset;
      const scanStart = Math.max(0, endOffset - MAX_OPEN_WINDOW_SCAN_BYTES);
      while (pos > scanStart) {
        const chunkSize = Math.min(OPEN_WINDOW_CHUNK_BYTES, pos - scanStart);
        pos -= chunkSize;
        const buf = Buffer.alloc(chunkSize);
        const bytesRead = fs.readSync(fd, buf, 0, chunkSize, pos);
        const chunk = buf.subarray(0, bytesRead);
        const combined = Buffer.concat([chunk, suffix]);
        let body: Buffer;
        let bodyFileStart: number;
        if (pos > 0) {
          const newline = combined.indexOf(0x0a);
          if (newline < 0) {
            suffix = combined;
            continue;
          }
          suffix = combined.subarray(0, newline + 1);
          body = combined.subarray(newline + 1);
          bodyFileStart = pos + newline + 1;
        } else {
          body = combined;
          bodyFileStart = 0;
          suffix = Buffer.alloc(0);
        }
        if (body.length > 0) oldestLineStart = bodyFileStart;
        if (!sawLine) sawLine = body.some((byte) => byte !== 0x0a && byte !== 0x0d && byte !== 0x20 && byte !== 0x09);
        records.unshift(...parseOpenWindowRecords(body, bodyFileStart, sessionId));
        if (haveOpenWindowTail(records)) break;
      }

      const eventStarts: { offset: number; user: boolean }[] = [];
      for (const record of records) {
        for (let index = 0; index < record.events; index += 1) {
          eventStarts.push({
            offset: record.offset,
            user: record.user && index === 0,
          });
        }
      }
      const userIndexes = eventStarts.flatMap((event, index) =>
        event.user ? [index] : [],
      );
      const bounds = options.olderPage
        ? { start: Math.max(0, eventStarts.length - OPEN_WINDOW_PAGE) }
        : openTranscriptWindowBounds(
        eventStarts.length,
        userIndexes,
        OPEN_WINDOW_USER_TURNS,
        OPEN_WINDOW_PAGE,
        OPEN_WINDOW_EVENTS,
      );
      const cursor = {
        inode,
        offset: eventStarts[bounds.start]?.offset ??
          (pos > 0 ? (options.olderPage && sawLine ? oldestLineStart : endOffset) : 0),
      };
      if (records.length === 0 && pos > 0 && !sawLine) return { tooLarge: true, cursor };
      return cursor;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function mapTranscriptRecord(
  value: unknown,
  sessionId: string,
  lineByteOffset: number,
  preservePromptLayout = false,
): CursorProtectedEvent[] {
  if (!isRecord(value)) return [];
  if (value.type === "turn_ended") {
    if (value.status === "success") {
      return [{ v: 1, kind: "activity", sessionId, state: "completed" }];
    }
    if (value.status === "error") {
      return [{ v: 1, kind: "activity", sessionId, state: "failed" }];
    }
    return [];
  }
  if (value.role !== "user" && value.role !== "assistant") return [];
  if (!isRecord(value.message) || !Array.isArray(value.message.content)) return [];

  const events: CursorProtectedEvent[] = [];
  const role = value.role;
  for (const [blockIndex, rawBlock] of value.message.content.slice(0, 200).entries()) {
    if (!isRecord(rawBlock)) continue;
    if (rawBlock.type === "text") {
      const rawText = boundedString(rawBlock.text, 100_000);
      if (rawText === undefined) continue;
      const text = role === "user" ? cleanCursorUserText(rawText, preservePromptLayout) : rawText;
      if (text) {
        events.push({
          v: 1,
          kind: "content",
          sessionId,
          block: {
            sessionUpdate:
              role === "user" ? "user_message_chunk" : "agent_message_chunk",
            id: `cursor-desktop:${lineByteOffset}:${blockIndex}:text`,
            content: { type: "text", text },
            cursorDesktop: { lineByteOffset, blockIndex },
          },
        });
      }
      const imageMedia = [
        ...extractCursorImageFileMedia(rawText),
        ...extractMarkdownImageMedia(rawText),
      ];
      for (const [imageIndex, media] of imageMedia.entries()) {
        events.push({
          v: 1,
          kind: "content",
          sessionId,
          block: {
            sessionUpdate:
              role === "user" ? "user_message_chunk" : "agent_message_chunk",
            id: `cursor-desktop:${lineByteOffset}:${blockIndex}:image:${imageIndex}`,
            content: {
              type: "image",
              ...media,
            },
            cursorDesktop: { lineByteOffset, blockIndex, imageIndex },
          },
        });
      }
      continue;
    }
    if (rawBlock.type === "image") {
      const media = mediaFromImageBlock(rawBlock);
      if (!media) continue;
      events.push({
        v: 1,
        kind: "content",
        sessionId,
        block: {
          sessionUpdate:
            role === "user" ? "user_message_chunk" : "agent_message_chunk",
          id: `cursor-desktop:${lineByteOffset}:${blockIndex}:image`,
          content: { type: "image", ...media },
          cursorDesktop: { lineByteOffset, blockIndex },
        },
      });
      continue;
    }
    if (
      role === "assistant" &&
      (rawBlock.type === "thinking" || rawBlock.type === "reasoning")
    ) {
      const thought =
        boundedString(rawBlock.thinking, 100_000) ??
        boundedString(rawBlock.text, 100_000);
      if (thought) {
        events.push({
          v: 1,
          kind: "content",
          sessionId,
          block: {
            sessionUpdate: "agent_thought_chunk",
            id: `cursor-desktop:${lineByteOffset}:${blockIndex}:thought`,
            content: { type: "text", text: thought },
            cursorDesktop: { lineByteOffset, blockIndex },
          },
        });
      }
      continue;
    }
    if (role === "assistant" && rawBlock.type === "tool_use") {
      const name = boundedString(rawBlock.name, 512);
      const input = safeJson(rawBlock.input);
      if (!name || input === undefined) continue;
      events.push({
        v: 1,
        kind: "content",
        sessionId,
        block: {
          sessionUpdate: "tool_call",
          toolCallId: `cursor-desktop:${lineByteOffset}:${blockIndex}`,
          name,
          input,
        },
      });
    }
  }
  return events;
}

function nativeThreadIdFromPath(file: string): string {
  const basename = path.basename(file, ".jsonl");
  if (!UUID_PATTERN.test(basename)) {
    throw new Error("cursor_desktop_transcript_id_invalid");
  }
  return basename.toLowerCase();
}

export async function readCursorDesktopTranscript(
  file: string,
  cursor: CursorDesktopHistoryCursor,
  options: CursorDesktopTranscriptReadOptions = {},
): Promise<CursorDesktopHistoryPage> {
  const ownerUid = options.ownerUid ?? process.getuid?.();
  const resolvedFile = path.resolve(file);
  let handle: fsp.FileHandle | undefined;
  try {
    const pathStat = await fsp.lstat(resolvedFile);
    if (
      !pathStat.isFile() ||
      pathStat.isSymbolicLink() ||
      (ownerUid !== undefined && pathStat.uid !== ownerUid)
    ) {
      throw new Error("cursor_desktop_transcript_unsafe");
    }
    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    handle = await fsp.open(resolvedFile, fs.constants.O_RDONLY | noFollow);
    const before = await handle.stat();
    if (
      !before.isFile() ||
      before.dev !== pathStat.dev ||
      before.ino !== pathStat.ino ||
      (ownerUid !== undefined && before.uid !== ownerUid)
    ) {
      throw new Error("cursor_desktop_transcript_unsafe");
    }
    if (before.size > (options.maxFileBytes ?? MAX_TRANSCRIPT_BYTES)) {
      throw new Error("cursor_desktop_transcript_too_large");
    }
    const openedPathStat = await fsp.lstat(resolvedFile);
    if (openedPathStat.dev !== before.dev || openedPathStat.ino !== before.ino) {
      throw new Error("cursor_desktop_transcript_unsafe");
    }

    const endOffset = options.endOffset ?? before.size;
    if (!Number.isSafeInteger(endOffset) || endOffset < 0 || endOffset > before.size) throw new Error("cursor_desktop_history_cursor_invalid");
    const inode = inodeOf(before);
    let offset = Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 ? cursor.offset : 0;
    let reset = false;
    if ((cursor.inode !== null && cursor.inode !== inode) || offset > before.size) {
      offset = 0;
      reset = true;
    } else if (cursor.inode === null && offset !== 0) {
      offset = 0;
      reset = true;
    }
    if (endOffset === 0 || offset === endOffset) {
      return { inode, nextOffset: offset, reset, eof: true, events: [] };
    }

    const bytesToRead = Math.min(MAX_PAGE_BYTES, endOffset - offset);
    const buffer = Buffer.alloc(bytesToRead);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    const pageBuffer = buffer.subarray(0, bytesRead);
    const after = await handle.stat();
    if (inodeOf(after) !== inode || after.size < offset + bytesRead) {
      throw new Error("cursor_desktop_transcript_changed");
    }

    let parseStart = 0;
    let consumed = 0;
    if (offset > 0) {
      const previous = Buffer.alloc(1);
      const previousRead = await handle.read(previous, 0, 1, offset - 1);
      if (previousRead.bytesRead !== 1) {
        throw new Error("cursor_desktop_transcript_changed");
      }
      if (previous[0] !== 0x0a) {
        const firstNewline = pageBuffer.indexOf(0x0a);
        if (firstNewline < 0) {
          const atCurrentEof = offset + bytesRead >= endOffset;
          return {
            inode,
            nextOffset: atCurrentEof ? offset : offset + bytesRead,
            reset,
            eof: false,
            events: [],
          };
        }
        parseStart = firstNewline + 1;
        consumed = parseStart;
      }
    }

    const events: CursorProtectedEvent[] = [];
    const seenRecordIds = new Set<string>();
    let lineStart = parseStart;
    while (lineStart < pageBuffer.length) {
      const recordOffset = offset + lineStart;
      const newline = pageBuffer.indexOf(0x0a, lineStart);
      if (newline < 0) break;
      const line = pageBuffer.subarray(lineStart, newline).toString("utf8");
      consumed = newline + 1;
      lineStart = newline + 1;
      if (line.length === 0) continue;
      let decoded: unknown;
      try {
        decoded = JSON.parse(line);
      } catch {
        continue;
      }
      const recordId = isRecord(decoded) ? boundedString(decoded.id, 512) : undefined;
      if (recordId && seenRecordIds.has(recordId)) continue;
      if (recordId) seenRecordIds.add(recordId);
      const mapped = mapTranscriptRecord(
        decoded,
        nativeThreadIdFromPath(resolvedFile),
        recordOffset,
        options.preservePromptLayout,
      );
      for (const event of mapped) {
        if (events.length >= MAX_PAGE_EVENTS) break;
        events.push(event);
      }
      if (events.length >= MAX_PAGE_EVENTS) break;
    }

    if (
      events.length < MAX_PAGE_EVENTS &&
      lineStart < pageBuffer.length &&
      offset + bytesRead >= endOffset
    ) {
      const recordOffset = offset + lineStart;
      const line = pageBuffer.subarray(lineStart).toString("utf8");
      try {
        const decoded = JSON.parse(line) as unknown;
        const recordId = isRecord(decoded)
          ? boundedString(decoded.id, 512)
          : undefined;
        if (!recordId || !seenRecordIds.has(recordId)) {
          const mapped = mapTranscriptRecord(
            decoded,
            nativeThreadIdFromPath(resolvedFile),
            recordOffset,
            options.preservePromptLayout,
          );
          for (const event of mapped) {
            if (events.length >= MAX_PAGE_EVENTS) break;
            events.push(event);
          }
        }
        consumed = pageBuffer.length;
      } catch {
        // Cursor may still be appending this record. Leave it for the next poll.
      }
    }

    if (consumed === 0 && bytesRead === MAX_PAGE_BYTES && offset + bytesRead < endOffset) {
      consumed = bytesRead;
    }
    const nextOffset = offset + consumed;
    const eof = nextOffset === endOffset;
    return { inode, nextOffset, reset, eof, events };
  } catch (error) {
    if ((error as Error).message.startsWith("cursor_desktop_transcript_")) throw error;
    throw new Error("cursor_desktop_transcript_unsafe");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
