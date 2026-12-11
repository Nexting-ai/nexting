import { constants } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { quotaModel, type QuotaModel, type Usage } from "./types.js";

const buckets = ["input", "cacheRead", "cacheWrite", "output"] as const;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const noUsage = { usage: null, incomplete: true } as const;

type JournalUsage = { usage: Usage | null; incomplete: boolean; models?: QuotaModel[] };
type Receipt = { counts: Partial<Usage>; total?: number; conflicting: boolean };

function resolvePiPath(value: string, cwd: string, home: string): string {
  const expanded = /^~[/\\]/.test(value) ? path.join(home, value.slice(2)) : value === "~" ? home : value;
  return path.resolve(cwd, expanded);
}

async function configuredSessionDir(file: string): Promise<string | null | undefined> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 256 * 1024) return undefined;
    const settings: unknown = JSON.parse(await readFile(file, "utf8"));
    if (isRecord(settings) && Object.hasOwn(settings, "sessionDir")) {
      return typeof settings.sessionDir === "string" ? settings.sessionDir : null;
    }
  } catch { /* Pi can run with its default settings when the file is absent. */ }
}

export async function piSessionDirectory(env: NodeJS.ProcessEnv, cwd: string): Promise<string> {
  const home = (process.platform === "win32" ? env.USERPROFILE ?? env.HOME : env.HOME) || homedir();
  const agentDir = resolvePiPath(env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent"), cwd, home);
  if (env.PI_CODING_AGENT_SESSION_DIR) return resolvePiPath(env.PI_CODING_AGENT_SESSION_DIR, cwd, home);

  const project = await configuredSessionDir(path.join(cwd, ".pi", "settings.json"));
  const configured = project === undefined ? await configuredSessionDir(path.join(agentDir, "settings.json")) : project;
  if (configured) return resolvePiPath(configured, cwd, home);

  const workdirKey = cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
  return path.join(agentDir, "sessions", `--${workdirKey}--`);
}

const rawTotal = (counts: Partial<Usage>): number => buckets.reduce((sum, name) => sum + (counts[name] ?? 0), 0);
const complete = (receipt: Receipt, sum = rawTotal(receipt.counts)): boolean =>
  sum > 0 && !receipt.conflicting && buckets.every(name => receipt.counts[name] !== undefined) &&
  (receipt.total === undefined || receipt.total === sum);

function mergeReceipt(receipts: Map<string, Receipt>, id: string, value: unknown): void {
  const incoming: Receipt = { counts: {}, conflicting: false };
  if (isRecord(value)) {
    for (const name of buckets) {
      const count = value[name];
      if (isCount(count)) incoming.counts[name] = count;
    }
    if (isCount(value.totalTokens)) incoming.total = value.totalTokens;
  }
  const receipt = receipts.get(id);
  // When a response was first recorded with missing counters, use its completed copy.
  const incomingComplete = complete(incoming);
  if (!receipt || (incomingComplete && !complete(receipt))) {
    receipts.set(id, incoming);
    return;
  }
  if (!incomingComplete && complete(receipt)) return;

  for (const name of buckets) {
    const count = incoming.counts[name], prior = receipt.counts[name];
    if (count === undefined) continue;
    if (prior === undefined) receipt.counts[name] = count;
    else if (prior !== count) receipt.conflicting = true;
  }
  if (incoming.total !== undefined) {
    if (receipt.total === undefined) receipt.total = incoming.total;
    else if (receipt.total !== incoming.total) receipt.conflicting = true;
  }
}

function summarize(receipts: ReadonlyMap<string, Receipt>, incomplete: boolean): JournalUsage {
  const usage: Usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let known = false;
  for (const receipt of receipts.values()) {
    let sum = 0;
    for (const name of buckets) {
      const count = receipt.counts[name] ?? 0;
      usage[name] += count;
      sum += count;
    }
    if (sum > 0) known = true;
    if (!complete(receipt, sum)) incomplete = true;
  }
  return known ? { usage, incomplete } : noUsage;
}

/** Read the fresh session returned by session/new. ACP context usage is not a billable token total. */
export async function readPiJournalUsage(directory: string, cwd: string, sessionId: string): Promise<JournalUsage> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(sessionId)) return noUsage;
  const receipts = new Map<string, Receipt>();
  const models = new Map<string, QuotaModel>();
  let incomplete = false;
  try {
    const suffix = `_${sessionId}.jsonl`;
    const candidates = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith(suffix));
    if (candidates.length !== 1) return noUsage;
    const handle = await open(path.join(directory, candidates[0].name),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!(await handle.stat()).isFile()) return noUsage;
      const stream = handle.createReadStream({ autoClose: false, encoding: "utf8" });
      try {
        let firstLine = true;
        for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
          let entry: unknown;
          try { entry = JSON.parse(line); } catch {
            if (firstLine) return noUsage;
            incomplete = true;
            continue;
          }
          if (firstLine) {
            if (!isRecord(entry) || entry.type !== "session" || entry.id !== sessionId || entry.cwd !== cwd) return noUsage;
            firstLine = false;
            continue;
          }
          if (!isRecord(entry)) {
            incomplete = true;
            continue;
          }
          const message = isRecord(entry.message) ? entry.message : undefined;
          const assistant = entry.type === "message" && message?.role === "assistant";
          const extra = entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary";
          const toolUsage = entry.type === "message" && message?.role === "toolResult" && message.usage != null;
          if (!assistant && !extra && !toolUsage) continue;
          if (assistant) {
            const model = quotaModel(message?.provider, message?.model);
            if (model) models.set(JSON.stringify(model), model);
          }

          const responseId = assistant && typeof message?.responseId === "string" ? message.responseId : undefined;
          const id = responseId
            ? `response:${JSON.stringify([message?.provider, responseId])}`
            : typeof entry.id === "string" && entry.id ? `entry:${entry.id}` : undefined;
          if (!id) incomplete = true;
          else mergeReceipt(receipts, id, extra ? entry.usage : message?.usage);
        }
      } finally { stream.destroy(); }
    } finally { await handle.close(); }
  } catch { incomplete = true; }
  const summary = summarize(receipts, incomplete);
  return models.size ? { ...summary, models: [...models.values()] } : summary;
}
