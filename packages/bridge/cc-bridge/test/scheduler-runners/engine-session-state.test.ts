import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CODEX_CONFIG_READ_TIMEOUT_MS, isEngineSessionState } from "../../src/scheduler-runners/index.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function fakeHome(): string {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "engine-state-"));
  roots.push(home);
  fs.mkdirSync(path.join(home, ".grok", "sessions", "%2Fproject", "session-1"), { recursive: true });
  fs.mkdirSync(path.join(home, "project"), { recursive: true });
  return home;
}

describe("an agent's own session notes", () => {
  it("lets Grok Build write the plan of its own session and nothing else there", () => {
    const home = fakeHome();
    const session = path.join(home, ".grok", "sessions", "%2Fproject", "session-1");
    expect(isEngineSessionState("grok", path.join(session, "plan.md"), home)).toBe(true);
    expect(isEngineSessionState("grok", path.join(session, "notes.md"), home)).toBe(false);
    expect(isEngineSessionState("grok", path.join(home, ".grok", "config.toml"), home)).toBe(false);
    expect(isEngineSessionState("grok", path.join(home, "project", "plan.md"), home)).toBe(false);
    expect(isEngineSessionState("grok", "plan.md", home)).toBe(false);
    expect(isEngineSessionState("grok", path.join(session, "..", "..", "..", "..", "project", "plan.md"), home)).toBe(false);
    expect(isEngineSessionState("codex", path.join(session, "plan.md"), home)).toBe(false);
  });

  it("does not follow a link out of the session folder", () => {
    const home = fakeHome();
    const session = path.join(home, ".grok", "sessions", "%2Fproject", "session-1");
    fs.symlinkSync(path.join(home, "project"), path.join(session, "escape"));
    expect(isEngineSessionState("grok", path.join(session, "escape", "plan.md"), home)).toBe(false);
  });

  it("gives Codex time to index a long history on its first start", () => {
    expect(CODEX_CONFIG_READ_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
  });
});
