import { bridgeStateDir } from "../bridge-profile.js";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexConversationTurns } from "./codex-conversation-turns.js";
import { normalizeCodexControlRequest, type CodexControlDescriptor } from "./codex-control.js";
import type { TranslatedFrame } from "../stream-translate.js";

type Question = { id: string; header: string; question: string; options: Array<{label: string; description: string}>; isOther: true; isSecret: false };
export type AsyncQuestionParams = Record<string, unknown> & {
  threadId: string; turnId: string; itemId: string; isBlocking: false;
  asyncSource: "agentMessage"; asyncMessageId: string; questions: Question[];
};
export type AsyncQuestionControl = { controlRequestId: string; params: AsyncQuestionParams };
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
export function isAsyncQuestionParams(value: unknown): value is AsyncQuestionParams {
  const p = record(value);
  return p?.asyncSource === "agentMessage" && p.isBlocking === false &&
    typeof p.asyncMessageId === "string" && p.asyncMessageId.length > 0 &&
    typeof p.threadId === "string" && typeof p.turnId === "string" && Array.isArray(p.questions);
}
export function asyncQuestionControlId(threadId: string, turnId: string, questionId: string): string {
  return `codex-async:${createHash("sha256").update(JSON.stringify([threadId, turnId, questionId])).digest("hex")}`;
}
export function codexItemText(item: Record<string, unknown>): string {
  if (typeof item.text === "string") return item.text;
  if (typeof item.content === "string") return item.content;
  // Desktop accepted steering messages carry the sent blocks in input;
  // restoreMessage is only a composer draft and cannot prove a reply.
  const content = item.type === "steeringUserMessage" && Array.isArray(item.input)
    ? item.input : item.content;
  return Array.isArray(content) ? content.map(value => {
    if (typeof value === "string") return value;
    const block = record(value);
    return typeof block?.text === "string" ? block.text : "";
  }).join("") : "";
}
const REPLY_OPEN = "<send_user_message_question_reply>";
const REPLY_CLOSE = "</send_user_message_question_reply>";
export function asyncAnsweredQuestionIds(text: string): Set<string> {
  const ids = new Set<string>();
  // Desktop persists accepted reply envelopes with optional outer whitespace
  // (including a newline after the closing tag). Keep the whole-message check:
  // quoted examples and prose containing an envelope are not answer evidence.
  text = text.trim();
  const prefix = `${REPLY_OPEN}\n`;
  const suffix = `\n${REPLY_CLOSE}`;
  if (!text.startsWith(prefix) || !text.endsWith(suffix)) return ids;
  try {
    const value: unknown = JSON.parse(text.slice(prefix.length, -suffix.length));
    if (Array.isArray(value)) for (const row of value) {
      const reply = record(row);
      if (typeof reply?.questionItemId === "string" && typeof reply.answer === "string") ids.add(reply.questionItemId);
    }
  } catch { /* Partial messages and quoted examples are not answer evidence. */ }
  return ids;
}
function turnItems(turn: Record<string, unknown> | undefined): Record<string, unknown>[] {
  return Array.isArray(turn?.items) ? turn.items.map(record).filter((item): item is Record<string, unknown> => item !== null) : [];
}
function answeredQuestionIds(items: Record<string, unknown>[]): Set<string> {
  return new Set(items.filter(item => item.type === "userMessage" || (item.type === "steeringUserMessage" && item.status === "accepted")).flatMap(item => [...asyncAnsweredQuestionIds(codexItemText(item))]));
}
function turnAsyncQuestions(items: Record<string, unknown>[], answered: Set<string>, threadId: string, turnId: string): AsyncQuestionControl[] {
  return items.flatMap(item => {
    if (item.type !== "agentMessage" || item.delivery !== "async" || typeof item.id !== "string") return [];
    const rawQuestions = Array.isArray(item.questions) ? item.questions : [];
    const questions: Question[] = rawQuestions.length ? rawQuestions.flatMap((raw, index) => {
      const question = record(raw);
      if (typeof question?.title !== "string" || !question.title.trim()) return [];
      const id = JSON.stringify(["request_user_input_async", item.id, index]);
      return [{ id, header: "", question: question.title,
        options: Array.isArray(question.options) ? question.options.filter((v): v is string => typeof v === "string").map(label => ({ label, description: "" })) : [],
        isOther: true as const, isSecret: false as const }];
    }) : typeof item.text === "string" && item.text.trim()
      ? [{ id: item.id, header: "", question: item.text, options: [], isOther: true, isSecret: false }] : [];
    return questions.filter(question => !answered.has(question.id)).map(question => ({
      controlRequestId: asyncQuestionControlId(threadId, turnId, question.id),
      params: { threadId, turnId, itemId: item.id as string, isBlocking: false as const,
        asyncSource: "agentMessage" as const, asyncMessageId: item.id as string, questions: [question] },
    }));
  });
}
/** One immutable control per official question; partial desktop answers only
 * remove that question, never mutate another control's durable payload. */
