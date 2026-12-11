import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  confinedReadFilePreview,
  confinedStreamFilePreview,
  readFilePreview,
} from "../src/file-preview.js";
import { answerGrokFilePreview } from "../src/engine/grok/file-preview-rpc.js";

let root: string;
let workspace: string;
let outside: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "workspace-preview-"));
  workspace = path.join(root, "project");
  outside = path.join(root, "outside");
  await mkdir(path.join(workspace, "src"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(workspace, "src", "a.txt"), "inside text");
  await writeFile(path.join(outside, "secret.txt"), "outside secret");
  await symlink(path.join(outside, "secret.txt"), path.join(workspace, "notes.txt"));
  await symlink(outside, path.join(workspace, "linked-dir"));
  await symlink(path.join(workspace, "src", "a.txt"), path.join(workspace, "alias.txt"));
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

async function streamText(target: string, cwd?: string): Promise<string> {
  const meta = await confinedReadFilePreview({ path: target, cwd, metadataOnly: true });
  if (meta.error) throw new Error(meta.error);
  const chunks: Buffer[] = [];
  await confinedStreamFilePreview({ path: target, cwd, sourceFingerprint: meta.sourceFingerprint!,
    onChunk: async (_sequence, content) => { chunks.push(Buffer.from(content)); } });
  return Buffer.concat(chunks).toString("utf8");
}

describe("phone file reads stay inside the conversation's workspace", () => {
  test("a relative or absolute path inside the workspace is read and streamed", async () => {
    expect((await confinedReadFilePreview({ path: "src/a.txt", cwd: workspace })).text).toBe("inside text");
    expect(await streamText(path.join(workspace, "src", "a.txt"), workspace)).toBe("inside text");
    expect(await streamText("alias.txt", workspace)).toBe("inside text");
  });

  test.each([
    ["home shorthand", "~/secret.txt"],
    ["parent segment", "../outside/secret.txt"],
    ["parent segment that stays inside", "src/../src/a.txt"],
    ["encoded parent segment", "%2e%2e/outside/secret.txt"],
    ["absolute path outside", "OUTSIDE_ABSOLUTE"],
    ["file URL outside", "OUTSIDE_URL"],
    ["symlink leaving the workspace", "notes.txt"],
    ["file under a symlinked directory", "linked-dir/secret.txt"],
  ])("%s is refused for metadata and stream", async (_name, raw) => {
    const target = raw === "OUTSIDE_ABSOLUTE" ? path.join(outside, "secret.txt")
      : raw === "OUTSIDE_URL" ? `file://${path.join(outside, "secret.txt")}` : raw;
    const preview = await confinedReadFilePreview({ path: target, cwd: workspace });
    expect(preview.error).toBe("outside_workspace");
    expect(preview.text).toBeUndefined();
    await expect(confinedStreamFilePreview({ path: target, cwd: workspace, sourceFingerprint: "x",
      onChunk: async () => { throw new Error("must not read"); } })).rejects.toMatchObject({ code: "outside_workspace" });
  });

  test("a missing or relative workspace is refused instead of falling back to home", async () => {
    for (const cwd of [undefined, "", "project"]) {
      const preview = await confinedReadFilePreview({ path: "src/a.txt", cwd });
      expect(preview.error).toBe("missing_workspace");
      await expect(confinedStreamFilePreview({ path: "src/a.txt", cwd, sourceFingerprint: "x", onChunk: async () => {} }))
        .rejects.toMatchObject({ code: "missing_workspace" });
    }
    expect((await confinedReadFilePreview({ path: "src/a.txt", cwd: path.join(root, "gone") })).error).toBe("missing_workspace");
  });

  test("a directory listing omits entries whose real path leaves the workspace", async () => {
    const listing = await confinedReadFilePreview({ path: ".", cwd: workspace });
    const names = (listing.entries ?? []).map((entry) => entry.name).sort();
    expect(names).toEqual(["alias.txt", "src"]);
    expect(listing.truncated).toBe(true);
  });

  test("Grok's file preview uses the same confinement", async () => {
    const sent: Record<string, unknown>[] = [];
    await answerGrokFilePreview({ requestId: "r", sessionId: "s", path: "notes.txt", cwd: workspace }, (frame) => { sent.push(frame); });
    expect(sent[0]).toMatchObject({ type: "cc_file_result", error: "outside_workspace" });
    expect(JSON.stringify(sent)).not.toContain("outside secret");
  });

  test("the unconfined reader is unchanged for trusted local callers", async () => {
    expect((await readFilePreview({ path: path.join(outside, "secret.txt") })).text).toBe("outside secret");
  });
});
