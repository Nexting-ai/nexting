import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type GrokDirEntry = { name: string; path: string };

export type GrokDirListing = {
  path: string;
  parent: string;
  entries: GrokDirEntry[];
  error?: string;
};

/** Visible subdirectories only, sorted, with absolute paths. */
export function grokDirEntriesFrom(
  dirents: import("node:fs").Dirent[],
  basePath: string,
): GrokDirEntry[] {
  return dirents
    .filter((d) => d.isDirectory())
    .filter((d) => !d.name.startsWith("."))
    .map((d) => ({ name: d.name, path: path.join(basePath, d.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** List one directory level for the Grok folder browser. Empty input → home. */
export async function listGrokDir(inputPath?: string): Promise<GrokDirListing> {
  const target =
    inputPath && inputPath.trim().length > 0 ? inputPath : os.homedir();
  try {
    const dirents = await fsp.readdir(target, { withFileTypes: true });
    return {
      path: target,
      parent: path.dirname(target),
      entries: grokDirEntriesFrom(dirents, target),
    };
  } catch (e) {
    return {
      path: target,
      parent: path.dirname(target),
      entries: [],
      error: (e as NodeJS.ErrnoException).code ?? "read_failed",
    };
  }
}
