import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createAdmissionConsumer, type AdmissionClaim } from "../src/admission-consumer.js";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "admission-ledger-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function claim(id: string): AdmissionClaim {
  return {
    accountScope: "fixture-account",
    operationId: "fixture-operation-" + id, dispatchId: "fixture-dispatch-" + id,
    reservationId: "fixture-reservation-" + id, dispatchAdmittedSeq: 7, budgetGeneration: 3,
    grantId: "fixture-grant-" + id,
  };
}

test("a restart keeps the original attempt, reservation and approval consumed as one unit", () => {
  const first = claim("one");
  const next = claim("two");
  expect(createAdmissionConsumer(root)(first)).toBe(true);
  const reopened = createAdmissionConsumer(root);
  expect(reopened(first)).toBe(false);
  expect(reopened({ ...next, operationId: first.operationId, dispatchId: first.dispatchId })).toBe(false);
  expect(reopened({ ...next, reservationId: first.reservationId })).toBe(false);
  expect(reopened({ ...next, grantId: first.grantId })).toBe(false);
  // Rejected attempts must not consume any of the unrelated values they carried.
  expect(reopened(next)).toBe(true);
  expect(createAdmissionConsumer(root)(next)).toBe(false);
});

test("the ledger distinguishes operation/dispatch pairs and reservation generations", () => {
  const consume = createAdmissionConsumer(root);
  const base = { ...claim("one"), grantId: null };
  expect(consume(base)).toBe(true);
  expect(consume({ ...base, operationId: "another", dispatchAdmittedSeq: 8 })).toBe(true);
  expect(consume({ ...base, dispatchId: "another", budgetGeneration: 4 })).toBe(true);
  expect(consume({ ...base, dispatchId: "last" })).toBe(false);
});

test("each account and the unscoped mode have independent replay protection", () => {
  const consume = createAdmissionConsumer(root);
  for (const accountScope of [null, "fixture-account", "second-account"]) {
    const input = { ...claim("shared"), accountScope };
    expect(consume(input)).toBe(true);
    expect(consume(input)).toBe(false);
  }
});

test("the durable ledger does not store raw account, grant or dispatch identifiers", () => {
  const item = claim("private");
  expect(createAdmissionConsumer(root)(item)).toBe(true);
  const data = fs.readFileSync(path.join(root, "dispatch-admissions.sqlite"));
  for (const field of Object.values(item)) {
    if (typeof field === "string") expect(data.includes(field)).toBe(false);
  }
});

test("storage failure never acknowledges a claim or falls back to memory", () => {
  const dir = path.join(root, "ledger");
  const consume = createAdmissionConsumer(dir);
  expect(fs.existsSync(dir)).toBe(false);
  fs.writeFileSync(dir, "occupied");
  const item = claim("retry");
  expect(() => consume(item)).toThrow();
  expect(fs.readFileSync(dir, "utf8")).toBe("occupied");
  fs.unlinkSync(dir);
  expect(consume(item)).toBe(true);
  expect(consume(item)).toBe(false);
});
