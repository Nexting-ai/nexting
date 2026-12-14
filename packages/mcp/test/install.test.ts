import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

  it("installs and uninstalls the optional ephemeral Pi extension without touching ~/.pi/agent/mcp.json", () => {
    const fakeBundle = makeTempDir("nexting-mcp-pi-bundle-");
    for (const file of ["nexting-mcp.mjs", "nexting-scheduler-host.mjs", "nexting-scheduler-core.mjs", "nexting-pi-mcp.mjs"]) {
      writeFileSync(path.join(fakeBundle, file), `// ${file}\n`);
    }
    const skillSrc = path.join(fakeBundle, "skill");
    mkdirSync(skillSrc, { recursive: true });
    writeFileSync(path.join(skillSrc, "SKILL.md"), "# Nexting Skill\n");

    const fakeHome = makeTempDir("nexting-mcp-pi-home-");
    const env = {
      ...process.env,
      HOME: fakeHome,
      NEXTING_INSTALL_HOME: path.join(fakeHome, ".nexting"),
      NEXTING_SKIP_CLI_REGISTER: "1",
    };

    const logs: string[] = [];
    runInstallCommand({ mode: "install", dryRun: false, env, bundleDir: fakeBundle, stdout: line => logs.push(line) });
    const extPath = path.join(fakeHome, ".nexting", "mcp", "nexting-pi-mcp.mjs");
    expect(existsSync(extPath)).toBe(true);
    expect(existsSync(path.join(fakeHome, ".pi"))).toBe(false);
    expect(logs.some(line => line.includes("pi -e " + extPath) && line.includes("--skill"))).toBe(true);

    runInstallCommand({ mode: "uninstall", dryRun: false, env, stdout: () => {} });
    expect(existsSync(extPath)).toBe(false);
    expect(existsSync(path.join(fakeHome, ".nexting", "mcp"))).toBe(false);
  });
});

function fixture() {
  const home = makeTempDir("nexting-user-");
  const bundleDir = makeTempDir("nexting-package-");
  for (const name of ["nexting-mcp.mjs", "nexting-scheduler-host.mjs", "nexting-scheduler-core.mjs"]) {
    writeFileSync(path.join(bundleDir, name), "// first");
  }
  mkdirSync(path.join(bundleDir, "skill", "scenes"), { recursive: true });
  writeFileSync(path.join(bundleDir, "skill", "SKILL.md"), "Nexting");
  writeFileSync(path.join(bundleDir, "skill", "scenes", "ask.md"), "Ask");
  const env = { HOME: home, PATH: "/usr/bin:/bin", NEXTING_SKIP_CLI_REGISTER: "1" };
  const run = (mode: "install" | "uninstall") => runInstallCommand({ mode, env, bundleDir, dryRun: false, stdout: () => {} });
  return { home, bundleDir, run, env };
}

it("preserves unrelated and edited files, including changes made after an upgrade", () => {
  const { run, bundleDir } = fixture();
  const { skillPath, serverPath } = run("install");
  const custom = path.join(skillPath, "custom.txt");
  writeFileSync(custom, "mine");
  writeFileSync(path.join(bundleDir, "nexting-mcp.mjs"), "// new");
  run("install");
  expect(readFileSync(serverPath, "utf8")).toBe("// new");
  const edited = path.join(skillPath, "scenes", "ask.md");
  writeFileSync(edited, "personalized");
  expect(() => run("install")).toThrow(/conflict/i);
  run("uninstall");
  expect(readFileSync(custom, "utf8")).toBe("mine");
  expect(readFileSync(edited, "utf8")).toBe("personalized");
  expect(existsSync(serverPath)).toBe(false);
});

it("does not claim a pre-existing skill or remove it on uninstall", () => {
  const { home, run } = fixture();
  const skill = path.join(home, ".agents", "skills", "nexting");
  mkdirSync(skill, { recursive: true });
  writeFileSync(path.join(skill, "SKILL.md"), "mine");
  expect(() => run("install")).toThrow(/conflict/i);
  expect(() => run("uninstall")).toThrow(/receipt/i);
  expect(readFileSync(path.join(skill, "SKILL.md"), "utf8")).toBe("mine");
});

it("never launches or replaces an existing Claude registration", () => {
  const { home, env, run } = fixture();
  env.PATH = home + ":/usr/bin:/bin";
  env.NEXTING_SKIP_CLI_REGISTER = "0";
  const profile = path.join(home, ".claude.json");
  const original = JSON.stringify({ mcpServers: { nexting: { command: "my-server" } } });
  writeFileSync(profile, original);
  writeFileSync(path.join(home, "claude"), '#!/bin/sh\ntouch "$HOME/called"\n', { mode: 0o755 });
  expect(() => run("install")).toThrow(/MCP conflict/);
  expect(readFileSync(profile, "utf8")).toBe(original);
  expect(existsSync(path.join(home, "called"))).toBe(false);
  expect(existsSync(path.join(home, ".nexting"))).toBe(false);
});

it("backs up an older registered installation and requires the original client to remove it", () => {
  const { home, env, run } = fixture();
  const initial = run("install");
  rmSync(path.join(home, ".nexting", "mcp-install.json"));
  writeFileSync(path.join(initial.skillPath, "SKILL.md"), "legacy edit");
  const profile = path.join(home, ".claude.json");
  const entry = { command: "node", args: [initial.serverPath] };
  writeFileSync(profile, JSON.stringify({ mcpServers: { nexting: entry } }));
  writeFileSync(path.join(home, "claude"), '#!/bin/sh\n[ "$2" = remove ] && echo "{}" > "$HOME/.claude.json"\n', { mode: 0o755 });
  env.PATH = home + ":/usr/bin:/bin";
  env.NEXTING_SKIP_CLI_REGISTER = "0";
  run("install");
  const dir = path.join(home, ".nexting");
  const backup = readdirSync(dir).find(name => name.startsWith("before-upgrade-"));
  expect(readFileSync(path.join(dir, backup!, "SKILL.md"), "utf8")).toBe("legacy edit");
  env.PATH = "/usr/bin:/bin";
  expect(() => run("uninstall")).toThrow(/original claude/);
  expect(existsSync(initial.serverPath)).toBe(true);
  env.PATH = home + ":/usr/bin:/bin";
  writeFileSync(profile, JSON.stringify({ mcpServers: { nexting: { ...entry, env: { CUSTOM: "1" } } } }));
  expect(() => run("uninstall")).toThrow(/conflict/);
  expect(existsSync(initial.serverPath)).toBe(true);
  writeFileSync(profile, JSON.stringify({ mcpServers: { nexting: entry } }));
  run("uninstall");
  expect(existsSync(initial.serverPath)).toBe(false);
});
