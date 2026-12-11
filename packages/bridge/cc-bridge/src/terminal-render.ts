// Pure: one translated frame → text to print on the local terminal. No I/O, so
// the local shell's rendering is unit-testable in isolation.
import type { TranslatedFrame } from "./stream-translate.js";

export function renderFrame(f: TranslatedFrame): string {
  if (f.type === "control_request") {
    return `\n[需要确认: ${f.toolName}]（请在手机上回答）\n`;
  }
  if (f.type === "control_cancel") return "";

  const p = f.payload as Record<string, unknown>;
  switch (f.kind) {
    case "stream_text_delta":
      return typeof p.text === "string" ? p.text : "";
    case "stream_thinking_delta":
      return ""; // keep the terminal clean — don't print thinking
    case "tool_use": {
      const name = typeof p.name === "string" ? p.name : "tool";
      const input = (p.input ?? {}) as Record<string, unknown>;
      const arg = input.command ?? input.file_path ?? input.path ?? "";
      const argStr = arg ? " " + String(arg).slice(0, 80) : "";
      return `\n  ⚙︎ ${name}${argStr}\n`;
    }
    case "tool_result":
      return ""; // result bodies omitted to avoid flooding the terminal
    case "result_error":
      return `\n  ✖ 错误: ${JSON.stringify(p.errors ?? p)}\n`;
    case "status":
      return p.state === "idle" ? "\n" : "";
    default:
      return ""; // system_init, assistant (final), etc.
  }
}
