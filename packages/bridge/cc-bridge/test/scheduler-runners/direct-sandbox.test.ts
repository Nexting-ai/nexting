import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { canConfineDirect, directSandbox } from "../../src/scheduler-runners/direct-sandbox.js";
import { kimiAnswer } from "../../src/scheduler-runners/acp-runner.js";

test("Kimi retry-only output is empty, and embedded examples survive", () => {
  const notice = "Model request failed; retrying (attempt 2) · in 1s · TypeError · fetch failed";
  expect(kimiAnswer(notice)).toBe("");
  expect(kimiAnswer("\n" + notice + "\n\n" + notice + "\n\n42")).toBe("42");
  expect(kimiAnswer("Keep this:\n" + notice)).toBe("Keep this:\n" + notice);
});

test.skipIf(!canConfineDirect("hermes"))("the child can journal but cannot write through a link, to the worktree, or to config", () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "direct (test) "));
  const logs = path.join(root, ".hermes", "logs"), work = path.join(root, "work");
  fs.mkdirSync(logs, { recursive: true });
  fs.mkdirSync(work);
  fs.symlinkSync(work, path.join(logs, "link"));
  const box = directSandbox("hermes", work, { HOME: root });
  try {
    const proc = spawnSync(box.bin, [...box.args, process.execPath, "-e", `
      const fs = require("node:fs");
      for (const file of process.argv.slice(1)) {
        try { fs.writeFileSync(file, "x"); console.log("ok"); }
        catch (e) { console.log(e.code); }
      }
    `, path.join(logs, "log"), path.join(work, "file"), path.join(logs, "link", "file"),
      path.join(root, ".hermes", "config.yaml"), path.join(box.scratch, "temp")],
      { encoding: "utf8", env: box.env, cwd: work });
    expect(proc.status, proc.stderr).toBe(0);
    expect(proc.stdout.trim().split("\n")).toEqual(["ok", "EPERM", "EPERM", "EPERM", "ok"]);
    expect(fs.readdirSync(work)).toEqual([]);
  } finally {
    box.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
  expect(fs.existsSync(box.scratch)).toBe(false);
});
