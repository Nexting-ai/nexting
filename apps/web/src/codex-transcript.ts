import type { Frame } from './crypto.js';
import type { Message } from './model.js';
import { messageText, messageTime } from './model.js';
import { ccMedia, type CCBlock } from './cc-transcript.js';

/**
 * Codex transcript blocks, carried computer → phone.
 *
 * The computer's bridge already reads the Codex rollout into one record per
 * transcript block (`parseCodexTranscript` in packages/bridge/cc-bridge/src/
 * codex-transcript.ts): history pages (`cc_transcript_result`) and live
 * appends (`transcript_append`) carry the same `TranscriptEntry` shape plus
 * the absolute index of each record. This module keeps the fields the
 * production Codex paper draws — messages, reasoning summaries, commands and
 * their output, parsed read/list/search actions, file changes with diffs,
 * plans, web searches, images, compaction notices, subagents and per-turn
 * tokens — instead of flattening them to text.
 *
 * `CodexBlock` is version 1 of that contract. Only the listed fields pass;
 * patch-action fingerprints (undo/reapply), local paths of images, inline
 * bytes and unknown fields are dropped. A record without a known `kind` (a
 * bridge that predates structured history) gets no block and the phone falls
 * back to the message text.
 */
export const CODEX_BLOCK_VERSION = 1;
export const CODEX_BLOCK_KINDS = ['user_text', 'assistant_text', 'thinking', 'reasoning_summary', 'tool_use', 'tool_result', 'file_change', 'image', 'system'] as const;
export type CodexBlockKind = typeof CODEX_BLOCK_KINDS[number];
export type CodexCommandAction = { type: string; command: string; name?: string; path?: string; query?: string };
export type CodexFileChange = { path: string; kind: { type: 'add' | 'delete' | 'update'; move_path?: string }; diff: string };
export type CodexQuestionReply = { question: string; answer: string };
export type CodexSubagent = { id: string; kind: string; parentThreadId: string; parentTurnId: string; agentThreadId: string; agentPath?: string; status?: string; itemIndex?: number };
export type CodexBlock = {
  /** Absolute position of the record in the session's rollout projection.
   * Stable across pages and live appends; the phone sorts and diffs by it. */
  seq: number;
  kind: CodexBlockKind;
  /** Native item / call ID when the rollout has one. */
  uuid?: string;
  text?: string;
  /** tool_use: tool name (shell, apply_patch, web_search, mcp_tool,
   * todo_list, codex_activity, codex_error, …) and its input as JSON. */
  name?: string;
  inputJson?: string;
  /** tool_use of a shell command: the read/list/search actions Codex parsed. */
  commandActions?: CodexCommandAction[];
  commandSource?: string;
  /** file_change: each file with its unified diff; status inProgress/completed/failed. */
  fileChanges?: CodexFileChange[];
  fileChangeStatus?: string;
  isError?: boolean;
  toolUseId?: string;
  subtype?: string;
  outputTokens?: number;
  timestamp?: string;
  media?: CCBlock['media'] & { sourceRole?: string };
  truncatedChars?: number;
  /** system/context_compacted: the compacted context size. */
  totalTokens?: number;
  contextWindow?: number;
  replacementHistoryItems?: number;
  /** user_text answering asynchronous questions: the quoted questions. */
  questionReplies?: CodexQuestionReply[];
  codexSubagent?: CodexSubagent;
};

const record = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);
// The frame codec opens sealed fields before the session sees them. A field
// that still holds an envelope was not opened and is never shown as text.
const str = (value: unknown, max = 1 << 20): string | undefined => typeof value === 'string' && value.length <= max && !value.startsWith('e2e:v1:') ? value : undefined;
const count = (value: unknown): number | undefined => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
const kinds = new Set<string>(CODEX_BLOCK_KINDS);
const DIFF_LIMIT = 512 * 1024;

