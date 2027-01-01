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
  /** How the CLI was started: "cli" for a window, "sdk-*" for `-p` and SDK runs. */
  entrypoint?: string;
  /** Process start (epoch ms) as recorded by the CLI. */
  startedAt?: number;
  /** The CLI's own activity ("busy", "idle", …) and when it last changed. */
  status?: string;
  statusUpdatedAt?: number;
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
    ...(typeof rec.entrypoint === "string" && rec.entrypoint ? { entrypoint: rec.entrypoint } : {}),
    ...(typeof rec.startedAt === "number" && Number.isFinite(rec.startedAt) && rec.startedAt > 0
      ? { startedAt: rec.startedAt }
      : {}),
    ...(typeof rec.status === "string" && rec.status ? { status: rec.status } : {}),
    ...(typeof rec.statusUpdatedAt === "number" && Number.isFinite(rec.statusUpdatedAt)
      ? { statusUpdatedAt: rec.statusUpdatedAt }
      : {}),
  };
}

/** A `claude -p` or SDK run also records kind "interactive", but it has no
 * window to type into and may never save a transcript. */
export function isProgramDrivenHarness(rec: HarnessSessionRecord): boolean {
  return rec.entrypoint?.startsWith("sdk-") === true;
}

export function harnessesToAdopt(
  live: HarnessSessionRecord[],
  hostedSessionIds: Set<string>,
): HarnessSessionRecord[] {
  const seen = new Set<string>();
  const out: HarnessSessionRecord[] = [];
  for (const rec of live) {
    if (isProgramDrivenHarness(rec)) continue;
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

/** Only a missing process proves an exit; a permission error does not. */
export function pidIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Every record of one session, dead processes included: a killed CLI leaves
 * its record behind, a clean exit removes it. */
export function harnessRecordsForSession(dir: string, sessionId: string): HarnessSessionRecord[] {
  return loadLiveHarnessSessions(dir, () => true).filter(record => record.sessionId === sessionId);
}
