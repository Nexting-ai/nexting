// Native official-window questions need BOTH an unresolved tool call and a live
// menu. Transcript alone is history, never authority to type into a terminal.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import {
  parseAskQuestionMenu,
  type DetectedPrompt,
} from "./prompt-detector.js";
import { findSessionJsonl } from "./host-terminal-inject.js";

type Question = {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: { label: string; description?: string }[];
};
export type OfficialQuestion = {
  id: string;
  question: Question;
  questions: Question[];
  questionIndex: number;
  isReview?: boolean;
  menu: DetectedPrompt;
};
export type QuestionAction = {
  key?: "up" | "down" | "enter" | "space" | "right" | "left" | "ctrl-enter";
  text?: string;
  replace?: boolean;
};
// Claude Code 2.1.3xx draws the question body as a quote block (`│ ` on each
// wrapped line). That bar is layout chrome, not question text.
const compact = (s: string) => s.replace(/[\s│┃]/g, "");

export function readQuestionTranscript(sessionId: string): string {
  const file = findSessionJsonl(sessionId);
  if (!file) return "";
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - 256 * 1024);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    return start ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(fd);
  }
}

export function inspectOfficialQuestion(
  sessionId: string,
  screen: string,
  transcript: string,
): OfficialQuestion | null {
  let pending: { id: string; questions: Question[] } | null = null;
  for (const line of transcript.split("\n")) {
    try {
      const row = JSON.parse(line);
      const blocks: unknown = row.message?.content;
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) {
        if (
          block.type === "tool_use" &&
          block.name === "AskUserQuestion" &&
          typeof block.id === "string" &&
          Array.isArray(block.input?.questions)
        ) {
          pending = { id: block.id, questions: block.input.questions };
        } else if (
          block.type === "tool_result" &&
          block.tool_use_id === pending?.id
        )
          pending = null;
      }
    } catch {
      /* partial first/last jsonl rows are not authority */
    }
  }
  if (!sessionId || !pending || !validQuestions(pending.questions)) return null;
  if (
    /Review your answers/.test(screen) &&
    /❯\s*1\.\s*Submit answers/.test(screen) &&
    pending.questions.every((q) =>
      compact(screen).includes(compact(q.question)),
    )
  ) {
    return {
      id: `tui-ask:${pending.id}:0`,
      question: pending.questions[0],
      questions: pending.questions,
      questionIndex: -1,
      isReview: true,
      menu: {
        kind: "select",
        title: "Review your answers",
        options: [],
        selectedIndex: 0,
      },
    };
  }
  const lines = screen.replace(/\r/g, "").split("\n");
  let first = -1;
  for (let i = 0; i < lines.length; i++)
    if (/^\s*[❯>]?\s*1\.\s/.test(lines[i])) first = i;
  if (first < 0) return null;
  // Cut old numbered lists out of the parser's input. Keep the actual question
  // immediately above the active menu, including wrapped lines.
  let start = first - 1;
  while (start > 0 && !/[☐☑☒]|^[─━]+$/.test(lines[start])) start--;
  const section = lines.slice(start).join("\n");
  const menu = parseAskQuestionMenu(section);
  if (!menu || !/\d+\.\s+Chat about this/i.test(section)) return null;
  for (const q of pending.questions) {
    if (
      typeof q.question !== "string" ||
      !Array.isArray(q.options) ||
      !compact(lines.slice(start, first).join("\n")).includes(
        compact(q.question),
      )
    )
      continue;
    if (
      menu.options.length !== q.options.length + 1 ||
      (menu.multiSelect === true) !== (q.multiSelect === true)
    )
      continue;
    if (
      !q.options.every(
        (o, i) =>
          typeof o.label === "string" &&
          (compact(menu.options[i].label) === compact(o.label) ||
            (compact(o.label).startsWith(compact(menu.options[i].label)) &&
              compact(
                menu.options[i].label +
                  " " +
                  (menu.options[i].description ?? ""),
              ).startsWith(compact(o.label)))),
      )
    )
      continue;
    menu.title = q.question;
    menu.options[q.options.length].isOther = true;
    return {
      id: `tui-ask:${pending.id}:0`,
      questions: pending.questions,
      questionIndex: pending.questions.indexOf(q),
      question: { ...q, multiSelect: q.multiSelect === true },
      menu,
    };
  }
  return null;
}

function validQuestions(questions: Question[]): boolean {
  return (
    questions.length > 0 &&
    questions.length <= 4 &&
    new Set(questions.map((q) => q.question)).size === questions.length &&
    questions.every(
      (q) =>
        typeof q.question === "string" &&
        !!q.question.trim() &&
        Array.isArray(q.options) &&
        q.options.length > 0 &&
        q.options.every((o) => typeof o.label === "string" && !!o.label),
    )
  );
}

