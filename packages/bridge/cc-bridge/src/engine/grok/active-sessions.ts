import { execFileSync } from "node:child_process";

export type GrokActiveSessionRecord = {
  sessionId: string;
  pid: number;
};

export function scanGrokActiveSessionRecords(
  raw: string,
  isAlive: (pid: number) => boolean,
): GrokActiveSessionRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: GrokActiveSessionRecord[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { session_id?: unknown; sessionId?: unknown; pid?: unknown };
    const sessionId = String(rec.session_id ?? rec.sessionId ?? "").trim();
    const pid = typeof rec.pid === "number" ? rec.pid : Number(rec.pid);
    if (!sessionId || !Number.isInteger(pid) || pid <= 0) continue;
    if (!isAlive(pid) || seen.has(sessionId)) continue;
    seen.add(sessionId);
    out.push({ sessionId, pid });
  }
  return out;
}

export function scanGrokActiveSessions(
  raw: string,
  isAlive: (pid: number) => boolean,
): string[] {
  return scanGrokActiveSessionRecords(raw, isAlive).map((row) => row.sessionId);
}

export function grokCommandIsLeaderClient(command: string): boolean {
  const tokens = command.trim().split(/\s+/);
  if (tokens.includes("--no-leader")) return false;
  return tokens.includes("--leader");
}

export function classifyGrokActiveTui(
  records: Iterable<GrokActiveSessionRecord>,
  _commandForPid?: (pid: number) => string | null,
  _leaderClientPids: Iterable<number> = [],
): { leaderAttachedIds: string[]; exclusiveIds: string[] } {
  const leaderAttachedIds: string[] = [];
  const seen = new Set<string>();
  for (const row of records) {
    const sessionId = row.sessionId.trim();
    if (!sessionId || seen.has(sessionId)) continue;
    seen.add(sessionId);
    leaderAttachedIds.push(sessionId);
  }
  return { leaderAttachedIds, exclusiveIds: [] };
}

export function scanGrokLeaderClientPids(
  lsofOutput: string,
): number[] {
  const pids = new Set<number>();
  for (const line of lsofOutput.split("\n")) {
    const match = line.match(/^\S+\s+(\d+)\b/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

export function grokOccupancyInputs(
  loadedSessionIds: Iterable<string>,
  leaderAttachedTuiIds: Iterable<string>,
  exclusiveTuiIds: Iterable<string> = [],
): {
  tuiLiveSessionIds: string[];
  acpLoadedSessionIds: string[];
  leaderSessionIds: string[];
  foreignPagerSessionIds: string[];
} {
  const tuiLiveSessionIds = new Set<string>();
  const acpLoadedSessionIds = new Set<string>();
  const leaderSessionIds = new Set<string>();
  for (const id of loadedSessionIds) {
    const trimmed = id.trim();
    if (!trimmed) continue;
    acpLoadedSessionIds.add(trimmed);
    leaderSessionIds.add(trimmed);
  }
  for (const group of [leaderAttachedTuiIds, exclusiveTuiIds]) {
    for (const id of group) {
      const trimmed = id.trim();
      if (!trimmed) continue;
      tuiLiveSessionIds.add(trimmed);
      leaderSessionIds.add(trimmed);
    }
  }
  return {
    tuiLiveSessionIds: [...tuiLiveSessionIds],
    acpLoadedSessionIds: [...acpLoadedSessionIds],
    leaderSessionIds: [...leaderSessionIds],
    foreignPagerSessionIds: [],
  };
}

export function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readPidCommand(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const out = execFileSync("/bin/ps", ["-p", String(pid), "-o", "args="], {
      encoding: "utf8",
      timeout: 500,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}
