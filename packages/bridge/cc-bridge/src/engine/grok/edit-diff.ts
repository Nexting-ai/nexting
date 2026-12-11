export type GrokEditLineKind = "eq" | "del" | "ins" | "gap";

export type GrokEditLine = {
  kind: GrokEditLineKind;
  text: string;
  oldNo?: number;
  newNo?: number;
};

const HUNK_SEPARATOR = "…";
const CONTEXT = 1;
const LCS_CELL_CAP = 400_000;

function splitLines(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

export function grokLineDiff(oldText: string, newText: string): GrokEditLine[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (a.length * b.length > LCS_CELL_CAP) {
    const out: GrokEditLine[] = [];
    a.forEach((text, i) => out.push({ kind: "del", text, oldNo: i + 1 }));
    b.forEach((text, i) => out.push({ kind: "ins", text, newNo: i + 1 }));
    return out;
  }
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        a[i] === b[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: GrokEditLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "eq", text: a[i], oldNo: i + 1, newNo: j + 1 });
      i += 1;
      j += 1;
      continue;
    }
    if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ kind: "del", text: a[i], oldNo: i + 1 });
      i += 1;
    } else {
      out.push({ kind: "ins", text: b[j], newNo: j + 1 });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ kind: "del", text: a[i], oldNo: i + 1 });
    i += 1;
  }
  while (j < m) {
    out.push({ kind: "ins", text: b[j], newNo: j + 1 });
    j += 1;
  }
  return out;
}

export function grokCompressEditLines(
  lines: GrokEditLine[],
  context = CONTEXT,
): GrokEditLine[] {
  const out: GrokEditLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]?.kind !== "eq") {
      out.push(lines[i]!);
      i += 1;
      continue;
    }
    let j = i;
    while (j < lines.length && lines[j]?.kind === "eq") j += 1;
    const run = lines.slice(i, j);
    const keep = context * 2 + 1;
    if (run.length <= keep) {
      out.push(...run);
    } else {
      out.push(...run.slice(0, context));
      out.push({ kind: "gap", text: HUNK_SEPARATOR });
      out.push(...run.slice(run.length - context));
    }
    i = j;
  }
  return out;
}

function padNo(n: number | undefined, width: number): string {
  if (!n) return " ".repeat(width);
  return String(n).padStart(width, " ");
}

export function grokFormatEditLines(lines: GrokEditLine[]): string {
  const nums = lines.flatMap((line) => [line.newNo ?? 0, line.oldNo ?? 0]);
  const width = Math.max(1, ...nums.map((n) => String(n).length));
  return lines
    .map((line) => {
      if (line.kind === "gap") return HUNK_SEPARATOR;
      const mark = line.kind === "del" ? "-" : line.kind === "ins" ? "+" : " ";
      const no = line.kind === "del" ? line.oldNo : line.newNo ?? line.oldNo;
      return `${mark}${padNo(no, width)}  ${line.text}`;
    })
    .join("\n");
}

export function grokFormatEditBlock(
  title: string,
  oldText: string,
  newText: string,
): string {
  const body = grokFormatEditLines(
    grokCompressEditLines(grokLineDiff(oldText, newText)),
  );
  return body ? `${title}\n${body}` : title;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function firstDiff(update: Record<string, unknown>): {
  path?: string;
  oldText: string;
  newText: string;
} | null {
  const content = update.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      const rec = asRecord(item);
      if (!rec || rec.type !== "diff") continue;
      return {
        path: typeof rec.path === "string" ? rec.path : undefined,
        oldText: typeof rec.oldText === "string" ? rec.oldText : "",
        newText: typeof rec.newText === "string" ? rec.newText : "",
      };
    }
  }
  const raw = asRecord(update.rawInput);
  if (raw && (raw.old_string || raw.new_string || raw.oldText || raw.newText)) {
    return {
      path: typeof raw.file_path === "string" ? raw.file_path : undefined,
      oldText: String(raw.old_string ?? raw.oldText ?? ""),
      newText: String(raw.new_string ?? raw.newText ?? ""),
    };
  }
  return null;
}

export function grokEditTitle(update: Record<string, unknown>): string {
  if (typeof update.title === "string" && update.title.trim()) {
    return update.title.trim();
  }
  const diff = firstDiff(update);
  const path = diff?.path?.trim();
  return path ? `Edit \`${path}\`` : "Edit";
}

export function grokIsEditUpdate(update: Record<string, unknown>): boolean {
  if (update.kind === "edit") return true;
  const meta = asRecord(update._meta);
  const tool = asRecord(meta?.["x.ai/tool"]);
  if (tool?.kind === "edit" || tool?.label === "Edit") return true;
  const title = typeof update.title === "string" ? update.title : "";
  return /^edit\s+`/i.test(title.trim());
}

export function grokEditTextFromUpdate(
  update: Record<string, unknown>,
): string | null {
  if (!grokIsEditUpdate(update)) return null;
  const title = grokEditTitle(update);
  const diff = firstDiff(update);
  if (!diff || (diff.oldText === "" && diff.newText === "")) return title;
  return grokFormatEditBlock(title, diff.oldText, diff.newText);
}
