import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listCodexPrompts, expandCodexPrompt } from "../src/codex-prompts.js";

let dir: string;
const noSkillScan = { userSkillDirs: [], pluginDirs: [] };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-prompts-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(name: string, body: string) {
  fs.writeFileSync(path.join(dir, name), body);
}

function writeSkill(root: string, name: string, body: string) {
  const skillDir = path.join(root, name);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), body);
}

describe("listCodexPrompts", () => {
  it("returns empty (not an error) when the prompts dir doesn't exist", async () => {
    const listing = await listCodexPrompts(path.join(dir, "nope"), noSkillScan);
    expect(listing).toEqual({ skills: [], commands: [] });
  });

  it("lists .md prompts as /name commands, sorted, ignoring other files", async () => {
    write("review.md", "Review the current diff carefully.");
    write("deploy.md", "Deploy to prod.");
    write("notes.txt", "not a prompt");
    const listing = await listCodexPrompts(dir, {
      userSkillDirs: [],
      pluginDirs: [],
    });
    expect(listing.skills).toEqual([]);
    expect(listing.commands.map((c) => c.name)).toEqual(["/deploy", "/review"]);
    expect(listing.commands[1].description).toBe(
      "Review the current diff carefully.",
    );
    expect(listing.commands[0].scope).toBe("user");
  });

  it("prefers frontmatter description; falls back to first meaningful line", async () => {
    write("a.md", "---\ndescription: From frontmatter\n---\n\n# Heading\nbody");
    write("b.md", "\n\n# Do the thing\nrest");
    const listing = await listCodexPrompts(dir, {
      userSkillDirs: [],
      pluginDirs: [],
    });
    const byName = Object.fromEntries(
      listing.commands.map((c) => [c.name, c.description]),
    );
    expect(byName["/a"]).toBe("From frontmatter");
    expect(byName["/b"]).toBe("Do the thing");
  });

  it("lists nested prompts as colon-namespaced commands", async () => {
    fs.mkdirSync(path.join(dir, "review"), { recursive: true });
    write("review/security.md", "Review for security issues.");

    const listing = await listCodexPrompts(dir, noSkillScan);

    expect(listing.commands.map((c) => c.name)).toEqual(["/review:security"]);
  });

  it("also syncs Codex skills from user, project, and plugin locations", async () => {
    const prompts = path.join(dir, "prompts");
    fs.mkdirSync(prompts, { recursive: true });
    fs.writeFileSync(
      path.join(prompts, "review.md"),
      "Review the current diff carefully.",
    );

    const userSkills = path.join(dir, "codex-skills");
    const projectSkills = path.join(dir, "project", ".agents", "skills");
    const pluginRoot = path.join(dir, "plugins");
    writeSkill(
      userSkills,
      "test-driven-development",
      "---\nname: test-driven-development\ndescription: TDD workflow\n---\n",
    );
    writeSkill(
      projectSkills,
      "ios-to-android-port",
      "---\nname: ios-to-android-port\ndescription: Port iOS features\n---\n",
    );
    const pluginSkill = path.join(
      pluginRoot,
      "cache",
      "openai-primary-runtime",
      "documents",
      "26.601.10930",
      "skills",
      "documents",
    );
    fs.mkdirSync(pluginSkill, { recursive: true });
    fs.writeFileSync(
      path.join(pluginSkill, "SKILL.md"),
      "---\nname: documents\ndescription: Work with docs\n---\n",
    );

    const listing = await listCodexPrompts(prompts, {
      cwd: path.join(dir, "project"),
      userSkillDirs: [userSkills],
      pluginDirs: [pluginRoot],
    });

    expect(listing.commands.map((c) => c.name)).toEqual(["/review"]);
    expect(listing.skills.map((s) => [s.name, s.source])).toEqual([
      ["ios-to-android-port", "project"],
      ["test-driven-development", "user"],
      ["documents:documents", "plugin"],
    ]);
  });

  it("still syncs skills when the prompts directory is missing", async () => {
    const userSkills = path.join(dir, "codex-skills");
    writeSkill(
      userSkills,
      "systematic-debugging",
      "---\nname: systematic-debugging\ndescription: Debug rigorously\n---\n",
    );

    const listing = await listCodexPrompts(path.join(dir, "missing-prompts"), {
      userSkillDirs: [userSkills],
      pluginDirs: [],
    });

    expect(listing.commands).toEqual([]);
    expect(
      listing.skills.map((s) => [s.name, s.description, s.source]),
    ).toEqual([["systematic-debugging", "Debug rigorously", "user"]]);
  });
});

describe("expandCodexPrompt", () => {
  it("expands /name into the prompt body (frontmatter stripped)", () => {
    write("ship.md", "---\ndescription: d\n---\nShip it safely.");
    expect(expandCodexPrompt("/ship", dir)).toBe("Ship it safely.");
  });

  it("substitutes $ARGUMENTS; appends trailing args otherwise", () => {
    write("fix.md", "Fix the bug in $ARGUMENTS now.");
    write("plain.md", "Do the standard review.");
    expect(expandCodexPrompt("/fix login flow", dir)).toBe(
      "Fix the bug in login flow now.",
    );
    expect(expandCodexPrompt("/plain extra context", dir)).toBe(
      "Do the standard review.\n\nextra context",
    );
  });

  it("expands nested colon-namespaced prompts", () => {
    fs.mkdirSync(path.join(dir, "review"), { recursive: true });
    write("review/security.md", "Review security for $ARGUMENTS.");

    expect(expandCodexPrompt("/review:security auth flow", dir)).toBe(
      "Review security for auth flow.",
    );
  });

  it("passes through non-matching text, non-slash text, and path tricks", () => {
    write("real.md", "body");
    expect(expandCodexPrompt("hello /real", dir)).toBe("hello /real");
    expect(expandCodexPrompt("/missing args", dir)).toBe("/missing args");
    expect(expandCodexPrompt("/../etc/passwd", dir)).toBe("/../etc/passwd");
    expect(expandCodexPrompt("/a/b", dir)).toBe("/a/b");
  });
});
