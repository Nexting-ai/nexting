import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { rememberedFor, rememberVerified } from "../src/remember.mjs";
import { NEXTING_HOSTS } from "../src/policy.mjs";

const [API] = NEXTING_HOSTS;

test("remembered addresses are the newest four fields and mode 0600", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "nexting-origin-book-"));
  const file = path.join(dir, "origin-addresses.json");
  await chmod(dir, 0o700);
  const now = Date.now();
  await rememberVerified(file, API, "203.0.113.1", now - 1000);
  await rememberVerified(file, API, "203.0.113.2", now);
  const raw = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(raw.hosts[API], [
    { address: "203.0.113.2", verifiedAt: now },
    { address: "203.0.113.1", verifiedAt: now - 1000 },
  ]);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const listed = await rememberedFor(file, `${API}.`, now);
  assert.deepEqual(listed.map((entry) => entry.address), ["203.0.113.2", "203.0.113.1"]);
  assert.deepEqual(await rememberedFor(file, API.replace(/^[^.]+/, "evil"), now), []);
});
