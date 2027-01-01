import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  parseStartupSecrets,
  secretsFdNumber,
  takeStartupSecrets,
  SECRETS_FD_ENV,
} from "../src/startup-secrets.js";

function pipeWith(text: string): number {
  // A file-backed read-only fd (unlinked at once) stands in for the App pipe.
  const dir = fs.mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/hermes-fd-`);
  const path = `${dir}/p`;
  fs.writeFileSync(path, text);
  const fd = fs.openSync(path, "r");
  fs.rmSync(dir, { recursive: true, force: true });
  return fd;
}

test("reads the fd, closes it and removes the env variable", () => {
  const fd = pipeWith(JSON.stringify({ relayToken: "tok", apiKey: "key" }));
  const env: NodeJS.ProcessEnv = { [SECRETS_FD_ENV]: String(fd) };
  const out = takeStartupSecrets(env);
  assert.deepEqual(out, { pipe: true, relayToken: "tok", apiKey: "key" });
  assert.equal(env[SECRETS_FD_ENV], undefined);
  assert.throws(() => fs.fstatSync(fd));
});

test("no variable means no pipe", () => {
  assert.deepEqual(takeStartupSecrets({}), { pipe: false });
});

test("a bad descriptor or payload is a pipe without secrets", () => {
  const env: NodeJS.ProcessEnv = { [SECRETS_FD_ENV]: "1" };
  assert.deepEqual(takeStartupSecrets(env), { pipe: true });
  assert.equal(env[SECRETS_FD_ENV], undefined);
  assert.deepEqual(parseStartupSecrets("nope"), { pipe: true });
  assert.deepEqual(parseStartupSecrets("[]"), { pipe: true });
  assert.equal(secretsFdNumber("2"), null);
  assert.equal(secretsFdNumber("3"), 3);
});

test("oversize or empty values are dropped", () => {
  const out = parseStartupSecrets(
    JSON.stringify({ relayToken: "x".repeat(513), apiKey: "  " }),
  );
  assert.deepEqual(out, { pipe: true });
});

test("an oversize pipe yields no secrets", () => {
  const fd = pipeWith("a".repeat(70 * 1024));
  const env: NodeJS.ProcessEnv = { [SECRETS_FD_ENV]: String(fd) };
  assert.deepEqual(takeStartupSecrets(env), { pipe: true });
  assert.throws(() => fs.fstatSync(fd));
});
