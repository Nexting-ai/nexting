import { grokEditTextFromUpdate } from "./edit-diff.js";

export type GrokToolTextUpdate = { header?: string; body?: string; formatted?: string };

/** ACP tool results wrap text in ToolCallContent.content. Preserve source text. */
function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join("\n");
  if (!value || typeof value !== "object") return "";
  const rec = value as Record<string, unknown>;
  if (typeof rec.text === "string") return rec.text;
  return contentText(rec.content);
}

function outputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const rec = value as Record<string, unknown>;
  const decode = (raw: unknown): string => {
    if (typeof raw === "string") return raw;
    if (Array.isArray(raw) && raw.every(v => Number.isInteger(v) && v >= 0 && v <= 255)) {
      return Buffer.from(raw).toString("utf8");
    }
    return "";
  };
  return [decode(rec.stdout), decode(rec.stderr)].filter(Boolean).join("\n");
}

const VERBS: Record<string, string> = {
  grep: "Search", search: "Search", glob: "Search",
  read: "Read", read_file: "Read",
  list: "List", list_dir: "List", list_files: "List",
};

export function grokToolTextUpdate(update: Record<string, unknown>): GrokToolTextUpdate {
  const formatted = grokEditTextFromUpdate(update);
  if (formatted) return { formatted };
  let header = typeof update.title === "string" && update.title ? update.title : undefined;
  if (header) {
    const verb = VERBS[String(update.kind ?? "").toLowerCase()];
    const exact = VERBS[header.toLowerCase()];
    if (exact) header = exact;
    else if (verb && !/^(Read|Search|List)\b/i.test(header)) header = `${verb} ${header}`;
  }
  const body = contentText(update.content) || outputText(update.rawOutput)
    || contentText(update.text) || contentText(update.message)
    || contentText(update.error) || contentText(update.entries);
  return { ...(header ? { header } : {}), ...(body ? { body } : {}) };
}

/** Title/status updates do not erase a previously returned result. */
export function mergeGrokToolText(previous: string, update: GrokToolTextUpdate): string {
  if (update.formatted) return update.formatted;
  const newline = previous.indexOf("\n");
  const header = update.header ?? (newline < 0 ? previous : previous.slice(0, newline));
  const previousBody = newline < 0 ? "" : previous.slice(newline + 1);
  let body = update.body ?? previousBody;
  // A completion status is additional evidence, never a replacement for
  // the actual edit. Formatted diff updates above still replace the snapshot.
  if (update.body && /^Edit\b/i.test(header) && /(?:^|\n)[+-]\d+  /.test(previousBody)) {
    body = previousBody.endsWith(update.body) ? previousBody : `${previousBody}\n${update.body}`;
  }
  return [header, body].filter(Boolean).join("\n");
}

export type GrokToolTextMode = "header" | "body" | "full" | "none";

/** A gap may begin after the initial tool row. Carry the part actually read
 * instead of pretending a body-only delta is a complete replacement. */
export function mergeGrokPartialToolText(previous: string, mode: GrokToolTextMode, update: GrokToolTextUpdate): { text: string; toolTextMode: GrokToolTextMode } {
  if (update.formatted) return { text: update.formatted, toolTextMode: "full" };
  if (mode === "full") return { text: mergeGrokToolText(previous, update), toolTextMode: "full" };
  const header = update.header ?? (mode === "header" ? previous : undefined);
  const body = update.body ?? (mode === "body" ? previous : undefined);
  return {
    text: [header, body].filter(Boolean).join("\n"),
    toolTextMode: header && body ? "full" : header ? "header" : body ? "body" : "none",
  };
}