function commandActions(value: unknown): CodexCommandAction[] | undefined {
  if (!Array.isArray(value)) return;
  const out = value.slice(0, 64).flatMap(item => {
    if (!record(item)) return [];
    const type = str(item.type, 64);
    const command = str(item.command, 8192) ?? str(item.cmd, 8192) ?? '';
    if (!type) return [];
    const action: CodexCommandAction = { type, command };
    for (const key of ['name', 'path', 'query'] as const) { const field = str(item[key], 4096); if (field) action[key] = field; }
    return [action];
  });
  return out.length ? out : undefined;
}

function fileChanges(value: unknown): CodexFileChange[] | undefined {
  if (!Array.isArray(value)) return;
  const out = value.slice(0, 200).flatMap(item => {
    if (!record(item)) return [];
    const path = str(item.path, 4096);
    if (!path) return [];
    const kind = record(item.kind) ? item.kind : { type: item.kind };
    const type = kind.type === 'add' || kind.type === 'delete' ? kind.type : 'update';
    const change: CodexFileChange = { path, kind: { type }, diff: '' };
    const move = str(kind.move_path, 4096);
    if (type === 'update' && move) change.kind.move_path = move;
    const diff = str(item.diff, 4 << 20) ?? '';
    // A huge patch keeps its head; the review screen says it was shortened.
    change.diff = diff.length > DIFF_LIMIT ? diff.slice(0, DIFF_LIMIT) : diff;
    return [change];
  });
  return out.length ? out : undefined;
}

function questionReplies(value: unknown): CodexQuestionReply[] | undefined {
  if (!Array.isArray(value)) return;
  const out = value.slice(0, 32).flatMap(item => {
    const question = record(item) ? str(item.question, 4096) : undefined;
    const answer = record(item) ? str(item.answer, 16384) : undefined;
    return question !== undefined && answer !== undefined ? [{ question, answer }] : [];
  });
  return out.length ? out : undefined;
}

function subagent(value: unknown): CodexSubagent | undefined {
  if (!record(value)) return;
  const out: Partial<CodexSubagent> = {};
  for (const key of ['id', 'kind', 'parentThreadId', 'parentTurnId', 'agentThreadId'] as const) {
    const field = str(value[key], 512);
    if (!field) return;
    out[key] = field;
  }
  for (const key of ['agentPath', 'status'] as const) { const field = str(value[key], 512); if (field) out[key] = field; }
  const index = count(value.itemIndex);
  if (index !== undefined) out.itemIndex = index;
  return out as CodexSubagent;
}

/** The block of one bridge transcript record at absolute index `seq`. */
export function codexBlock(entry: unknown, seq: number): CodexBlock | undefined {
  if (!record(entry) || !Number.isSafeInteger(seq) || seq < 0) return;
  const kind = typeof entry.kind === 'string' ? entry.kind : undefined;
  if (!kind || !kinds.has(kind)) return;
  const block: CodexBlock = { seq, kind: kind as CodexBlockKind };
  const text = str(entry.text);
  if (text !== undefined) block.text = text;
  for (const key of ['uuid', 'name', 'toolUseId', 'subtype', 'timestamp', 'commandSource', 'fileChangeStatus'] as const) {
    const value = str(entry[key], 512);
    if (value) block[key] = value;
  }
  const input = str(entry.inputJson);
  if (input !== undefined) block.inputJson = input;
  if (typeof entry.isError === 'boolean') block.isError = entry.isError;
  for (const key of ['outputTokens', 'truncatedChars', 'totalTokens', 'contextWindow', 'replacementHistoryItems'] as const) {
    const value = count(entry[key]);
    if (value !== undefined) block[key] = value;
  }
  const actions = commandActions(entry.commandActions);
  if (actions) block.commandActions = actions;
  const changes = fileChanges(entry.fileChanges);
  if (changes) block.fileChanges = changes;
  const replies = questionReplies(entry.questionReplies);
  if (replies) block.questionReplies = replies;
  const agent = subagent(entry.codexSubagent);
  if (agent) block.codexSubagent = agent;
  const media = ccMedia(entry.media);
  if (media) {
    const role = record(entry.media) ? str(entry.media.sourceRole, 16) : undefined;
    block.media = role === 'user' ? { ...media, sourceRole: role } : media;
  }
  return block;
}

