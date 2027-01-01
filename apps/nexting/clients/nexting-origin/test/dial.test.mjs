import assert from "node:assert/strict";
import test from "node:test";
import { configuredProxy, createVerifiedAgent, dialVerified, searchingError, selectOnce } from "../src/node-dial.mjs";
import { NEXTING_HOSTS } from "../src/policy.mjs";

const [API, BRIDGE] = NEXTING_HOSTS;

test("an injected walk does not read or write the home address book", async () => {
  let probed = 0;
  const plan = await selectOnce(API, {
    deps: {
      now: () => 1_000,
      systemAddresses: async () => ["203.0.113.53"],
      remembered: () => [{ address: "198.51.100.143", verifiedAt: 1 }],
      dohAddresses: async () => {
        throw new Error("public lookup should not run");
      },
      probe: async (_host, address) => {
        probed += 1;
        if (address === "203.0.113.53") return { ok: false, rejection: "self_signed", leafOrg: "example-redirect" };
        return { ok: true };
      },
    },
  });
  assert.equal(plan.state, "verified");
  assert.equal(plan.address, "198.51.100.143");
  assert.equal(plan.path, "remembered");
  assert.equal(probed, 2);
});

test("the dedicated control proxy wins, and NO_PROXY keeps Nexting direct", () => {
  assert.equal(configuredProxy(API, {
    NEXTING_CC_PROXY: "",
    HTTPS_PROXY: "http://127.0.0.1:9",
  }), undefined);
  assert.equal(configuredProxy(API, {
    HTTPS_PROXY: "http://127.0.0.1:9",
    NO_PROXY: `localhost,${API.slice(API.indexOf("."))}`,
  }), undefined);
  assert.equal(configuredProxy(BRIDGE, {
    ALL_PROXY: "http://127.0.0.1:17894",
  }), "http://127.0.0.1:17894");
  assert.equal(configuredProxy("grok.com", { HTTPS_PROXY: "http://127.0.0.1:9" }), undefined);
});

test("the verified agent pools by default and is one-shot for WebSocket upgrades", () => {
  const pooled = createVerifiedAgent();
  assert.equal(pooled.keepAlive, true);
  pooled.destroy();
  const oneShot = createVerifiedAgent({ keepAlive: false });
  assert.equal(oneShot.keepAlive, false);
  assert.equal(oneShot.maxSockets, 1);
  oneShot.destroy();
});

test("a non-Nexting host is never routed through the origin walk", async () => {
  await assert.rejects(dialVerified("example.com"), (error) => error.originSearching === true);
});

test("an exhausted walk names interception apart from an unreachable route", () => {
  const unreachable = searchingError([{ rejection: "timeout" }, { rejection: "timeout" }]);
  assert.equal(unreachable.originSearching, true);
  assert.equal(unreachable.code, "ENOTFOUND");
  assert.equal(unreachable.originTrustRejected, false);
  assert.equal(unreachable.originRejections, undefined);
  const intercepted = searchingError([{ rejection: "timeout" }, { rejection: "pin_mismatch" }, { rejection: "self_signed" }, { rejection: "pin_mismatch" }]);
  assert.equal(intercepted.originSearching, true);
  assert.equal(intercepted.message, "origin_searching");
  assert.equal(intercepted.originTrustRejected, true);
  assert.deepEqual(intercepted.originRejections, ["pin_mismatch", "self_signed"]);
  assert.equal(searchingError().originTrustRejected, false);
});
