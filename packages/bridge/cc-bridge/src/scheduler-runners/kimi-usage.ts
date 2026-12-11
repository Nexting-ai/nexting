import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Usage } from "./types.js";

export function kimiDataDir(env: NodeJS.ProcessEnv, cwd: string): string {
  const home = (process.platform === "win32" ? env.USERPROFILE ?? env.HOME : env.HOME) || homedir();
  const dir = env.KIMI_CODE_HOME || path.join(home, ".kimi-code");
  return path.resolve(cwd, /^~[/\\]/.test(dir) ? path.join(home, dir.slice(2)) : dir);
}

async function findSession(root: string, id: string): Promise<string | null> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) return null;
  if (!(await lstat(root)).isDirectory()) return null;
  let match: string | null = null;
  for (const bucket of await readdir(root, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue;
    const candidate = path.join(root, bucket.name, id);
    const entry = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!entry?.isDirectory()) continue;
    if (match) return null;
    match = candidate;
  }
  return match;
}

type JournalUsage = { usage: Usage | null; incomplete: boolean };
type JournalRequest = { alias?: string; model?: string; step?: string };
type JournalEvent = { type?: string; turnId?: string; step?: number; usage?: unknown };
type JournalRecord = JournalEvent & {
  event?: JournalEvent; agentId?: string; time?: number; kind?: string; model?: string;
  usageScope?: string; modelAlias?: string; turnStep?: string;
};

const tokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

async function readAgentJournal(file: string, agentId: string, receipts: Map<string, Usage>): Promise<boolean> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const pending: Record<"turn" | "session", JournalRequest[]> = { turn: [], session: [] };
  const seen = new Set<string>();
  const stepsWithoutUsage = new Set<string>();
  const stepsWithReceipts = new Set<string>();
  let incomplete = false;
  let completedSteps = 0;
  let turnReceipts = 0;
  try {
    if (!(await handle.stat()).isFile()) return false;
    const stream = handle.createReadStream({ autoClose: false, encoding: "utf8" });
    try {
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        if (!line.includes('"llm.request"') && !line.includes('"usage.record"') && !line.includes('"step.end"')) continue;
        let record: JournalRecord | null;
        try { record = JSON.parse(line); } catch { incomplete = true; continue; }
        if (record?.type === "llm.request") {
          const scope = record.kind === "compaction" ? "session" : "turn";
          pending[scope].push({ alias: record.modelAlias, model: record.model, step: record.turnStep });
        }
        const event = record?.type === "context.append_loop_event" ? record.event : record;
        if (event?.type === "step.end") {
          if (event.usage != null) completedSteps++;
          else if (event.turnId != null && tokenCount(event.step)) stepsWithoutUsage.add(`${event.turnId}.${event.step}`);
          else incomplete = true;
        }
        if (record?.type !== "usage.record") continue;
        const raw = record.usage as { inputOther?: unknown; inputCacheRead?: unknown; inputCacheCreation?: unknown; output?: unknown } | null;
        const counts = [raw?.inputOther, raw?.inputCacheRead, raw?.inputCacheCreation, raw?.output];
        const [input, cacheRead, cacheWrite, output] = counts.map(count => tokenCount(count) ? count : 0);
        if (!tokenCount(record.time) || typeof record.model !== "string" || input + cacheRead + cacheWrite + output === 0) {
          incomplete = true;
          continue;
        }
        if (!counts.every(tokenCount)) incomplete = true;
        // A fork can copy a receipt into another agent journal. Kimi's journal does not identify the request.
        const key = JSON.stringify([record.agentId ?? agentId, record.time, record.model, ...counts]);
        receipts.set(key, { input, cacheRead, cacheWrite, output });
        if (seen.has(key)) continue;
        seen.add(key);
        const scope = record.usageScope === "session" ? "session" : "turn";
        if (scope === "turn") turnReceipts++;
        const queue = pending[scope];
        let index = queue.findIndex(request => request.alias === record.model || request.model === record.model);
        if (index < 0) index = queue.findIndex(request => request.alias === undefined && request.model === undefined);
        if (index >= 0) {
          const [request] = queue.splice(index, 1);
          if (scope === "turn" && request.step) stepsWithReceipts.add(request.step);
        }
      }
    } finally {
      stream.destroy();
    }
  } finally {
    await handle.close();
  }
  // An interrupted step may omit usage even though that model request already produced a receipt.
  return !incomplete && completedSteps <= turnReceipts && !pending.turn.length && !pending.session.length &&
    [...stepsWithoutUsage].every(step => stepsWithReceipts.has(step));
}

/** Read only the fresh ACP session created for this run. Counts come from usage.record, including compaction. */
export async function readKimiJournalUsage(home: string, sessionId: string): Promise<JournalUsage> {
  const receipts = new Map<string, Usage>();
  let incomplete = false;
  try {
    const session = await findSession(path.join(home, "sessions"), sessionId);
    if (session) {
      const agents = path.join(session, "agents");
      if ((await lstat(agents)).isDirectory()) {
        for (const entry of await readdir(agents, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const complete = await readAgentJournal(path.join(agents, entry.name, "wire.jsonl"), entry.name, receipts).catch(() => false);
          if (!complete) incomplete = true;
        }
      }
    }
  } catch {
    incomplete = true;
  }
  if (!receipts.size) return { usage: null, incomplete: true };
  const usage: Usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const receipt of receipts.values()) {
    usage.input += receipt.input;
    usage.cacheRead += receipt.cacheRead;
    usage.cacheWrite += receipt.cacheWrite;
    usage.output += receipt.output;
  }
  return { usage, incomplete };
}
