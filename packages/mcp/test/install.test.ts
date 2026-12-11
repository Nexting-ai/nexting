import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runInstallCommand } from "../src/install.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("nexting-mcp install / uninstall", () => {
  it("copies bundled MCP artifacts and skill into target directories and cleans them up on uninstall", () => {
    const fakeBundle = makeTempDir("nexting-mcp-bundle-");
    for (const file of ["nexting-mcp.mjs", "nexting-scheduler-host.mjs", "nexting-scheduler-core.mjs"]) {
      writeFileSync(path.join(fakeBundle, file), `// ${file}\n`);
    }
    const skillSrc = path.join(fakeBundle, "skill");
    mkdirSync(path.join(skillSrc, "scenes"), { recursive: true });
    writeFileSync(path.join(skillSrc, "SKILL.md"), "# Nexting Skill\n");
    writeFileSync(path.join(skillSrc, "scenes", "hand-over.md"), "# Hand Over\n");

    const fakeHome = makeTempDir("nexting-mcp-home-");
    const env = {
      ...process.env,
      HOME: fakeHome,
      NEXTING_INSTALL_HOME: path.join(fakeHome, ".nexting"),
      NEXTING_SKIP_CLI_REGISTER: "1",
    };

    const dryLogs: string[] = [];
    runInstallCommand({
      mode: "install",
      dryRun: true,
      env,
      bundleDir: fakeBundle,
      stdout: line => dryLogs.push(line),
    });
    expect(existsSync(path.join(fakeHome, ".nexting", "mcp", "nexting-mcp.mjs"))).toBe(false);
    expect(dryLogs.some(line => line.includes("would copy MCP bundle"))).toBe(true);

    const installLogs: string[] = [];
    const installed = runInstallCommand({
      mode: "install",
      dryRun: false,
      env,
      bundleDir: fakeBundle,
      stdout: line => installLogs.push(line),
    });
    expect(existsSync(installed.serverPath)).toBe(true);
    expect(existsSync(path.join(fakeHome, ".nexting", "mcp", "nexting-scheduler-host.mjs"))).toBe(true);
    expect(existsSync(path.join(fakeHome, ".nexting", "mcp", "nexting-scheduler-core.mjs"))).toBe(true);
    expect(readFileSync(path.join(installed.skillPath, "SKILL.md"), "utf8")).toContain("Nexting Skill");
    expect(readFileSync(path.join(installed.skillPath, "scenes", "hand-over.md"), "utf8")).toContain("Hand Over");

    runInstallCommand({
      mode: "uninstall",
      dryRun: false,
      env,
      stdout: () => {},
    });
    expect(existsSync(path.join(fakeHome, ".nexting", "mcp"))).toBe(false);
    expect(existsSync(installed.skillPath)).toBe(false);
  });
});
