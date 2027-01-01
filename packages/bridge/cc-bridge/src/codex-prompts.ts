// Codex custom prompts (~/.codex/prompts/*.md) — the codex engine's answer to
// cc_list_skills, surfaced through the SAME SkillListing shape the phone
// already speaks: each prompt is a command ("/name"), and Codex/agent/plugin
// SKILL.md files are surfaced as skills.
//
// Unlike claude's stream-json child, `codex app-server` does NOT expand custom
// prompts itself — that's a TUI feature. So the bridge also owns expansion:
// `expandCodexPrompt` rewrites a leading "/name [args]" into the prompt body
// at send time (codex-adapter calls it from encodeUserTurn).

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SkillListing, CommandEntry, SkillEntry } from "./types.js";
import {
  collectFiles,
  commandNameFromPath,
  parseFrontmatter,
  pluginNameFromPath,
  sortSkills,
} from "./skills-scanner.js";

/** These commands have native side effects. Never expand them as custom
 * prompts or submit them as an ordinary app-server conversation turn. */
export function isCodexNativeModeCommand(content: string): boolean {
  return /^\/(?:persistent|goal)(?:\s|$)/i.test(content.trimStart());
}

export function codexPromptsDir(): string {
  return path.join(os.homedir(), ".codex", "prompts");
}

export type CodexPromptListOptions = {
  /** Active project cwd; adds project-local `.agents/skills`. */
  cwd?: string;
  /** Override for tests; defaults to the user's Codex/agent skill roots. */
  userSkillDirs?: string[];
  /** Override for tests; defaults to `~/.codex/plugins`. */
  pluginDirs?: string[];
};

/** Frontmatter `description:` if present, else the first meaningful body line. */
function promptDescription(body: string): string {
  const lines = body.split("\n");
  let i = 0;
  if (lines[0]?.trim() === "---") {
    for (let j = 1; j < lines.length; j++) {
      const m = lines[j].match(/^description:\s*(.+)$/);
      if (m)
        return m[1]
          .trim()
          .replace(/^["']|["']$/g, "")
          .slice(0, 200);
      if (lines[j].trim() === "---") {
        i = j + 1;
        break;
      }
    }
  }
  for (; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t && t !== "---") return t.replace(/^#+\s*/, "").slice(0, 200);
  }
  return "";
}

export async function listCodexPrompts(
  dir = codexPromptsDir(),
  opts: CodexPromptListOptions = {},
): Promise<SkillListing> {
  const files = await collectFiles(dir, 4, (name) =>
    name.toLowerCase().endsWith(".md"),
  );
  const commands: CommandEntry[] = [];
  for (const f of files.sort()) {
    let description = "";
    try {
      description = promptDescription(await fsp.readFile(f, "utf8"));
    } catch {
      /* unreadable → still listed, no description */
    }
    commands.push({
      name: commandNameFromPath(dir, f),
      description,
      scope: "user",
    });
  }
  return { skills: await listCodexSkills(opts), commands };
}

async function readCodexSkill(
  file: string,
  source: SkillEntry["source"],
  namePrefix?: string,
): Promise<SkillEntry | null> {
  try {
    const fm = parseFrontmatter(await fsp.readFile(file, "utf8"));
    const base = fm.name ?? path.basename(path.dirname(file));
    return {
      name: namePrefix ? `${namePrefix}:${base}` : base,
      description: fm.description ?? "",
      source,
    };
  } catch {
    return null;
  }
}

async function listCodexSkills(
  opts: CodexPromptListOptions,
): Promise<SkillEntry[]> {
  const home = os.homedir();
  const isSkill = (n: string) => n === "SKILL.md";
  const sources: Array<{
    root: string;
    depth: number;
    source: SkillEntry["source"];
    pluginRoot?: string;
  }> = [];

  if (opts.cwd?.trim()) {
    sources.push({
      root: path.join(opts.cwd, ".agents", "skills"),
      depth: 3,
      source: "project",
    });
  }
  for (const root of opts.userSkillDirs ?? [
    path.join(home, ".codex", "skills"),
    path.join(home, ".agents", "skills"),
  ]) {
    sources.push({ root, depth: 3, source: "user" });
  }
  for (const root of opts.pluginDirs ?? [
    path.join(home, ".codex", "plugins"),
  ]) {
    sources.push({ root, depth: 8, source: "plugin", pluginRoot: root });
  }

  const skills: SkillEntry[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const files = await collectFiles(source.root, source.depth, isSkill);
    const entries = await Promise.all(
      files.map((f) =>
        readCodexSkill(
          f,
          source.source,
          source.pluginRoot
            ? pluginNameFromPath(source.pluginRoot, f)
            : undefined,
        ),
      ),
    );
    for (const e of entries) {
      if (!e || seen.has(e.name)) continue;
      seen.add(e.name);
      skills.push(e);
    }
  }
  return sortSkills(skills);
}

/** Strip the frontmatter block (the listing reads it; the model shouldn't). */
function stripFrontmatter(body: string): string {
  if (!body.startsWith("---")) return body;
  const end = body.indexOf("\n---", 3);
  if (end < 0) return body;
  return body.slice(body.indexOf("\n", end + 1) + 1).replace(/^\n+/, "");
}

/** Expand a leading "/name [args]" into the prompt body ($ARGUMENTS substituted,
 * or args appended). Anything that doesn't match a prompt file passes through
 * untouched — including claude-style commands the user types by habit. */
export function expandCodexPrompt(
  content: string,
  dir = codexPromptsDir(),
): string {
  if (!content.startsWith("/")) return content;
  const space = content.search(/\s/);
  const name = (space < 0 ? content : content.slice(0, space)).slice(1);
  const args = space < 0 ? "" : content.slice(space + 1).trim();
  const parts = name.split(":");
  if (
    !name ||
    parts.some(
      (part) => !part || part === "." || part === ".." || /[/\\]/.test(part),
    )
  ) {
    return content;
  }
  let body: string;
  try {
    body = fs.readFileSync(path.join(dir, ...parts) + ".md", "utf8");
  } catch {
    return content;
  }
  body = stripFrontmatter(body).trim();
  if (body.includes("$ARGUMENTS")) return body.replaceAll("$ARGUMENTS", args);
  return args ? `${body}\n\n${args}` : body;
}
