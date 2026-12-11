import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { quotaModel, type QuotaModel, type Usage } from "./types.js";

type SessionUsage = { usage: Usage | null; incomplete: boolean; models?: QuotaModel[] };
type NativeTokens = {
  input?: unknown;
  output?: unknown;
  reasoning?: unknown;
  cache?: { read?: unknown; write?: unknown };
  total?: unknown;
};

const noUsage: SessionUsage = { usage: null, incomplete: true };
const usageBuckets = ["input", "cacheRead", "cacheWrite", "output"] as const;

// OpenCode 2 also books auxiliary calls such as title generation in this total.
const sessionTotal = `
  SELECT json_object(
    'input', tokens_input, 'output', tokens_output, 'reasoning', tokens_reasoning,
    'cache', json_object('read', tokens_cache_read, 'write', tokens_cache_write)
  ) AS tokens
  FROM session_v2 WHERE id = ?
`;

// In OpenCode 2 each model step has its own assistant message. In OpenCode 1 the
// receipt is a step-finish part. Both tables upsert by ID, so a repeated receipt
// contributes once, even if the first write did not have usage.
const sessionMessages = `
  SELECT CASE WHEN json_valid(data) THEN json_extract(data, '$.tokens') END AS tokens,
    CASE WHEN json_valid(data) THEN json_extract(data, '$.model.providerID') END AS provider,
    CASE WHEN json_valid(data) THEN json_extract(data, '$.model.id') END AS model
  FROM session_message
  WHERE session_id = ? AND type IN ('assistant', 'compaction')
`;
const stepParts = `
  SELECT CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.tokens') END AS tokens,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.providerID') END AS provider,
    CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.modelID') END AS model
  FROM message AS m
  LEFT JOIN part AS p ON p.message_id = m.id AND p.session_id = m.session_id
    AND CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.type') = 'step-finish' ELSE 1 END
  WHERE m.session_id = ?
    AND CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.role') = 'assistant' ELSE 1 END
`;

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function summarize(rows: ReadonlyArray<Record<string, SQLOutputValue>>): SessionUsage {
  const usage: Usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const models = new Map<string, QuotaModel>();
  let known = false;
  let incomplete = false;
  for (const row of rows) {
    const model = quotaModel(row.provider, row.model);
    if (model) models.set(JSON.stringify(model), model);
    let reported: NativeTokens | null;
    try {
      reported = typeof row.tokens === "string" ? JSON.parse(row.tokens) : null;
    } catch {
      incomplete = true;
      continue;
    }
    const input = tokenCount(reported?.input);
    const read = tokenCount(reported?.cache?.read);
    const write = tokenCount(reported?.cache?.write);
    const output = tokenCount(reported?.output);
    const reasoning = tokenCount(reported?.reasoning);
    const counts = [input, read, write, output, reasoning];
    const total = counts.reduce<number>((sum, count) => sum + (count ?? 0), 0);
    if (total === 0 || counts.includes(undefined) || (tokenCount(reported?.total) ?? 0) > total) {
      incomplete = true;
    }
    if (total > 0) known = true;
    usage.input += input ?? 0;
    usage.cacheRead += read ?? 0;
    usage.cacheWrite += write ?? 0;
    usage.output += (output ?? 0) + (reasoning ?? 0);
  }
  const summary = known ? { usage, incomplete } : noUsage;
  return models.size ? { ...summary, models: [...models.values()] } : summary;
}

function readOpenCodeV2(db: DatabaseSync, sessionId: string): SessionUsage {
  const steps = summarize(db.prepare(sessionMessages).all(sessionId));
  let session: SessionUsage;
  try {
    const row = db.prepare(sessionTotal).get(sessionId);
    session = row ? summarize([row]) : noUsage;
  } catch {
    // Earlier schemas can still supply the individual step receipts.
    return steps;
  }
  const known = steps.usage;
  const total = session.usage;
  if (total && (!known || usageBuckets.every(bucket => total[bucket] >= known[bucket]))) {
    return { ...steps, usage: total, incomplete: steps.incomplete || session.incomplete };
  }
  return { ...steps, usage: known, incomplete: true };
}

async function readDatabase(file: string, sessionId: string): Promise<SessionUsage | null> {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const tableExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
      if (tableExists.get("session_v2") && db.prepare("SELECT 1 FROM session_v2 WHERE id = ?").get(sessionId)) {
        return readOpenCodeV2(db, sessionId);
      }
      if (tableExists.get("session") && db.prepare("SELECT 1 FROM session WHERE id = ?").get(sessionId)) {
        return summarize(db.prepare(stepParts).all(sessionId));
      }
      return null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** Only read the fresh session returned by ACP session/new, using the child process's data directory. */
export async function readOpenCodeSessionUsage(env: NodeJS.ProcessEnv, cwd: string, sessionId: string): Promise<SessionUsage> {
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  const directory = path.resolve(cwd, env.XDG_DATA_HOME || path.join(home, ".local", "share"), "opencode");
  const usage = await readDatabase(path.join(directory, "opencode.db"), sessionId);
  if (usage) return usage;
  // Preview builds may keep a separate database alongside the default one.
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !/^opencode-[a-zA-Z0-9._-]+\.db$/.test(entry.name)) continue;
    const previewUsage = await readDatabase(path.join(directory, entry.name), sessionId);
    if (previewUsage) return previewUsage.models ? {
      ...previewUsage, models: previewUsage.models.map(model => ({ ...model, openCodeDatabase: entry.name })),
    } : previewUsage;
  }
  return noUsage;
}