const ROLES: Record<string, string> = { user_text: 'user', assistant_text: 'assistant', reasoning_summary: 'thought', thinking: 'thought', tool_use: 'tool', tool_result: 'tool', file_change: 'tool' };

/** Messages for Codex transcript records starting at absolute index `start`.
 * Keeps the legacy role/text for older views, adds the block, and keeps
 * structural records (an empty tool result, a file change) even when empty. */
export function codexMessages(entries: unknown, start = 0): Message[] {
  if (!Array.isArray(entries) || !Number.isSafeInteger(start) || start < 0) return [];
  return entries.flatMap((entry, offset) => {
    if (!record(entry)) return [];
    const seq = start + offset;
    const block = codexBlock(entry, seq);
    const kind = String(entry.kind ?? entry.role ?? entry.type ?? 'assistant');
    const role = ROLES[kind] ?? kind;
    const text = messageText(entry.text ?? entry.content ?? entry.message)
      || (entry.name ? `${String(entry.name)}\n${String(entry.inputJson ?? '')}`.trim() : '');
    if (!block && !text) return [];
    const at = messageTime(entry);
    const media = block?.media?.url || block?.media?.thumbUrl ? [block.media] : undefined;
    // Several Codex records of one item share its native ID (a command and
    // its output), so a record's identity is its absolute index.
    const id = block ? `history:${seq}` : String(entry.id ?? entry.uuid ?? `history:${seq}`);
    return [{ id, role, text, ...(media ? { media } : {}), ...(at === undefined ? {} : { at }), ...(block ? { codex: block } : {}) }];
  });
}

/** Highest absolute index already on the paper, or -1. */
export function codexLastSeq(messages: Message[]): number {
  let last = -1;
  for (const message of messages) if (message.codex && message.codex.seq > last) last = message.codex.seq;
  return last;
}

/** `floor`: the highest record index on the paper when the bubble was sent. */
type Local = Message & { local?: boolean; floor?: number };
/** States in which the person's own bubble may already be on the computer. */
const SETTLES = new Set(['sending', 'unknown', 'received', 'completed']);
/**
 * Whether committed user record `copy` is the computer's copy of bubble
 * `local`. Only a bubble that may have been delivered settles, against a
 * record written after it was sent: past its floor (the paper's last index
 * at send time), or — for a bubble restored without one — at or after its
 * send time. An earlier identical message never settles a new one.
 */
export function codexSettles(local: Local, copy: Message): boolean {
  if (!SETTLES.has(local.state ?? '') || copy.role !== 'user' || !copy.codex) return false;
  if (normalized(copy.text) !== normalized(local.text)) return false;
  if (Number.isSafeInteger(local.floor)) return copy.codex.seq > (local.floor as number);
  return Number.isFinite(copy.at) && Number.isFinite(local.at) && (copy.at as number) >= (local.at as number);
}
const normalized = (text: string) => text.replace(/\s+/g, ' ').trim();
const OVERLAY_TWINS: Record<string, string[]> = { assistant: ['assistant_text'], thought: ['reasoning_summary', 'thinking'], user: ['user_text'] };

/**
 * Removes live rows the computer has since committed. Streaming text,
 * reasoning and tool calls arrive first as live rows (codex-live.ts) and
 * then as rollout records; a live row whose native ID or text matches a
 * committed record is that record and leaves the paper. The person's own
 * bubbles settle once each, like Claude Code (`ccSettles`).
 */
