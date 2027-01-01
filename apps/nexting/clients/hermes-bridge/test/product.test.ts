import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_RELAY_URL } from "../src/product.js";

test("this build names no relay, the config file has to", () => {
  assert.equal(DEFAULT_RELAY_URL, undefined);
});
