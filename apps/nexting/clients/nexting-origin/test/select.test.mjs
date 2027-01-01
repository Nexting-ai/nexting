import assert from "node:assert/strict";
import test from "node:test";
import { selectVerifiedAddress } from "../src/select.mjs";
import { installOriginFetch } from "../src/preload.mjs";
import { NEXTING_HOSTS } from "../src/policy.mjs";

const [HOST] = NEXTING_HOSTS;

function deps(overrides) {
  return {
    now: () => 1_000,
    budgetMs: 8000,
    systemAddresses: async () => ["203.0.113.53"],
    remembered: () => [{ address: "198.51.100.143", verifiedAt: 900 }],
    dohAddresses: async () => ["192.0.2.247"],
    probe: async (_host, address) => (
      address === "203.0.113.53"
        ? { ok: false, rejection: "self_signed", leafOrg: "example-redirect", spkiPrefix: "00112233" }
        : { ok: true }
    ),
    ...overrides,
  };
}

test("a self-signed system address is discarded and the remembered address is used", async () => {
  const probed = [];
  const result = await selectVerifiedAddress(HOST, deps({
    probe: async (_host, address) => {
      probed.push(address);
      return address === "203.0.113.53"
        ? { ok: false, rejection: "self_signed", leafOrg: "example-redirect", spkiPrefix: "00112233" }
        : { ok: true };
    },
  }));
  assert.equal(result.state, "verified");
  assert.equal(result.address, "198.51.100.143");
  assert.equal(result.path, "remembered");
  assert.deepEqual(probed, ["203.0.113.53", "198.51.100.143"]);
  assert.equal(result.observations[0].rejection, "self_signed");
});

test("public lookup runs only after the system and remembered addresses fail", async () => {
  let doh = 0;
  const result = await selectVerifiedAddress(HOST, deps({
    remembered: () => [],
    dohAddresses: async () => {
      doh += 1;
      return ["192.0.2.247"];
    },
    probe: async (_host, address) => (
      address === "192.0.2.247" ? { ok: true } : { ok: false, rejection: "self_signed" }
    ),
  }));
  assert.equal(doh, 1);
  assert.equal(result.path, "doh");
  assert.equal(result.address, "192.0.2.247");
});

test("an exhausted budget stays searching and does not return an address", async () => {
  const result = await selectVerifiedAddress(HOST, deps({
    now: (() => {
      let tick = 0;
      return () => (tick++ === 0 ? 0 : 8001);
    })(),
    remembered: () => [],
    probe: async () => {
      throw new Error("probe should not run after the budget");
    },
  }));
  assert.equal(result.state, "searching");
  assert.equal(result.address, undefined);
});

test("the model fetch stays open until a path verifies and then returns that response", async () => {
  let attempts = 0;
  const fetchImpl = async (url, init) => {
    assert.equal(new URL(url).hostname, HOST);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer cloud-token");
    return new Response("reply", { status: 200 });
  };
  const originFetch = installOriginFetch({
    fetchImpl,
    select: async () => {
      attempts += 1;
      return attempts === 1
        ? { state: "searching", elapsedMs: 8000, observations: [] }
        : { state: "verified", address: "198.51.100.143", via: "direct", path: "remembered", elapsedMs: 20, observations: [] };
    },
    dispatcherFor: () => ({ kind: "test-dispatcher" }),
    sleep: async () => {},
  });
  const response = await originFetch(`https://${HOST}/api/v1/computer/openai/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: "Bearer cloud-token" },
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "reply");
  assert.equal(attempts, 2);
});

test("a verified HTTP error is returned as itself", async () => {
  const originFetch = installOriginFetch({
    fetchImpl: async () => Response.json({ errorInfo: { code: "subscription_required" } }, { status: 403 }),
    select: async () => ({ state: "verified", address: "198.51.100.143", via: "direct", path: "system", elapsedMs: 5, observations: [] }),
    dispatcherFor: () => ({ kind: "test-dispatcher" }),
    sleep: async () => {},
  });
  const response = await originFetch(`https://${HOST}/api/v1/computer/openai/v1/chat/completions`);
  assert.equal(response.status, 403);
});

test("aborting the wait does not invent a transport body", async () => {
  const signal = AbortSignal.abort();
  const originFetch = installOriginFetch({
    fetchImpl: async () => { throw new Error("should not send"); },
    select: async () => ({ state: "searching", elapsedMs: 8000, observations: [] }),
    dispatcherFor: () => ({}),
    sleep: async () => {},
  });
  await assert.rejects(
    originFetch(`https://${NEXTING_HOSTS[1]}/grok-bridge/connect`, { signal }),
    (error) => error.name === "AbortError",
  );
});

test("an async address book (the real file reader) is awaited, not dropped", async () => {
  const result = await selectVerifiedAddress(HOST, deps({
    remembered: async () => [{ address: "198.51.100.143", verifiedAt: 900 }],
    dohAddresses: async () => { throw new Error("public lookup should not run"); },
  }));
  assert.equal(result.state, "verified");
  assert.equal(result.path, "remembered");
});

test("only a missing verified route is retried; a sent request's error is the caller's", async () => {
  let calls = 0;
  const searching = installOriginFetch({
    fetchImpl: async () => { throw new Error("other hosts only"); },
    transport: async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("origin_searching"), { originSearching: true });
      return new Response("ok", { status: 200 });
    },
    sleep: async () => {},
  });
  assert.equal((await searching(`https://${HOST}/x`, { method: "POST" })).status, 200);
  assert.equal(calls, 2);
  let sent = 0;
  const reset = installOriginFetch({
    fetchImpl: async () => { throw new Error("other hosts only"); },
    transport: async () => {
      sent += 1;
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    },
    sleep: async () => {},
  });
  await assert.rejects(reset(`https://${HOST}/x`, { method: "POST" }), /socket hang up/);
  assert.equal(sent, 1);
});

test("after exhaustion a dead first address cannot consume every retry before the healthy one", async () => {
  const attempted = [];
  let now = 0;
  const walk = (retry) => selectVerifiedAddress(HOST, deps({
    retry, now: () => now, budgetMs: 3200,
    systemAddresses: async () => [],
    remembered: () => [{ address: "192.0.2.1" }, { address: "192.0.2.2" }],
    dohAddresses: async () => [],
    probe: async (host, address, timeoutMs) => {
      assert.equal(host, HOST);
      attempted.push(address);
      if (address === "192.0.2.1" || timeoutMs < 500) {
        now += timeoutMs + 1;
        return { ok: false, rejection: "timeout" };
      }
      now += 500;
      return { ok: true };
    },
  }));
  assert.equal((await walk(false)).state, "searching");
  const next = await walk(true);
  assert.equal(next.state, "verified");
  assert.equal(next.address, "192.0.2.2");
  assert.deepEqual(attempted, ["192.0.2.1", "192.0.2.1", "192.0.2.2"]);
  assert.ok(next.elapsedMs <= 3200);
});

test("a retry leaves time for a fresh lookup and still rejects an untrusted chain", async () => {
  let now = 0;
  const result = await selectVerifiedAddress(HOST, deps({
    retry: true, now: () => now, budgetMs: 3200,
    systemAddresses: async () => [],
    probe: async (_host, address, timeoutMs) => {
      if (address === "198.51.100.143") {
        now += timeoutMs + 1;
        return { ok: false, rejection: "timeout" };
      }
      return { ok: false, rejection: "untrusted_chain" };
    },
  }));
  assert.equal(result.state, "searching");
  assert.deepEqual(result.observations.map(o => o.rejection), ["timeout", "untrusted_chain"]);
});
