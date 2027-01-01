import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_BOARD_LIMITS } from "@nexting/managed-pty";
import { normalizeCanonicalWorkspaceRoot } from "./session-discovery.js";

export interface NativeTranscriptReaderDirs {
  readonly codexSessionsDir?: string;
  readonly codexArchivedSessionsDir?: string;
  readonly claudeProjectsDir?: string;
  readonly piSessionsDir?: string;
}

export interface ReadNativeTranscriptTailOptions {
  readonly engine: string;
  readonly nativeSessionId: string;
  readonly maxLines?: number;
  readonly maxBytes?: number;
  readonly dirs?: NativeTranscriptReaderDirs;
  readonly maxTailChunkBytes?: number;
  readonly allowedWorkspaceRoot?: string;
  readonly platform?: NodeJS.Platform;
}

export interface NativeTranscriptTailResult {
  readonly found: boolean;
  readonly lines: string[];
  readonly truncated: boolean;
  readonly note?: string;
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEFAULT_TAIL_CHUNK_BYTES = 256 * 1024;
const HEAD_METADATA_INSPECT_BYTES = 16 * 1024;
const MAX_DIR_SCAN_ENTRIES = 4000;
const MAX_CODEX_SCAN_DEPTH = 4;

// ANSI escape sequences: CSI, OSC (BEL or ST), DCS/SOS/PM/APC, and 2-byte ESC sequences.
const ANSI_ESCAPE_RE =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[@-Z\\-_])/g;
const DISALLOWED_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const BASE64_IMAGE_DATA_URI_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{32,}/g;

const CODEX_BOILERPLATE_RE =
  /^\s*<(?:environment_context|INSTRUCTIONS|user_instructions|permissions instructions|collaboration_mode|turn_aborted)\b/i;
const CLAUDE_BOILERPLATE_RE =
  /^\s*<(?:local-command-|bash-|task-notification|system-reminder)\b/i;

export function stripAnsiEscapeSequences(text: string): string {
  return text
    .replace(ANSI_ESCAPE_RE, "")
    .replace(DISALLOWED_CONTROL_RE, "")
    .replace(/\r/g, "");
}

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let cut = text.slice(0, lo);
  // Avoid leaving a dangling high UTF-16 surrogate
  if (cut.length > 0) {
    const lastCode = cut.charCodeAt(cut.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut = cut.slice(0, -1);
    }
  }
  return cut;
}

/**
 * Applies tail-oriented line & UTF-8 byte bounds, keeping the most recent lines
 * in chronological order and setting `truncated: true` whenever any lines or bytes
 * were trimmed.
 */
export function applyBoundedTail(
  rawLines: readonly string[],
  maxLinesInput: number = AGENT_BOARD_LIMITS.defaultSessionReadLines,
  maxBytesInput: number = AGENT_BOARD_LIMITS.defaultSessionReadBytes,
): { lines: string[]; truncated: boolean } {
  const maxLines = Math.max(
    1,
    Math.min(AGENT_BOARD_LIMITS.maxSessionReadLines, Math.floor(maxLinesInput)),
  );
  const maxBytes = Math.max(
    1,
    Math.min(AGENT_BOARD_LIMITS.maxSessionReadBytes, Math.floor(maxBytesInput)),
  );

  let truncated = false;
  let candidates: readonly string[] = rawLines;
  if (candidates.length > maxLines) {
    candidates = candidates.slice(-maxLines);
    truncated = true;
  }

  const keptReversed: string[] = [];
  let usedBytes = 0;
  for (let i = candidates.length - 1; i >= 0; i--) {
    const line = candidates[i]!;
    const sepBytes = keptReversed.length > 0 ? 1 : 0; // '\n' separator
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (usedBytes + sepBytes + lineBytes <= maxBytes) {
      keptReversed.push(line);
      usedBytes += sepBytes + lineBytes;
      continue;
    }
    if (keptReversed.length === 0) {
      keptReversed.push(truncateUtf8ToBytes(line, maxBytes));
    }
    truncated = true;
    break;
  }

  keptReversed.reverse();
  return { lines: keptReversed, truncated };
}

function isOwnedByCurrentUser(uid: number): boolean {
  if (process.platform === "win32") return true;
  const currentUid = process.getuid?.();
  return currentUid === undefined || uid === currentUid;
}

function isSafeSessionId(sessionId: string): boolean {
  if (!sessionId || !SAFE_SESSION_ID_RE.test(sessionId)) return false;
  if (sessionId.includes("..") || sessionId.includes("/") || sessionId.includes("\\")) {
    return false;
  }
  return true;
}

