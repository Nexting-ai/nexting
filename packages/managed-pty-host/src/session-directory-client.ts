import { createHash } from "node:crypto";
import path from "node:path";
import {
  AGENT_BOARD_LIMITS as limits,
  isManagedCliEngine,
  measureSessionDirectoryPersistedBytes,
  validateBoardSyncSessionDirectoryInput,
  validateSessionDirectoryEntry,
  type BoardSyncSessionDirectoryInput,
  type SessionDirectoryEntry,
} from "@nexting/managed-pty";
import type { ManagedPtyClient } from "./ipc-client.js";

/** Compute the same scope for a workspace publisher and its local readers. */
export function sessionDirectoryScope(accountId: string, deviceId: string): string {
  const account = accountId.trim().toLowerCase();
  const device = deviceId.trim();
  if (!account || !device) throw new Error("Account and device are required");
  const hash = createHash("sha256").update(JSON.stringify([account, device])).digest("hex");
  return "ws:bench-" + hash.slice(0, 32);
}

export function boardEngineName(engine: string): string {
  const name = engine.trim().toLowerCase();
  if (name === "cc" || name === "claude-code") return "claude";
  if (name === "kimi-code") return "kimi";
  if (name === "deepseek-harness") return "dsh";
  return name;
}

export interface SidebarSession extends SessionDirectoryEntry {
  /** ID supplied by the UI before a native ID is available. */
  sessionId?: string;
  resumeBlocked?: boolean;
}

/** Pass visible rows in display order, followed by any historical rows. */
export function projectSessionDirectory(
  scopeId: string,
  rows: readonly SidebarSession[],
  syncedAt = Date.now(),
): BoardSyncSessionDirectoryInput {
  const entries: SessionDirectoryEntry[] = [];
  const seen = new Set<string>();
  let order = 0;
  let bytes = measureSessionDirectoryPersistedBytes(scopeId, entries, { syncedAt });
  for (const raw of rows) {
    if (entries.length >= limits.maxSessionDirectoryEntries) break;
    if (!raw || typeof raw.engine !== "string") continue;
    const engine = boardEngineName(raw.engine);
    if (!engine || engine === "computer") continue;
    const id = raw.nativeSessionId ?? raw.sessionId;
    if (id != null && typeof id !== "string") continue;
    const session = id?.trim();
    const nativeSessionId = session && !/^(?:pty_|new(?:$|:))/i.test(session) ? session : undefined;
    const ptyId = raw.ptyId ?? (session && /^pty_[a-f0-9]{16}$/.test(session) ? session : undefined);
    if (raw.workspaceRoot !== undefined && (typeof raw.workspaceRoot !== "string" ||
        !path.isAbsolute(raw.workspaceRoot) && !path.win32.isAbsolute(raw.workspaceRoot) ||
        raw.workspaceRoot.length > limits.maxProjectRootLength)) continue;
    let entry: SessionDirectoryEntry;
    try {
      entry = validateSessionDirectoryEntry({
        ...raw, engine, nativeSessionId, ptyId,
        sidebarOrder: raw.archived ? undefined : order,
        sessionKind: raw.sessionKind ?? "top_level_user",
        resumable: !!nativeSessionId && isManagedCliEngine(engine) && !raw.resumeBlocked && raw.resumable !== false,
      });
    } catch {
      // One malformed row must not suppress the rest of the sidebar.
      continue;
    }
    const keys = [];
    if (entry.conversationId) keys.push("conv:" + entry.conversationId);
    if (entry.ptyId) keys.push("pty:" + entry.ptyId);
    if (entry.nativeSessionId) keys.push(JSON.stringify([engine, entry.nativeSessionId.toLowerCase()]));
    if (!keys.length || keys.some((key) => seen.has(key))) continue;
    bytes += Buffer.byteLength(JSON.stringify(entry)) + (entries.length ? 1 : 0);
    if (bytes > limits.maxSessionDirectoryBytes) break;
    for (const key of keys) seen.add(key);
    entries.push(entry);
    if (!entry.archived) order++;
  }
  return validateBoardSyncSessionDirectoryInput({ scopeId, entries, syncedAt });
}

type Publisher = Pick<ManagedPtyClient, "boardSyncSessionDirectory">;

/** One instance per signed-in account/device. Call clear() on sign-out. */
export class SessionDirectoryPublisher {
  private snapshot?: BoardSyncSessionDirectoryInput;
  private delivered = new WeakMap<Publisher, BoardSyncSessionDirectoryInput>();
  private pending = new WeakMap<Publisher, Promise<boolean>>();

  constructor(private readonly scopeId: string) {}

  update(rows: readonly SidebarSession[]): void {
    const next = projectSessionDirectory(this.scopeId, rows);
    if (JSON.stringify(next.entries) !== JSON.stringify(this.snapshot?.entries)) this.snapshot = next;
  }

  clear(): void {
    this.snapshot = undefined;
  }

  /** A reconnected client gets the latest snapshot, even if the old one already received it. */
  flush(client: Publisher | null): Promise<boolean> {
    if (!client || !this.snapshot) return Promise.resolve(false);
    const running = this.pending.get(client);
    if (running) return running;
    const send = async () => {
      try {
        while (this.snapshot && this.delivered.get(client) !== this.snapshot) {
          const current = this.snapshot;
          const reply = await client.boardSyncSessionDirectory(current);
          if (reply.scopeId !== this.scopeId || reply.count !== current.entries.length) return false;
          this.delivered.set(client, current);
        }
        return !!this.snapshot;
      } catch {
        return false;
      } finally {
        this.pending.delete(client);
      }
    };
    const promise = Promise.resolve().then(send);
    this.pending.set(client, promise);
    return promise;
  }
}
