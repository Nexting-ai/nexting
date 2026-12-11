import fs from "node:fs";
import path from "node:path";
import type { CursorCapabilitySnapshot } from "./acp-capabilities.js";

export type CursorWorktreeResult = {
  repository: string;
  worktree: string;
  name: string;
};

export type CursorWorktreeService = {
  create(repository: string, name: string): Promise<CursorWorktreeResult>;
};

export type CursorWorktreeServiceOptions = {
  capabilities: CursorCapabilitySnapshot;
  allowedRoots: string[];
  create(input: { repository: string; name: string }): Promise<string>;
};

function isWithinOrEqual(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function verifyGitDirectory(
  directory: string,
  allowLinkedWorktree: boolean,
): Promise<string> {
  const canonical = await fs.promises.realpath(directory);
  const stat = await fs.promises.stat(canonical);
  if (!stat.isDirectory()) throw new Error("Cursor worktree path is not a directory");
  const marker = await fs.promises.lstat(path.join(canonical, ".git")).catch(() => undefined);
  if (!marker || marker.isSymbolicLink() || (!marker.isDirectory() && !marker.isFile())) {
    throw new Error("Cursor worktree path is not a verified git checkout");
  }
  if (!allowLinkedWorktree && marker.isFile()) {
    throw new Error("Cursor cannot create a nested worktree from an existing linked worktree");
  }
  return canonical;
}

export function createCursorWorktreeService(
  options: CursorWorktreeServiceOptions,
): CursorWorktreeService {
  const issued = new Set<string>();
  return {
    async create(repository, name) {
      if (!options.capabilities.supports.worktree) {
        throw new Error("Cursor did not advertise worktree creation");
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) {
        throw new Error("Cursor worktree name is invalid");
      }
      if (!path.isAbsolute(repository) || options.allowedRoots.length === 0) {
        throw new Error("Cursor worktree repository is invalid");
      }
      const canonicalRepository = await verifyGitDirectory(repository, false);
      const allowedRoots = await Promise.all(options.allowedRoots.map(async (root) => {
        const canonical = await fs.promises.realpath(root);
        const stat = await fs.promises.stat(canonical);
        if (!stat.isDirectory()) throw new Error("Cursor worktree root is invalid");
        return canonical;
      }));

      const returned = await options.create({ repository: canonicalRepository, name });
      if (!path.isAbsolute(returned)) throw new Error("Cursor returned an invalid worktree path");
      const worktree = await verifyGitDirectory(returned, true);
      if (worktree === canonicalRepository) {
        throw new Error("Cursor worktree collided with the repository");
      }
      if (!allowedRoots.some((root) => isWithinOrEqual(root, worktree))) {
        throw new Error("Cursor worktree escaped every approved root");
      }
      if (issued.has(worktree)) throw new Error("Cursor worktree path collision");
      issued.add(worktree);
      return { repository: canonicalRepository, worktree, name };
    },
  };
}
