import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SkillEntry, CommandEntry, SkillListing } from "./types.js";

/** Pull `name` and `description` from a Markdown YAML frontmatter block.
 * Only the leading `--- ... ---` block is parsed; each value is taken from its
 * single line (frontmatter descriptions in this codebase are one — long — line).
 * Surrounding quotes are stripped. Missing fields come back undefined. */
export function parseFrontmatter(content: string): {
  name?: string;
  description?: string;
} {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const lines = m[1].split(/\r?\n/);
  const grab = (key: string): string | undefined => {
    const re = new RegExp(`^${key}\\s*:`);
    const line = lines.find((l) => re.test(l));
    if (!line) return undefined;
    const v = line.slice(line.indexOf(":") + 1).trim();
    return v.replace(/^["']|["']$/g, "").trim() || undefined;
  };
  return { name: grab("name"), description: grab("description") };
}

/** Claude Code names a command by its path under commands/, ":"-joined, no ".md".
 * e.g. commands/git/commit.md -> "/git:commit", commands/grill.md -> "/grill". */
export function commandNameFromPath(root: string, file: string): string {
  const rel = path.relative(root, file).replace(/\.md$/i, "");
  return "/" + rel.split(path.sep).join(":");
}

/** Recursively collect files under `root` matching `match`, bounded by `maxDepth`
 * (root is depth 0). Skips node_modules/.git. Silent on unreadable dirs. */
export async function collectFiles(
  root: string,
  maxDepth: number,
  match: (name: string) => boolean,
): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    let dirents: import("node:fs").Dirent[];
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      const full = path.join(dir, d.name);
      if (d.isFile()) {
        if (match(d.name)) out.push(full);
      } else if (
        d.isDirectory() &&
        depth < maxDepth &&
        d.name !== "node_modules" &&
        d.name !== ".git"
      ) {
        await walk(full, depth + 1);
      }
    }
  }
  await walk(root, 0);
  return out;
}

/** Derive the owning plugin's name from a skill file path under the plugins
 * root. Claude Code namespaces plugin skills as `<plugin>:<skill>` — without
 * the prefix, searching the name the user actually knows finds nothing.
 * Known layouts:
 *   cache/<marketplace>/<plugin>/<version>/skills/<skill>/SKILL.md
 *   marketplaces/<marketplace>/plugins/<plugin>/skills/<skill>/SKILL.md
 * Returns undefined when the path has no `skills` segment to anchor on. */
export function pluginNameFromPath(
  pluginsRoot: string,
  file: string,
): string | undefined {
  const segs = path.relative(pluginsRoot, file).split(path.sep);
  const skillsIdx = segs.lastIndexOf("skills");
  if (skillsIdx < 1) return undefined;
  let candidate = segs[skillsIdx - 1];
  // cache layout keeps a version dir between plugin and skills — step over it
  if (/^\d+(\.\d+)*([-.].*)?$/.test(candidate) && skillsIdx >= 2) {
    candidate = segs[skillsIdx - 2];
  }
  return candidate || undefined;
}

const SOURCE_RANK: Record<SkillEntry["source"], number> = {
  project: 0,
  user: 1,
  plugin: 2,
};

/** Project skills (tied to the active cwd) first, then the user's own, then
 * plugins — alphabetical within each group. */
export function sortSkills(skills: SkillEntry[]): SkillEntry[] {
  return [...skills].sort(
    (a, b) =>
      SOURCE_RANK[a.source] - SOURCE_RANK[b.source] ||
      a.name.localeCompare(b.name),
  );
}

async function readSkill(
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

async function readCommand(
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

/** Scan the Mac for the user's REAL skills + custom commands. `cwd` (the active
 * session's project) adds project-scoped `.claude/skills` + `.claude/commands`.
 * Always includes user (~/.claude) + plugin skills. */
export async function listSkills(cwd?: string): Promise<SkillListing> {
  try {
    const home = os.homedir();
    const isSkill = (n: string) => n === "SKILL.md";
    const isMd = (n: string) => n.toLowerCase().endsWith(".md");

    const projectRoot = cwd && cwd.trim() ? path.join(cwd, ".claude") : null;

    // --- skills: project > user > plugin priority, dedup by name ---
    const skillSources: Array<[string, number, SkillEntry["source"]]> = [];
    if (projectRoot)
      skillSources.push([path.join(projectRoot, "skills"), 2, "project"]);
    skillSources.push([path.join(home, ".claude", "skills"), 2, "user"]);
    skillSources.push([path.join(home, ".claude", "plugins"), 7, "plugin"]);

    const skills: SkillEntry[] = [];
    const seen = new Set<string>();
    for (const [root, depth, source] of skillSources) {
      const files = await collectFiles(root, depth, isSkill);
      const entries = await Promise.all(
        files.map((f) =>
          readSkill(
            f,
            source,
            source === "plugin" ? pluginNameFromPath(root, f) : undefined,
          ),
        ),
      );
      for (const e of entries) {
        if (!e || seen.has(e.name)) continue;
        seen.add(e.name);
        skills.push(e);
      }
    }
    const sortedSkills = sortSkills(skills);

    // --- commands: project > user priority, dedup by name ---
    const cmdSources: Array<[string, CommandEntry["scope"]]> = [];
    if (projectRoot)
      cmdSources.push([path.join(projectRoot, "commands"), "project"]);
    cmdSources.push([path.join(home, ".claude", "commands"), "user"]);

    const commands: CommandEntry[] = [];
    const seenCmd = new Set<string>();
    for (const [root, scope] of cmdSources) {
      // depth 4: covers namespaced commands like commands/ns/sub/cmd.md
      const files = await collectFiles(root, 4, isMd);
      const entries = await Promise.all(
        files.map((f) => readCommand(f, root, scope)),
      );
      for (const e of entries) {
        if (!e || seenCmd.has(e.name)) continue;
        seenCmd.add(e.name);
        commands.push(e);
      }
    }
    commands.sort((a, b) => a.name.localeCompare(b.name));

    return { skills: sortedSkills, commands };
  } catch (e) {
    return { skills: [], commands: [], error: (e as Error).message };
  }
}
