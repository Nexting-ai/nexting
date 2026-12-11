// Session-level background subagent roster for the Claude Code phone panel.
//
// The official TUI footer lists every background Agent the session is still
// running (type, description, what it is doing, elapsed, tokens). The phone
// needs the same list independently of which transcript page it has loaded,
// so this module reads the parent jsonl incrementally (launch / resume /
// <task-notification>) and the newest tail of each running child's
// `subagents/agent-<id>.jsonl` (current tool + latest usage).
//
// Running is evidence-based only: a launch without a terminal notification
// whose Claude process is still alive (~/.claude/sessions/<pid>.json). No
// timer ever decides that an agent is stuck or finished.

import { promises as fsp } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export type CCSubagentRosterStatus = "running" | "completed" | "failed" | "killed";

export type CCSubagentRosterAgent = {
  toolUseId: string;
  agentId?: string;
  agentType?: string;
  description?: string;
  status: CCSubagentRosterStatus;
  /** ISO timestamp of the launch (or the latest SendMessage resume). */
  startedAt?: string;
  endedAt?: string;
  /** Official `<duration_ms>` from the terminal notification. */
  durationMs?: number;
  /** One-line summary of the child's newest tool call or assistant text. */
  activity?: string;
  /** Live: latest child usage context size; final: `<subagent_tokens>`. */
  tokens?: number;
};

