import type { CodexQuestion, CodexQuestionBatch } from "../../../electron/shared/codex-question";

/** What this computer did with a question. The transcript alone proves that
 * Codex received an answer. "sending" left by a closed App means unconfirmed. */
export type QuestionOutcome = "sending" | "sent" | "skipped";
export type QuestionDraft = { choice?: number; text: string };

const KEY = "nexting.codex-questions.v1";
const LIMIT = 200;
const drafts = new Map<string, QuestionDraft>();
const idOf = (sessionId: string, question: string) => JSON.stringify([sessionId, question]);

function saved(): [string, QuestionOutcome][] {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(rows) ? rows.filter((row): row is [string, QuestionOutcome] => Array.isArray(row) &&
      typeof row[0] === "string" && ["sending", "sent", "skipped"].includes(row[1])) : [];
  } catch { return []; }
}

export function questionOutcomes(sessionId: string, batch: CodexQuestionBatch): Map<string, QuestionOutcome> {
  const known = new Map(saved());
  return new Map(batch.questions.flatMap(({ id }) => {
    const outcome = known.get(idOf(sessionId, id));
    return outcome ? [[id, outcome] as const] : [];
  }));
}

/** Only identities and outcomes are stored, never a question or an answer. */
export function saveQuestionOutcome(sessionId: string, questions: string[], outcome: QuestionOutcome) {
  const ids = new Set(questions.map(id => idOf(sessionId, id)));
  const rows = [...saved().filter(([id]) => !ids.has(id)), ...[...ids].map(id => [id, outcome] as const)];
  try { localStorage.setItem(KEY, JSON.stringify(rows.slice(-LIMIT))); } catch { /* The open panel still holds it. */ }
}

export const readQuestionDraft = (sessionId: string, id: string): QuestionDraft => drafts.get(idOf(sessionId, id)) ?? { text: "" };
export function writeQuestionDraft(sessionId: string, id: string, draft: QuestionDraft) {
  drafts.set(idOf(sessionId, id), draft);
}

/** Written text wins over a choice, because typing clears the choice. */
export function questionAnswer(question: CodexQuestion, draft: QuestionDraft): string {
  return draft.text.trim() || (draft.choice === undefined ? "" : question.options[draft.choice] ?? "");
}
