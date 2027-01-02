import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readConfig, savedAccount, savePair, setRelay } from "../src/relay-config.js";

const relay = { enabled: true, url: "wss://relay.example.org/path", token: "fixture" };

test("pairing edits only the requested account and cannot restore a removed relay", t => {
  const root = mkdtempSync(join(tmpdir(), "pair-config-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const path = join(root, "config.json");
  const original = {
    plugins: { allow: ["other"] },
    channels: { pinclaw: { accounts: {
      default: { authToken: "key-default" },
      selected: { authToken: "key-local", wsPort: 19790 },
    } } },
  };
  writeFileSync(path, JSON.stringify(original));
  savePair(path, relay, "selected", "key-local");
  const config = readConfig(path);
  assert.deepEqual(savedAccount(config), original.channels.pinclaw.accounts.default);
  assert.deepEqual(savedAccount(config, "selected"), { ...original.channels.pinclaw.accounts.selected, enabled: true, relay });
  assert.deepEqual(config.plugins, { allow: ["other", "pinclaw"] });
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);

  const before = readFileSync(path, "utf8");
  assert.throws(() => savePair(path, relay, "selected", "key-default"));
  assert.throws(() => savePair(path, { ...relay, url: "https://different.example.org" }, "selected", "key-local"));
  assert.throws(() => savePair(path, relay, "absent", "key-local"));
  assert.equal(readFileSync(path, "utf8"), before);

  writeFileSync(path, JSON.stringify(original));
  assert.throws(() => savePair(path, relay, "selected", "key-local", relay));
  assert.deepEqual(readConfig(path), original);
});

test("a malformed file, account map or allow list is never silently replaced", t => {
  const root = mkdtempSync(join(tmpdir(), "malformed-config-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const path = join(root, "config.json");
  for (const raw of ["{", "[]", '{"channels":0}', '{"channels":{"pinclaw":{"accounts":[]}}}', '{"plugins":{"allow":{}}}']) {
    writeFileSync(path, raw);
    assert.throws(() => savePair(path, relay));
    assert.equal(readFileSync(path, "utf8"), raw);
  }
  assert.throws(() => setRelay({ channels: { pinclaw: { accounts: {} } } }, "__proto__", relay));
});
