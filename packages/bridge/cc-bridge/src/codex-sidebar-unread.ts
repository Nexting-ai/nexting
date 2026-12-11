import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import type { SessionInfo } from "./types.js";

// Codex Desktop hashes [host kind, host id, local websocket URL]. This bridge
// discovers the native local catalog. SSH and websocket-host catalogs are separate.
const localHostKey = "local:" + createHash("sha256")
  .update(JSON.stringify(["local", "local", null])).digest("hex");

function unreadSet(value: unknown): Set<string> | undefined {
  if (!Array.isArray(value) || !value.every(id => typeof id === "string" && id.length > 0)) return undefined;
  return new Set(value.map(id => id.toLowerCase()));
}

function localUnreadIds(raw: string, identity: string | null): Set<string> | undefined {
  const global = JSON.parse(raw);
  const state = global["electron-thread-read-state-v1"];
  if (state === undefined) {
    return unreadSet(global["electron-persisted-atom-state"]?.["unread-thread-ids-by-host-v1"]?.local);
  }
  if (!identity || state?.version !== 1) return undefined;
  const identities = state.unreadByIdentity;
  if (!identities || typeof identities !== "object" || Array.isArray(identities)) return undefined;
  const hosts = identities[identity];
  // Desktop opens a new account/host with an empty list until its first unread turn.
  if (hosts === undefined) return new Set();
  if (!hosts || typeof hosts !== "object" || Array.isArray(hosts)) return undefined;
  return hosts[localHostKey] === undefined ? new Set() : unreadSet(hosts[localHostKey]);
}

/** Read only the Desktop account's local unread set. A failed atomic-replace
 * read keeps the last observation for that identity and retries on the next
 * snapshot. Never substitute another identity's list or the migration copy. */
export function createCodexSidebarUnreadReader(file: string, currentIdentity: () => string | null) {
  let cached: { identity: string | null; stamp: string; ids?: Set<string> } | undefined;
  return async () => {
    try {
      const info = await fs.stat(file, { bigint: true });
      const identity = currentIdentity();
      const stamp = [info.ino, info.size, info.mtimeNs].join(":");
      if (cached?.stamp === stamp && cached.identity === identity) return cached.ids;
      let ids = localUnreadIds(await fs.readFile(file, "utf8"), identity);
      if (currentIdentity() !== identity) return undefined;
      // Unrelated window/pin writes share this file. Preserve the reference
      // when membership is unchanged so they do not interrupt foreground work.
      const previous = cached?.identity === identity ? cached.ids : undefined;
      if (previous && ids && ids.size === previous.size && [...ids].every(id => previous.has(id))) {
        ids = previous;
      }
      cached = { identity, stamp, ids };
      return ids;
    } catch {
      return cached && cached.identity === currentIdentity() ? cached.ids : undefined;
    }
  };
}

export function projectCodexUnread(sessions: SessionInfo[], unread: ReadonlySet<string> | undefined): SessionInfo[] {
  if (!unread) return sessions;
  return sessions.map(session => {
    const hasUnreadTurn = unread.has(session.sessionId.toLowerCase());
    return session.hasUnreadTurn === hasUnreadTurn ? session : { ...session, hasUnreadTurn };
  });
}