export function activeAsyncQuestions(state: Record<string, unknown> | null, threadId: string): AsyncQuestionControl[] {
  const turn = codexConversationTurns(state).at(-1);
  const turnId = turn?.turnId ?? turn?.id;
  if (turn?.status !== "inProgress" || typeof turnId !== "string") return [];
  const items = turnItems(turn);
  return turnAsyncQuestions(items, answeredQuestionIds(items), threadId, turnId);
}
/** The newest question batch survives normal completion. A cold follower can
 * recover the latest completed turn's unanswered batch: missing its live item
 * event does not mean the user answered it. Older turns require prior open
 * evidence so browsing history cannot revive abandoned questions. Replies,
 * skip journals and replacement batches still settle the same stable IDs. */
export function panelAsyncQuestions(
  state: Record<string, unknown> | null,
  threadId: string,
  wasOpen: (controlRequestId: string) => boolean,
): AsyncQuestionControl[] {
  const turns = codexConversationTurns(state);
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    const turnId = turn?.turnId ?? turn?.id;
    if (typeof turnId !== "string") continue;
    // Runs on every Desktop patch: test raw items before allocating, and only
    // parse later reply envelopes when this batch can still be open.
    if (!Array.isArray(turn.items) || !turn.items.some(raw => record(raw)?.delivery === "async")) continue;
    const items = turnItems(turn);
    // Desktop owns one question batch, even when several batches were asked in
    // the same running turn. Never revive an older batch after the newest is
    // answered; all questions within that newest batch retain their own IDs.
    let newestBatch: Record<string, unknown> | undefined;
    for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex--) {
      if (items[itemIndex].type === "agentMessage" && items[itemIndex].delivery === "async") {
        newestBatch = items[itemIndex];
        break;
      }
    }
    const recoverLatestCompleted = index === turns.length - 1 && turn.status === "completed";
    const candidates = turnAsyncQuestions(newestBatch ? [newestBatch] : [], new Set(), threadId, turnId)
      .filter(control => turn.status === "inProgress" || recoverLatestCompleted || wasOpen(control.controlRequestId));
    if (!candidates.length) return [];
    const answered = answeredQuestionIds([...items, ...turns.slice(index + 1).flatMap(turnItems)]);
    return candidates.filter(control => !answered.has(control.params.questions[0].id));
  }
  return [];
}
/** Explicit reply evidence survives a lost close frame and bridge restart.
 * Ending a turn alone is not resolution: Desktop can keep its panel open. */
