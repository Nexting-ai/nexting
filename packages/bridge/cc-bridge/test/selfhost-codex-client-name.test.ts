import { expect, test } from "vitest";
import fs from "node:fs";
import { CODEX_CLIENT_NAME, mapOriginator } from "../src/scanner.js";

// Codex stores each app-server client's `clientInfo.name` as the rollout
// originator. The official Nexting bridge recognises its own threads by its
// name, so this distribution uses a distinct one and does not claim the
// official bridge's threads either.
test("Codex threads created here carry their own originator and official ones are not claimed", () => {
  expect(CODEX_CLIENT_NAME).toBe("nexting-agent-control-codex");
  expect(mapOriginator(CODEX_CLIENT_NAME)).toBe("bridge");
  expect(mapOriginator("pinclaw-codex-bridge")).toBeNull();
  expect(mapOriginator("Codex Desktop")).toBe("desktop");
  for (const file of ["engine/codex-adapter.ts", "codex-thread-source.ts", "codex-sidebar-actions.ts", "codex-thread-title.ts"]) {
    const source = fs.readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    expect(source, file).toContain("CODEX_CLIENT_NAME");
    expect(source, file).not.toMatch(/pinclaw-codex/);
  }
});
