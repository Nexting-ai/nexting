// Scan the Mac for Grok Build skills + slash commands.
//
// Locations follow the official Grok user-guide (08-skills.md), highest first:
//   ./.grok/skills + ./.agents/skills          (cwd)
//   <repo>/.grok/skills + <repo>/.agents/skills
//   ~/.grok/skills + ~/.agents/skills          (user)
//   ~/.claude/skills and ~/.cursor/skills      (compat, lowest)
// Commands are flat *.md under a sibling commands/ directory.

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  collectFiles,
  commandNameFromPath,
  parseFrontmatter,
  sortSkills,
} from "./skills-scanner.js";
import type { CommandEntry, SkillEntry, SkillListing } from "./types.js";

const CURSOR_SHIPPED = new Set(["shell", "canvas", "statusline"]);

export type GrokSkillsScanOptions = {
  cwd?: string;
  home?: string;
  claudeCompat?: boolean;
  cursorCompat?: boolean;
};

function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function walkToRepoRoot(cwd: string): Promise<string[]> {
  const out: string[] = [];
  let dir = path.resolve(cwd);
  for (let i = 0; i < 16; i++) {
    out.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    try {
      await fsp.stat(path.join(dir, ".git"));
      break;
    } catch {
      dir = parent;
    }
  }
  return out;
}

async function readSkillFile(
  file: string,
  source: SkillEntry["source"],
): Promise<SkillEntry | null> {
  try {
    const fm = parseFrontmatter(await fsp.readFile(file, "utf8"));
    const raw = fm.name ?? path.basename(path.dirname(file));
    const name = normalizeName(raw);
    if (!name || CURSOR_SHIPPED.has(name)) return null;
    return { name, description: fm.description ?? "", source };
  } catch {
    return null;
  }
}

async function readCommandFile(
  file: string,
  root: string,
  scope: CommandEntry["scope"],
): Promise<CommandEntry | null> {
  try {
    const fm = parseFrontmatter(await fsp.readFile(file, "utf8"));
    return {
      name: commandNameFromPath(root, file),
      description: fm.description ?? "",
      scope,
    };
  } catch {
    return null;
  }
}

/** Official Grok skill + command listing for the phone cloud-skills page. */
export async function listGrokSkills(
  opts: GrokSkillsScanOptions = {},
): Promise<SkillListing> {
  try {
    const home = opts.home ?? os.homedir();
    const cwd = opts.cwd?.trim() ? path.resolve(opts.cwd) : undefined;
    const claudeCompat = opts.claudeCompat !== false;
    const cursorCompat = opts.cursorCompat !== false;
    const isSkill = (n: string) => n === "SKILL.md";
    const isMd = (n: string) => n.toLowerCase().endsWith(".md");

    const skillSources: Array<[string, SkillEntry["source"]]> = [];
    const cmdSources: Array<[string, CommandEntry["scope"]]> = [];

    if (cwd) {
      const chain = await walkToRepoRoot(cwd);
      for (const [i, dir] of chain.entries()) {
        const source: SkillEntry["source"] = i === 0 ? "project" : "project";
        const scope: CommandEntry["scope"] = "project";
        for (const vendor of [".grok", ".agents"]) {
          skillSources.push([path.join(dir, vendor, "skills"), source]);
          cmdSources.push([path.join(dir, vendor, "commands"), scope]);
        }
      }
    }

    skillSources.push([path.join(home, ".grok", "skills"), "user"]);
    skillSources.push([path.join(home, ".agents", "skills"), "user"]);
    cmdSources.push([path.join(home, ".grok", "commands"), "user"]);
    cmdSources.push([path.join(home, ".agents", "commands"), "user"]);

    if (claudeCompat) {
      skillSources.push([path.join(home, ".claude", "skills"), "user"]);
      cmdSources.push([path.join(home, ".claude", "commands"), "user"]);
    }
    if (cursorCompat) {
      skillSources.push([path.join(home, ".cursor", "skills"), "user"]);
    }

    const skills: SkillEntry[] = [];
    const seen = new Set<string>();
    for (const [root, source] of skillSources) {
      if (!(await isDir(root))) continue;
      const files = await collectFiles(root, 3, isSkill);
      const entries = await Promise.all(
        files.map((f) => readSkillFile(f, source)),
      );
      for (const e of entries) {
        if (!e || seen.has(e.name)) continue;
        seen.add(e.name);
        skills.push(e);
      }
    }

    const commands: CommandEntry[] = [];
    const seenCmd = new Set<string>();
    for (const [root, scope] of cmdSources) {
      if (!(await isDir(root))) continue;
      const files = await collectFiles(root, 4, isMd);
      const entries = await Promise.all(
        files.map((f) => readCommandFile(f, root, scope)),
      );
      for (const e of entries) {
        if (!e || seenCmd.has(e.name)) continue;
        seenCmd.add(e.name);
        commands.push(e);
      }
    }
    commands.sort((a, b) => a.name.localeCompare(b.name));

    return { skills: sortSkills(skills), commands };
  } catch (e) {
    return { skills: [], commands: [], error: (e as Error).message };
  }
}
