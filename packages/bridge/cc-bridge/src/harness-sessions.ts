// Claude Code harness identity as recorded by the official CLI in
// ~/.claude/sessions/<pid>.json. The Nexting shell hosts the harness,
// not a particular model or official-cloud launch path.

import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type HarnessSessionRecord = {
  pid: number;
  sessionId: string;
  cwd?: string;
  kind?: string;
  /** Process start (epoch ms) as recorded by the CLI. */
  startedAt?: number;
};

export function parseHarnessSessionRecord(
  raw: unknown,
): HarnessSessionRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const pid = Number(rec.pid);
  const sessionId =
    typeof rec.sessionId === "string" ? rec.sessionId.trim() : "";
  if (!Number.isInteger(pid) || pid <= 0 || !sessionId) return null;
  if (typeof rec.kind === "string" && rec.kind && rec.kind !== "interactive")
    return null;
  return {
    pid,
    sessionId,
    cwd: typeof rec.cwd === "string" && rec.cwd ? rec.cwd : undefined,
    kind: typeof rec.kind === "string" ? rec.kind : undefined,
    ...(typeof rec.startedAt === "number" && Number.isFinite(rec.startedAt) && rec.startedAt > 0
      ? { startedAt: rec.startedAt }
      : {}),
  };
}

export function harnessesToAdopt(
  live: HarnessSessionRecord[],
  hostedSessionIds: Set<string>,
): HarnessSessionRecord[] {
  const seen = new Set<string>();
  const out: HarnessSessionRecord[] = [];
  for (const rec of live) {
    if (hostedSessionIds.has(rec.sessionId) || seen.has(rec.sessionId))
      continue;
    seen.add(rec.sessionId);
    out.push(rec);
  }
  return out;
}

export function defaultHarnessSessionsDir(home = os.homedir()): string {
  return path.join(home, ".claude", "sessions");
}

export function loadLiveHarnessSessions(
  dir: string,
  isPidAlive: (pid: number) => boolean,
): HarnessSessionRecord[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const live: HarnessSessionRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
    } catch {
      continue;
    }
    const rec = parseHarnessSessionRecord(raw);
    if (!rec || !isPidAlive(rec.pid)) continue;
    live.push(rec);
  }
  return live;
}
