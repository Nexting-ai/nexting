import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { CURSOR_SCM_NOT_REPOSITORY, createCursorScm } from "../src/cursor/cursor-scm.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const folder = (): string => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-scm-")); dirs.push(dir); return dir; };
const scmFor = (root: string) => createCursorScm({ allowedWorkspaceRoots: [root], consumeConfirmation: async () => false });

test("a folder outside any git repository is named as such, without git's message or local paths", async () => {
  const dir = folder();
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  const scm = scmFor(dir);
  await expect(scm.diff(dir)).rejects.toThrow(new Error(CURSOR_SCM_NOT_REPOSITORY));
  await expect(scm.status(dir)).rejects.toThrow(new Error(CURSOR_SCM_NOT_REPOSITORY));
});

test("a repository's working tree changes still read", async () => {
  const dir = folder();
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  git("init", "-q");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git("add", "a.txt"); git("commit", "-qm", "a");
  fs.writeFileSync(path.join(dir, "a.txt"), "b\n");
  const scm = scmFor(dir);
  expect((await scm.diff(dir)).text).toContain("+b");
  expect(await scm.status(dir)).toMatchObject({ changed: 1 });
});
