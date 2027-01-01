import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { flushTelemetry } from "../src/node-dial.mjs";
import { NEXTING_HOSTS, ORIGIN_REPORT_PATH } from "../src/product.mjs";

test("an unconfigured build reaches no server", () => {
  for (const host of NEXTING_HOSTS) assert.match(host, /\.invalid$/);
});

test("without a report path nothing is recorded or sent", async () => {
  assert.equal(ORIGIN_REPORT_PATH, undefined);
  const telemetryFile = path.join(mkdtempSync(path.join(tmpdir(), "origin-report-")), "pending.json");
  assert.deepEqual(await flushTelemetry("Bearer test", { telemetryFile }), { posted: 0 });
  assert.equal(existsSync(telemetryFile), false);
});
