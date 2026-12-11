import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { Decompress } from "fzstd";
import type { Usage } from "./types.js";

type JournalUsage = { usage: Usage | null; incomplete: boolean };
type ProviderUsage = {
  inputTokens?: unknown;
  cacheReadTokens?: unknown;
  cacheWriteTokens?: unknown;
  outputTokens?: unknown;
  totalTokens?: unknown;
};
type JournalEvent = {
  type?: string;
  id?: string;
  seq?: number;
  data?: {
    turn?: number | string;
    step?: number | string;
    childId?: string;
    usage?: ProviderUsage;
    stream?: { type?: string; chunk?: { type?: string; usage?: ProviderUsage } }[];
  };
};

const noUsage: JournalUsage = { usage: null, incomplete: true };
const buckets = ["input", "cacheRead", "cacheWrite", "output"] as const;
const emptyUsage = (): Usage => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const validId = (id: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id);

export function dshDataDir(env: NodeJS.ProcessEnv, cwd: string): string {
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  const configured = env.DSH_HOME?.trim();
  return path.resolve(cwd, configured?.startsWith("~/")
    ? path.join(home, configured.slice(2))
    : configured || path.join(home, ".dsh"));
}

function readUsage(report: ProviderUsage | undefined): JournalUsage {
  const input = report?.inputTokens, read = report?.cacheReadTokens;
  const write = report?.cacheWriteTokens, output = report?.outputTokens;
  const usage = {
    input: isCount(input) ? input : 0,
    cacheRead: isCount(read) ? read : 0,
    cacheWrite: isCount(write) ? write : 0,
    output: isCount(output) ? output : 0,
  };
  const sum = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
  if (!sum) return noUsage;
  const total = report?.totalTokens;
  const invalidCache = [read, write].some(value => value != null && !isCount(value));
  const unknownCache = (read == null || write == null) && total !== sum;
  return {
    usage,
    incomplete: !isCount(input) || !isCount(output) || invalidCache || unknownCache || (total != null && total !== sum),
  };
}

function addUsage(target: Usage, receipt: Usage | null): void {
  if (receipt) for (const bucket of buckets) target[bucket] += receipt[bucket];
}

function preferredReceipt(previous: JournalUsage | undefined, next: JournalUsage): JournalUsage {
  if (!previous?.usage || (previous.incomplete && !next.incomplete)) return next;
  if (previous.incomplete && next.usage) {
    const usage = emptyUsage();
    for (const bucket of buckets) usage[bucket] = Math.max(previous.usage[bucket], next.usage[bucket]);
    return { usage, incomplete: true };
  }
  return previous;
}

function streamUsage(stream: NonNullable<JournalEvent["data"]>["stream"]): ProviderUsage | undefined {
  if (!Array.isArray(stream)) return;
  for (let index = stream.length - 1; index >= 0; index--) {
    const item = stream[index];
    if (item?.type === "chunk" && item.chunk?.type === "usage") return item.chunk.usage;
  }
}

function isStepId(value: unknown): value is number | string {
  return isCount(value) || (typeof value === "string" && value.length > 0);
}

async function* journalBytes(file: string): AsyncGenerator<Uint8Array> {
  const source = createReadStream(file, { highWaterMark: 16 * 1024 });
  if (!file.endsWith(".zstd")) {
    yield* source;
    return;
  }
  const decoded: Uint8Array[] = [];
  const decoder = new Decompress(chunk => decoded.push(chunk));
  for await (const chunk of source) {
    try { decoder.push(chunk); }
    finally { yield* decoded; decoded.length = 0; }
  }
  try { decoder.push(new Uint8Array(), true); }
  finally { yield* decoded; }
}

async function findJournal(workspaces: readonly string[], id: string): Promise<string | null> {
  if (!validId(id)) return null;
  let directory: string | undefined;
  for (const workspace of workspaces) {
    const candidate = path.join(workspace, id);
    const stats = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!stats?.isDirectory()) continue;
    if (directory) return null;
    directory = candidate;
  }
  if (!directory) return null;
  const generations = (await readdir(directory, { withFileTypes: true })).flatMap(entry => {
    const version = entry.isFile() && /^session\.v(\d+)\.jsonl(?:\.zstd)?$/.exec(entry.name);
    return version ? [{ version: Number(version[1]), name: entry.name }] : [];
  }).sort((a, b) => b.version - a.version);
  const [current, other] = generations;
  return current && current.version !== other?.version ? path.join(directory, current.name) : null;
}

async function readJournal(file: string, id: string, subtotal: Usage, children: Set<string>): Promise<boolean> {
  const input = Readable.from(journalBytes(file));
  const replies = new Map<string, JournalUsage>();
  const steps = new Set<string>(), settled = new Set<string>();
  let incomplete = false, header = false, turnEnded = false;
  let lastSequence = -1;
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as JournalEvent;
      if (!header) {
        if (event.type !== "session" || event.id !== id) return true;
        header = true;
        continue;
      }
      if (!isCount(event.seq)) { incomplete = true; continue; }
      if (event.seq <= lastSequence) continue;
      if (lastSequence >= 0 && event.seq !== lastSequence + 1) incomplete = true;
      lastSequence = event.seq;
      const { type, data } = event;
      if (type === "turn/start") turnEnded = false;
      if (type === "turn/end") turnEnded = true;
      if (type === "subagent/catalog" && typeof data?.childId === "string") children.add(data.childId);
      if (type === "session/title-llm-request") {
        const receipt = readUsage(data?.usage);
        addUsage(subtotal, receipt.usage);
        incomplete ||= receipt.incomplete;
      }
      if (type !== "step/start" && type !== "step/end" && type !== "assistant/attempt" && type !== "assistant/message") continue;
      const turn = data?.turn, step = data?.step;
      if (!isStepId(turn) || !isStepId(step)) { incomplete = true; continue; }
      const key = JSON.stringify([turn, step]);
      steps.add(key);
      if (type === "step/start" || type === "step/end") continue;
      settled.add(key);
      const receipt = preferredReceipt(readUsage(data?.usage), readUsage(streamUsage(data?.stream)));
      if (type === "assistant/message") {
        replies.set(key, preferredReceipt(replies.get(key), receipt));
      } else {
        // Each durable attempt event is a separate provider request. The event sequence removes repeated records.
        addUsage(subtotal, receipt.usage);
        incomplete ||= receipt.incomplete;
      }
    }
  } catch {
    incomplete = true;
  } finally {
    input.destroy();
  }
  for (const receipt of replies.values()) {
    addUsage(subtotal, receipt.usage);
    incomplete ||= receipt.incomplete;
  }
  return incomplete || !header || !turnEnded || [...steps].some(key => !settled.has(key));
}

/** Read only the native session created for this dispatch and the children recorded by that session. */
export async function readDshSessionUsage(home: string, id: string): Promise<JournalUsage> {
  const root = path.join(home, "sessions");
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const workspaces = entries.filter(entry => entry.isDirectory()).map(entry => path.join(root, entry.name));
  const subtotal = emptyUsage();
  const sessions = new Set([id]);
  let incomplete = false;
  for (const sessionId of sessions) {
    const journal = await findJournal(workspaces, sessionId).catch(() => null);
    const missing = journal ? await readJournal(journal, sessionId, subtotal, sessions) : true;
    incomplete ||= missing;
  }
  return buckets.some(bucket => subtotal[bucket] > 0) ? { usage: subtotal, incomplete } : noUsage;
}
