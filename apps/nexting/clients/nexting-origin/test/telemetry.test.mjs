import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { FLUSH_ABSENT_MS, FLUSH_RETRY_MS, createTelemetry, nextFlushDelay } from "../src/telemetry.mjs";
import { NEXTING_HOSTS } from "../src/policy.mjs";

const [API] = NEXTING_HOSTS;

async function pendingFile() {
  const dir = await mkdtemp(path.join(tmpdir(), "nexting-origin-events-"));
  return path.join(dir, "origin-identity-pending.json");
}

const rejected = {
  hostname: API,
  path: "system",
  result: "rejected",
  rejection: "self_signed",
  leafOrg: "example-redirect",
  spkiPrefix: "908769e8deadbeef",
  elapsedMs: 40,
  deviceId: "computer-abc",
};

test("pending events drop secrets and stay until a verified post accepts them", async () => {
  const file = await pendingFile();
  let now = 1_700_000_000_000;
  const telemetry = createTelemetry({ file, now: () => now });
  const kept = await telemetry.record({ ...rejected, token: "secret", email: "person@example.com" });
  assert.equal(kept.token, undefined);
  assert.equal(kept.email, undefined);
  assert.equal(await telemetry.record({ hostname: API, result: "rejected" }), undefined);
  const refused = await telemetry.flush(async () => 503);
  assert.equal(refused.posted, 0);
  const still = JSON.parse(await readFile(file, "utf8"));
  assert.equal(still.events.length, 1);
  assert.equal(JSON.stringify(still).includes("secret"), false);
  now += FLUSH_RETRY_MS;
  const posted = [];
  const accepted = await telemetry.flush(async (body) => {
    posted.push(body);
    return 204;
  });
  assert.equal(accepted.posted, 1);
  assert.equal(posted[0].events[0].leafOrg, "example-redirect");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).events, []);
});

test("a failed flush is not retried before its backoff, and a missing route waits a day", async () => {
  const file = await pendingFile();
  let now = 1_700_000_000_000;
  let posts = 0;
  const telemetry = createTelemetry({ file, now: () => now });
  await telemetry.record(rejected);
  const first = await telemetry.flush(async () => { posts += 1; return 404; });
  assert.equal(first.posted, 0);
  assert.equal(first.nextFlushAt, now + FLUSH_ABSENT_MS);
  for (let index = 0; index < 50; index += 1) {
    const deferred = await telemetry.flush(async () => { posts += 1; return 404; });
    assert.equal(deferred.deferred, true);
  }
  assert.equal(posts, 1);
  now += FLUSH_ABSENT_MS;
  await telemetry.flush(async () => { posts += 1; return 204; });
  assert.equal(posts, 2);
  assert.deepEqual((await telemetry.pending()).events, []);
});

test("nothing pending means nothing is posted", async () => {
  const file = await pendingFile();
  const telemetry = createTelemetry({ file });
  const result = await telemetry.flush(async () => { throw new Error("must not post"); });
  assert.equal(result.posted, 0);
});

test("transient failures back off exponentially with a cap", () => {
  assert.equal(nextFlushDelay(503, 1), FLUSH_RETRY_MS);
  assert.equal(nextFlushDelay(0, 2), FLUSH_RETRY_MS * 2);
  assert.equal(nextFlushDelay(500, 30), 6 * 60 * 60 * 1000);
  assert.equal(nextFlushDelay(404, 1), FLUSH_ABSENT_MS);
});
