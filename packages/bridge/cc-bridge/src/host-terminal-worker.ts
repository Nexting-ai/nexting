import { parentPort, workerData } from "node:worker_threads";
import {
  classifyOfficialTuiSurface,
  dumpOfficialTuiScreen,
  findSessionJsonl,
  hostAppForPid,
  injectIntoHostTerminal,
  readHostTerminalScreen,
  type OfficialTuiTarget,
} from "./host-terminal-inject.js";
import type { OfficialTuiTask } from "./host-terminal-task.js";

import {
  hasOfficialQuestionResult,
  inspectOfficialQuestion,
  readQuestionTranscript,
  answerOfficialQuestion,
  officialReviewMatches,
  validOfficialAnswers,
  officialQuestionEnded,
  type QuestionAction,
} from "./host-terminal-question.js";
import { runGhosttyCtl } from "./ghostty-ctl.js";
import {
  ghosttyKeyJxa,
  interruptOfficialTui,
} from "./claude-interrupt.js";


import {
  hasRecordedQuestionReceipt,
  saveRecordedQuestionReceipt,
} from "./official-question-receipts.js";

const task = workerData as OfficialTuiTask;
try {
  if (task.kind === "inject") {
    let target: OfficialTuiTarget | undefined;
    const result = injectIntoHostTerminal({
      ...task,
      onTarget: (value) => {
        target = value;
      },
    });
    parentPort?.postMessage({ result, target });
  } else if (task.kind === "interrupt") {
    const interrupt =
      task.pid && hostAppForPid(task.pid) === "iTerm2"
        ? { state: "failed" as const, route: "official_tui" as const, error: "terminal_unsupported" }
        : interruptOfficialTui({
            read: () => readHostTerminalScreen(task),
            reread: (target) =>
              dumpOfficialTuiScreen(
                task.sessionId,
                (script) => runGhosttyCtl("osascript", script),
                target.surfaceId,
                (script) => runGhosttyCtl("jxa", script),
              ),
            pressEscape: (target) => {
              runGhosttyCtl("jxa", ghosttyKeyJxa(target.surfaceId, "escape"));
            },
            jsonlPath: () => findSessionJsonl(task.sessionId),
            isDialog: (screen) => classifyOfficialTuiSurface(screen) === "dialog",
            isBusy: (screen) => classifyOfficialTuiSurface(screen) === "busy",
            sleep: (ms) => {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
            },
            now: Date.now,
          });
    parentPort?.postMessage({ interrupt });
  } else if (task.kind === "question-status") {
    const transcript = readQuestionTranscript(task.sessionId);
    if (
      hasRecordedQuestionReceipt(
        task.sessionId,
        task.requestId,
        task.answers,
      ) ||
      hasOfficialQuestionResult(task.requestId, transcript, task.answers)
    ) {
      parentPort?.postMessage({ questionStatus: "applied" });
    } else if (officialQuestionEnded(task.requestId, transcript)) {
      parentPort?.postMessage({ questionStatus: "closed" });
    } else {
      const response = readHostTerminalScreen(task);
      const question = inspectOfficialQuestion(
        task.sessionId,
        response.screen,
        transcript,
      );
      parentPort?.postMessage({
        questionStatus:
          question?.id === task.requestId &&
          (!Object.keys(task.answers).length ||
            validOfficialAnswers(question.questions, task.answers))
            ? "retryable"
            : "unknown",
      });
    }
  } else if (task.kind === "question-answer") {
    if (!("surfaceId" in task.target)) throw new Error("unsupported_terminal");
    const surfaceId = task.target.surfaceId;
    const read = () => {
      const { screen } = readHostTerminalScreen(task);
      return inspectOfficialQuestion(
        task.sessionId,
        screen,
        readQuestionTranscript(task.sessionId),
      );
    };
    const act = (action: QuestionAction) => {
      const operation =
        action.text !== undefined
          ? `app.sendKey("a", {to: target, modifiers: "control"}); app.sendKey("k", {to: target, modifiers: "control"}); app.inputText(${JSON.stringify(action.text)}, {to: target});`
          : action.key === "ctrl-enter"
            ? `app.sendKey("enter", {to: target, modifiers: "control"});`
            : `app.sendKey(${JSON.stringify(action.key)}, {to: target});`;
      runGhosttyCtl(
        "jxa",
        `const app=Application("Ghostty"); const target=app.terminals().find(t=>String(t.id())===${JSON.stringify(surfaceId)}); if(!target)throw new Error("tab-not-found"); ${operation}`,
      );
    };
    const answered = await answerOfficialQuestion(task, {
      read,
      act,
      resolved: () =>
        hasRecordedQuestionReceipt(
          task.sessionId,
          task.requestId,
          task.answers,
        ) ||
        hasOfficialQuestionResult(
          task.requestId,
          readQuestionTranscript(task.sessionId),
          task.answers,
        ),
      review: () => {
        const { screen } = readHostTerminalScreen(task);
        const question = inspectOfficialQuestion(
          task.sessionId,
          screen,
          readQuestionTranscript(task.sessionId),
        );
        return (
          question?.id === task.requestId &&
          officialReviewMatches(screen, question.questions, task.answers)
        );
      },
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    if (answered) {
      try {
        saveRecordedQuestionReceipt(
          task.sessionId,
          task.requestId,
          task.answers,
        );
      } catch {
        /* live result still proves delivery if disk is unavailable */
      }
    }
    parentPort?.postMessage({ answered });
  } else {
    // Background status poll: it must never spend the budget a send needs.
    const response = readHostTerminalScreen({ ...task, observe: true });
    const question =
      "surfaceId" in response.target
        ? inspectOfficialQuestion(
            task.sessionId,
            response.screen,
            readQuestionTranscript(task.sessionId),
          )
        : null;
    parentPort?.postMessage({ ...response, question });
  }
} catch {
  // Keep local paths, prompt text and helper output out of worker errors.
  parentPort?.postMessage({ error: "tui_operation_failed" });
}
