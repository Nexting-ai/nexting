import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);

export const CURSOR_PERIOD_USAGE_URL =
  "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";

export type CursorUsageWindow = {
  remainingCents: number | null;
  limitCents: number | null;
  usedPercent: number;
  remainingPercent: number;
  resetsAt: number | null;
};

export type CursorUsageResult = {
  window: CursorUsageWindow | null;
  error?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)));
}

function unixSeconds(value: unknown): number | null {
  if (typeof value === "string" && value.includes("-")) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? Math.round(ms / 1000) : null;
  }
  const raw = asNumber(value);
  if (raw == null) return null;
  if (raw > 1e12) return Math.round(raw / 1000);
  if (raw > 1e9) return Math.round(raw);
  return null;
}

function planRecord(payload: unknown): Record<string, unknown> | null {
  const root = isRecord(payload) ? payload : null;
  if (!root) return null;
  const plan = root.planUsage ?? root.plan_usage;
  return isRecord(plan) ? plan : root;
}

export function parseCursorPeriodUsage(payload: unknown): CursorUsageWindow | null {
  const root = isRecord(payload) ? payload : null;
  const plan = planRecord(payload);
  if (!root || !plan) return null;

  const remainingCents = asNumber(plan.remaining);
  const limitCents = asNumber(plan.limit);
  const rawUsed =
    asNumber(plan.totalPercentUsed) ??
    asNumber(plan.total_percent_used) ??
    asNumber(plan.autoPercentUsed) ??
    asNumber(plan.auto_percent_used);

  let usedPercent: number | null = rawUsed != null ? clampPercent(rawUsed) : null;
  if (
    usedPercent == null &&
    remainingCents != null &&
    limitCents != null &&
    limitCents > 0
  ) {
    usedPercent = clampPercent(((limitCents - remainingCents) / limitCents) * 100);
  }
  if (usedPercent == null && remainingCents == null) return null;

  const remainingPercent =
    remainingCents != null && limitCents != null && limitCents > 0
      ? clampPercent((remainingCents / limitCents) * 100)
      : clampPercent(100 - (usedPercent ?? 0));

  return {
    remainingCents,
    limitCents,
    usedPercent: usedPercent ?? clampPercent(100 - remainingPercent),
    remainingPercent,
    resetsAt:
      unixSeconds(root.billingCycleEnd) ??
      unixSeconds(root.billing_cycle_end),
  };
}

export function cursorAuthAccessToken(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return null;
    for (const key of ["accessToken", "access_token", "token"]) {
      const value = parsed[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  } catch {
    return null;
  }
  return null;
}

async function readTokenFromAuthFile(): Promise<string | null> {
  const home = os.homedir();
  const files = [
    path.join(home, ".cursor", "auth.json"),
    path.join(home, ".cursor-agent", "auth.json"),
  ];
  for (const file of files) {
    try {
      const token = cursorAuthAccessToken(await fsp.readFile(file, "utf8"));
      if (token) return token;
    } catch {
      // Keep looking. Missing files are normal when Desktop stores auth in vscdb.
    }
  }
  return null;
}

async function readTokenFromDesktopDb(
  storagePath?: string,
  sqlitePath = "/usr/bin/sqlite3",
): Promise<string | null> {
  const db =
    storagePath ??
    path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "Cursor",
      "User",
      "globalStorage",
      "state.vscdb",
    );
  try {
    const before = await fsp.lstat(db);
    if (!before.isFile() || before.isSymbolicLink()) return null;
    const { stdout } = await execFileAsync(
      sqlitePath,
      [
        "-readonly",
        db,
        "SELECT CAST(value AS TEXT) FROM ItemTable WHERE key = 'cursorAuth/accessToken' LIMIT 1;",
      ],
      { timeout: 2_000, maxBuffer: 8 * 1024, encoding: "utf8" },
    );
    const token = stdout.trim();
    return token || null;
  } catch {
    return null;
  }
}

export async function readCursorAccessToken(input?: {
  storagePath?: string;
  sqlitePath?: string;
}): Promise<string | null> {
  return (
    (await readTokenFromAuthFile()) ??
    (await readTokenFromDesktopDb(input?.storagePath, input?.sqlitePath))
  );
}

export async function fetchCursorPeriodUsage(input: {
  token?: string | null;
  getJson?: (url: string, token: string) => Promise<unknown>;
}): Promise<CursorUsageResult> {
  const token = input.token === undefined ? await readCursorAccessToken() : input.token;
  if (!token) return { window: null, error: "no_credentials" };
  const getJson =
    input.getJson ??
    (async (url: string, auth: string) => {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${auth}`,
          Accept: "application/json",
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
        },
        body: "{}",
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`http_${res.status}`);
      return res.json();
    });
  try {
    const payload = await getJson(CURSOR_PERIOD_USAGE_URL, token);
    const window = parseCursorPeriodUsage(payload);
    if (!window) return { window: null, error: "parse_failed" };
    return { window };
  } catch (error) {
    return {
      window: null,
      error: error instanceof Error ? error.message : "fetch_failed",
    };
  }
}
