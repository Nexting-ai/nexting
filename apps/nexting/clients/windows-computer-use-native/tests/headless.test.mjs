import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const executable = fileURLToPath(new URL("../out/nexting-computer-use.exe", import.meta.url));

test(
  "native worker rejects commands without a selected owner",
  { skip: process.platform !== "win32" },
  () => {
    const requests = [
      { op: "app_hello" },
      { op: "app_begin", sessionId: "unowned", targetId: "never-listed" },
      { op: "app_capture", sessionId: "unowned" },
    ];
    const input =
      requests
        .map((request, index) => JSON.stringify({ v: 1, id: String(index), ...request }))
        .join("\n") + "\n";
    const result = spawnSync(executable, [], {
      input,
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      result.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line)),
      [
        { v: 1, id: "0", ok: true, starting: false, activeSessionId: null },
        { v: 1, id: "1", ok: false, error: "target_not_listed" },
        { v: 1, id: "2", ok: false, error: "owner_mismatch" },
      ],
    );
  },
);
