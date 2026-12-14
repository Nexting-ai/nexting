import path from "node:path";
import zlib from "node:zlib";
import { listFiles, profileDir, readBytes, readTail, readText } from "./files.js";
import { parseJournal } from "./journal-events.js";
import type { Observation, ObservationSource, ObserveOptions } from "./types.js";

type Engine = Parameters<typeof parseJournal>[0];
type File = { file: string; modifiedAt: number };
type Listing = Awaited<ReturnType<typeof listFiles>>;
const DSH_FILE = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const TAIL = 256 * 1024;

function roots(engine: Engine, { home, env, limit }: ObserveOptions): Promise<Listing[]> {
  const dir = (key: string, fallback: string) => profileDir(home, env[key], fallback);
  // A session can have several sidecars, and test records must not consume
  // the requested page. Keep the pre-filter candidate pool bounded.
  const candidates = engine === "grok" ? 512
    : engine === "kimi" || engine === "cursor" ? Math.max(128, limit * 3) : limit * 3;
  const single = (root: string, depth: number, match: (name: string) => boolean, descend?: (name: string, depth: number) => boolean) =>
    listFiles(root, { depth, match, descend, limit: candidates });
  switch (engine) {
    case "cursor": {
      const cursor = path.join(home, ".cursor");
      return Promise.all([
        single(path.join(cursor, "projects"), 3, n => n.endsWith(".jsonl"), (n, depth) => depth !== 1 || n === "agent-transcripts"),
        single(path.join(cursor, "chats"), 2, n => n === "meta.json" || n === "store.db"),
        single(path.join(cursor, "acp-sessions"), 1, n => n === "meta.json" || n === "store.db"),
      ]);
    }
    case "grok":
      return Promise.all([single(path.join(dir("GROK_HOME", path.join(home, ".grok")), "sessions"), 2,
        n => n === "events.jsonl" || n === "updates.jsonl")]);
    case "kimi":
      return Promise.all([single(path.join(dir("KIMI_CODE_HOME", path.join(home, ".kimi-code")), "sessions"), 4,
        n => n === "wire.jsonl", (n, depth) => depth < 2 || (depth === 2 ? n === "agents" : n === "main"))]);
    case "pi":
      return Promise.all([single(dir("PI_CODING_AGENT_SESSION_DIR", path.join(dir("PI_CODING_AGENT_DIR", path.join(home, ".pi", "agent")), "sessions")),
        1, n => n.endsWith(".jsonl"))]);
    case "dsh":
      return Promise.all([single(path.join(dir("DSH_HOME", path.join(home, ".dsh")), "sessions"), 2, n => DSH_FILE.test(n))]);
  }
}

function identity(engine: Engine, file: string): string | undefined {
  const name = path.basename(file);
  const parent = path.dirname(file);
  if (engine === "pi") return name.slice(0, -6).split("_").at(-1);
  if (engine === "kimi") return path.basename(parent) === "main" && path.basename(path.dirname(parent)) === "agents"
    ? path.basename(path.dirname(path.dirname(parent))) : undefined;
  const id = path.basename(parent);
  if (engine === "cursor" && name.endsWith(".jsonl") && name !== id + ".jsonl") return undefined;
  return id;
}

async function readDsh(files: File[]): Promise<{ text: string; modifiedAt: number }> {
  // Native deployments have both unversioned and versioned generations. Never
  // attribute the state of an old generation to its replacement.
  const version = (f: File) => Number(DSH_FILE.exec(path.basename(f.file))?.[1] ?? 0);
  const [current, other] = files.sort((a, b) => version(b) - version(a));
  if (other && version(current) === version(other)) throw new Error("ambiguous_generation");
  if (!current.file.endsWith(".zstd")) return { text: await readTail(current.file, TAIL), modifiedAt: current.modifiedAt };
  if (!zlib.zstdDecompress) throw new Error("zstd_unavailable");
  // DSH appends complete JSONL batches as independent frames. Node 22 can
  // stop at the first frame, newer builds may consume several in one call.
  // Bound the entire journal, not just the output of each decompression.
  let bytes = await readBytes(current.file);
  let remaining = 8 * 1024 * 1024;
  const batches: Buffer[] = [];
  while (bytes.length) {
    if (!remaining || batches.length >= 2048) throw new Error("oversize_journal");
    const result = await new Promise<unknown>((resolve, reject) => {
      zlib.zstdDecompress(bytes, {
        info: true, maxOutputLength: remaining,
        params: { [zlib.constants.ZSTD_d_windowLogMax]: 23 },
      }, (error, data) => error ? reject(error) : resolve(data));
    });
    // @types/node only declares the Buffer overload, even with info: true.
    const { buffer, engine } = result as { buffer: Buffer; engine: { bytesWritten: number } };
    const consumed = engine.bytesWritten;
    if (!Number.isSafeInteger(consumed) || consumed <= 0 || consumed > bytes.length ||
        !Buffer.isBuffer(buffer) || buffer.at(-1) !== 10) throw new Error("incomplete_frame");
    batches.push(buffer);
    remaining -= buffer.length;
    bytes = bytes.subarray(consumed);
  }
  return { text: Buffer.concat(batches).toString("utf8"), modifiedAt: current.modifiedAt };
}

