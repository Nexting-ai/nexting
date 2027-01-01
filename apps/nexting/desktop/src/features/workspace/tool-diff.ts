import { pathBase } from "./sidebar-model";
import { canonicalToolName } from "./tool-presentation";

type Change = { kind: "context" | "removed" | "added"; text: string };
export type ToolDiffLine = { kind: Change["kind"] | "hunk" | "file" | "note"; text: string };
export type ToolDiff = {
  path: string | null;
  basename: string | null;
  lines: ToolDiffLine[];
  removed: number;
  added: number;
  text: string;
};

const EDIT_TOOLS = new Set(["edit", "edit_file", "apply_patch"]);
const CONTEXT_LINES = 2;
const MAX_COMPARISONS = 250_000;
const CHANGE_KIND = { " ": "context", "-": "removed", "+": "added" } as const;
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string");
}

function decode(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function summarize(path: string | null, lines: ToolDiffLine[], text: string): ToolDiff | null {
  const removed = lines.filter(line => line.kind === "removed").length;
  const added = lines.filter(line => line.kind === "added").length;
  return removed || added ? { path, basename: path ? pathBase(path) : null, lines, removed, added, text } : null;
}

function patchPath(header: string): string | null {
  const path = header.slice(4).split("\t", 1)[0].trim();
  return path && path !== "/dev/null" ? path.replace(/^[ab]\//, "") : null;
}

function fromPatch(text: string, path: string | null): ToolDiff | null {
  const source = text.replace(/\r\n/g, "\n").split("\n");
  const lines: ToolDiffLine[] = [];
  let remaining: { old: number; next: number } | undefined;
  let applyPatch = false;
  let inFile = false;

  for (const [index, line] of source.entries()) {
    if (line === "\\ No newline at end of file" && remaining) {
      lines.push({ kind: "note", text: line });
      continue;
    }
    if (remaining && remaining.old === 0 && remaining.next === 0) remaining = undefined;
    const kind = CHANGE_KIND[line[0] as keyof typeof CHANGE_KIND];
    if (kind && (remaining || inFile)) {
      lines.push({ kind, text: line });
      if (remaining) {
        if (kind !== "added") remaining.old -= 1;
        if (kind !== "removed") remaining.next -= 1;
      }
      continue;
    }

    const heading = HUNK.exec(line);
    if (heading || (inFile && /^@@(?: |$)/.test(line))) {
      remaining = heading ? { old: Number(heading[1] ?? 1), next: Number(heading[2] ?? 1) } : undefined;
      lines.push({ kind: "hunk", text: line });
    } else if (line.startsWith("--- ") && source[index + 1]?.startsWith("+++ ")) {
      path ??= patchPath(source[index + 1]) ?? patchPath(line);
      lines.push({ kind: "file", text: line }, { kind: "file", text: source[index + 1] });
    } else if (line === "*** Begin Patch" || line === "*** End Patch") {
      applyPatch = line === "*** Begin Patch";
      inFile = false;
    } else if (applyPatch) {
      const file = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/.exec(line);
      if (file) {
        inFile = true;
        path ??= file[1];
        lines.push({ kind: "file", text: line });
      }
    } else {
      remaining = undefined;
    }
  }
  return summarize(path, lines, text);
}

function sourceLines(text: string): string[] {
  return text.replace(/\r\n/g, "\n").match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function alignChanges(before: string[], after: string[]): Change[] {
  const changes: Change[] = [];
  let first = 0;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (first < oldEnd && first < newEnd && before[first] === after[first]) {
    changes.push({ kind: "context", text: before[first++] });
  }
  while (oldEnd > first && newEnd > first && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const oldLength = oldEnd - first;
  const newLength = newEnd - first;
  if (oldLength && newLength && oldLength * newLength <= MAX_COMPARISONS) {
    // A bounded longest-common-subsequence keeps internal context in replacement snippets.
    const stride = newLength + 1;
    const scores = new Uint32Array((oldLength + 1) * stride);
    for (let old = oldLength - 1; old >= 0; old--) {
      for (let next = newLength - 1; next >= 0; next--) {
        const index = old * stride + next;
        scores[index] = before[first + old] === after[first + next]
          ? 1 + scores[index + stride + 1]
          : Math.max(scores[index + stride], scores[index + 1]);
      }
    }
    let old = 0;
    let next = 0;
    while (old < oldLength || next < newLength) {
      const index = old * stride + next;
      if (old < oldLength && next < newLength && before[first + old] === after[first + next]) {
        changes.push({ kind: "context", text: before[first + old++] });
        next += 1;
      } else if (old < oldLength && (next === newLength || scores[index + stride] >= scores[index + 1])) {
        changes.push({ kind: "removed", text: before[first + old++] });
      } else {
        changes.push({ kind: "added", text: after[first + next++] });
      }
    }
  } else {
    for (let index = first; index < oldEnd; index++) changes.push({ kind: "removed", text: before[index] });
    for (let index = first; index < newEnd; index++) changes.push({ kind: "added", text: after[index] });
  }
  for (let index = oldEnd; index < before.length; index++) changes.push({ kind: "context", text: before[index] });
  return changes;
}

function range(start: number, count: number): string {
  return count === 1 ? String(start) : `${count === 0 ? start - 1 : start},${count}`;
}

function fromReplacement(before: string, after: string, path: string | null): ToolDiff | null {
  const changes = alignChanges(sourceLines(before), sourceLines(after));
  const spans: Array<{ start: number; end: number }> = [];
  for (const [index, change] of changes.entries()) {
    if (change.kind === "context") continue;
    const start = Math.max(0, index - CONTEXT_LINES);
    const end = Math.min(changes.length, index + CONTEXT_LINES + 1);
    const previous = spans.at(-1);
    if (previous && start <= previous.end) previous.end = end;
    else spans.push({ start, end });
  }
  const lines: ToolDiffLine[] = [];
  let oldStart = 1;
  let newStart = 1;
  let cursor = 0;
  for (const { start, end } of spans) {
    // Between hunks all lines are unchanged, so both sides advance together.
    oldStart += start - cursor;
    newStart += start - cursor;
    const hunk = changes.slice(start, end);
    const oldCount = hunk.filter(line => line.kind !== "added").length;
    const newCount = hunk.filter(line => line.kind !== "removed").length;
    lines.push({ kind: "hunk", text: `@@ -${range(oldStart, oldCount)} +${range(newStart, newCount)} @@` });
    for (const change of hunk) {
      const prefix = change.kind === "added" ? "+" : change.kind === "removed" ? "-" : " ";
      const terminated = change.text.endsWith("\n");
      lines.push({ kind: change.kind, text: prefix + (terminated ? change.text.slice(0, -1) : change.text) });
      if (!terminated) lines.push({ kind: "note", text: "\\ No newline at end of file" });
    }
    oldStart += oldCount;
    newStart += newCount;
    cursor = end;
  }
  const file = path ?? "file";
  const text = [`--- ${file}`, `+++ ${file}`, ...lines.map(line => line.text), ""].join("\n");
  return summarize(path, lines, text);
}

export function extractToolDiff(name: string, parameters: string, result = ""): ToolDiff | null {
  if (!EDIT_TOOLS.has(canonicalToolName(name))) return null;
  const input = decode(parameters);
  if (typeof input === "string") return fromPatch(input, null) ?? fromPatch(result, null);
  const args = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const path = firstString(args.path, args.file_path, args.filePath)?.trim() || null;
  for (const patch of [args.patch, args.diff, result]) {
    if (typeof patch !== "string" || !patch) continue;
    const diff = fromPatch(patch, path);
    if (diff) return diff;
  }
  const before = firstString(args.old_string, args.oldText);
  const after = firstString(args.new_string, args.newText);
  return before !== undefined && after !== undefined ? fromReplacement(before, after, path) : null;
}
