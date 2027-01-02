import test from "node:test";
import assert from "node:assert/strict";
import { authorized, acceptsToken } from "../src/core/local-auth.js";
import { boundedInlineMedia, readAttachment, trustedMediaUrl } from "../src/core/attachments.js";
import { mediaOrigins } from "../src/product.js";
import { readJsonBody } from "../src/core/utils.js";

test("control authentication checks local credentials and supported headers", () => {
  const token = "example-local-key";
  assert.ok(authorized(token, "Bearer " + token));
  assert.ok(authorized(token, "bearer " + token));
  assert.ok(authorized(token, undefined, token));
  assert.ok(!authorized(token, token));
  assert.ok(!authorized(token, "Bearer example-local-kez"));
  assert.ok(!authorized(token, "Bearer " + token + " extra"));
  assert.ok(!acceptsToken(" ", " "));
});

test("control requests require bounded JSON objects", async () => {
  async function* body(...parts: string[]) { for (const part of parts) yield part; }
  assert.deepEqual(await readJsonBody(body('{"n":', "42}")), { n: 42 });
  for (const invalid of ["null", "true", "[1]", "{"]) await assert.rejects(readJsonBody(body(invalid)));
  await assert.rejects(readJsonBody(body(" ".repeat(2 ** 21), "{}")), /exceeds/);
});

test("attachment download requires the selected HTTPS origin and a bounded response", async t => {
  const configured = "wss://relay.example.org/account";
  const origin = mediaOrigins[0] ?? "https://relay.example.org";
  const url = origin + "/asset";
  const attachment = { mediaType: "image/png", url, filename: "sample.png" };
  assert.ok(!trustedMediaUrl("https://unconfigured.example.org/asset"));
  assert.ok(!trustedMediaUrl("https://other.example.org/asset", configured));
  assert.ok(!trustedMediaUrl(url.replace("://", "://user@"), configured));
  assert.ok(!trustedMediaUrl(url.replace("https:", "http:"), configured));
  assert.ok(trustedMediaUrl(url, configured));
  assert.equal(boundedInlineMedia("YWJj").toString(), "abc");
  assert.throws(() => boundedInlineMedia("a".repeat(28_000_000)), /too large/);
  const collect = async (input: typeof attachment, base?: string) => {
    const chunks = [];
    for await (const data of readAttachment(input, base)) chunks.push(data);
    return Buffer.concat(chunks);
  };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (target: string, init: RequestInit) => {
    assert.equal(target, url);
    assert.equal(init.redirect, "error");
    calls++;
    if (calls === 2) return new Response("x", { headers: { "Content-Length": String(21 * 1024 ** 2) } });
    if (calls === 3) return new Response(new Uint8Array(21 * 1024 ** 2));
    return new Response("sample");
  });
  await assert.rejects(collect({ ...attachment, url: "https://unconfigured.example.org/asset" }), /origin/);
  assert.equal((await collect(attachment, configured)).toString(), "sample");
  await assert.rejects(collect(attachment, configured), /too large/);
  await assert.rejects(collect(attachment, configured), /too large/);
  assert.equal(calls, 3);
});
