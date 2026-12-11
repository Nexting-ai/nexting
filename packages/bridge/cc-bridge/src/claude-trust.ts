// Folder trust for phone-spawned claude PTYs.
//
// Claude Code gates an untrusted cwd behind an interactive dialog ("Quick
// safety check … ❯ No, exit / Yes, I trust this folder"). On a phone PTY that
// dialog is a dead end: the phone is a byte viewer (it cannot arrow/enter the
// dialog before its first message is already queued), and since claude
// 2.1.259 the dialog's default selection is "No, exit" — so even a blind
// Enter kills the session. Worse, input processing blocks on the unanswered
// terminal query, so the queued Enter never lands at all.
//
// The phone's folder picker IS the user's trust grant — the user explicitly
// chose this cwd in Nexting before any spawn. Record that grant the way the
// official CLI does (projects[cwd].hasTrustDialogAccepted in the config json)
// so a phone-spawned claude boots straight into the prompt.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonConfigSync, writeJsonConfigSync } from "./config-io.js";
import { claudeSelfhostProfile } from "./claude-execution-policy.js";

type Env = Record<string, string | undefined>;

/** The official CLI's config json: <CLAUDE_CONFIG_DIR>/.claude.json, default
 * ~/.claude.json. Pure path math — no I/O, safe in tests. */
export function claudeConfigJsonPath(
  opts: { env?: Env; home?: string } = {},
): string {
  const env = opts.env ?? process.env;
  const dir = env.CLAUDE_CONFIG_DIR?.trim();
  return dir
    ? path.join(dir, ".claude.json")
    : path.join(opts.home ?? os.homedir(), ".claude.json");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Ensure projects[cwd].hasTrustDialogAccepted === true in the config json.
 * Returns true when the state is (or became) trusted. Never throws and never
 * clobbers a file it cannot parse — a failed write only re-surfaces the old
 * trust-gate behavior. Read/write go through config-io (BOM-safe read, atomic
 * tmp + rename write) and preserve the existing file mode; a concurrent
 * official-CLI write may still win the rename race, which is acceptable
 * (worst case: the dialog shows once more). */
export function ensureClaudeWorkspaceTrusted(
  cwd: string,
  opts: { env?: Env; home?: string } = {},
): boolean {
  if (claudeSelfhostProfile(opts.env)) return false;
  const configPath = claudeConfigJsonPath({ env: opts.env, home: opts.home });
  try {
    let cfg: Record<string, unknown> = {};
    let existed = false;
    try {
      const parsed = asRecord(readJsonConfigSync(configPath));
      if (!parsed) return false; // unexpected shape — never rewrite what we don't understand
      cfg = parsed;
      existed = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return false;
      // ENOENT: fresh config — fall through with the empty skeleton.
    }
    const projects = asRecord(cfg.projects) ?? {};
    cfg.projects = projects;
    // Claude keys trust by its resolved process.cwd(), so a picked path under
    // a symlink (/tmp → /private/tmp) needs the grant under BOTH spellings.
    const keys = [cwd];
    try {
      const resolved = fs.realpathSync(cwd);
      if (resolved !== cwd) keys.push(resolved);
    } catch {
      /* unresolvable cwd — the spawn will fail on its own; grant the literal key */
    }
    let changed = false;
    for (const key of keys) {
      const existing = asRecord(projects[key]) ?? {};
      if (existing.hasTrustDialogAccepted === true) continue;
      projects[key] = { ...existing, hasTrustDialogAccepted: true };
      changed = true;
    }
    if (!changed) return true;
    // stat only on the write path: the common already-trusted spawn is read-only.
    let mode = 0o600;
    if (existed) {
      try {
        mode = fs.statSync(configPath).mode & 0o777;
      } catch {
        /* keep the default owner-only mode */
      }
    }
    writeJsonConfigSync(configPath, cfg, mode);
    return true;
  } catch {
    return false;
  }
}