export function resolvedAsyncQuestionControlIds(state: Record<string, unknown> | null, threadId: string): string[] {
  const turns = codexConversationTurns(state);
  const answered = answeredQuestionIds(turns.flatMap(turnItems));
  if (!answered.size) return [];
  return turns.flatMap(turn => {
    const turnId = turn.turnId ?? turn.id;
    if (typeof turnId !== "string") return [];
    return turnAsyncQuestions(turnItems(turn), new Set(), threadId, turnId)
      .filter(control => answered.has(control.params.questions[0].id))
      .map(control => control.controlRequestId);
  });
}
export function asyncQuestionFrame(control: AsyncQuestionControl): Extract<TranslatedFrame, {type: "control_request"}> {
  return { ...normalizeCodexControlRequest({ id: control.params.asyncMessageId, method: "item/tool/requestUserInput", params: control.params }, control.controlRequestId), toolName: "CodexAsyncUserInput" };
}
export function asyncQuestionReply(descriptor: CodexControlDescriptor, response: Record<string, unknown>): string | null {
  if (!isAsyncQuestionParams(descriptor.params)) return null;
  const answers = record(response.answers);
  if (!answers || Object.keys(answers).length !== descriptor.params.questions.length) return null;
  const replies: Array<{ questionItemId: string; question: string; answer: string }> = [];
  for (const question of descriptor.params.questions) {
    const values = record(answers[question.id])?.answers;
    if (!Array.isArray(values) || !values.length || !values.every((v): v is string => typeof v === "string" && v.trim().length > 0)) return null;
    replies.push({ questionItemId: question.id, question: question.question, answer: values.join("\n") });
  }
  return `${REPLY_OPEN}\n${JSON.stringify(replies)}\n${REPLY_CLOSE}`;
}
export type AsyncQuestionOutcome = "sending" | "answered" | "skipped" | "unconfirmed";
export type AsyncQuestionStore = { get(id: string): AsyncQuestionOutcome | undefined; set(id: string, outcome: AsyncQuestionOutcome): void; reopen(id: string): void };
/** Only IDs/outcomes are persisted, before dispatch. A crash cannot replay an
 * answer. Skip is local dismissal, never an upstream answer or denial. */
export function createAsyncQuestionStore(directory?: string): AsyncQuestionStore {
  const memory = new Map<string, AsyncQuestionOutcome>();
  function filename(id: string): string {
    return path.join(directory!, `${createHash("sha256").update(id).digest("hex")}.json`);
  }
  function get(id: string): AsyncQuestionOutcome | undefined {
    if (!directory) return memory.get(id);
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(filename(id), "utf8"));
      const value = record(raw);
      if (value?.id !== id || !["sending", "answered", "skipped", "unconfirmed"].includes(String(value.outcome))) {
        throw new Error("Invalid Codex async question journal");
      }
      return value.outcome as AsyncQuestionOutcome;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      // A damaged journal must suppress replay of this answer without taking
      // down observation of the rest of the conversation.
      return "unconfirmed";
    }
  }
  function syncDirectory(): void {
    // Windows cannot open directory descriptors through Node's fs API.
    // The journal file is still flushed before the atomic rename there.
    if (process.platform === "win32") return;
    const descriptor = fs.openSync(directory!, "r");
    try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
  }
  return {
    get,
    set(id, outcome) {
      if (!directory) { memory.set(id, outcome); return; }
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const destination = filename(id);
      const temporary = `${destination}.${randomUUID()}.tmp`;
      const descriptor = fs.openSync(temporary, "wx", 0o600);
      try {
        fs.writeFileSync(descriptor, JSON.stringify({ id, outcome }));
        fs.fsyncSync(descriptor);
      } finally { fs.closeSync(descriptor); }
      fs.renameSync(temporary, destination);
      syncDirectory();
    },
    reopen(id) {
      if (!directory) { memory.delete(id); return; }
      try { fs.unlinkSync(filename(id)); syncDirectory(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    },
  };
}
export function defaultAsyncQuestionStore(): AsyncQuestionStore {
  return createAsyncQuestionStore(path.join(bridgeStateDir(os.homedir()), "codex-async-questions"));
}
