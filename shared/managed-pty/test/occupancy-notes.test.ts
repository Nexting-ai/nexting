import assert from "node:assert/strict";
import test from "node:test";
import {
  hasOccupancyProbeFailure,
  isOccupancyProbeFailureNote,
} from "../src/protocol.js";

test("isOccupancyProbeFailureNote and hasOccupancyProbeFailure recognize all POSIX and Win32 probe failure notes", () => {
  const failureNotes = [
    "ps_probe_failed",
    "lsof_probe_failed",
    "win32_process_probe_failed",
    "win32_open_file_probe_failed",
    "win32_elevated_target_cmdline_hidden",
    "posix_process_probes_unavailable_on_win32",
    "custom_probe_failed",
    "future_probes_unavailable",
    "future_probes_unavailable_on_os",
    "custom_cmdline_hidden",
  ];

  for (const note of failureNotes) {
    assert.equal(isOccupancyProbeFailureNote(note), true, `Expected failure note: ${note}`);
    assert.equal(hasOccupancyProbeFailure([note]), true, `Expected failure array for: ${note}`);
  }

  for (const benign of ["", "   ", "empty_native_session_id", "ok"]) {
    assert.equal(isOccupancyProbeFailureNote(benign), false, `Expected non-failure note: ${benign}`);
  }

  assert.equal(hasOccupancyProbeFailure(undefined), false);
  assert.equal(hasOccupancyProbeFailure(null), false);
  assert.equal(hasOccupancyProbeFailure([]), false);
  assert.equal(hasOccupancyProbeFailure(["ok"]), false);
  assert.equal(hasOccupancyProbeFailure(["ok", "win32_process_probe_failed"]), true);
  // Malformed notes payloads must fail closed.
  assert.equal(hasOccupancyProbeFailure({}), true);
  assert.equal(hasOccupancyProbeFailure("win32_process_probe_failed"), true);
  assert.equal(hasOccupancyProbeFailure([123]), true);
});