function defaultDirs(overrides?: NativeTranscriptReaderDirs): {
  codexSessionsDir: string;
  codexArchivedSessionsDir: string;
  claudeProjectsDir: string;
  piSessionsDir: string;
} {
  const home = os.homedir();
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(home, ".codex");
  const piAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(home, ".pi", "agent");
  return {
    codexSessionsDir: overrides?.codexSessionsDir ?? path.join(codexHome, "sessions"),
    codexArchivedSessionsDir:
      overrides?.codexArchivedSessionsDir ?? path.join(codexHome, "archived_sessions"),
    claudeProjectsDir: overrides?.claudeProjectsDir ?? path.join(home, ".claude", "projects"),
    piSessionsDir: overrides?.piSessionsDir ?? path.join(piAgentDir, "sessions"),
  };
}

interface MatchedCandidateFile {
  readonly filePath: string;
  readonly mtimeMs: number;
}

function findMatchingFilesInTree(
  rootDir: string,
  maxDepth: number,
  matcher: (filename: string) => boolean,
): MatchedCandidateFile[] {
  const matches: MatchedCandidateFile[] = [];
  let scanned = 0;

  let rootStat;
  try {
    rootStat = lstatSync(rootDir);
  } catch {
    return matches;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || !isOwnedByCurrentUser(rootStat.uid)) {
    return matches;
  }

  const walk = (dir: string, depth: number) => {
    if (scanned >= MAX_DIR_SCAN_ENTRIES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // Scan newest year/month/day folders first before hitting MAX_DIR_SCAN_ENTRIES.
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      if (++scanned > MAX_DIR_SCAN_ENTRIES) return;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          try {
            const st = lstatSync(fullPath);
            if (!st.isSymbolicLink() && st.isDirectory() && isOwnedByCurrentUser(st.uid)) {
              walk(fullPath, depth + 1);
            }
          } catch {
            // Skip unreadable directory
          }
        }
        continue;
      }
      if (entry.isFile() && matcher(entry.name)) {
        try {
          const st = lstatSync(fullPath);
          if (!st.isSymbolicLink() && st.isFile() && isOwnedByCurrentUser(st.uid)) {
            matches.push({ filePath: fullPath, mtimeMs: st.mtimeMs });
          }
        } catch {
          // Skip disappearing file
        }
      }
    }
  };

  walk(rootDir, 0);
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return matches;
}

function locateNativeTranscriptFile(
  engine: string,
  nativeSessionId: string,
  dirs: ReturnType<typeof defaultDirs>,
): string | null {
  const idLower = nativeSessionId.toLowerCase();

  switch (engine) {
    case "codex": {
      const matcher = (name: string) => {
        const lower = name.toLowerCase();
        return (
          lower.endsWith(`-${idLower}.jsonl`) || lower === `${idLower}.jsonl`
        );
      };
      const active = findMatchingFilesInTree(dirs.codexSessionsDir, MAX_CODEX_SCAN_DEPTH, matcher);
      if (active.length > 0) return active[0]!.filePath;
      const archived = findMatchingFilesInTree(
        dirs.codexArchivedSessionsDir,
        MAX_CODEX_SCAN_DEPTH,
        matcher,
      );
      return archived[0]?.filePath ?? null;
    }

    case "claude": {
      const matcher = (name: string) => name.toLowerCase() === `${idLower}.jsonl`;
      const found = findMatchingFilesInTree(dirs.claudeProjectsDir, 1, matcher);
      return found[0]?.filePath ?? null;
    }

    case "pi": {
      const matcher = (name: string) => {
        const lower = name.toLowerCase();
        return (
          lower.endsWith(`_${idLower}.jsonl`) ||
          lower.endsWith(`-${idLower}.jsonl`) ||
          lower === `${idLower}.jsonl`
        );
      };
      const found = findMatchingFilesInTree(dirs.piSessionsDir, 1, matcher);
      return found[0]?.filePath ?? null;
    }

    default:
      return null;
  }
}

/** Whether the program has already stored a session with this ID on this computer. */
export function nativeTranscriptExists(
  engine: string,
  nativeSessionId: string,
  dirs?: NativeTranscriptReaderDirs,
): boolean {
  return locateNativeTranscriptFile(engine, nativeSessionId, defaultDirs(dirs)) !== null;
}

interface SafeTailChunk {
  readonly text: string;
  readonly headerLine?: string;
  readonly headLines: string[];
  readonly partialStart: boolean;
}