export function validOfficialAnswers(
  questions: Question[],
  answers: Record<string, unknown>,
): boolean {
  if (
    !validQuestions(questions) ||
    Object.keys(answers).length !== questions.length
  )
    return false;
  return questions.every((q) => {
    const value = answers[q.question];
    const labels =
      typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
    if (
      !labels.length ||
      (!q.multiSelect && labels.length !== 1) ||
      new Set(labels).size !== labels.length
    )
      return false;
    if (
      !labels.every(
        (v) =>
          typeof v === "string" && !!v.trim() && !/[\x00-\x1f\x7f]/.test(v),
      )
    )
      return false;
    const other = labels.filter((v) => !q.options.some((o) => o.label === v));
    return other.length === 0 || (other.length === 1 && labels.length === 1);
  });
}

function officialAnswerText(value: unknown): string | null {
  if (typeof value === "string") return value.trim();
  if (
    !Array.isArray(value) ||
    !value.length ||
    !value.every((v) => typeof v === "string")
  )
    return null;
  // Current CLI quotes labels containing comma-space or quotes before joining.
  return value
    .map((v) => (v.includes(", ") || v.includes('"') ? JSON.stringify(v) : v))
    .join(", ");
}

/** Review is authoritative only when each question's displayed answer matches.
 * Never submit a recap merely because it contains a Submit button. */
export function officialReviewMatches(
  screen: string,
  questions: Question[],
  answers: Record<string, unknown>,
): boolean {
  if (
    !validOfficialAnswers(questions, answers) ||
    !/Review your answers/.test(screen) ||
    !/❯\s*1\.\s*Submit answers/.test(screen)
  )
    return false;
  const text = compact(screen);
  return questions.every((q) => {
    const start = text.indexOf(compact(q.question));
    if (start < 0) return false;
    let end = text.indexOf("1.Submitanswers", start);
    if (end < 0) end = text.length;
    const ready = text.indexOf("Readytosubmityouranswers?", start);
    if (ready >= 0) end = Math.min(end, ready);
    for (const other of questions) {
      if (other === q) continue;
      const next = text.indexOf(
        compact(other.question),
        start + compact(q.question).length,
      );
      if (next >= 0) end = Math.min(end, next);
    }
    const value = answers[q.question];
    const labels = Array.isArray(value)
      ? (value as string[])
      : [value as string];
    // CLI prefixes summary answers with bullets/arrows. Strip only that chrome;
    // compare the entire value so an extra checkbox or a prefix cannot pass.
    const shown = text
      .slice(start + compact(q.question).length, end)
      .replace(/^[?？:：→\-•]+/, "")
      .replace(/[●•─━]+$/, "");
    return (
      shown === compact(officialAnswerText(value) ?? "") ||
      shown === compact(labels.join("、"))
    );
  });
}

