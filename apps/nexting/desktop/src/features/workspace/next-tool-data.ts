import { canonicalToolName, isTodoTool, jsonObject } from "./tool-presentation";
import type { PaperRow } from "./workspace-model";

export function nextTodoItems(row: PaperRow): { content: string; status: string }[] | null {
  if (row.role !== "tool" || !isTodoTool(row.name ?? "")) return null;
  const args = jsonObject(row.parameters ?? "");
  const items = args?.todos ?? args?.plan;
  if (!Array.isArray(items)) return null;
  const todos = [];
  for (const item of items) {
    const content: unknown = item?.content ?? item?.step;
    const status: unknown = item?.status;
    // Dropping one malformed item would also change the displayed completion ratio.
    if (typeof content !== "string" || !content.trim() || typeof status !== "string" || !status.trim()) return null;
    todos.push({ content, status });
  }
  return todos;
}

function fileKind(row: PaperRow): "find" | "read" | null {
  if (row.role !== "tool" || row.assistantFileList) return null;
  switch (canonicalToolName(row.name ?? "")) {
    case "glob": return "find";
    case "read":
    case "read_file":
    case "file_read": return "read";
    default: return null;
  }
}

export function nextFileCounts(row: PaperRow) {
  const calls = row.toolCalls;
  if (row.role !== "tool" || !calls || calls.length < 2 || (row.count ?? calls.length) !== calls.length) return null;
  const counts = { find: 0, read: 0 };
  for (const call of calls) {
    const kind = fileKind(call);
    if (!kind || call.toolCalls || (call.count ?? 1) !== 1) return null;
    counts[kind]++;
  }
  return counts;
}

function readPath(row: PaperRow): string {
  const args = jsonObject(row.parameters ?? "");
  const path = args?.file_path ?? args?.path ?? args?.filePath;
  return typeof path === "string" ? path.trim().replaceAll("\\", "/").replace(/\/+$/, "") : "";
}

function* pathLabels(path: string) {
  let from = path.lastIndexOf("/") + 1;
  while (from > 0) {
    yield path.slice(from);
    from = from === 1 ? 0 : path.lastIndexOf("/", from - 2) + 1;
  }
  yield path;
}

// Index the expanded group once. Repeated reads of one path share a label.
export function nextReadTargets(rows: readonly PaperRow[]): Map<string, string> {
  const paths = new Map<string, string>();
  for (const row of rows) {
    if (fileKind(row) === "read") paths.set(row.id, readPath(row));
  }
  const suffixes = new Map<string, number>();
  for (const path of new Set(paths.values())) {
    for (const suffix of pathLabels(path)) {
      suffixes.set(suffix, (suffixes.get(suffix) ?? 0) + 1);
    }
  }
  for (const [id, path] of paths) {
    for (const suffix of pathLabels(path)) {
      if (suffixes.get(suffix) !== 1) continue;
      paths.set(id, suffix);
      break;
    }
  }
  return paths;
}

function validPath(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || /[\r\n{}"<>]|:\/\//.test(value)) return false;
  const path = value.replace(/^[A-Za-z]:[\\/]/, "");
  // A diagnostic containing a path isn't itself a match. Only count
  // recognizable listings; ambiguous names stay in the original record.
  return !path.includes(":") && !/\s/.test(path.split(/[\\/]/, 1)[0])
    && (/[\\/]\S/.test(value) || /^\S+\.[\w-]+$/u.test(value));
}

function globPaths(row: PaperRow): string[] | null {
  const raw = row.result?.trim();
  if (!raw || row.toolStatus !== "completed" || row.failed || row.error) return null;
  if (raw === "No files found") return [];
  // Native glob may append a truncation notice to a sampled page. Do not
  // present a count unless the entire result is recognizable as a listing.
  if (/…|\.\.\.|\(Showing \d+ of \d+ paths|\btruncated\b/i.test(raw)) return null;
  if (raw.startsWith("[")) {
    try {
      const list: unknown = JSON.parse(raw);
      return Array.isArray(list) && list.every(validPath) ? list : null;
    } catch {
      return null;
    }
  }
  const lines = raw.split(/\r?\n/).map((line) => line.trim());
  return lines.every(validPath) ? lines : null;
}

export function nextListingCount(row: PaperRow): number | null {
  return row.assistantFileList ? globPaths(row)?.length ?? null : null;
}

export function nextFileDetail(row: PaperRow, targets?: ReadonlyMap<string, string>):
  { kind: "find" | "read"; target: string; matches: number | null } | null {
  const kind = fileKind(row);
  if (!kind) return null;
  if (kind === "read") {
    const target = targets?.get(row.id) ?? readPath(row).split("/").pop() ?? "";
    return { kind, target, matches: null };
  }
  const args = jsonObject(row.parameters ?? "");
  const paths = globPaths(row);
  const target = paths?.length === 1 ? paths[0].split(/[\\/]/).pop() : args?.pattern ?? args?.query;
  return { kind, target: typeof target === "string" ? target : "", matches: paths?.length ?? null };
}
