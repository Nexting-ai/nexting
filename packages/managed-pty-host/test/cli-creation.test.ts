import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CliCreations, matchesNewLaunch, rejectRawResume } from "../src/cli-creation.js";

test("a verified identity from a different launch is insufficient", () => {
  const id = "019c7e1b-6b25-7a98-94bc-3a35b7c56401";
  const issued = 0x019c7e1b6b25;
  assert.equal(matchesNewLaunch("codex", undefined, id, issued - 1, issued + 1), true);
  assert.equal(matchesNewLaunch("codex", undefined, id, issued + 1, issued + 100), false);
  assert.equal(matchesNewLaunch("codex", id, id, issued - 1, issued + 1), false);
  assert.equal(matchesNewLaunch("pi", "created", "switched", 1, 10), false);
  assert.equal(matchesNewLaunch("claude", "created", "created", 1, 10), true);
});

test("restart preserves only verified engine and daemon partition receipts", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pty-create-"));
  try {
    new CliCreations(dir).created("codex", "own");
    const current = new CliCreations(dir);
    assert.equal(current.owns("codex", "own"), true);
    assert.equal(current.owns("pi", "own"), false);
    assert.equal(new CliCreations(path.join(dir, "other")).owns("codex", "own"), false);
    const receipts = path.join(dir, "cli-creation-v1");
    writeFileSync(path.join(receipts, readdirSync(receipts)[0]!), "broken");
    assert.throws(() => current.require("codex", "own"), { code: "external_session_unavailable" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("all managed engines require structured admission for a direct resume", () => {
  for (const [engine, flag] of [["codex", "resume"], ["claude", "--resume"], ["pi", "--session"],
    ["kimi", "--session"], ["opencode", "-s"], ["gemini", "--resume"]] as const) {
    assert.throws(() => rejectRawResume(engine, [flag, "external"]), { code: "resume_requires_launch_session" });
    assert.doesNotThrow(() => rejectRawResume(engine, []));
  }
});
