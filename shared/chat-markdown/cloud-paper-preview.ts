export const CLOUD_PREVIEW_EVENT = "nexting:cloud-preview";
export const CLOUD_PREVIEW_SESSION_LIMIT = 8;
const SEED_BYTE_LIMIT = 24_000;
const MESSAGE_LIMIT = 6;
const TEXT_LIMIT = 240;
const COMPUTER_LIMIT = 80;
const ENGINES = ["cc", "codex", "cursor", "grok"] as const;

export type CloudPaperEngine = typeof ENGINES[number];
export type CloudPaperComposerPreview = { computer: string | null; engines: CloudPaperEngine[] };
export type CloudPaperPreview = {
  sessionId: string;
  empty: boolean;
  messages: Array<{ role: "user" | "assistant"; text: string }>;
  composer?: CloudPaperComposerPreview;
};
export type CloudPreviewSeed = {
  selected: string | null;
  bySession: Record<string, CloudPaperPreview>;
  composer?: CloudPaperComposerPreview;
};

const encoder = new TextEncoder();
export const previewByteLength = (value: string) => encoder.encode(value).length;

export function cloudPreviewSessionId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && value.trim() === value
    && !value.startsWith("nc-") && !/[\x00-\x1f\x7f<>]|:\/\/|^www\./i.test(value) && previewByteLength(value) <= 512;
}

/** Keep only text for the silhouette. Remove addresses and recognizable credentials before clipping. */
export function cloudPreviewText(value: string, limit = TEXT_LIMIT): string {
  const plain = value.slice(0, 8192)
    .replace(/<[^>]*(?:>|$)/g, " ").replace(/>/g, " ")
    .replace(/(!?\[[^\]\n]*\])\((?:\\.|[^)\n])*\)/g, "$1")
    .replace(/\b(?:[a-z][a-z\d+.-]*:\/\/|(?:data|blob|file|mailto|tel|javascript):|www\.)[^\s<>"'`]+/gi, " ")
    .replace(/(?:\bhttps?%3a%2f%2f|(?:^|\s)\/\/)[^\s<>"'`]+/gi, " ")
    .replace(/\b(?:[\w.+-]+@(?:[\da-z-]+\.)+[a-z]{2,}|(?:[\da-z-]+\.)+(?:com|net|org|ai|io|dev|app|edu|gov|cn)\b|(?:\d{1,3}\.){3}\d{1,3})(?:[:/?#][^\s<>"'`]*)?/gi, " ")
    .replace(/\b(?:authorization["']?\s*[:=]\s*["']?)?(?:bearer|basic)\s+[\w.+/=-]+/gi, " ")
    .replace(/\b(?:[\w-]*(?:token|secret|api[_-]?key|password|signature)|x-amz-[\w-]+)["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, " ")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]+|\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?|[A-Za-z\d_+/=-]{32,}/g, " ")
    .replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");
  return [...plain.trim()].slice(0, limit).join("").trimEnd();
}

export function makeCloudPaperPreview(
  sessionId: string,
  rows: readonly { role: string; content: string }[],
  composer?: CloudPaperComposerPreview,
): CloudPaperPreview | undefined {
  if (!cloudPreviewSessionId(sessionId)) return;
  const messages: CloudPaperPreview["messages"] = [];
  for (let index = rows.length - 1; index >= 0 && messages.length < MESSAGE_LIMIT; index--) {
    const { role, content } = rows[index];
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") continue;
    const text = cloudPreviewText(content);
    if (text) messages.push({ role, text });
  }
  return { sessionId, empty: rows.length === 0, messages: messages.reverse(), ...(composer ? { composer } : {}) };
}

export function makeCloudComposerPreview(computer: string | null, engines: CloudPaperEngine[]): CloudPaperComposerPreview {
  const name = computer && cloudPreviewText(computer, COMPUTER_LIMIT);
  return { computer: name || null, engines: [...new Set(engines)] };
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOnly(record: Record<string, unknown>, keys: string[]) {
  return Object.keys(record).every(key => keys.includes(key));
}

function safeText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit * 2
    && cloudPreviewText(value, limit) === value;
}

function parseComposer(raw: unknown): CloudPaperComposerPreview | null {
  if (!plainRecord(raw) || !hasOnly(raw, ["computer", "engines"])
    || (raw.computer !== null && !safeText(raw.computer, COMPUTER_LIMIT))
    || !Array.isArray(raw.engines) || raw.engines.length > ENGINES.length) return null;
  const engines: CloudPaperEngine[] = [];
  for (const id of raw.engines) {
    if (!ENGINES.some(engine => id === engine) || engines.includes(id)) return null;
    engines.push(id);
  }
  return { computer: raw.computer, engines };
}

export function parseCloudPaperPreview(raw: unknown): CloudPaperPreview | null {
  if (!plainRecord(raw) || !hasOnly(raw, ["sessionId", "empty", "messages", "composer"])
    || !cloudPreviewSessionId(raw.sessionId) || typeof raw.empty !== "boolean"
    || !Array.isArray(raw.messages) || raw.messages.length > MESSAGE_LIMIT
    || (raw.empty && raw.messages.length > 0)) return null;
  const messages: CloudPaperPreview["messages"] = [];
  for (const row of raw.messages) {
    if (!plainRecord(row) || !hasOnly(row, ["role", "text"]) || (row.role !== "user" && row.role !== "assistant")
      || !safeText(row.text, TEXT_LIMIT)) return null;
    messages.push({ role: row.role, text: row.text });
  }
  const composer = raw.composer === undefined ? undefined : parseComposer(raw.composer);
  if (composer === null) return null;
  return { sessionId: raw.sessionId, empty: raw.empty, messages, ...(composer ? { composer } : {}) };
}

export function parseCloudPreviewSeed(raw: unknown): CloudPreviewSeed | null {
  if (!plainRecord(raw) || !hasOnly(raw, ["bySession", "selected", "composer"])
    || (raw.selected !== null && !cloudPreviewSessionId(raw.selected)) || !plainRecord(raw.bySession)) return null;
  const entries = Object.entries(raw.bySession);
  if (entries.length > CLOUD_PREVIEW_SESSION_LIMIT) return null;
  const previews: Array<[string, CloudPaperPreview]> = [];
  for (const [id, value] of entries) {
    const preview = parseCloudPaperPreview(value);
    if (!preview || preview.sessionId !== id) return null;
    previews.push([id, preview]);
  }
  const composer = raw.composer === undefined ? undefined : parseComposer(raw.composer);
  if (composer === null) return null;
  const seed = { selected: raw.selected, bySession: Object.fromEntries(previews), ...(composer ? { composer } : {}) };
  return previewByteLength(JSON.stringify(seed)) <= SEED_BYTE_LIMIT ? seed : null;
}

export function cloudPreviewForSession(seed: CloudPreviewSeed | null, selected: string | null | undefined) {
  const id = selected ?? seed?.selected;
  return seed && id && Object.prototype.hasOwnProperty.call(seed.bySession, id) ? seed.bySession[id] : undefined;
}