function readSafeTailChunk(filePath: string, maxTailBytes: number): SafeTailChunk | null {
  let lst;
  try {
    lst = lstatSync(filePath);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isFile() || !isOwnedByCurrentUser(lst.uid)) {
    return null;
  }

  const openFlags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = openSync(filePath, openFlags);
  } catch {
    return null;
  }

  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
      return null;
    }
    if (fst.size <= 0) {
      return { text: "", headLines: [], partialStart: false };
    }

    let headerLine: string | undefined;
    let headLines: string[] = [];
    if (fst.size > maxTailBytes) {
      const headLen = Math.min(HEAD_METADATA_INSPECT_BYTES, fst.size);
      const headBuf = Buffer.allocUnsafe(headLen);
      let headReadTotal = 0;
      while (headReadTotal < headLen) {
        const n = readSync(fd, headBuf, headReadTotal, headLen - headReadTotal, headReadTotal);
        if (n <= 0) break;
        headReadTotal += n;
      }
      if (headReadTotal > 0) {
        const headText = headBuf.subarray(0, headReadTotal).toString("utf8");
        const splitHead = headText.split("\n");
        // Drop potentially truncated trailing line if we stopped mid-file
        if (headReadTotal < fst.size && splitHead.length > 1) {
          splitHead.pop();
        }
        headLines = splitHead.map((l) => l.trim()).filter((l) => l.length > 0);
        headerLine = headLines[0];
      }
    }

    const startOffset = Math.max(0, fst.size - maxTailBytes);
    const toRead = fst.size - startOffset;
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, startOffset + offset);
      if (n <= 0) break;
      offset += n;
    }

    let chunkBuf = buf.subarray(0, offset);
    let partialStart = false;
    if (startOffset > 0) {
      partialStart = true;
      const firstNl = chunkBuf.indexOf(0x0a);
      if (firstNl >= 0) {
        chunkBuf = chunkBuf.subarray(firstNl + 1);
      } else {
        // Single giant line larger than tail window -> cannot safely parse partial JSON line
        return {
          text: "",
          ...(headerLine !== undefined ? { headerLine } : {}),
          headLines,
          partialStart: true,
        };
      }
    }

    const text = chunkBuf.toString("utf8");
    if (startOffset === 0) {
      headLines = text
        .split("\n")
        .slice(0, 64)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      headerLine = headLines[0];
    }

    return {
      text,
      ...(headerLine !== undefined ? { headerLine } : {}),
      headLines,
      partialStart,
    };
  } finally {
    closeSync(fd);
  }
}

export function isPathWithinWorkspaceRoot(
  candidateRawCwd: string | undefined,
  allowedRootRaw: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const allowed = normalizeCanonicalWorkspaceRoot(allowedRootRaw, platform);
  const candidate = normalizeCanonicalWorkspaceRoot(candidateRawCwd, platform);
  if (!allowed || !candidate) return false;
  if (candidate === allowed) return true;
  const sep = platform === "win32" ? "\\" : "/";
  const prefix = allowed.endsWith(sep) ? allowed : `${allowed}${sep}`;
  return candidate.startsWith(prefix);
}

function extractTranscriptCwd(
  engine: "codex" | "claude" | "pi",
  headLines: readonly string[],
  tailLines: readonly string[],
): string | undefined {
  const parseLine = (raw: string): Record<string, unknown> | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const obj = JSON.parse(trimmed);
      return obj && typeof obj === "object" && !Array.isArray(obj)
        ? (obj as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  if (engine === "pi") {
    const first = headLines[0] ?? tailLines.find((l) => l.trim().length > 0);
    if (!first) return undefined;
    const obj = parseLine(first);
    if (obj && obj.type === "session" && typeof obj.cwd === "string" && obj.cwd.trim()) {
      return obj.cwd.trim();
    }
    return undefined;
  }

  const scanSources = [headLines, tailLines];
  if (engine === "codex") {
    for (const src of scanSources) {
      for (const line of src) {
        const obj = parseLine(line);
        if (!obj) continue;
        const payload =
          obj.payload && typeof obj.payload === "object" && !Array.isArray(obj.payload)
            ? (obj.payload as Record<string, unknown>)
            : null;
        if (
          (obj.type === "session_meta" || obj.type === "turn_context") &&
          payload &&
          typeof payload.cwd === "string" &&
          payload.cwd.trim()
        ) {
          return payload.cwd.trim();
        }
      }
    }
    return undefined;
  }

  // Claude Code JSONL records `cwd` on non-sidechain entries
  for (const src of scanSources) {
    for (const line of src) {
      const obj = parseLine(line);
      if (!obj || obj.isSidechain === true) continue;
      if (typeof obj.cwd === "string" && obj.cwd.trim()) {
        return obj.cwd.trim();
      }
    }
  }
  return undefined;
}

interface ExtractedTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
}