export function codexSettle(messages: Message[], consumed: Set<number> = new Set()): Message[] {
  const committed = messages.filter(message => message.codex);
  if (!committed.length) return messages;
  const ids = new Set<string>();
  const texts = new Map<string, Set<string>>();
  for (const { codex } of committed) {
    if (codex!.uuid) { ids.add(codex!.uuid); ids.add(codex!.uuid.replace(/^tool-result-/, '')); }
    if (codex!.text) {
      const set = texts.get(codex!.kind) ?? new Set<string>();
      set.add(normalized(codex!.text)); texts.set(codex!.kind, set);
    }
  }
  // Each committed copy settles at most one bubble, ever: `consumed` keeps
  // the copies already used (held by the session across updates).
  const users = committed.filter(message => message.role === 'user' && !consumed.has(message.codex!.seq));
  return messages.filter(message => {
    if (message.codex) return true;
    const local = message as Local;
    if (local.local) {
      const match = users.findIndex(row => codexSettles(local, row));
      if (match < 0) return true;
      consumed.add(users[match].codex!.seq);
      users.splice(match, 1);
      return false;
    }
    const base = message.id.replace(/:\d+$/, '');
    if (ids.has(message.id) || ids.has(base)) return false;
    const twins = OVERLAY_TWINS[message.role] ?? [];
    const text = normalized(message.text);
    return !(text && twins.some(kind => texts.get(kind)?.has(text)));
  });
}

/**
 * Applies a live `transcript_append` to the paper: records replace their
 * absolute index, the paper stays in transcript order, live rows follow it
 * until committed and the person's own unconfirmed bubbles stay last.
 *
 * `gap: true` asks the caller to re-read the newest window. An append that
 * does not continue the records on the paper (including the first append on
 * a paper that has none yet) is not applied, so the paper never shows a
 * hole. A record without a known kind is kept as a text row but not indexed.
 */
export function codexAppend(messages: Message[], payload: Frame, consumed: Set<number> = new Set()): { messages: Message[]; gap: boolean } {
  const start = count(payload.startIndex);
  if (start === undefined) return { messages, gap: true };
  const last = codexLastSeq(messages);
  if (start > last + 1) return { messages, gap: true };
  const incoming = codexMessages(payload.entries, start);
  const indexed = incoming.filter(message => message.codex);
  const loose = incoming.filter(message => !message.codex);
  const bySeq = new Map<number, Message>();
  const live: Message[] = [];
  const local: Message[] = [];
  for (const message of messages) {
    if (message.codex) bySeq.set(message.codex.seq, message);
    else if ((message as Local).local) local.push(message);
    else live.push(message);
  }
  // A record the phone already has keeps quotes attached by a patch frame.
  for (const message of indexed) {
    const previous = bySeq.get(message.codex!.seq);
    if (previous?.codex?.questionReplies && !message.codex!.questionReplies && previous.codex.kind === message.codex!.kind) {
      message.codex!.questionReplies = previous.codex.questionReplies;
    }
    bySeq.set(message.codex!.seq, message);
  }
  const committed = [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, message]) => message);
  const looseIds = new Set(loose.map(message => message.id));
  const next = [...committed, ...live.filter(message => !looseIds.has(message.id)), ...loose, ...local];
  return { messages: codexSettle(next, consumed), gap: loose.length > 0 };
}

/** `codex_question_replies`: quotes for user records the phone already has. */
export function codexQuestionReplies(messages: Message[], payload: Frame): Message[] {
  const items = Array.isArray(payload.items) ? payload.items.filter(record).slice(0, 256) : [];
  const byIndex = new Map<number, CodexQuestionReply[]>();
  for (const item of items) {
    const index = count(item.index); const replies = questionReplies(item.questionReplies);
    if (index !== undefined && replies) byIndex.set(index, replies);
  }
  if (!byIndex.size) return messages;
  return messages.map(message => {
    const replies = message.codex && message.codex.kind === 'user_text' ? byIndex.get(message.codex.seq) : undefined;
    return replies ? { ...message, codex: { ...message.codex!, questionReplies: replies } } : message;
  });
}

