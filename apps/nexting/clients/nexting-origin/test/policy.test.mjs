import assert from "node:assert/strict";
import test from "node:test";
import {
  NEXTING_HOSTS,
  ORIGIN_BUDGET_MS,
  PINS,
  coalesceEvents,
  enrollmentMayFail,
  isNextingHost,
  originEvent,
  pinMatches,
  rememberAddress,
} from "../src/policy.mjs";

const [API, BRIDGE] = NEXTING_HOSTS;

test("only the service names are origin hosts", () => {
  assert.equal(isNextingHost(API), true);
  assert.equal(isNextingHost(BRIDGE), true);
  assert.equal(isNextingHost(`${API.toUpperCase()}.`), true);
  assert.equal(isNextingHost(API.replace(/^[^.]+/, "evil")), false);
  assert.equal(isNextingHost(`${API}.attacker.test`), false);
  assert.equal(isNextingHost("203.0.113.53"), false);
});

test("a leaf or an issuing intermediate in the allow-list matches", () => {
  assert.equal(PINS.length >= 2, true);
  assert.equal(pinMatches([PINS[0].spki]), true);
  assert.equal(pinMatches(["deadbeef", PINS[1].spki]), true);
  assert.equal(pinMatches(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]), false);
  assert.equal(pinMatches([]), false);
});

test("enrollment changes only for an authenticated expiry, rejection, or unauthorized result", () => {
  assert.equal(enrollmentMayFail("remote_enrollment_expired"), true);
  assert.equal(enrollmentMayFail("remote_host_enrollment_rejected"), true);
  assert.equal(enrollmentMayFail("remote_host_enrollment_unauthorized"), true);
  assert.equal(enrollmentMayFail("remote_enrollment_pending"), false);
  assert.equal(enrollmentMayFail("remote_host_setup_failed"), false);
  assert.equal(enrollmentMayFail("remote_host_enrollment_invalid_response"), false);
});

test("remembered addresses keep the newest four for fourteen days", () => {
  const now = Date.parse("2026-10-11T00:00:00Z");
  const day = 24 * 60 * 60 * 1000;
  let entries = [];
  for (let i = 0; i < 6; i += 1) entries = rememberAddress(entries, `203.0.113.${i}`, now - i * 1000);
  assert.deepEqual(entries.map((entry) => entry.address), [
    "203.0.113.0", "203.0.113.1", "203.0.113.2", "203.0.113.3",
  ]);
  entries = rememberAddress(entries, "203.0.113.9", now - 15 * day);
  assert.equal(entries.some((entry) => entry.address === "203.0.113.9"), false);
  entries = rememberAddress(entries, "203.0.113.3", now);
  assert.equal(entries[0].address, "203.0.113.3");
  assert.equal(entries.length, 4);
});

test("origin events keep the allow-list and coalesce the same result for ten minutes", () => {
  const now = 1_700_000_000_000;
  const rejected = originEvent({
    hostname: API,
    path: "system",
    result: "rejected",
    rejection: "self_signed",
    leafOrg: "example-redirect",
    spki: "abcdef1234567890ffffffffffffffffffffffffffffffffffffffffffffffff",
    elapsedMs: 40,
    deviceId: "computer-" + "ab".repeat(32),
    token: "secret",
    email: "person@example.com",
    occurredAt: now,
  });
  assert.equal(rejected.token, undefined);
  assert.equal(rejected.email, undefined);
  assert.equal(rejected.spkiPrefix, "abcdef12");
  assert.equal(rejected.leafOrg, "example-redirect");
  const again = { ...rejected, elapsedMs: 50, occurredAt: now + 60_000 };
  const verified = originEvent({
    hostname: API,
    path: "doh",
    result: "verified",
    winningPath: "doh",
    elapsedMs: 80,
    deviceId: rejected.deviceId,
    occurredAt: now + 90_000,
  });
  const stored = coalesceEvents(coalesceEvents([], rejected, now), again, now + 60_000);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].elapsedMs, 50);
  const both = coalesceEvents(stored, verified, now + 90_000);
  assert.equal(both.length, 2);
  assert.equal(both[1].result, "verified");
  assert.equal(ORIGIN_BUDGET_MS, 8000);
});
