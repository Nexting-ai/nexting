import type { SchedulerEngineId, StepRunnerDeps } from "./types.js";

export type ToolApproval = { engine: SchedulerEngineId; cwd: string; tool: string; input: string };

// Serialize once so the operator sees the same arguments that are being authorized.
// Refuse an incomplete preview, a missing broker, and late replies after cancellation.
export async function approveTool(
  deps: StepRunnerDeps, signal: AbortSignal, engine: SchedulerEngineId, cwd: string, tool: string, args: unknown,
): Promise<boolean> {
  if (signal.aborted || !deps.requestToolApproval || !tool || args == null) return false;
  try {
    const input = JSON.stringify(args);
    const redact = deps.managedByok?.redact;
    // Reject requests that would put key material in an approval preview or
    // a tool's input, instead of displaying a different action for approval.
    if (input && redact && (redact(input) !== input || redact(tool) !== tool || redact(cwd) !== cwd)) return false;
    if (!input || input.length > 16_384 || cwd.length > 4096 || tool.length > 200) return false;
    const approved = await deps.requestToolApproval({ engine, cwd, tool, input }, signal);
    return approved === true && !signal.aborted;
  } catch {
    return false;
  }
}