async function readSession(engine: Engine, sessionId: string, files: File[]): Promise<Observation | undefined> {
  if (engine !== "cursor" && new Set(files.map(f => path.dirname(f.file))).size > 1) {
    throw new Error("ambiguous_workspace");
  }
  const { modifiedAt } = files[0];
  const record: Observation = { sessionId, lastActivityAt: modifiedAt, state: "unknown", evidence: "record" };
  if (engine === "cursor") {
    // Only stat CLI/ACP databases. A recent SQLite write does not prove execution.
    const transcript = files.find(f => f.file.endsWith(".jsonl"));
    const meta = files.find(f => path.basename(f.file) === "meta.json");
    let updatedAt: number | undefined;
    if (meta) {
      const data = JSON.parse(await readText(meta.file, 64 * 1024));
      if (data?.hasConversation === false && !transcript) return;
      if (typeof data?.cwd === "string") record.workspaceDir = data.cwd;
      if (data?.hasConversation === true && Number.isSafeInteger(data.updatedAtMs) && data.updatedAtMs > 0) {
        updatedAt = data.updatedAtMs;
      }
    }
    if (!transcript || (updatedAt && updatedAt > transcript.modifiedAt)) return record;
    const turn = parseJournal(engine, sessionId, await readTail(transcript.file, TAIL), transcript.modifiedAt);
    if (transcript.modifiedAt < modifiedAt) {
      // Cursor can flush SQLite just after writing turn_ended. Accept only a
      // terminal transcript corroborated by that same chat's revision.
      const newest = files[0];
      if (turn.state !== "idle" || !updatedAt || !meta || path.basename(newest.file) !== "store.db" ||
          path.dirname(meta.file) !== path.dirname(newest.file) || modifiedAt - transcript.modifiedAt > 1000 ||
          files.some(file => file !== transcript && file.file.endsWith(".jsonl"))) return record;
    }
    return { ...record, ...turn };
  }
  if (engine === "dsh") {
    const current = await readDsh(files);
    return parseJournal(engine, sessionId, current.text, current.modifiedAt);
  }
  const { file } = files[0];
  if (engine === "kimi") {
    const state = path.resolve(path.dirname(file), "../../state.json");
    const text = await readText(state, 256 * 1024).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (text) {
      const data = JSON.parse(text);
      if (data.id !== sessionId) throw new Error("identity_mismatch");
      if (data.archived === true) return;
      if (typeof data.cwd === "string") record.workspaceDir = data.cwd;
    }
  }
  if (engine === "grok") {
    const workspace = decodeURIComponent(path.basename(path.dirname(path.dirname(file))));
    if (path.isAbsolute(workspace)) record.workspaceDir = workspace;
    // Both streams are written independently. Prefer explicit phase changes
    // on ties, but let a later terminal update supersede an earlier start.
    files.sort((a, b) => path.basename(a.file).localeCompare(path.basename(b.file)));
    const streams = await Promise.all(files.map(async f =>
      parseJournal(engine, sessionId, await readTail(f.file, TAIL), f.modifiedAt)));
    const best = streams.filter(s => s.evidence === "turn").sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
    return best ? { ...record, ...best } : record;
  }
  return { ...record, ...parseJournal(engine, sessionId, await readTail(file, TAIL), modifiedAt) };
}

export async function observeJournals(engine: Engine, options: ObserveOptions): Promise<ObservationSource> {
  let lists: Listing[];
  try { lists = await roots(engine, options); }
  catch { return { issue: "unreadable", sessions: [] }; }
  if (lists.every(l => l.issue === "not_found")) return { sessions: [], issue: "not_found" };
  const result: ObservationSource = { sessions: [] };
  if (lists.some(l => l.issue && l.issue !== "not_found")) {
    result.issue = lists.every(l => l.issue === "unreadable" || l.issue === "not_found") ? "unreadable" : "partial";
  }
  const groups = new Map<string, File[]>();
  for (const f of lists.flatMap(l => l.files).sort((a, b) => b.modifiedAt - a.modifiedAt)) {
    const id = identity(engine, f.file);
    if (!id || !ID.test(id)) continue;
    const group = groups.get(id) ?? [];
    group.push(f);
    groups.set(id, group);
  }
  if (lists.some(l => l.truncated)) result.truncated = true;
  for (const [id, files] of groups) {
    if (result.sessions.length >= options.limit) { result.truncated = true; break; }
    const record: Observation = { sessionId: id, state: "unknown", evidence: "record", lastActivityAt: files[0].modifiedAt };
    if (options.exclude?.(record)) continue;
    let session: Observation | undefined;
    try { session = await readSession(engine, id, files); }
    catch {
      result.issue = "partial";
      session = record;
    }
    if (session && !options.exclude?.(session)) result.sessions.push(session);
  }
  return result;
}
