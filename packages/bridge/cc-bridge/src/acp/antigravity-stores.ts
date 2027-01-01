/** Google Antigravity keeps two conversation stores on one computer: the
 * desktop App's (`~/.gemini/antigravity`) and the CLI's
 * (`~/.gemini/antigravity-cli`). The official `agy acp` server serves either
 * one, and App listings come back in the App sidebar's own order.
 *
 * Every Antigravity process keeps a conversation it has loaded in memory and
 * writes that copy back on its next turn, without noticing what another
 * process added. The App also keeps conversations it is no longer showing. So
 * while the App runs, an App conversation is read here and never written: the
 * App itself writes the phone's messages (`antigravity-companion.ts`). */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { acquireCodexFileCacheLock } from "../codex-file-cache-lock.js";

export type AntigravitySource = "app" | "cli";
export const ANTIGRAVITY_ACP_ARGS: Record<AntigravitySource, readonly string[]> = {
  app: ["acp", "--app-data-dir", "antigravity"], cli: ["acp"],
};
export type AntigravityStoreOptions = { home?: string; platform?: NodeJS.Platform; processes?: () => Promise<string[]> };

const CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const appRoot = (home = os.homedir()) => path.join(home, ".gemini", "antigravity");
const conversationFile = (id: string, home?: string) => path.join(appRoot(home), "conversations", `${id}.db`);

export const antigravityAppStoreExists = (options: AntigravityStoreOptions = {}) =>
  existsSync(path.join(appRoot(options.home), "conversations"));

/** The store that holds a conversation. Read from disk, so it is right after a restart too. */
export function antigravityConversationSource(id: string, options: AntigravityStoreOptions = {}): AntigravitySource {
  return CONVERSATION_ID.test(id) && existsSync(conversationFile(id, options.home)) ? "app" : "cli";
}

/** Changes whenever the App records something. An empty WAL is only an open reader. */
export function antigravityConversationRevision(id: string, options: AntigravityStoreOptions = {}): string | undefined {
  if (!CONVERSATION_ID.test(id)) return undefined;
  const mark = (file: string) => {
    try { const stat = statSync(file); return stat.size ? `${stat.mtimeMs}:${stat.size}` : ""; } catch { return ""; }
  };
  const file = conversationFile(id, options.home), main = mark(file);
  return main ? `${main}|${mark(`${file}-wal`)}` : undefined;
}

function processList(): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile("/bin/ps", ["-axo", "command="], { timeout: 3_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => error ? reject(error) : resolve(stdout.split("\n")));
  });
}
const APP_PROCESS = [
  /\/Antigravity\.app\/Contents\/MacOS\/Antigravity(?:\s|$)/,
  /\/language_server\S*\s.*--app_data_dir[= ]antigravity(?:\s|$)/,
];
/** Unknown counts as running: a wrong "closed" loses the person's messages. */
export async function antigravityAppRunning(options: AntigravityStoreOptions = {}): Promise<boolean> {
  try {
    return (await (options.processes ?? processList)()).some(line => APP_PROCESS.some(pattern => pattern.test(line)));
  } catch { return true; }
}

export type AntigravityWriteClaim =
  | { ok: true; release: () => Promise<void> }
  | { ok: false; code: "antigravity_app_in_use" | "antigravity_session_open_elsewhere" | "antigravity_app_write_unsupported" };

/** Claims one App conversation for a turn. The claim is Antigravity's own
 * presence lock, so the App and `agy` show their "open elsewhere" notice for as
 * long as it is held. */
export async function claimAntigravityAppConversation(id: string, options: AntigravityStoreOptions = {}): Promise<AntigravityWriteClaim> {
  const platform = options.platform ?? process.platform;
  if (!CONVERSATION_ID.test(id) || (platform !== "darwin" && platform !== "linux"))
    return { ok: false, code: "antigravity_app_write_unsupported" };
  if (await antigravityAppRunning(options)) return { ok: false, code: "antigravity_app_in_use" };
  let release: (() => Promise<void>) | null;
  try { release = await acquireCodexFileCacheLock(path.join(appRoot(options.home), "presence", `${id}.lock`)); }
  catch { return { ok: false, code: "antigravity_app_write_unsupported" }; }
  if (!release) return { ok: false, code: "antigravity_session_open_elsewhere" };
  // The App may have started between the check and the lock.
  if (await antigravityAppRunning(options)) { await release(); return { ok: false, code: "antigravity_app_in_use" }; }
  return { ok: true, release };
}

export type AntigravityProject = { name: string; position?: number };
/** The App's project names and sidebar positions by folder. Display metadata only:
 * anything unreadable leaves the folder's own name and the listing order. */