export async function answerOfficialQuestion(
  input: {
    sessionId: string;
    requestId: string;
    answers: Record<string, unknown>;
  },
  io: {
    read: () => OfficialQuestion | null;
    act: (action: QuestionAction) => void;
    sleep: (ms: number) => Promise<void>;
    resolved: () => boolean;
    review?: () => boolean;
  },
): Promise<boolean> {
  if (io.resolved()) return true;
  const initial = io.read();
  if (
    !initial ||
    initial.id !== input.requestId ||
    !validOfficialAnswers(initial.questions, input.answers)
  )
    return false;
  const questions = initial.questions;
  let started = false;
  let typedQuestion = "";
  let previousIndex = -1;
  let advanced = false;
  let missingFrames = 0;
  for (let step = 0; step < 160; step++) {
    if (io.resolved()) return true;
    const current = io.read();
    if (!current || current.isReview) {
      if (io.review?.()) {
        io.act({ key: "enter" });
        for (let poll = 0; poll < 24; poll++) {
          await io.sleep(250);
          if (io.resolved()) return true;
        }
        return false;
      }
      // A retry may begin on an incomplete recap. Return to its question tabs.
      if (current?.id === initial.id && current.isReview && !started) {
        io.act({ key: "left" });
        await io.sleep(160);
        continue;
      }
      if (!current && advanced && ++missingFrames < 12) {
        await io.sleep(250);
        continue;
      }
      return false;
    }
    missingFrames = 0;
    if (current.id !== initial.id) return false;
    const index = current.questionIndex;
    if (!started && index > 0) {
      io.act({ key: "left" });
      await io.sleep(160);
      continue;
    }
    started = true;
    if (index !== previousIndex) {
      typedQuestion = "";
      advanced = false;
      previousIndex = index;
    }
    // Do not press Enter twice while a single-select/menu transition is repainting.
    if (advanced) {
      await io.sleep(250);
      continue;
    }
    const q = current.question;
    const value = input.answers[q.question];
    const labels = typeof value === "string" ? [value] : (value as string[]);
    const selected = labels.map((label) =>
      q.options.findIndex((o) => o.label === label),
    );
    const other = selected.some((i) => i < 0);
    const menu = current.menu;
    let target = other ? q.options.length : selected[0];
    if (q.multiSelect && other) {
      const extra = menu.options.findIndex(
        (o, i) => i < q.options.length && o.selected,
      );
      if (extra >= 0) {
        io.act({
          key:
            menu.selectedIndex === extra
              ? "space"
              : extra > menu.selectedIndex
                ? "down"
                : "up",
        });
        await io.sleep(160);
        continue;
      }
    }
    if (q.multiSelect && !other) {
      const desired = new Set(selected);
      target = menu.options.findIndex((o, i) => o.selected !== desired.has(i));
      if (target < 0) {
        io.act({ key: "right" });
        advanced = true;
        await io.sleep(250);
        continue;
      }
    }
    if (menu.selectedIndex < 0) return false;
    if (menu.selectedIndex !== target)
      io.act({ key: target > menu.selectedIndex ? "down" : "up" });
    else if (other && typedQuestion !== q.question) {
      io.act({ text: labels[0].trim(), replace: true });
      typedQuestion = q.question;
    } else if (q.multiSelect && !other)
      io.act({ key: target === q.options.length ? "enter" : "space" });
    else {
      if (
        other &&
        compact(
          menu.options[target].label +
            " " +
            (menu.options[target].description ?? ""),
        ) !== compact(labels[0])
      )
        return false;
      if (q.multiSelect && other && !menu.options[target].selected)
        io.act({ key: "enter" });
      else {
        io.act({ key: q.multiSelect && other ? "ctrl-enter" : "enter" });
        advanced = true;
      }
    }
    await io.sleep(160);
  }
  return false;
}

export function hasOfficialQuestionResult(
  requestId: string,
  transcript: string,
  answers: Record<string, unknown>,
): boolean {
  if (!Object.keys(answers).length) return false;
  const toolId = requestId.split(":")[1];
  return transcript.split("\n").some((line) => {
    try {
      const row = JSON.parse(line);
      return (
        Array.isArray(row.message?.content) &&
        row.message.content.some(
          (b: {
            type?: string;
            tool_use_id?: string;
            content?: unknown;
            is_error?: boolean;
          }) => {
            if (
              b.type !== "tool_result" ||
              b.tool_use_id !== toolId ||
              b.is_error ||
              typeof b.content !== "string"
            )
              return false;
            let body = b.content.replace(
              /^(?:The user answered|Your questions have been answered|User has answered your questions):\s*/,
              "",
            );
            if (body === b.content) return false;
            body = body.replace(
              /\.(?: You can now continue with these answers in mind\.| Read the answers carefully [\s\S]*)?$/,
              "",
            );
            const pairs = Object.entries(answers);
            if (pairs.length > 4) return false;
            const consume = (
              remaining: string,
              entries: typeof pairs,
            ): boolean => {
              if (!entries.length) return remaining.length === 0;
              return entries.some(([question, value], index) => {
                const expected = officialAnswerText(value);
                if (expected === null) return false;
                return [
                  `"${question}"="${expected}"`,
                  `${JSON.stringify(question)}=${JSON.stringify(expected)}`,
                ].some((pair) => {
                  if (!remaining.startsWith(pair)) return false;
                  const rest = remaining.slice(pair.length);
                  if (entries.length === 1) return rest.length === 0;
                  return (
                    rest.startsWith(", ") &&
                    consume(
                      rest.slice(2),
                      entries.filter((_, i) => i !== index),
                    )
                  );
                });
              });
            };
            return consume(body, pairs);
          },
        )
      );
    } catch {
      return false;
    }
  });
}

export function officialQuestionEnded(
  requestId: string,
  transcript: string,
): boolean {
  const toolId = requestId.split(":")[1];
  if (!toolId) return false;
  return transcript.split("\n").some((line) => {
    try {
      const blocks: unknown = JSON.parse(line).message?.content;
      return (
        Array.isArray(blocks) &&
        blocks.some((b) => b.type === "tool_result" && b.tool_use_id === toolId)
      );
    } catch {
      return false;
    }
  });
}
