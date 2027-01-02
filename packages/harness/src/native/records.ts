// Record shapes and tool names only. Each reader decides when the evidence is usable.
export const EDIT_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
export const TURN_END_SYSTEM: ReadonlySet<string> = new Set(["turn_duration", "stop_hook_summary"]);
export const MAIN_QUERY_SOURCES: ReadonlySet<string> = new Set(["repl_main_thread", "sdk"]);
export const INTERRUPTED_RE = /^\s*\[Request interrupted by user\b/;
export const ENDING_STOP: ReadonlySet<string> = new Set(["end_turn", "stop_sequence", "max_tokens", "refusal"]);

type Block = Record<string, any>;
export const blocksOf = (content: unknown): Block[] =>
  typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content.filter(b => b && typeof b === "object") : [];

export const SHELL_TOOLS: ReadonlySet<string> = new Set(["shell", "container.exec", "local_shell", "shell_command", "exec_command"]);
export const MODEL_ITEMS: ReadonlySet<string> = new Set(["message", "reasoning", "function_call", "custom_tool_call", "local_shell_call", "web_search_call"]);

export const jsonArgs = (raw: unknown): Record<string, any> => {
  if (raw && typeof raw === "object") return raw as Record<string, any>;
  if (typeof raw !== "string") return {};
  try { const v = JSON.parse(raw); return v && typeof v === "object" ? v : {}; } catch { return {}; }
};

/** File paths named by apply_patch headers (`*** Add/Update/Delete File:` and `*** Move to:`), resolved against cwd. */
export function collectPatchPaths(
  patch: string, cwd: string, resolve: (name: string, cwd: string) => string | null,
): string[] {
  const out = new Set<string>();
  for (const m of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm)) {
    const r = resolve(m[1]!, cwd);
    if (r) out.add(r);
  }
  return [...out];
}
