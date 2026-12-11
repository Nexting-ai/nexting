// Scan the Mac for Cursor Agent skills.
//
// Cursor loads SKILL.md packages from:
//   <cwd>/.cursor/skills          (project)
//   ~/.cursor/skills              (user)
// Higher-priority (project) names win. Vendor-shipped defaults (shell / canvas /
// statusline) are hidden so the phone list matches what the user installed.

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  collectFiles,
  parseFrontmatter,
  sortSkills,
} from "./skills-scanner.js";
import type { SkillEntry, SkillListing } from "./types.js";

const CURSOR_SHIPPED = new Set(["shell", "canvas", "statusline"]);

export type CursorSkillsScanOptions = {
  cwd?: string;
  home?: string;
};

async function isDir(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function readSkillFile(
  file: string,
  source: SkillEntry["source"],
): Promise<SkillEntry | null> {
  try {
    const fm = parseFrontmatter(await fsp.readFile(file, "utf8"));
    const name = (fm.name ?? path.basename(path.dirname(file))).trim();
    if (!name || CURSOR_SHIPPED.has(name.toLowerCase())) return null;
    return { name, description: fm.description ?? "", source };
  } catch {
    return null;
  }
}

export async function listCursorSkills(
  opts: CursorSkillsScanOptions = {},
): Promise<SkillListing> {
  try {
    const home = opts.home ?? os.homedir();
    const cwd = opts.cwd?.trim() ? path.resolve(opts.cwd) : undefined;
    const isSkill = (n: string) => n === "SKILL.md";

    const sources: Array<[string, SkillEntry["source"]]> = [];
    if (cwd) sources.push([path.join(cwd, ".cursor", "skills"), "project"]);
    sources.push([path.join(home, ".cursor", "skills"), "user"]);

    const skills: SkillEntry[] = [];
    const seen = new Set<string>();
    for (const [root, source] of sources) {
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
    return { skills: sortSkills(skills), commands: [] };
  } catch (e) {
    return { skills: [], commands: [], error: (e as Error).message };
  }
}
