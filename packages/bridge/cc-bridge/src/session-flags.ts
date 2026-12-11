import { bridgeStateDir } from "./bridge-profile.js";
// Per-session CC startup flags (permission mode / effort / model), persisted
// so a phone RESUME replays the same flags the session was created with.
//
// Why: the phone only sends permissionMode/effort/model on cc_term_start with
// announceAsNew=true (new sessions). A later resume of the same session spawns
// a fresh `claude` PTY with none of those flags, so a session created in
// "auto" (--dangerously-skip-permissions) silently falls back to default-mode
// prompting after resume — the frozen-turn bug's permission cousin.
//
// Store shape: { [sessionId]: { permissionMode?, effort?, model? } } in
// ~/.nexting/cc-session-flags.json. Insertion order is newest-last; the store
// is capped by evicting oldest entries. All disk IO is best-effort: a missing
// or corrupt store just means resumes fall back to CLI defaults (the exact
// pre-store behavior), never a crash.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonConfigSync } from "./config-io.js";

export type SessionFlags = {
  permissionMode?: string;
  effort?: string;
  model?: string;
};

/** Oldest entries are evicted past this cap. 500 sessions ≈ a few tens of KB;
 * plenty for months of phone usage while keeping the file trivially small. */
const MAX_ENTRIES = 500;

export function sessionFlagsPath(): string {
  return path.join(bridgeStateDir(os.homedir()), "cc-session-flags.json");
}

function loadStore(file: string): Record<string, SessionFlags> {
  try {
    const raw = readJsonConfigSync(file);
    if (raw && typeof raw === "object" && !Array.isArray(raw))
      return raw as Record<string, SessionFlags>;
  } catch {
    /* missing or corrupt store — treat as empty */
  }
  return {};
}

function cleanFlags(flags: SessionFlags): SessionFlags {
  const out: SessionFlags = {};
  if (typeof flags.permissionMode === "string" && flags.permissionMode)
    out.permissionMode = flags.permissionMode;
  if (typeof flags.effort === "string" && flags.effort)
    out.effort = flags.effort;
  if (typeof flags.model === "string" && flags.model.trim())
    out.model = flags.model.trim();
  return out;
}

/** Record the flags a session was started with. No-op when every field is
 * empty (nothing to replay — don't grow the store with blank records). */
export function recordSessionFlags(
  sessionId: string,
  flags: SessionFlags,
  file: string = sessionFlagsPath(),
): void {
  const clean = cleanFlags(flags);
  if (Object.keys(clean).length === 0) return;
  try {
    const store = loadStore(file);
    // Delete-then-set moves an updated session to newest position so active
    // sessions never age out before dead ones.
    delete store[sessionId];
    store[sessionId] = clean;
    const keys = Object.keys(store);
    for (let i = 0; i < keys.length - MAX_ENTRIES; i++) delete store[keys[i]];
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(store));
  } catch {
    /* best-effort — a failed write only costs flag replay on a future resume */
  }
}

/** Flags recorded for a session, or null when unknown (pre-store sessions,
 * evicted entries, corrupt file). */
export function lookupSessionFlags(
  sessionId: string,
  file: string = sessionFlagsPath(),
): SessionFlags | null {
  const rec = loadStore(file)[sessionId];
  return rec && typeof rec === "object" ? cleanFlags(rec) : null;
}
