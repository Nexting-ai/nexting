import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { readOpenCodeSessionUsage } from "../../src/scheduler-runners/opencode-usage.js";

test("keeps a known OpenCode 1 step when the final step has no receipt", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nac-opencode-v1-"));
  try {
    const directory = path.join(root, "opencode");
    fs.mkdirSync(directory);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path.join(directory, "opencode-preview.db"));
    try {
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
        INSERT INTO session VALUES ('current'), ('earlier');
        INSERT INTO message VALUES
          ('step-1', 'current', '{"role":"assistant"}'),
          ('step-2', 'current', '{"role":"assistant"}'),
          ('step-other', 'earlier', '{"role":"assistant"}'),
          ('user', 'current', '{"role":"user"}');
        INSERT INTO part VALUES ('part-1', 'step-1', 'current', '{"type":"step-finish"}');
      `);
      const receipt = JSON.stringify({ type: "step-finish", tokens: {
        input: 100, output: 7, reasoning: 3, cache: { read: 10, write: 0 }, total: 120,
      } });
      db.prepare("UPDATE part SET data = ? WHERE id = 'part-1'").run(receipt);
      db.prepare("INSERT INTO part VALUES ('unrelated', 'step-other', 'earlier', ?)").run(receipt);
      db.prepare("INSERT INTO part VALUES ('start', 'step-2', 'current', ?)").run('{"type":"step-start"}');
    } finally {
      db.close();
    }
    const env = { XDG_DATA_HOME: root };
    await expect(readOpenCodeSessionUsage(env, root, "current")).resolves.toEqual({
      usage: { input: 100, cacheRead: 10, cacheWrite: 0, output: 10 }, incomplete: true,
    });
    await expect(readOpenCodeSessionUsage(env, root, "missing")).resolves.toEqual({ usage: null, incomplete: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