export function antigravityProjects(options: AntigravityStoreOptions = {}): Map<string, AntigravityProject> {
  const home = options.home ?? os.homedir(), platform = options.platform ?? process.platform;
  const projects = new Map<string, AntigravityProject>();
  const json = (file: string): Record<string, unknown> | undefined => {
    try {
      const value: unknown = JSON.parse(readFileSync(file, "utf8"));
      return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    } catch { return undefined; }
  };
  const config = platform === "darwin" ? path.join(home, "Library", "Application Support")
    : platform === "win32" ? path.join(home, "AppData", "Roaming") : path.join(home, ".config");
  let order: unknown = json(path.join(config, "Antigravity", "app_storage.json"))?.projectsOrder;
  try { if (typeof order === "string") order = JSON.parse(order); } catch { order = undefined; }
  const directory = path.join(home, ".gemini", "config", "projects");
  let files: string[] = [];
  try { files = readdirSync(directory).filter(name => name.endsWith(".json")).slice(0, 1_000); } catch { return projects; }
  for (const file of files) {
    const project = json(path.join(directory, file));
    if (typeof project?.name !== "string" || !project.name) continue;
    const position = Array.isArray(order) ? order.indexOf(project.id) : -1;
    const resources = (project.projectResources as { resources?: unknown } | undefined)?.resources;
    for (const resource of Array.isArray(resources) ? resources : []) {
      for (const folder of Object.values((resource ?? {}) as Record<string, unknown>)) {
        const uri = (folder as { folderUri?: unknown } | null)?.folderUri;
        if (typeof uri !== "string" || !uri.startsWith("file:")) continue;
        try { projects.set(path.resolve(fileURLToPath(uri)), { name: project.name, ...(position >= 0 ? { position } : {}) }); }
        catch { /* A foreign path form names no local folder. */ }
      }
    }
  }
  return projects;
}

type Update = SessionUpdate & Record<string, unknown>;
type Seen = { key: string; text?: { length: number; hash: string }; value?: string };
const digest = (value: string) => createHash("sha256").update(value).digest("base64");
const TEXT = new Set(["user_message_chunk", "agent_message_chunk", "agent_thought_chunk"]);

/** Turns whole replays of one conversation into what is new since the last one.
 * Antigravity numbers its steps and tool calls, so the same item keeps its key
 * and a reply still being written only sends the text it gained. */
export class AntigravityReplayMirror {
  private seen: Seen[] | undefined;

  /** Whether a replay is exactly what was last applied. Changes nothing. */
  matches(replay: readonly SessionUpdate[]): boolean {
    return JSON.stringify(AntigravityReplayMirror.items(replay).items.map(item => item.seen)) === JSON.stringify(this.seen);
  }

  /** `replaced`: earlier content changed (undo, edit). `updates` is then the whole conversation. */
  apply(replay: readonly SessionUpdate[]): { replaced: boolean; updates: SessionUpdate[] } {
    const { items, state } = AntigravityReplayMirror.items(replay);
    const before = this.seen;
    this.seen = items.map(item => item.seen);
    const whole = () => [...state, ...items.map(item => item.update)];
    if (!before) return { replaced: false, updates: whole() };
    const updates: SessionUpdate[] = [];
    for (const [index, old] of before.entries()) {
      const item = items[index];
      if (!item || item.seen.key !== old.key) return { replaced: true, updates: whole() };
      if (old.text) {
        const text = item.text ?? "";
        if (text.length < old.text.length || digest(text.slice(0, old.text.length)) !== old.text.hash) return { replaced: true, updates: whole() };
        if (text.length > old.text.length)
          updates.push({ ...item.update, content: { type: "text", text: text.slice(old.text.length) } } as SessionUpdate);
      } else if (item.seen.value !== old.value) {
        if (item.update.sessionUpdate !== "tool_call") return { replaced: true, updates: whole() };
        updates.push({ ...item.update, sessionUpdate: "tool_call_update" } as SessionUpdate);
      }
    }
    updates.push(...items.slice(before.length).map(item => item.update));
    return { replaced: false, updates };
  }

  private static items(replay: readonly SessionUpdate[]) {
    const items: Array<{ seen: Seen; update: SessionUpdate; text?: string }> = [], state: SessionUpdate[] = [];
    const uses = new Map<string, number>();
    let users = 0;
    for (const raw of replay) {
      const update = raw as Update, kind = update.sessionUpdate;
      if (kind === "tool_call") {
        items.push({ seen: { key: `tool:${String(update.toolCallId)}`, value: digest(JSON.stringify(update)) }, update: raw });
        continue;
      }
      if (!TEXT.has(kind)) { state.push(raw); continue; }
      const content = update.content as { type?: string; text?: string } | undefined;
      const text = content?.type === "text" ? content.text ?? "" : undefined;
      const base = kind === "user_message_chunk" ? `user:${users++}` : `${kind}:${String(update.messageId ?? "")}`;
      const last = items.at(-1);
      // One message may arrive in several chunks.
      if (kind !== "user_message_chunk" && text !== undefined && last?.text !== undefined && last.seen.key.startsWith(`${base}#`)) {
        last.text += text;
        last.update = { ...last.update, content: { type: "text", text: last.text } } as SessionUpdate;
        last.seen.text = { length: last.text.length, hash: digest(last.text) };
        continue;
      }
      const use = uses.get(base) ?? 0; uses.set(base, use + 1);
      const key = `${base}#${use}`;
      items.push({
        seen: text === undefined ? { key, value: digest(JSON.stringify(content)) } : { key, text: { length: text.length, hash: digest(text) } },
        update: { ...update, sourceMessageId: `app:${key}`, sourcePartId: key } as unknown as SessionUpdate, ...(text === undefined ? {} : { text }),
      });
    }
    return { items, state };
  }
}