/** Live state of the open Codex conversation that is not a transcript
 * record: the official activity line (phase, step, diff counts) and when
 * the running turn started. Cleared when the conversation changes. */
export type CodexActivity = {
  phase: string; active: boolean; summary?: string; count?: number; stepCurrent?: number; stepTotal?: number;
  filesChanged?: number; added?: number; removed?: number; actionSummary?: string; sourceLocale?: string; startedAt?: string;
};
/** `workTitle`: Codex's own heading for the running turn; `waiting`: the
 * turn waits for an approval or an answer. */
export type CodexLiveView = { activity?: CodexActivity; steps: CodexActivity[]; turnStartedAt?: string; workTitle?: string; waiting?: 'approval' | 'input' };
const PHASES = new Set(['idle', 'working', 'thinking', 'writing', 'reading', 'searching', 'listing', 'runningCommand', 'editing', 'reconnecting']);
export class CodexLiveState {
  private activity?: CodexActivity;
  private steps: CodexActivity[] = [];
  private turnStartedAt?: string;
  private workTitle?: string;
  private waiting?: 'approval' | 'input';
  clear(): void { this.activity = undefined; this.steps = []; this.turnStartedAt = undefined; this.workTitle = undefined; this.waiting = undefined; }
  /** True when the frame was live state of this conversation. Observation
   * frames also feed other state, so they report false. */
  apply(frame: Frame): boolean {
    if (frame.type !== 'cc_event') return false;
    const payload = record(frame.payload) ? frame.payload : {};
    if (frame.kind === 'activity_status') {
      const phase = str(payload.phase, 32);
      const next: CodexActivity = { phase: phase && PHASES.has(phase) ? phase : 'working', active: payload.active === true };
      for (const key of ['summary', 'actionSummary', 'sourceLocale', 'startedAt'] as const) { const value = str(payload[key], 400); if (value) next[key] = value; }
      for (const key of ['count', 'stepCurrent', 'stepTotal', 'filesChanged', 'added', 'removed'] as const) { const value = count(payload[key]); if (value !== undefined) next[key] = value; }
      if (!next.active || next.phase === 'idle') { this.activity = undefined; this.steps = []; return true; }
      // One step per distinct phase/summary; the working row lists them.
      const previous = this.steps.at(-1);
      if (!previous || previous.phase !== next.phase || previous.summary !== next.summary) this.steps = [...this.steps, next].slice(-24);
      else this.steps = [...this.steps.slice(0, -1), next];
      this.activity = next;
      return true;
    }
    if (frame.kind === 'codex_observation') {
      const running = payload.observationState === 'observing' && payload.status === 'running';
      this.turnStartedAt = running ? str(payload.turnStartedAt, 64) : undefined;
      const display = record(payload.workDisplay) ? payload.workDisplay : undefined;
      this.workTitle = running && display?.visible === true ? str(display.title, 512) : undefined;
      const flags = Array.isArray(payload.activeFlags) ? payload.activeFlags.filter((flag): flag is string => typeof flag === 'string') : [];
      this.waiting = !running ? undefined
        : flags.some(flag => ['waitingOnApproval', 'waitingForApproval', 'waiting_for_approval'].includes(flag)) ? 'approval'
        : flags.some(flag => ['waitingOnUserInput', 'waitingForUserInput', 'waiting_for_input'].includes(flag)) ? 'input' : undefined;
      if (!running) { this.activity = undefined; this.steps = []; }
      return false;
    }
    if (frame.kind === 'term_turn' && payload.running === false) { this.clear(); }
    return false;
  }
  view(): CodexLiveView {
    return { ...(this.activity ? { activity: this.activity } : {}), steps: this.steps, ...(this.turnStartedAt ? { turnStartedAt: this.turnStartedAt } : {}),
      ...(this.workTitle ? { workTitle: this.workTitle } : {}), ...(this.waiting ? { waiting: this.waiting } : {}) };
  }
}
