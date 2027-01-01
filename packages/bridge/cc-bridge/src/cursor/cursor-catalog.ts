import fs from "node:fs";
import path from "node:path";
import type { CursorAcpClient } from "./acp-client.js";
import type { CursorCapabilitySnapshot } from "./acp-capabilities.js";

const MAX_META_BYTES = 64 * 1024;
const MAX_LIST_PAGES = 100;
const MAX_SESSIONS = 2_000;

export type CursorCatalogEntry = {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
  source: "acp-list" | "filesystem";
  verified: true;
};

export type CursorCatalogDeps = {
  client: Pick<CursorAcpClient, "listSessions" | "loadSession" | "resumeSession">;
  capabilities: CursorCapabilitySnapshot;
  acpSessionsRoot: string;
  ownerUid?: number;
  ownsSession?: (id: string) => boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, max = 512): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : undefined;
}

function safePathSegment(value: string): boolean {
  return value !== "." && value !== ".." && /^[A-Za-z0-9][A-Za-z0-9._-]{0,511}$/.test(value);
}

function metadataSessionId(meta: Record<string, unknown>, directory: string): string | undefined {
  if (meta.schemaVersion !== undefined && meta.schemaVersion !== 1) return undefined;
  // Keep the legacy explicit-ID format, without repairing conflicting or
  // malformed identities. An explicitly present null/empty ID is not absent.
  if (Object.hasOwn(meta, "sessionId")) return meta.sessionId === directory ? directory : undefined;
  // Cursor ACP's v1 writer stores {schemaVersion, cwd, title?}; newSession
  // assigns crypto.randomUUID() as its direct directory name. No other
  // unversioned, future-version or arbitrary directory shape is inferred.
  return meta.schemaVersion === 1 && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(directory)
    ? directory : undefined;
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

function isOwned(uid: number, expectedUid: number | undefined): boolean {
  return expectedUid === undefined || uid === expectedUid;
}

async function readOwnedJson(
  file: string,
  ownerUid: number | undefined,
): Promise<Record<string, unknown> | undefined> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
    );
    const stat = await handle.stat();
    if (!stat.isFile() || !isOwned(stat.uid, ownerUid) || stat.size > MAX_META_BYTES) {
      return undefined;
    }
    const raw = await handle.readFile("utf8");
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function normalizeListedSession(value: unknown): CursorCatalogEntry | undefined {
  if (!isRecord(value)) return undefined;
  const sessionId = boundedString(value.sessionId);
  if (!sessionId) return undefined;
  const cwd = boundedString(value.cwd, 8_192);
  const title = boundedString(value.title, 1_024);
  const updatedAt = boundedString(value.updatedAt, 128);
  return {
    sessionId,
    ...(cwd ? { cwd } : {}),
    ...(title ? { title } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    source: "acp-list",
    verified: true,
  };
}

async function listStandardSessions(
  client: Pick<CursorAcpClient, "listSessions">,
): Promise<CursorCatalogEntry[]> {
  const result: CursorCatalogEntry[] = [];
  const sessionIds = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES && result.length < MAX_SESSIONS; page += 1) {
    const response = await client.listSessions(cursor);
    for (const candidate of response.sessions) {
      const entry = normalizeListedSession(candidate);
      if (!entry || sessionIds.has(entry.sessionId)) continue;
      sessionIds.add(entry.sessionId);
      result.push(entry);
      if (result.length >= MAX_SESSIONS) break;
    }
    const next = boundedString(response.nextCursor, 2_048);
    if (!next) return result;
    if (cursors.has(next)) throw new Error("Cursor session/list returned a pagination cycle");
    cursors.add(next);
    cursor = next;
  }
  if (cursor) throw new Error("Cursor session/list exceeded the catalog limit");
  return result;
}

async function fallbackSessions(deps: CursorCatalogDeps): Promise<CursorCatalogEntry[]> {
  const ownerUid = deps.ownerUid ?? process.getuid?.();
  let root: string;
  try {
    const rootLstat = await fs.promises.lstat(deps.acpSessionsRoot);
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory() || !isOwned(rootLstat.uid, ownerUid)) {
      return [];
    }
    root = await fs.promises.realpath(deps.acpSessionsRoot);
  } catch {
    return [];
  }

  const children = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
  const result: CursorCatalogEntry[] = [];
  for (const child of children.sort((left, right) => left.name.localeCompare(right.name))) {
    if (result.length >= MAX_SESSIONS || !child.isDirectory() || child.isSymbolicLink()) continue;
    if (!safePathSegment(child.name)) continue;
    const candidatePath = path.join(root, child.name);
    let candidateReal: string;
    try {
      candidateReal = await fs.promises.realpath(candidatePath);
      const stat = await fs.promises.stat(candidateReal);
      if (candidateReal !== candidatePath || !isWithin(root, candidateReal) || !stat.isDirectory() || !isOwned(stat.uid, ownerUid)) continue;
    } catch {
      continue;
    }
    const meta = await readOwnedJson(path.join(candidateReal, "meta.json"), ownerUid);
    if (!meta) continue;
    const sessionId = metadataSessionId(meta, child.name);
    // ACP load/resume acquires a client. A filesystem scan cannot take
    // ownership of a session merely to verify a row.
    if (!sessionId || !deps.ownsSession?.(sessionId)) continue;
    const rawCwd = boundedString(meta.cwd, 8_192);
    if (!rawCwd || !path.isAbsolute(rawCwd)) continue;
    let cwd: string;
    try {
      cwd = await fs.promises.realpath(rawCwd);
      const cwdStat = await fs.promises.stat(cwd);
      if (!cwdStat.isDirectory() || !isOwned(cwdStat.uid, ownerUid)) continue;
    } catch {
      continue;
    }

    try {
      if (deps.capabilities.supports.load) {
        await deps.client.loadSession({ sessionId, cwd });
      } else if (deps.capabilities.supports.resume) {
        await deps.client.resumeSession({ sessionId, cwd });
      } else {
        continue;
      }
    } catch {
      continue;
    }
    const title = boundedString(meta.title, 1_024);
    const updatedAt = boundedString(meta.updatedAt, 128);
    result.push({
      sessionId,
      cwd,
      ...(title ? { title } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      source: "filesystem",
      verified: true,
    });
  }
  return result;
}

export async function discoverCursorSessions(
  deps: CursorCatalogDeps,
): Promise<CursorCatalogEntry[]> {
  if (deps.capabilities.supports.list) return listStandardSessions(deps.client);
  return fallbackSessions(deps);
}
