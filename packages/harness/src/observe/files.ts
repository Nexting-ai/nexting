import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { ObservationSource } from "./types.js";

const DEFAULT_BYTES = 2 * 1024 * 1024;

// Check the opened file too: journals may rotate between enumeration and reading.
// A bounded positional read cannot chase a continuously appended transcript.
async function read(file: string, maxBytes: number, mode: "all" | "tail" | "head"): Promise<Buffer> {
  if (!(await fs.lstat(file)).isFile()) throw new Error("not_regular");
  const fd = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await fd.stat();
    if (!stat.isFile()) throw new Error("not_regular");
    if (mode === "all" && stat.size > maxBytes) throw new Error("oversize");
    const start = mode === "tail" ? Math.max(0, stat.size - maxBytes - 1) : 0;
    const buffer = Buffer.alloc(mode === "head" ? Math.min(stat.size, maxBytes) : stat.size - start);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, start + offset);
      if (!bytesRead) throw new Error("rotated");
      offset += bytesRead;
    }
    if (mode !== "tail" || stat.size <= maxBytes) return buffer;
    const newline = buffer.indexOf(10);
    if (newline < 0) throw new Error("oversize_line");
    return buffer.subarray(newline + 1);
  } finally {
    await fd.close();
  }
}

export const readBytes = (file: string, maxBytes = DEFAULT_BYTES) => read(file, maxBytes, "all");
export const readText = async (file: string, maxBytes = DEFAULT_BYTES) => (await readBytes(file, maxBytes)).toString("utf8");
export const readHead = async (file: string, maxBytes: number) => (await read(file, maxBytes, "head")).toString("utf8");
export const readTail = async (file: string, maxBytes = DEFAULT_BYTES) => (await read(file, maxBytes, "tail")).toString("utf8");

type ListOptions = {
  depth: number;
  match: (name: string) => boolean;
  descend?: (name: string, depth: number) => boolean;
  limit: number;
};
type Listing = {
  files: { file: string; modifiedAt: number }[];
  truncated: boolean;
  issue?: ObservationSource["issue"];
};

export async function listFiles(root: string, options: ListOptions): Promise<Listing> {
  const files: Listing["files"] = [];
  let issue: Listing["issue"];
  let truncated = false;
  // Limit both directory and file work, independently of the number of matches.
  let directories = 4096, remaining = 50000;
  async function visit(dir: string, depth: number): Promise<void> {
    if (--directories < 0 || remaining <= 0) { truncated = true; return; }
    try {
      if (!(await fs.lstat(dir)).isDirectory()) throw new Error("not_directory");
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const candidates: string[] = [];
      // Descending names put recent dates first for partitioned session stores.
      for (const entry of entries.sort((a, b) => b.name.localeCompare(a.name))) {
        if (--remaining < 0) { truncated = true; break; }
        const file = path.join(dir, entry.name);
        if (entry.isDirectory() && depth < options.depth && (options.descend?.(entry.name, depth) ?? true)) {
          await visit(file, depth + 1);
        } else if (entry.isFile() && options.match(entry.name)) candidates.push(file);
      }
      for (let i = 0; i < candidates.length; i += 32) {
        await Promise.all(candidates.slice(i, i + 32).map(async file => {
          try {
            const stat = await fs.lstat(file);
            if (stat.isFile()) files.push({ file, modifiedAt: Math.round(stat.mtimeMs) });
          } catch { issue = "partial"; }
        }));
      }
    } catch (error) {
      issue = depth ? "partial" : (error as NodeJS.ErrnoException).code === "ENOENT" ? "not_found" : "unreadable";
    }
  }
  await visit(root, 0);
  files.sort((a, b) => b.modifiedAt - a.modifiedAt || a.file.localeCompare(b.file));
  return { files: files.slice(0, options.limit), truncated: truncated || files.length > options.limit, issue };
}

/** Do not search a caller's working tree when an engine profile is ambiguous. */
export function profileDir(home: string, value: string | undefined, fallback: string): string {
  const configured = value?.trim();
  if (!configured) return fallback;
  if (configured.startsWith("~/")) return path.join(home, configured.slice(2));
  if (!path.isAbsolute(configured)) throw new Error("ambiguous_home");
  return configured;
}