export const ROSTER_MAX_AGENTS = 50;
const MAX_ENDED_IN_ROSTER = 20;
const MAX_LEDGER_ENTRIES = 500;
const MAX_TEXT = 160;
const MAX_LINE_CODE_UNITS = 8 * 1024 * 1024;
const CHILD_TAIL_BYTES = 256 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,200}$/u;
const TYPE_RE = /^[A-Za-z0-9_:.-]{1,100}$/u;
const TERMINAL = new Set(["completed", "failed", "killed"]);

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function str(record: JsonRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Collapse whitespace to one line and cap by code points. */
export function oneLine(value: string, max = MAX_TEXT): string {
  const flat = value.replace(/\s+/gu, " ").trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

function iso(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function contentBlocks(record: JsonRecord): JsonRecord[] {
  const content = asRecord(record.message)?.content;
  if (!Array.isArray(content)) return [];
  return content.map(asRecord).filter((b): b is JsonRecord => !!b);
}

function tag(xml: string, name: string): string | undefined {
  const match = new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(xml);
  const value = match?.[1]?.trim();
  return value ? value : undefined;
}

function nonNegativeInt(value: string | undefined): number | undefined {
  if (!value || !/^\d{1,15}$/u.test(value)) return undefined;
  return Number(value);
}

export type ParsedTaskNotification = {
  taskId: string;
  toolUseId?: string;
  status: Exclude<CCSubagentRosterStatus, "running">;
  tokens?: number;
  durationMs?: number;
};

/** Lenient reader for the official `<task-notification>` envelope (it carries
 * `<result>`, `<note>`, `<output-file>` and `<usage>` children). */
export function parseTaskNotification(value: unknown): ParsedTaskNotification | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trimStart();
  if (!text.startsWith("<task-notification>")) return undefined;
  // Identity/status tags precede the free-form <result>; read them from the
  // head so a result body that quotes tags cannot spoof them.
  const resultAt = text.indexOf("<result>");
  const head = resultAt >= 0 ? text.slice(0, resultAt) : text.slice(0, 4096);
  const taskId = tag(head, "task-id");
  const status = tag(head, "status");
  if (!taskId || !ID_RE.test(taskId) || !status || !TERMINAL.has(status)) return undefined;
  const toolUseId = tag(head, "tool-use-id");
  const usageAt = text.lastIndexOf("<usage>");
  const usage = usageAt >= 0 ? text.slice(usageAt) : "";
  const tokens = nonNegativeInt(tag(usage, "subagent_tokens") ?? tag(usage, "total_tokens"));
  const durationMs = nonNegativeInt(tag(usage, "duration_ms"));
  return {
    taskId,
    ...(toolUseId && ID_RE.test(toolUseId) ? { toolUseId } : {}),
    status: status as ParsedTaskNotification["status"],
    ...(tokens !== undefined ? { tokens } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function basename(value: string): string {
  const trimmed = value.replace(/[\\/]+$/u, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

/** TUI-style one-line activity for a child tool call, e.g. `Bash(git status)`
 * or `Read(computer-link-command.ts)`. */
export function summarizeToolUse(name: string, input: unknown): string {
  const args = asRecord(input);
  const pick = (): string | undefined => {
    const filePath = str(args, "file_path") ?? str(args, "notebook_path") ?? str(args, "path");
    switch (name) {
      case "Bash":
        return str(args, "description") ?? str(args, "command");
      case "Read":
      case "Edit":
      case "MultiEdit":
      case "Write":
      case "NotebookEdit":
        return filePath ? basename(filePath) : undefined;
      case "Grep":
      case "Glob":
        return str(args, "pattern");
      case "WebFetch":
        return str(args, "url");
      case "WebSearch":
        return str(args, "query");
      case "Agent":
      case "Task":
        return str(args, "description");
      case "Skill":
        return str(args, "skill");
      default:
        return str(args, "description") ?? str(args, "subject") ?? (filePath ? basename(filePath) : undefined);
    }
  };
  const safeName = oneLine(name, 60);
  const detail = pick();
  return oneLine(detail ? `${safeName}(${oneLine(detail, MAX_TEXT)})` : safeName);
}

type LedgerEntry = CCSubagentRosterAgent & { background: boolean; order: number };

/** Pure incremental parent-jsonl reader. Feed lines in file order. */
export class CCSubagentRosterLedger {
  readonly #byToolUse = new Map<string, LedgerEntry>();
  readonly #byAgent = new Map<string, LedgerEntry>();
  #order = 0;

  static mightMatter(line: string): boolean {
    return (
      line.includes('"Agent"') ||
      line.includes('"Task"') ||
      line.includes("async_launched") ||
      line.includes("task-notification") ||
      line.includes("resumedAgentId")
    );
  }

  readLine(line: string): boolean {
    if (line.length > MAX_LINE_CODE_UNITS || !CCSubagentRosterLedger.mightMatter(line)) return false;
    let record: JsonRecord | undefined;
    try {
      record = asRecord(JSON.parse(line) as unknown);
    } catch {
      return false;
    }
    if (!record) return false;
    if (record.type === "assistant") return this.#readAssistant(record);
    if (record.type === "user") return this.#readUser(record);
    if (record.type === "queue-operation" && record.operation === "enqueue") {
      return this.#readNotification(record.content, iso(record.timestamp));
    }
    return false;
  }

  #readAssistant(record: JsonRecord): boolean {
    if (record.isSidechain === true) return false;
    let changed = false;
    for (const block of contentBlocks(record)) {
      if (block.type !== "tool_use" || (block.name !== "Agent" && block.name !== "Task")) continue;
      const id = str(block, "id");
      if (!id || !ID_RE.test(id) || this.#byToolUse.has(id)) continue;
      const input = asRecord(block.input);
      const agentType = str(input, "subagent_type");
      const description = str(input, "description");
      const entry: LedgerEntry = {
        toolUseId: id,
        status: "running",
        background: input?.run_in_background === true,
        order: this.#order++,
        ...(agentType && TYPE_RE.test(agentType) ? { agentType } : {}),
        ...(description ? { description: oneLine(description) } : {}),
        ...(iso(record.timestamp) ? { startedAt: iso(record.timestamp) } : {}),
      };
      this.#byToolUse.set(id, entry);
      changed = true;
    }
    if (changed) this.#trim();
    return changed;
  }

  #readUser(record: JsonRecord): boolean {
    if (record.isSidechain === true) return false;
    const timestamp = iso(record.timestamp);
    const content = asRecord(record.message)?.content;
    if (typeof content === "string") return this.#readNotification(content, timestamp);
    const result = asRecord(record.toolUseResult);
    let changed = false;
    for (const block of contentBlocks(record)) {
      if (block.type === "text" && this.#readNotification(block.text, timestamp)) {
        changed = true;
        continue;
      }
      if (block.type !== "tool_result" || !result) continue;
      const toolUseId = str(block, "tool_use_id");
      const agentId = str(result, "agentId");
      if (
        toolUseId &&
        result.status === "async_launched" &&
        agentId &&
        ID_RE.test(agentId)
      ) {
        let entry = this.#byToolUse.get(toolUseId);
        if (!entry) {
          entry = { toolUseId, status: "running", background: true, order: this.#order++ };
          this.#byToolUse.set(toolUseId, entry);
        }
        entry.background = true;
        entry.agentId = agentId;
        const description = str(result, "description");
        if (!entry.description && description) entry.description = oneLine(description);
        if (!entry.startedAt && timestamp) entry.startedAt = timestamp;
        this.#byAgent.set(agentId, entry);
        changed = true;
        continue;
      }
      const resumed = str(result, "resumedAgentId");
      const entry = resumed ? this.#byAgent.get(resumed) : undefined;
      if (entry && result.success !== false) {
        entry.status = "running";
        if (timestamp) entry.startedAt = timestamp;
        delete entry.endedAt;
        delete entry.durationMs;
        delete entry.tokens;
        entry.order = this.#order++;
        changed = true;
      }
    }
    if (changed) this.#trim();
    return changed;
  }

  #readNotification(value: unknown, timestamp: string | undefined): boolean {
    const parsed = parseTaskNotification(value);
    if (!parsed) return false;
    const entry =
      this.#byAgent.get(parsed.taskId) ??
      (parsed.toolUseId ? this.#byToolUse.get(parsed.toolUseId) : undefined);
    if (!entry || entry.status !== "running") return false;
    entry.status = parsed.status;
    if (timestamp) entry.endedAt = timestamp;
    if (parsed.durationMs !== undefined) entry.durationMs = parsed.durationMs;
    if (parsed.tokens !== undefined) entry.tokens = parsed.tokens;
    return true;
  }

  #trim(): void {
    if (this.#byToolUse.size <= MAX_LEDGER_ENTRIES) return;
    const ordered = [...this.#byToolUse.values()].sort((a, b) => a.order - b.order);
    for (const entry of ordered) {
      if (this.#byToolUse.size <= MAX_LEDGER_ENTRIES) break;
      if (entry.status === "running" && entry.background) continue;
      this.#byToolUse.delete(entry.toolUseId);
      if (entry.agentId) this.#byAgent.delete(entry.agentId);
    }
  }

  /** Background launches the parent jsonl still reports running. */
  running(): LedgerEntry[] {
    return [...this.#byToolUse.values()].filter(
      (e) => e.background && e.status === "running" && !!e.agentId,
    );
  }

  backgroundEntries(): LedgerEntry[] {
    return [...this.#byToolUse.values()].filter((e) => e.background && !!e.agentId);
  }
}

export type ChildTail = {
  activity?: string;
  tokens?: number;
};

/** Read the newest assistant activity + usage from child jsonl lines (oldest
 * first). Uses the last assistant row that carries each piece. */
export function readChildTailLines(lines: readonly string[]): ChildTail {
  let activity: string | undefined;
  let tokens: number | undefined;
  for (let i = lines.length - 1; i >= 0 && (activity === undefined || tokens === undefined); i -= 1) {
    const line = lines[i];
    if (!line || !line.includes('"assistant"')) continue;
    let record: JsonRecord | undefined;
    try {
      record = asRecord(JSON.parse(line) as unknown);
    } catch {
      continue;
    }
    if (!record || record.type !== "assistant") continue;
    const message = asRecord(record.message);
    if (tokens === undefined) {
      const usage = asRecord(message?.usage);
      if (usage) {
        const sum = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"]
          .map((k) => usage[k])
          .reduce<number>((acc, v) => acc + (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0), 0);
        if (sum > 0) tokens = Math.round(sum);
      }
    }
    if (activity === undefined) {
      const blocks = contentBlocks(record);
      for (let j = blocks.length - 1; j >= 0; j -= 1) {
        const block = blocks[j]!;
        const name = str(block, "name");
        if (block.type === "tool_use" && name) {
          activity = summarizeToolUse(name, block.input);
          break;
        }
        const text = str(block, "text");
        if (block.type === "text" && text && text.trim()) {
          activity = oneLine(text);
          break;
        }
      }
    }
  }
  return {
    ...(activity ? { activity } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
  };
}

export type RosterLiveness = {
  /** Claude process for this session is alive. */
  alive: boolean;
  /** Process start (ms); launches before it belong to a dead process. */
  processStartedAtMs?: number;
};

/** Build the phone roster: every live running agent plus agents that ended
 * during the current running burst. Empty when nothing is running. */
export function buildRoster(
  entries: readonly (CCSubagentRosterAgent & { background?: boolean })[],
  liveness: RosterLiveness,
  tails: ReadonlyMap<string, ChildTail>,
): CCSubagentRosterAgent[] {
  if (!liveness.alive) return [];
  const isLive = (e: CCSubagentRosterAgent): boolean => {
    if (e.status !== "running") return false;
    if (liveness.processStartedAtMs === undefined || !e.startedAt) return true;
    return Date.parse(e.startedAt) >= liveness.processStartedAtMs - 1000;
  };
  const project = (e: CCSubagentRosterAgent): CCSubagentRosterAgent => {
    const tail = e.agentId ? tails.get(e.agentId) : undefined;
    const tokens = e.status === "running" ? (tail?.tokens ?? e.tokens) : (e.tokens ?? tail?.tokens);
    return {
      toolUseId: e.toolUseId,
      ...(e.agentId ? { agentId: e.agentId } : {}),
      ...(e.agentType ? { agentType: e.agentType } : {}),
      ...(e.description ? { description: e.description } : {}),
      status: e.status,
      ...(e.startedAt ? { startedAt: e.startedAt } : {}),
      ...(e.endedAt ? { endedAt: e.endedAt } : {}),
      ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
      ...(tail?.activity ? { activity: tail.activity } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
    };
  };
  const byNewestStart = (a: CCSubagentRosterAgent, b: CCSubagentRosterAgent) =>
    (Date.parse(b.startedAt ?? "") || 0) - (Date.parse(a.startedAt ?? "") || 0);
  const running = entries.filter(isLive).sort(byNewestStart);
  if (running.length === 0) return [];
  const burstStart = Math.min(...running.map((e) => Date.parse(e.startedAt ?? "") || Infinity));
  const ended = Number.isFinite(burstStart)
    ? entries
        .filter((e) => e.status !== "running" && e.endedAt && Date.parse(e.endedAt) >= burstStart)
        .sort((a, b) => Date.parse(b.endedAt!) - Date.parse(a.endedAt!))
        .slice(0, MAX_ENDED_IN_ROSTER)
    : [];
  return [...running, ...ended].slice(0, ROSTER_MAX_AGENTS).map(project);
}

export function rosterKey(roster: readonly CCSubagentRosterAgent[]): string {
  return JSON.stringify(roster);
}

// ---------------------------------------------------------------------------
// Runtime tracker (fs polling while the phone watches the session).

export type CCSubagentRosterTrackerDeps = {
  send: (frame: unknown) => void;
  findFile: (sessionId: string) => Promise<string | null>;
  liveness: (sessionId: string) => RosterLiveness;
  pollMs?: number;
  heartbeatMs?: number;
  /** How long a watch keeps looking for a session jsonl that does not exist
   * yet (a session the phone just started: Claude writes the file only after
   * the first message). The phone re-watches every few minutes anyway. */
  fileWaitMs?: number;
  now?: () => number;
  log?: (line: string) => void;
};

type SessionState = {
  sessionId: string;
  file: string;
  fileIdentity?: string;
  mtimeMs?: number;
  offset: number;
  remainder: string;
  decoder: StringDecoder;
  ledger: CCSubagentRosterLedger;
  tails: Map<string, ChildTail & { size: number; mtimeMs: number }>;
  metaChecked: Set<string>;
  timer?: NodeJS.Timeout;
  ticking?: Promise<void>;
  watched: boolean;
  lastKey?: string;
  lastSentAt: number;
};

export type CCSubagentRosterTracker = {
  watch: (sessionId: string) => Promise<void>;
  unwatch: (sessionId: string) => void;
  stopAll: () => void;
  /** Test seam: run one reconciliation pass now. */
  tick: (sessionId: string) => Promise<void>;
};

const READ_CHUNK = 1024 * 1024;
const MAX_CACHED_SESSIONS = 6;
const FILE_WAIT_MS = 5 * 60_000;
const FILE_WAIT_MAX_DELAY_MS = 15_000;

async function readTail(file: string, size: number): Promise<string[]> {
  const start = Math.max(0, size - CHILD_TAIL_BYTES);
  const handle = await fsp.open(file, "r");
  try {
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    if (start > 0) lines.shift();
    return lines;
  } finally {
    await handle.close();
  }
}

export function createCCSubagentRosterTracker(
  deps: CCSubagentRosterTrackerDeps,
): CCSubagentRosterTracker {
  const pollMs = deps.pollMs ?? 2000;
  const heartbeatMs = deps.heartbeatMs ?? 30_000;
  const fileWaitMs = deps.fileWaitMs ?? FILE_WAIT_MS;
  const now = deps.now ?? Date.now;
  const sessions = new Map<string, SessionState>();
  const pendingWatches = new Map<string, object>();
  /** Watches whose session jsonl did not exist yet: next lookup timer. */
  const fileWaits = new Map<string, NodeJS.Timeout>();

  const clearFileWait = (sessionId: string): void => {
    const timer = fileWaits.get(sessionId);
    if (timer) clearTimeout(timer);
    fileWaits.delete(sessionId);
  };

  const evict = (): void => {
    for (const [id, state] of sessions) {
      if (sessions.size <= MAX_CACHED_SESSIONS) break;
      if (!state.watched) sessions.delete(id);
    }
  };

  const readParent = async (state: SessionState): Promise<void> => {
    let stat;
    try {
      stat = await fsp.stat(state.file);
    } catch {
      return;
    }
    const identity = `${stat.dev}:${stat.ino}`;
    if ((state.fileIdentity !== undefined && state.fileIdentity !== identity) ||
        stat.size < state.offset ||
        (stat.size === state.offset && state.mtimeMs !== undefined && state.mtimeMs !== stat.mtimeMs)) {
      // Replaced or rewritten source: no agent metadata may survive it.
      state.offset = 0;
      state.remainder = "";
      state.decoder = new StringDecoder("utf8");
      state.ledger = new CCSubagentRosterLedger();
      state.tails.clear();
      state.metaChecked.clear();
    }
    state.fileIdentity = identity;
    state.mtimeMs = stat.mtimeMs;
    if (stat.size === state.offset) return;
    const handle = await fsp.open(state.file, "r");
    try {
      const buffer = Buffer.alloc(READ_CHUNK);
      while (state.offset < stat.size) {
        const length = Math.min(READ_CHUNK, stat.size - state.offset);
        const { bytesRead } = await handle.read(buffer, 0, length, state.offset);
        if (bytesRead <= 0) break;
        state.offset += bytesRead;
        const text = state.remainder + state.decoder.write(buffer.subarray(0, bytesRead));
        const lines = text.split("\n");
        state.remainder = lines.pop() ?? "";
        // A single runaway line: drop it rather than buffering without bound.
        if (state.remainder.length > MAX_LINE_CODE_UNITS) state.remainder = "";
        for (const line of lines) state.ledger.readLine(line);
      }
    } finally {
      await handle.close();
    }
  };

  const readChildren = async (state: SessionState): Promise<void> => {
    const dir = path.join(path.dirname(state.file), state.sessionId, "subagents");
    for (const entry of state.ledger.running()) {
      const agentId = entry.agentId!;
      if (!entry.agentType && !state.metaChecked.has(agentId)) {
        // `subagent_type` omitted at launch: the child manifest names the
        // resolved type (e.g. general-purpose).
        try {
          const meta = asRecord(
            JSON.parse(await fsp.readFile(path.join(dir, `agent-${agentId}.meta.json`), "utf8")) as unknown,
          );
          const agentType = str(meta, "agentType");
          if (agentType && TYPE_RE.test(agentType)) {
            entry.agentType = agentType;
            state.metaChecked.add(agentId);
          }
        } catch {
          // Manifest not written yet or unreadable: leave the type unknown.
        }
      }
      const file = path.join(dir, `agent-${agentId}.jsonl`);
      try {
        const stat = await fsp.stat(file);
        const cached = state.tails.get(agentId);
        if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) continue;
        const tail = readChildTailLines(await readTail(file, stat.size));
        state.tails.set(agentId, { ...cached, ...tail, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        // Child file not written yet: no activity to show.
      }
    }
    // Keep final tails for agents that ended so the burst list keeps context.
    const keep = new Set(state.ledger.backgroundEntries().map((e) => e.agentId!));
    for (const id of [...state.tails.keys()]) if (!keep.has(id)) state.tails.delete(id);
  };

  const publish = (state: SessionState, force: boolean): void => {
    if (!state.watched) return;
    const roster = buildRoster(
      state.ledger.backgroundEntries(),
      state.ledger.running().length > 0 ? deps.liveness(state.sessionId) : { alive: false },
      state.tails,
    );
    const key = rosterKey(roster);
    const at = now();
    const heartbeat = roster.length > 0 && at - state.lastSentAt >= heartbeatMs;
    if (!force && key === state.lastKey && !heartbeat) return;
    state.lastKey = key;
    state.lastSentAt = at;
    deps.send({
      type: "cc_event",
      sessionId: state.sessionId,
      kind: "subagent_roster",
      payload: { agents: roster },
    });
  };

  const runTick = async (state: SessionState, force: boolean): Promise<void> => {
    if (state.ticking) {
      await state.ticking;
      if (!force) return;
    }
    const work = (async () => {
      try {
        await readParent(state);
        await readChildren(state);
        publish(state, force);
      } catch (error) {
        deps.log?.(`subagent roster tick failed: ${(error as Error).message}`);
      }
    })();
    state.ticking = work;
    try {
      await work;
    } finally {
      if (state.ticking === work) state.ticking = undefined;
    }
  };

  const schedule = (state: SessionState): void => {
    if (state.timer) clearTimeout(state.timer);
    if (!state.watched) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void runTick(state, false).finally(() => schedule(state));
    }, pollMs);
    state.timer.unref?.();
  };

  const start = async (state: SessionState): Promise<void> => {
    state.watched = true;
    // (Re)watch always republishes the snapshot: Cloud keeps it ephemeral.
    await runTick(state, true);
    schedule(state);
  };

  /** Find the session jsonl and start tracking it. A session the phone just
   * started has no file until Claude writes its first record, so a miss keeps
   * looking (backing off, bounded by `fileWaitMs`) for as long as this exact
   * watch request is current; unwatch/stopAll/re-watch end the wait. */
  const open = async (
    sessionId: string,
    request: object,
    startedAt: number,
    attempt: number,
  ): Promise<void> => {
    let file: string | null;
    try {
      file = await deps.findFile(sessionId);
    } catch {
      file = null;
    }
    if (pendingWatches.get(sessionId) !== request) return;
    if (!file) {
      if (now() - startedAt >= fileWaitMs) {
        pendingWatches.delete(sessionId);
        deps.log?.(`subagent roster: no session file for ${sessionId.slice(0, 8)}; waiting for re-watch`);
        return;
      }
      const delay = Math.min(pollMs * 2 ** Math.min(attempt, 4), FILE_WAIT_MAX_DELAY_MS);
      const timer = setTimeout(() => {
        if (fileWaits.get(sessionId) !== timer) return;
        fileWaits.delete(sessionId);
        void open(sessionId, request, startedAt, attempt + 1);
      }, delay);
      timer.unref?.();
      fileWaits.set(sessionId, timer);
      return;
    }
    pendingWatches.delete(sessionId);
    let state = sessions.get(sessionId);
    if (!state) {
      state = {
        sessionId,
        file,
        offset: 0,
        remainder: "",
        decoder: new StringDecoder("utf8"),
        ledger: new CCSubagentRosterLedger(),
        tails: new Map(),
        metaChecked: new Set(),
        watched: true,
        lastSentAt: 0,
      };
      sessions.set(sessionId, state);
      evict();
    }
    await start(state);
  };

  return {
    async watch(sessionId) {
      if (!sessionId || sessionId === "new") return;
      clearFileWait(sessionId);
      const request = {};
      pendingWatches.set(sessionId, request);
      const state = sessions.get(sessionId);
      if (state) {
        pendingWatches.delete(sessionId);
        await start(state);
        return;
      }
      await open(sessionId, request, now(), 0);
    },
    unwatch(sessionId) {
      pendingWatches.delete(sessionId);
      clearFileWait(sessionId);
      const state = sessions.get(sessionId);
      if (!state) return;
      state.watched = false;
      if (state.timer) clearTimeout(state.timer);
      state.timer = undefined;
      evict();
    },
    stopAll() {
      pendingWatches.clear();
      for (const timer of fileWaits.values()) clearTimeout(timer);
      fileWaits.clear();
      for (const state of sessions.values()) {
        state.watched = false;
        if (state.timer) clearTimeout(state.timer);
      }
      sessions.clear();
    },
    async tick(sessionId) {
      const state = sessions.get(sessionId);
      if (state) await runTick(state, false);
    },
  };
}
