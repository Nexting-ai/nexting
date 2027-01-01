/** Questions Codex asked without pausing its work, exactly as it recorded them. */
export type CodexQuestion = { id: string; title: string; options: string[] };
export type CodexQuestionBatch = { turnId: string; itemId: string; questions: CodexQuestion[] };

const OPEN = "<send_user_message_question_reply>\n";
const CLOSE = "\n</send_user_message_question_reply>";

/** The native reply message. Codex pairs an answer by the question identity. */
export function codexQuestionReply(answers: { id: string; title: string; answer: string }[]): string {
  return OPEN + JSON.stringify(answers.map(({ id, title, answer }) => ({ questionItemId: id, question: title, answer }))) + CLOSE;
}