function sanitizeExtractedText(raw: string): string {
  return stripAnsiEscapeSequences(raw)
    .replace(BASE64_IMAGE_DATA_URI_RE, "[image omitted]")
    .trim();
}

function extractTextFromContentBlocks(
  content: unknown,
  allowedTextBlockTypes: ReadonlySet<string>,
): string {
  if (typeof content === "string") {
    return sanitizeExtractedText(content);
  }
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const b = block as Record<string, unknown>;
    const bType = typeof b.type === "string" ? b.type : "";
    if (!allowedTextBlockTypes.has(bType)) continue;
    if (typeof b.text === "string") {
      const cleaned = sanitizeExtractedText(b.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join("\n").trim();
}

const STANDARD_TEXT_BLOCK_TYPES = new Set<string>(["text", "input_text", "output_text"]);

function extractCodexTurns(lines: readonly string[]): ExtractedTurn[] {
  const turns: ExtractedTurn[] = [];
  const pushTurn = (role: "user" | "assistant", rawText: string) => {
    const text = sanitizeExtractedText(rawText);
    if (!text) return;
    if (role === "user" && CODEX_BOILERPLATE_RE.test(text)) return;
    const prev = turns[turns.length - 1];
    if (prev && prev.role === role && prev.text === text) return;
    turns.push({ role, text });
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
    const r = obj as Record<string, unknown>;
    const p =
      r.payload && typeof r.payload === "object" && !Array.isArray(r.payload)
        ? (r.payload as Record<string, unknown>)
        : null;
    if (!p) continue;

    if (r.type === "event_msg") {
      if (p.type === "user_message" && typeof p.message === "string") {
        pushTurn("user", p.message);
      } else if (p.type === "agent_message" && typeof p.message === "string") {
        pushTurn("assistant", p.message);
      } else if (
        p.type === "item_completed" &&
        p.item &&
        typeof p.item === "object" &&
        !Array.isArray(p.item)
      ) {
        const item = p.item as Record<string, unknown>;
        if (item.type === "UserMessage") {
          pushTurn("user", extractTextFromContentBlocks(item.content, STANDARD_TEXT_BLOCK_TYPES));
        } else if (item.type === "AgentMessage") {
          const text =
            typeof item.text === "string"
              ? item.text
              : extractTextFromContentBlocks(item.content, STANDARD_TEXT_BLOCK_TYPES);
          pushTurn("assistant", text);
        }
      }
    } else if (r.type === "response_item" && p.type === "message") {
      if (p.role === "user") {
        pushTurn("user", extractTextFromContentBlocks(p.content, STANDARD_TEXT_BLOCK_TYPES));
      } else if (p.role === "assistant") {
        pushTurn("assistant", extractTextFromContentBlocks(p.content, STANDARD_TEXT_BLOCK_TYPES));
      }
    }
  }
  return turns;
}

function extractClaudeTurns(lines: readonly string[]): ExtractedTurn[] {
  const turns: ExtractedTurn[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
    const r = obj as Record<string, unknown>;
    if (r.isMeta || r.isCompactSummary || r.isSidechain || r.isVisibleInTranscriptOnly) {
      continue;
    }
    const msg =
      r.message && typeof r.message === "object" && !Array.isArray(r.message)
        ? (r.message as Record<string, unknown>)
        : null;
    if (!msg) continue;

    if (r.type === "user") {
      const content = msg.content;
      if (
        Array.isArray(content) &&
        content.length > 0 &&
        content.every(
          (b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "tool_result",
        )
      ) {
        continue;
      }
      const text = extractTextFromContentBlocks(content, new Set(["text"]));
      if (!text || CLAUDE_BOILERPLATE_RE.test(text)) continue;
      turns.push({ role: "user", text });
    } else if (r.type === "assistant") {
      if (msg.model === "<synthetic>" || r.isApiErrorMessage) continue;
      const text = extractTextFromContentBlocks(msg.content, new Set(["text"]));
      if (!text) continue;
      turns.push({ role: "assistant", text });
    }
  }
  return turns;
}

function extractPiTurns(
  lines: readonly string[],
  expectedSessionId: string,
  headerLine?: string,
): ExtractedTurn[] | null {
  // Verify Pi session header if present at line 0 or via pre-read headerLine
  const rawHeader = headerLine ?? lines.find((l) => l.trim().length > 0)?.trim();
  if (rawHeader) {
    try {
      const parsedHeader = JSON.parse(rawHeader) as Record<string, unknown>;
      if (
        parsedHeader &&
        typeof parsedHeader === "object" &&
        parsedHeader.type === "session" &&
        typeof parsedHeader.id === "string" &&
        parsedHeader.id.toLowerCase() !== expectedSessionId.toLowerCase()
      ) {
        return null;
      }
    } catch {
      // Non-header first line when tail-sliced without header; continue gracefully
    }
  }

  const turns: ExtractedTurn[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
    const r = obj as Record<string, unknown>;
    if (r.type !== "message") continue;
    const msg =
      r.message && typeof r.message === "object" && !Array.isArray(r.message)
        ? (r.message as Record<string, unknown>)
        : null;
    if (!msg) continue;
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text = extractTextFromContentBlocks(msg.content, new Set(["text"]));
    if (!text) continue;
    turns.push({ role: msg.role, text });
  }
  return turns;
}

function formatTurnsToLines(turns: readonly ExtractedTurn[]): string[] {
  const out: string[] = [];
  for (const turn of turns) {
    const subLines = turn.text
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    if (subLines.length === 0) continue;
    out.push(`[${turn.role}] ${subLines[0]!}`);
    for (let i = 1; i < subLines.length; i++) {
      out.push(`  ${subLines[i]!}`);
    }
  }
  return out;
}

/**
 * Safely reads a bounded tail summary of a paused/historical Codex, Claude, or Pi native JSONL session.
 * Never follows symlinks, enforces regular-file + owner checks, reads at most `maxTailChunkBytes`
 * (default 256 KiB) from EOF, skips base64 image payloads, and clamps output to `maxLines` / `maxBytes`.
 */
export function readNativeTranscriptTail(
  opts: ReadNativeTranscriptTailOptions,
): NativeTranscriptTailResult {
  const engine = opts.engine.trim().toLowerCase();
  const nativeSessionId = opts.nativeSessionId.trim();

  if (engine !== "codex" && engine !== "claude" && engine !== "pi") {
    return { found: false, lines: [], truncated: false, note: `Unsupported transcript engine: ${engine}` };
  }
  if (!isSafeSessionId(nativeSessionId)) {
    return { found: false, lines: [], truncated: false, note: "Invalid nativeSessionId" };
  }

  const dirs = defaultDirs(opts.dirs);
  const filePath = locateNativeTranscriptFile(engine, nativeSessionId, dirs);
  if (!filePath) {
    return { found: false, lines: [], truncated: false };
  }

  const chunk = readSafeTailChunk(filePath, opts.maxTailChunkBytes ?? DEFAULT_TAIL_CHUNK_BYTES);
  if (!chunk) {
    return { found: false, lines: [], truncated: false, note: "Transcript file unavailable or unsafe" };
  }

  const rawJsonlLines = chunk.text.split("\n");

  // Defense-in-depth workspace boundary guard: when reading on behalf of a non-root member,
  // verify the transcript's own recorded cwd lies inside `allowedWorkspaceRoot` (fail-closed).
  if (opts.allowedWorkspaceRoot !== undefined) {
    const transcriptCwd = extractTranscriptCwd(engine, chunk.headLines, rawJsonlLines);
    if (
      !transcriptCwd ||
      !isPathWithinWorkspaceRoot(transcriptCwd, opts.allowedWorkspaceRoot, opts.platform)
    ) {
      return {
        found: false,
        lines: [],
        truncated: false,
        note: "Transcript workspace root is outside caller workspace boundary",
      };
    }
  }

  let turns: ExtractedTurn[] | null = null;
  if (engine === "codex") {
    turns = extractCodexTurns(rawJsonlLines);
  } else if (engine === "claude") {
    turns = extractClaudeTurns(rawJsonlLines);
  } else if (engine === "pi") {
    turns = extractPiTurns(rawJsonlLines, nativeSessionId, chunk.headerLine);
  }

  if (turns === null) {
    return { found: false, lines: [], truncated: false, note: "Transcript session ID mismatch" };
  }

  const formatted = formatTurnsToLines(turns);
  if (formatted.length === 0) {
    return { found: false, lines: [], truncated: chunk.partialStart };
  }

  const bounded = applyBoundedTail(formatted, opts.maxLines, opts.maxBytes);
  return {
    found: true,
    lines: bounded.lines,
    truncated: bounded.truncated || chunk.partialStart,
  };
}
