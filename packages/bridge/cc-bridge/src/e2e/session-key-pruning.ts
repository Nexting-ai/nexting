// Bounded E2E session-key retention.
//
// The persisted session-key catalog used to grow forever: every session that
// ever appeared in a snapshot kept its CEKs, and every peer sync / device
// removal rotation walked all of them. Keys are only needed for sessions the
// phone can currently see (the snapshot) or is actively using. When the live
// key count exceeds a bound, keys of dormant sessions are dropped.
//
// Security: a dropped session has no key material left on this computer. If
// it returns, it gets a FRESH random CEK at a revision above the last one it
// used (the "revision floor"), so a device removed in the meantime can never
// decrypt new content, and phones never see a reused revision number with a
// different key. Floors hold only `sessionId -> revision` (no secrets).

import fs from "node:fs";
import path from "node:path";

export const E2E_LIVE_SESSION_KEY_LIMIT = 4000;
const FLOOR_LIMIT = 50_000;

export type SessionRevisionFloors = {
  get(key: string): number;
  setMany(entries: ReadonlyArray<[string, number]>): void;
  /** False when the floor record is unreadable: a returning session must
   * then start at a fresh high-water revision, never at 1. */
  trusted(): boolean;
};

/** Fail-safe starting revision when floors cannot be trusted: a time-derived
 * value (seconds) is above any revision a session could have reached by
 * per-sync rotation, and stays a positive safe integer. */
export function untrustedFloorRevision(now = Date.now()): number {
  return Math.floor(now / 1000);
}

export function floorKey(accountScope: string, engine: string, sessionId: string): string {
  return JSON.stringify([accountScope, engine, sessionId]);
}

export function memorySessionRevisionFloors(): SessionRevisionFloors {
  const floors = new Map<string, number>();
  return {
    trusted: () => true,
    get: (key) => floors.get(key) ?? 0,
    setMany: (entries) => {
      for (const [key, revision] of entries) {
        floors.delete(key);
        floors.set(key, Math.max(revision, 0));
      }
      while (floors.size > FLOOR_LIMIT) {
        const oldest = floors.keys().next().value;
        if (oldest === undefined) break;
        floors.delete(oldest);
      }
    },
  };
}

/** Floors persisted as a 0600 JSON file, written atomically. Eviction is
 * least-recently-updated: an updated key moves to the end. A missing file is
 * an empty, trusted record; an unreadable one is untrusted (fail safe). */
export function fileSessionRevisionFloors(file: string): SessionRevisionFloors {
  const memory = memorySessionRevisionFloors();
  let trusted = true;
  const readFile = (): Record<string, number> | null => {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : null;
    }
    try {
      const raw = JSON.parse(text) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const out: Record<string, number> = {};
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (Number.isSafeInteger(value) && (value as number) > 0) out[key] = value as number;
      }
      return out;
    } catch {
      return null;
    }
  };
  const initial = readFile();
  if (initial === null) trusted = false;
  else memory.setMany(Object.entries(initial));
  return {
    trusted: () => trusted,
    get: (key) => memory.get(key),
    setMany: (next) => {
      memory.setMany(next);
      const merged = readFile() ?? {};
      for (const [key, revision] of next) {
        delete merged[key];
        merged[key] = Math.max(revision, 0);
      }
      const keys = Object.keys(merged);
      for (const key of keys.slice(0, Math.max(0, keys.length - FLOOR_LIMIT))) delete merged[key];
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(merged), { mode: 0o600 });
      fs.renameSync(tmp, file);
      trusted = true;
    },
  };
}

/** Which persisted sessions to drop: everything not protected, but only once
 * the live count exceeds the bound (so a window that widens and shrinks does
 * not churn keys). */
export function selectDormantSessionKeys(
  persisted: readonly string[],
  protectedIds: ReadonlySet<string>,
  limit = E2E_LIVE_SESSION_KEY_LIMIT,
): string[] {
  if (persisted.length <= limit) return [];
  return persisted.filter((id) => !protectedIds.has(id));
}
