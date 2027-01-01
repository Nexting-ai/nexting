import { strict as assert } from "node:assert";
import { test } from "node:test";
import { matchesExternalCliCommand } from "../src/session-occupancy.js";
import { extractObservedAgentFromCommand } from "../src/session-reconciler.js";
import * as windows from "../src/win32-probes.js";

const id = "018eae81-a6eb-7989-b868-a1bf44b48674";
const launcher = "D:\\Tools and Libraries\\node.exe";
const script = "E:\\Command Packages\\codex\\bin\\codex.js";
const raw = "D:\\Working Tree\\tools\\codex.exe";

test("a working directory cannot absorb an executable or a resume argument", () => {
  const line = raw + " -C C:\\project resume " + id + " inspect docs\\build.ts";
  assert.equal(matchesExternalCliCommand("codex", line, id), true);
  assert.equal(extractObservedAgentFromCommand(line)?.sessionId, id);
  assert.equal(matchesExternalCliCommand("codex", raw + " resume " + id + " other.js", id + "x"), false);
});

test("only a program or wrapper's script can contain a reconstructed path", () => {
  const join = windows.coalesceUnquotedWin32PathTokens;
  const args = ["--workspace", "D:\\project", "resume", id, "explain", "src\\app.ts"];
  assert.deepEqual(join([...launcher.split(" "), ...script.split(" "), ...args]), [launcher, script, ...args]);
  assert.deepEqual(join([raw, ...args]), [raw, ...args]);
  for (const prefix of [["deno", "run", "--allow-net"], ["node", "--env-file", "C:\\cfg.env"],
    ["bun", "run"], ["uv", "run", "--project", "C:\\source"], ["cmd.exe", "/s", "/c"],
    ["node", "-C", "C:\\other"], ["env", "MODE=quiet"]]) {
    assert.deepEqual(join([...prefix, ...script.split(" "), "resume", id]), [...prefix, script, "resume", id]);
  }
  for (const argv of [
    ["C:\\project", "resume", id, "find", "index.js"],
    ["node.exe", "--env-file", "C:\\settings", "tools\\codex.js"],
    ["node", "C:\\project", "E:\\tool.exe"],
    ["C:\\app", "&&", "bin\\codex.exe"],
    ["C:\\app", "--title", "bin\\codex.exe"],
    ["C:\\app", "MODE=dev", "bin\\codex.exe"],
    ["C:\\app", "/c", "bin\\codex.exe"],
  ]) assert.deepEqual(join(argv), argv);
});
