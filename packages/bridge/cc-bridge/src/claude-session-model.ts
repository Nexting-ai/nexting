// The model a Claude session actually ran, from its own jsonl. Assistant rows
// carry `message.model`; that is the truth for TUI sessions the bridge only
// observes (no stream-json init/turn frames). The engine default in
// ~/.claude/settings.json is a new-session default, never this session's model.

import { open } from "node:fs/promises";

/** Claude writes this for locally synthesized rows (interrupts, API errors). */
const SYNTHETIC_MODEL = "<synthetic>";
const TAIL_BYTES = 512 * 1024;

/** Last real assistant model in these jsonl lines, or null. */
export function lastClaudeModel(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"assistant"') || !line.includes('"model"')) continue;
    try {
      const rec = JSON.parse(line) as {
        type?: string;
        message?: { model?: unknown };
      };
      const model = rec.type === "assistant" ? rec.message?.model : undefined;
      if (typeof model === "string" && model && model !== SYNTHETIC_MODEL) return model;
    } catch {
      /* partial or foreign line */
    }
  }
  return null;
}

/** `model_info` for appended bytes; same shape as the stream-json frames. */
export function claudeModelFrames(lines: string[]): Record<string, unknown>[] {
  const model = lastClaudeModel(lines);
  return model
    ? [{ type: "cc_event", kind: "model_info", payload: { model, source: "transcript" } }]
    : [];
}

/** Model frame for a watch: read only the jsonl tail. */
export async function claudeModelFramesFromFile(
  file: string,
  tailBytes = TAIL_BYTES,
): Promise<Record<string, unknown>[]> {
  const fh = await open(file, "r").catch(() => null);
  if (!fh) return [];
  try {
    const { size } = await fh.stat();
    const len = Math.min(size, tailBytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n");
    // The first line of a mid-file window is usually cut.
    if (len < size) lines.shift();
    return claudeModelFrames(lines);
  } finally {
    await fh.close();
  }
}
