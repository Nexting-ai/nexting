import type { OfficialQuestion } from "./host-terminal-question.js";
import type { ClaudeInterruptOutcome } from "./claude-interrupt.js";
import { Worker } from "node:worker_threads";
import { hostTerminalAutomationEnabled } from "./bridge-profile.js";
import { GhosttyCtlDisabledError } from "./ghostty-ctl.js";
import type {
  OfficialTuiTarget,
  TuiInjectResult,
} from "./host-terminal-inject.js";

export type OfficialTuiTask =
  | {
      kind: "inject";
      sessionId: string;
      text: string;
      cwd?: string;
      pid?: number;
    }
  | {
      kind: "question-answer";
      sessionId: string;
      requestId: string;
      answers: Record<string, unknown>;
      target: OfficialTuiTarget;
      pid?: number;
    }
  | {
      kind: "question-status";
      sessionId: string;
      requestId: string;
      answers: Record<string, unknown>;
      target?: OfficialTuiTarget;
      pid?: number;
    }
  | {
      kind: "screen";
      sessionId: string;
      pid?: number;
      target?: OfficialTuiTarget;
    }
  | {
      kind: "interrupt";
      sessionId: string;
      pid?: number;
    };

export type OfficialTuiTaskResult = {
  result?: TuiInjectResult;
  screen?: string;
  question?: OfficialQuestion | null;
  answered?: boolean;
  questionStatus?: "applied" | "retryable" | "unknown" | "closed";
  target?: OfficialTuiTarget;
  interrupt?: ClaudeInterruptOutcome;
};

/** Apple Events and jsonl proof polling are synchronous in the helper. Keep
 * their bounded wait off the socket's event loop. Terminate before settling so
 * the next FIFO item never shares a worker with an unfinished operation. */
export function runOfficialTuiTask(
  task: OfficialTuiTask,
  options: { signal?: AbortSignal; timeoutMs?: number; workerUrl?: URL } = {},
): Promise<OfficialTuiTaskResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error("tui_operation_cancelled"));
      return;
    }
    // Refuse before creating a worker: isolation must not depend on what
    // environment a helper inherits, nor fall through to a replacement CLI.
    if (!hostTerminalAutomationEnabled()) {
      if (task.kind === "inject") resolve({ result: { status: "miss", reason: "host-automation-disabled", typed: false } });
      else reject(new GhosttyCtlDisabledError());
      return;
    }
    const worker = new Worker(
      options.workerUrl ??
        new URL("./host-terminal-worker.js", import.meta.url),
      {
        workerData: task,
      },
    );
    let settled = false;
    const finish = (error?: Error, result?: OfficialTuiTaskResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      void worker.terminate().then(() => {
        if (error) reject(error);
        else resolve(result ?? {});
      }, reject);
    };
    const abort = () => finish(new Error("tui_operation_cancelled"));
    // Discovery + submit + the existing 8s proof window are bounded as one
    // operation. Screen reads have a smaller budget and never overlap polls.
    const timer = setTimeout(
      () => finish(new Error("tui_operation_timeout")),
      options.timeoutMs ??
        (task.kind === "question-answer"
          ? 90_000
          : task.kind === "inject"
            ? 30_000
            : task.kind === "interrupt"
              ? 9_000 // discovery + Esc + proof, under the cloud's 10s wait
              : 8_000),
    );
    options.signal?.addEventListener("abort", abort, { once: true });
    worker.once(
      "message",
      (message: OfficialTuiTaskResult & { error?: string }) => {
        finish(message.error ? new Error(message.error) : undefined, message);
      },
    );
    worker.once("error", (error) =>
      finish(error instanceof Error ? error : new Error(String(error))),
    );
    worker.once("exit", () => finish(new Error("tui_worker_exited")));
  });
}
