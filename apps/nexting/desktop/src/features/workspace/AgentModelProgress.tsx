import { useState } from "react";
import { record, type PaperRow } from "./workspace-model";

type Fields = Record<string, unknown>;
type CopyReply = { value: string; copy: string; copied: string; failed: string };
type Progress = {
  action: string;
  text: string;
  attention?: boolean;
  reply?: CopyReply;
  workId?: string;
};
export type AgentProgress = ReadonlyMap<PaperRow, Progress>;
const agentReceiptTool =
  /^(?:(?:mac_)?agent_(?:send|dispatch|collaborate|task_status|operation_status|wait|task_read|listen)|mac_agent_run)$/;

function json(raw?: string): Fields {
  try {
    return raw ? record(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}
function identifier(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}

// When the paper suppresses a duplicate or retired proposal, the ordinary
// error preview must not re-expose the raw receipt or its confirmation token.
export function hasModelReceiptError(row: PaperRow) {
  if (!row.error || !agentReceiptTool.test(row.name ?? "")) return false;
  const output = json(row.error);
  const data = record(output.receipt ?? output.data ?? output);
  return (
    data.confirmationText !== undefined ||
    data.modelRecovery !== undefined ||
    data.modelStatus !== undefined ||
    data.modelChoice !== undefined ||
    (identifier(data.error) && data.error.startsWith("model_"))
  );
}

export function progressForRow(row: PaperRow, progress: AgentProgress) {
  return (row.toolCalls ?? [row]).flatMap((call) => {
    const entry = progress.get(call);
    return entry ? [[call, entry] as const] : [];
  });
}

// Clipboard only. A click never sends the reply or grants permission.
function CopyReplyButton({ reply }: { reply: CopyReply }) {
  const [label, setLabel] = useState(reply.copy);
  return (
    <button
      type="button"
      className="agent-model-progress__copy"
      onClick={async (event) => {
        event.preventDefault();
        event.stopPropagation();
        try {
          await navigator.clipboard.writeText(reply.value);
          setLabel(reply.copied);
        } catch {
          setLabel(reply.failed);
        }
      }}
    >
      {label}
    </button>
  );
}

export function AgentModelProgress({ progress }: { progress: Progress }) {
  return (
    <span
      className="agent-model-progress"
      data-action={progress.action}
      data-attention={progress.attention || undefined}
    >
      {progress.text}
      {progress.reply && <CopyReplyButton key={progress.reply.value} reply={progress.reply} />}
    </span>
  );
}
