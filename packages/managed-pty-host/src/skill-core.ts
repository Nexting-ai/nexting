import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostStateFolder } from "./host-profile.js";

export const SKILL_NAME = "nexting-agent-collab" as const;
export const SKILL_FILENAME = "SKILL.md" as const;
export const SKILL_MANIFEST_FILENAME = ".nexting-skill-manifest.json" as const;

export const SKILL_INSTALL_TARGETS = ["codex", "claude", "pi", "next"] as const;
export type SkillInstallTarget = (typeof SKILL_INSTALL_TARGETS)[number];

export const TARGET_RELATIVE_SKILLS_DIRS: Readonly<Record<SkillInstallTarget, readonly string[]>> = {
  codex: [".codex", "skills"],
  claude: [".claude", "skills"],
  pi: [".pi", "agent", "skills"],
  next: [hostStateFolder, "computer-harness", "agents", "skills"],
};

export type SkillInstallerErrorCode =
  | "invalid_skill_target"
  | "bundled_skill_missing"
  | "insecure_skill_path"
  | "skill_target_collision_avoided"
  | "unmanaged_skill_conflict";

export class SkillInstallerError extends Error {
  constructor(
    public readonly code: SkillInstallerErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "SkillInstallerError";
  }
}

/**
 * Canonical bundled `SKILL.md` content for `nexting-agent-collab`.
 * Kept inline as a single source of truth so packaged Electron bundles (ASAR / CJS)
 * and bundled terminal runtimes never depend on fragile relative filesystem lookups.
 * Byte-for-byte parity with `skills/nexting-agent-collab/SKILL.md`
 * is enforced by `packages/managed-pty-host/test/skill-installer.test.ts`.
 */
export const CANONICAL_COLLAB_SKILL_CONTENT = [
  "---",
  "name: nexting-agent-collab",
  "description: Multi-agent coordination inside Nexting using the nexting-agent CLI and MCP server for isolated workspaces, scoped ownership, sidebar session discovery, safe sibling wake/send, and the AOF+seq board.",
  "---",
  "",
  "# Nexting Multi-Agent Collaboration (`nexting-agent`)",
  "",
  "Use `nexting-agent` (CLI or its stdio MCP server `nexting-agent mcp`) to discover workspace sessions by sidebar title, read bounded session output, wake and message same-workspace siblings, spawn helper agents, coordinate over the append-only board, and manage isolated workspaces cleanly.",
  "",
  "## Identity & Scoped Auth (Zero Config)",
  "",
  "Inside a Nexting-managed PTY, the Runtime automatically injects:",
  "",
  "- `NEXTING_MEMBER_TOKEN`: scoped per-member credential (never grants host root access).",
  "- `NEXTING_MANAGED_PTY_ID`: your PTY ID.",
  "- `NEXTING_WORKSPACE_ID`: your workspace ID (default board scope is `ws:<id>`, or `global-main` if unset).",
  "- `NEXTING_MEMBER_HANDLE`: your board and ownership handle (`coordinator` when invoked as root).",
  "- `NEXTING_ACCESS_PROFILE`: your ceiling (`read_only`, `workspace_write`, or `full`).",
  "",
  "`nexting-agent` reads these automatically. Never search for or read the host daemon descriptor or root token from a member environment.",
  "",
  "## Hard Runtime Guarantees vs Soft Agent Discipline",
  "",
  "### 1. Workspace Isolation (`--isolation`)",
  "",
  "Choose the lightest isolation mode that avoids collisions:",
  "",
  "- `--isolation inherit` (default): use for readers, reviewers, verifiers, and strictly disjoint quick edits.",
  "- `--isolation share`: use for parallel authors modifying the same Git repository. The Runtime provisions an isolated Git worktree sharing repo storage.",
  "- `--isolation branch`: use when parallel builds, lockfiles, generated artifacts, or repository-wide state would collide. The Runtime provisions an isolated clone.",
  "",
  "**Land before cleanup (Hard Runtime Guard):**",
  "- Always commit, merge, or cherry-pick verified changes into the target branch **before** calling `nexting-agent cleanup` or `nexting-agent stop --cleanup-workspace`.",
  "- The Runtime refuses to delete an isolated workspace that still has dirty files or unmerged commits unless `--force` is explicitly passed.",
  "",
  "### 2. Access Profiles & Ownership (`--access`, `--can-spawn-helpers`)",
  "",
  "- Always spawn reviewers, auditors, and verifiers with `--access read_only` on engines with native read-only sandbox enforcement (currently `codex`; unsupported engines fail closed with `unsupported_permission`).",
  "- The Runtime enforces read-only sandboxing and monotonic privilege bounds: a member can never grant a helper higher access than its own `NEXTING_ACCESS_PROFILE`, nor wake/message a target whose `accessProfile` exceeds its own.",
  "- **No cascade-kill on stop:** stopping a parent agent does **not** automatically kill its helpers. Always inspect `orphanedHelperPtyIds` in the `stop` response and check `nexting-agent tree`, then explicitly stop and clean up orphaned helpers.",
  "",
  "### 3. Title-Based Session Discovery & Bounded Read (`status`, `resolve`, `read --title`)",
  "",
  "- Call `nexting_status` (`nexting-agent status`) to inspect coalesced visible sessions with their desktop sidebar `displayTitle`, `sidebarOrder`, `engine`, `state` (`working` / `idle_alive` / `blocked` / `parked_retired` / `parked_historical`), `resumable`, and `isSelf`.",
  "- Call `nexting_resolve` (`nexting-agent resolve --title <title> [--engine <eng>] [--state active|paused|all]`) to resolve a human-readable sidebar title deterministically.",
  "- **Fail-closed ambiguity rule:** `nexting_resolve`, `nexting_read --title`, `nexting_wake`, and `nexting_send` ONLY auto-select a unique case-insensitive exact title match. Duplicate titles or substring/prefix-only matches return `status: \"ambiguous\"` with `candidates[]` — never guess; narrow with `--engine` / `--state`, pass the exact `--target <handle|ptyId>`, or ask the user.",
  "- Call `nexting_read` with `title` or `target` (`nexting-agent read --title <title> [--lines 80]`) for a bounded read-only view (max 200 lines / 16 KiB) of a visible session's live screen (`live_screen`), paused native transcript (`native_transcript`), or recent board events (`board_history`). Omit `title`/`target` to read normal board events (`--since <seq>`).",
  "",
  "### 4. Top-Level Sibling Wake & Send (`wake`, `send`) and Workspace Visibility",
  "",
  "- **Top-level user siblings (same canonical `workspaceRoot`, non-`read_only`):** can discover, read, post to, safely wake (`nexting_wake`), and send instructions to (`nexting_send`) one another by sidebar title or handle.",
  "- Only a CLI created by this daemon can be woken after exit. A directory listing or an idle session alone returns `not_resumable`. Reconnect to the original terminal when it is available. Never switch to a raw resume command.",
  "- **Safe paused-session resume:** waking a `parked_retired` or `parked_historical` session runs a mandatory fail-closed occupancy probe first. If the session is held externally (`external_occupied`), conflicted (`dual_conflict`), unconfirmable (`occupancy_probe_failed`), `shell` (`unsupported_engine`), or lacks a resumable `nativeSessionId` (`not_resumable`), the Runtime returns `status: \"blocked\"` without spawning.",
  "- **Fresh scoped credentials & peer identity:** waking a paused top-level sibling preserves its `top_level_user` peer identity (it does NOT become a sub-agent), reuses its logical handle, keeps every previously exited `NEXTING_MEMBER_TOKEN` permanently revoked, and mints a brand-new scoped token for the resumed PTY. Any pre-existing `pendingWakeSeq` or new `--prompt` is delivered via the board.",
  "- **Your message ends with Enter, so it is typed only when that cannot approve anything:** a running or just woken sibling gets it once its program reports `idle`. Until then the result says `delivered: false` with a `note`, and the message waits on the board. Do not send it again. If it cannot wait, or the sibling cannot reply to you, tell the user or post to `next`.",
  "- **Strict ownership boundaries for sub-agents & `read_only` members:**",
  "  - Agent-spawned sub-agents (`ownerPtyId` / `ownerHandle` set) remain confined to their own ownership lineage (self, direct owner, own descendants) and are blocked from discovering, reading, posting to, or waking unrelated top-level siblings (`ownership_permission_denied` / `not_found`).",
  "  - `read_only` members (both top-level and sub-agent) may only perform read-only discovery/read and are strictly denied `wake`, `send`, and peer sibling `post`.",
  "  - Cross-`workspaceRoot` and archived sessions are strictly invisible to members (`not_found`).",
  "",
  "### 5. Race-Free Board Coordination (`post`, `read`, `wait`, `status`)",
  "",
  "- **Never loop-poll `read`.** Block on `nexting-agent wait --since <seq>` instead (zero tokens, zero PTY injection).",
  "- **Pass the highest `#seq` YOU have actually seen** to `wait --since <seq>` — never pass the board head blindly — so concurrent messages posted between `read` and `wait` are never skipped.",
  "- **Reference prior events by `#seq`** (`--refs #4,#6`) instead of copy-pasting long outputs or diffs.",
  "- Bodies larger than 4 KB automatically externalize to board artifacts (`artifacts/<seq>.md`). Use `read --include-artifacts` only when you need the full externalized body.",
  "- Pass `--idempotency-key <key>` when retrying a `post`, `wake`, or `send` to avoid duplicate events.",
  "",
  "### 6. Structured Routing (`--to`)",
  "",
  "- Set `--to` strictly to the handle(s) that must act next. Routing uses the structured `to` field only — never rely on `@name` text inside a message body.",
  "- Default workspace routing policy is `hub_and_spoke`: workers route updates and blockers to `next` / `coordinator`, their `ownerHandle`, or their own descendants, and non-`read_only` top-level siblings in the same canonical `workspaceRoot` may route directly to same-workspace top-level siblings (within monotonic `accessProfile`). Arbitrary peer-to-peer routing for sub-agents or cross-workspace members is only permitted when the workspace explicitly enables `peer_mesh`.",
  "",
  "### 7. Respect Human Intervention (`human_intervened`)",
  "",
  "- When a user types directly into a worker terminal, the Runtime records `human_intervened` and pauses automated wake delivery for that worker until its PTY returns to `idle`.",
  "- Calling `nexting_send` / `nexting_wake --prompt` on a human-intervened running session returns `status: \"blocked\"` with `reason: \"human_intervened\"` without hijacking user input. Do not override, interrupt, or re-prompt until the user finishes and the session returns to `idle`.",
  "",
  "## CLI Quick Reference",
  "",
  "```sh",
  "# Discover visible sidebar sessions, resolve by title, and read bounded tail",
  "nexting-agent status [--include-history] [--json]",
  "nexting-agent resolve --title \"3\" [--engine pi] [--state paused] [--json]",
  "nexting-agent read --title \"3\" [--lines 80] [--json]",
  "",
  "# Safely wake a paused sibling or send an instruction to an active/paused sibling",
  "nexting-agent wake --title \"3\" [--engine pi] [--prompt \"Summarize latest test run\"] [--kind msg] [--json]",
  "nexting-agent send --title \"2\" --prompt \"Verify parser edge cases\" [--refs #1] [--idempotency-key req-1] [--json]",
  "",
  "# Spawn helpers (for --brief, pass --workspace-id <id> if NEXTING_WORKSPACE_ID is unset)",
  "nexting-agent spawn --engine codex --cwd /path/to/repo --handle worker-1 \\",
  "  --isolation share --access workspace_write --brief \"Implement parser tests\"",
  "",
  "nexting-agent spawn --engine codex --cwd /path/to/repo --handle verifier-1 \\",
  "  --isolation inherit --access read_only --brief \"Review diff on branch feat/x\"",
  "",
  "# Coordinate on the board (use --json for machine-readable output)",
  "nexting-agent post --to next --kind done --summary \"Parser tests pass\" --refs #1,#2",
  "nexting-agent read --since 0 [--seqs 1,2] [--include-artifacts] [--limit 50]",
  "nexting-agent wait --since 3 --mentions-only true --timeout 30000",
  "",
  "# Inspect ownership tree & manage lifecycle",
  "nexting-agent tree [--workspace-id <id>]",
  "nexting-agent stop worker-1 [--cleanup-workspace] [--force]",
  "nexting-agent cleanup <workspaceIsolationId-or-ptyId> [--force]",
  "",
  "# Root-only scope listing",
  "nexting-agent scopes",
  "```",
  "",
  "## Stdio MCP Server",
  "",
  "- **Prefer MCP tools when available:** when the `nexting_*` MCP tools (`nexting_spawn`, `nexting_post`, `nexting_read`, `nexting_resolve`, `nexting_wait`, `nexting_status`, `nexting_wake`, `nexting_send`, `nexting_tree`, `nexting_stop`, `nexting_cleanup`) are exposed in the session, prefer calling them over shelling out to `nexting-agent` (avoids sandbox socket approval prompts), falling back to the `nexting-agent` CLI otherwise.",
  "",
  "Run `nexting-agent mcp` to expose all 11 operations over JSON-RPC 2.0 stdio without shell escaping:",
  "",
  "- `nexting_spawn`",
  "- `nexting_post`",
  "- `nexting_read`",
  "- `nexting_resolve`",
  "- `nexting_wait`",
  "- `nexting_status`",
  "- `nexting_wake`",
  "- `nexting_send`",
  "- `nexting_tree`",
  "- `nexting_stop`",
  "- `nexting_cleanup`",
  "",
].join("\n");

export function sha256Buffer(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function sha256Text(content: string): string {
  return sha256Buffer(Buffer.from(content, "utf8"));
}

export const CANONICAL_COLLAB_SKILL_SHA256 = sha256Text(CANONICAL_COLLAB_SKILL_CONTENT);

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export interface SkillInstallerOptions {
  homeDir?: string;
  harnessRoot?: string;
  targetRoot?: string;
  bundledSkillPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface InstallSkillOptions extends SkillInstallerOptions {
  dryRun?: boolean;
  force?: boolean;
}

export interface UninstallSkillOptions extends SkillInstallerOptions {
  dryRun?: boolean;
}

export interface NextingSkillManifest {
  readonly schemaVersion: 1;
  readonly managedBy: "nexting";
  readonly skillName: typeof SKILL_NAME;
  readonly target: SkillInstallTarget;
  readonly skillSha256: string;
  readonly installedAt: string;
  readonly files: readonly [typeof SKILL_FILENAME, typeof SKILL_MANIFEST_FILENAME];
}

export interface SkillInspectResult {
  readonly target: SkillInstallTarget;
  readonly skillName: typeof SKILL_NAME;
  readonly targetDir: string;
  readonly skillPath: string;
  readonly manifestPath: string;
  readonly installed: boolean;
  readonly upToDate: boolean;
  readonly managedByNexting: boolean;
  readonly expectedSha256: string;
  readonly actualSha256: string | null;
  readonly manifest: NextingSkillManifest | null;
  readonly permissionsSummary: string;
  readonly allTargetDirs?: readonly string[];
}

export interface SkillPlannedFile {
  readonly path: string;
  readonly action: "create" | "update" | "unchanged";
  readonly mode: string;
  readonly bytes: number;
}

export interface SkillInstallResult {
  readonly ok: true;
  readonly target: SkillInstallTarget;
  readonly skillName: typeof SKILL_NAME;
  readonly targetDir: string;
  readonly skillPath: string;
  readonly manifestPath: string;
  readonly dryRun: boolean;
  readonly wrote: boolean;
  readonly upToDate: boolean;
  readonly sha256: string;
  readonly plannedFiles: readonly SkillPlannedFile[];
  readonly permissionsSummary: string;
  readonly allTargetDirs?: readonly string[];
}

export interface SkillUninstallResult {
  readonly ok: true;
  readonly target: SkillInstallTarget;
  readonly skillName: typeof SKILL_NAME;
  readonly targetDir: string;
  readonly dryRun: boolean;
  readonly removed: boolean;
  readonly alreadyAbsent: boolean;
  readonly plannedFiles: readonly string[];
  readonly removedFiles: readonly string[];
  readonly dirRemoved: boolean;
  readonly retainedEntries: readonly string[];
  readonly permissionsSummary: string;
  readonly allTargetDirs?: readonly string[];
}

export interface DiscoveredNextSkillTarget {
  readonly key: string;
  readonly paths: ResolvedSkillPaths;
}

export interface ResolvedSkillPaths {
  readonly baseRoot: string;
  readonly relativeSegments: readonly string[];
  readonly targetDir: string;
  readonly skillPath: string;
  readonly manifestPath: string;
}

export interface LoadedBundledSkill {
  readonly path: string | null;
  readonly text: string;
  readonly content: Buffer;
  readonly sha256: string;
}

export function isSkillInstallTarget(value: unknown): value is SkillInstallTarget {
  return (
    typeof value === "string" &&
    (SKILL_INSTALL_TARGETS as readonly string[]).includes(value)
  );
}

export function assertSkillInstallTargetCore(value: unknown): SkillInstallTarget {
  if (!isSkillInstallTarget(value)) {
    throw new SkillInstallerError(
      "invalid_skill_target",
      `Unsupported skill target "${String(value)}". Expected one of: ${SKILL_INSTALL_TARGETS.join(", ")}`,
    );
  }
  return value;
}

export function readCanonicalOrBundledSkill(bundledSkillPath?: string): LoadedBundledSkill {
  if (!bundledSkillPath) {
    const content = Buffer.from(CANONICAL_COLLAB_SKILL_CONTENT, "utf8");
    return {
      path: null,
      text: CANONICAL_COLLAB_SKILL_CONTENT,
      content,
      sha256: CANONICAL_COLLAB_SKILL_SHA256,
    };
  }
  const skillFile = path.resolve(bundledSkillPath);
  if (!existsSync(skillFile)) {
    throw new SkillInstallerError(
      "bundled_skill_missing",
      `Bundled skill file not found: ${skillFile}`,
    );
  }
  const st = lstatSync(skillFile);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new SkillInstallerError(
      "insecure_skill_path",
      `Bundled skill path must be a regular file: ${skillFile}`,
    );
  }
  const content = readFileSync(skillFile);
  return {
    path: skillFile,
    text: content.toString("utf8"),
    content,
    sha256: sha256Buffer(content),
  };
}

export function resolveRelativeSkillPaths(
  baseRoot: string,
  relativeSegments: readonly string[],
): ResolvedSkillPaths {
  const resolvedBase = path.resolve(baseRoot);
  const targetDir = path.join(resolvedBase, ...relativeSegments);
  return {
    baseRoot: resolvedBase,
    relativeSegments: [...relativeSegments],
    targetDir,
    skillPath: path.join(targetDir, SKILL_FILENAME),
    manifestPath: path.join(targetDir, SKILL_MANIFEST_FILENAME),
  };
}

export function discoverNextSkillPaths(
  homeDir: string = os.homedir(),
  harnessRoot?: string,
): DiscoveredNextSkillTarget[] {
  const resolvedHome = path.resolve(homeDir);
  const resolvedHarness =
    typeof harnessRoot === "string" && harnessRoot.trim()
      ? path.resolve(harnessRoot)
      : path.join(resolvedHome, hostStateFolder, "computer-harness");

  const resolveNext = (subSegments: readonly string[]): ResolvedSkillPaths => {
    if (isSameOrSubpath(resolvedHome, resolvedHarness)) {
      const rel = path.relative(resolvedHome, resolvedHarness);
      const prefix = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
      return resolveRelativeSkillPaths(resolvedHome, [...prefix, ...subSegments]);
    }
    return resolveRelativeSkillPaths(resolvedHarness, subSegments);
  };

  const lstatOrNull = (candidate: string) => {
    try {
      return lstatSync(candidate);
    } catch {
      return null;
    }
  };

  const targets: DiscoveredNextSkillTarget[] = [];
  const isolatedTargets: DiscoveredNextSkillTarget[] = [];
  const accountsDir = path.join(resolvedHarness, "accounts");
  const accountsStat = lstatOrNull(accountsDir);

  if (accountsStat?.isSymbolicLink()) {
    isolatedTargets.push({
      key: "next:accounts",
      paths: resolveNext(["accounts", "agents", "skills", SKILL_NAME]),
    });
  } else if (accountsStat?.isDirectory()) {
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(accountsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    const sortedNames = entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => String(entry.name))
      .sort((a, b) => a.localeCompare(b));
    for (const accountSegment of sortedNames) {
      isolatedTargets.push({
        key: `next:account:${accountSegment}`,
        paths: resolveNext(["accounts", accountSegment, "agents", "skills", SKILL_NAME]),
      });
    }
  }

  const includeSharedNext =
    isolatedTargets.length === 0 ||
    lstatOrNull(path.join(resolvedHarness, "dsh")) !== null ||
    lstatOrNull(path.join(resolvedHarness, "sessions")) !== null ||
    lstatOrNull(path.join(resolvedHarness, "agents")) !== null;
  if (includeSharedNext) {
    targets.push({
      key: "next:shared",
      paths: resolveNext(["agents", "skills", SKILL_NAME]),
    });
  }
  targets.push(...isolatedTargets);
  return targets;
}

export function resolveSkillPaths(
  target: SkillInstallTarget,
  opts: SkillInstallerOptions = {},
): ResolvedSkillPaths {
  assertSkillInstallTargetCore(target);
  if (target === "next" && !opts.targetRoot) {
    const discovered = discoverNextSkillPaths(opts.homeDir ?? os.homedir(), opts.harnessRoot);
    if (discovered.length > 0) {
      return discovered[0]!.paths;
    }
  }
  if (target === "codex" && !opts.targetRoot) {
    const rawCodexHome =
      opts.env !== undefined
        ? opts.env.CODEX_HOME?.trim()
        : opts.homeDir === undefined
          ? process.env.CODEX_HOME?.trim()
          : undefined;
    if (rawCodexHome) {
      const resolvedHome = path.resolve(opts.homeDir ?? os.homedir());
      const resolvedCodex = path.resolve(rawCodexHome);
      if (isSameOrSubpath(resolvedHome, resolvedCodex)) {
        const rel = path.relative(resolvedHome, resolvedCodex);
        const prefix = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
        return resolveRelativeSkillPaths(resolvedHome, [...prefix, "skills", SKILL_NAME]);
      }
      return resolveRelativeSkillPaths(resolvedCodex, ["skills", SKILL_NAME]);
    }
  }
  const baseRoot = opts.targetRoot
    ? path.resolve(opts.targetRoot)
    : path.resolve(opts.homeDir ?? os.homedir());
  const relativeSegments = opts.targetRoot
    ? [SKILL_NAME]
    : [...TARGET_RELATIVE_SKILLS_DIRS[target], SKILL_NAME];
  return resolveRelativeSkillPaths(baseRoot, relativeSegments);
}

export function buildPermissionsSummary(target: SkillInstallTarget, targetDir: string): string {
  return (
    `Target "${target}" at ${targetDir}: writes only static ${SKILL_FILENAME} (0644) and ` +
    `${SKILL_MANIFEST_FILENAME} (0600); installs no hooks, daemons, or binaries. ` +
    `At runtime, nexting-agent authenticates with the scoped NEXTING_MEMBER_TOKEN injected into managed PTYs ` +
    `and never exposes the host root token to member agents.`
  );
}

export function resolveDeepestRealpath(targetPath: string, depth = 0): string {
  if (depth > 40) {
    throw new SkillInstallerError(
      "insecure_skill_path",
      `Too many symlink indirections resolving ${targetPath}`,
    );
  }
  const absolute = path.resolve(targetPath);
  const trailing: string[] = [];
  let cursor = absolute;

  while (true) {
    try {
      const real = realpathSync(cursor);
      return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
    } catch {
      try {
        const lst = lstatSync(cursor);
        if (lst.isSymbolicLink()) {
          const linkTarget = readlinkSync(cursor);
          const resolvedLink = path.resolve(path.dirname(cursor), linkTarget);
          const rewritten =
            trailing.length > 0 ? path.join(resolvedLink, ...trailing.reverse()) : resolvedLink;
          return resolveDeepestRealpath(rewritten, depth + 1);
        }
      } catch {
        // Path segment does not exist yet; continue walking to parent.
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return trailing.length > 0 ? path.join(cursor, ...trailing.reverse()) : cursor;
      }
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function isSameOrSubpath(parentPath: string, candidatePath: string): boolean {
  const normParent =
    process.platform === "win32" || process.platform === "darwin"
      ? parentPath.toLowerCase()
      : parentPath;
  const normCandidate =
    process.platform === "win32" || process.platform === "darwin"
      ? candidatePath.toLowerCase()
      : candidatePath;
  const rel = path.relative(normParent, normCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function hasReservedSkillPathSegment(resolvedPath: string): string | null {
  const parts = resolvedPath
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((segment) =>
      process.platform === "win32" || process.platform === "darwin"
        ? segment.toLowerCase()
        : segment,
    );
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === ".gemini") {
      return ".gemini";
    }
    if (parts[i] === ".agents" && parts[i + 1] === "skills") {
      return ".agents/skills";
    }
  }
  return null;
}

export function assertNoForbiddenSkillCollision(
  paths: ResolvedSkillPaths,
  opts: Pick<SkillInstallerOptions, "homeDir"> = {},
): void {
  const candidateHomes = new Set<string>([path.resolve(os.homedir())]);
  if (opts.homeDir) {
    candidateHomes.add(path.resolve(opts.homeDir));
  }

  const resolvedTargets = [
    resolveDeepestRealpath(paths.targetDir),
    resolveDeepestRealpath(paths.skillPath),
    resolveDeepestRealpath(paths.manifestPath),
  ];

  for (const resolvedTargetReal of resolvedTargets) {
    for (const home of candidateHomes) {
      const forbiddenRoots = [
        path.join(home, ".agents", "skills"),
        path.join(home, ".gemini"),
      ];
      for (const forbidden of forbiddenRoots) {
        const forbiddenReal = resolveDeepestRealpath(forbidden);
        if (isSameOrSubpath(forbiddenReal, resolvedTargetReal)) {
          throw new SkillInstallerError(
            "skill_target_collision_avoided",
            `Refusing skill operation on reserved path ${resolvedTargetReal} (collides with ${forbiddenReal})`,
          );
        }
      }
    }

    const reservedSegment = hasReservedSkillPathSegment(resolvedTargetReal);
    if (reservedSegment) {
      throw new SkillInstallerError(
        "skill_target_collision_avoided",
        `Refusing skill operation on reserved path ${resolvedTargetReal} (collides with ${reservedSegment})`,
      );
    }
  }
}

export function assertNoSymlinkSegments(paths: ResolvedSkillPaths): void {
  // Check baseRoot itself (including dangling symlinks via lstatSync) and every
  // relative segment under baseRoot. Checking baseRoot's own lstat avoids false
  // positives on macOS where /var -> /private/var sits above os.tmpdir().
  let rootStat;
  try {
    rootStat = lstatSync(paths.baseRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    throw new SkillInstallerError(
      "insecure_skill_path",
      `Refusing symlink or non-directory skill root: ${paths.baseRoot}`,
    );
  }

  let cursor = paths.baseRoot;
  for (const segment of paths.relativeSegments) {
    cursor = path.join(cursor, segment);
    let st;
    try {
      st = lstatSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new SkillInstallerError(
        "insecure_skill_path",
        `Refusing symlink or non-directory path component: ${cursor}`,
      );
    }
  }
}

export function statRegularFileOrNull(filePath: string): { size: number } | null {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new SkillInstallerError(
      "insecure_skill_path",
      `Refusing symlink or non-regular file at skill path: ${filePath}`,
    );
  }
  return { size: st.size };
}

export function parseSkillManifest(rawText: string): NextingSkillManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (
    obj.schemaVersion !== 1 ||
    obj.managedBy !== "nexting" ||
    obj.skillName !== SKILL_NAME ||
    !isSkillInstallTarget(obj.target) ||
    typeof obj.skillSha256 !== "string" ||
    !SHA256_HEX_RE.test(obj.skillSha256) ||
    typeof obj.installedAt !== "string" ||
    !obj.installedAt.trim() ||
    !Array.isArray(obj.files) ||
    obj.files.length !== 2 ||
    obj.files[0] !== SKILL_FILENAME ||
    obj.files[1] !== SKILL_MANIFEST_FILENAME
  ) {
    return null;
  }
  return {
    schemaVersion: 1,
    managedBy: "nexting",
    skillName: SKILL_NAME,
    target: obj.target,
    skillSha256: obj.skillSha256,
    installedAt: obj.installedAt,
    files: [SKILL_FILENAME, SKILL_MANIFEST_FILENAME],
  };
}

export function serializeSkillManifest(manifest: NextingSkillManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function writeFileAtomic(filePath: string, content: Buffer, mode: number): void {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, content, { mode, flag: "wx" });
    if (process.platform !== "win32") {
      chmodSync(tmpPath, mode);
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of temp file
    }
    throw err;
  }
}

export function inspectSkillAtPaths(
  target: SkillInstallTarget,
  paths: ResolvedSkillPaths,
  opts: Pick<SkillInstallerOptions, "homeDir" | "bundledSkillPath"> = {},
): SkillInspectResult {
  const validTarget = assertSkillInstallTargetCore(target);
  const bundled = readCanonicalOrBundledSkill(opts.bundledSkillPath);
  assertNoForbiddenSkillCollision(paths, opts);
  assertNoSymlinkSegments(paths);

  const skillStat = statRegularFileOrNull(paths.skillPath);
  const manifestStat = statRegularFileOrNull(paths.manifestPath);

  const actualSha256 = skillStat ? sha256Buffer(readFileSync(paths.skillPath)) : null;
  const manifest = manifestStat ? parseSkillManifest(readFileSync(paths.manifestPath, "utf8")) : null;

  const installed = skillStat !== null;
  const managedByNexting = manifest !== null && manifest.target === validTarget;
  const upToDate =
    installed &&
    managedByNexting &&
    actualSha256 === bundled.sha256 &&
    manifest.skillSha256 === bundled.sha256;

  return {
    target: validTarget,
    skillName: SKILL_NAME,
    targetDir: paths.targetDir,
    skillPath: paths.skillPath,
    manifestPath: paths.manifestPath,
    installed,
    upToDate,
    managedByNexting,
    expectedSha256: bundled.sha256,
    actualSha256,
    manifest,
    permissionsSummary: buildPermissionsSummary(validTarget, paths.targetDir),
  };
}

export function installSkillAtPaths(
  target: SkillInstallTarget,
  paths: ResolvedSkillPaths,
  opts: Pick<InstallSkillOptions, "homeDir" | "bundledSkillPath" | "dryRun" | "force"> = {},
): SkillInstallResult {
  const validTarget = assertSkillInstallTargetCore(target);
  const bundled = readCanonicalOrBundledSkill(opts.bundledSkillPath);
  const dryRun = opts.dryRun === true;
  const force = opts.force === true;

  assertNoForbiddenSkillCollision(paths, opts);
  assertNoSymlinkSegments(paths);
  const skillStat = statRegularFileOrNull(paths.skillPath);
  const manifestStat = statRegularFileOrNull(paths.manifestPath);

  const dirExists = existsSync(paths.targetDir);
  const existingManifest = manifestStat
    ? parseSkillManifest(readFileSync(paths.manifestPath, "utf8"))
    : null;
  const managedByNexting = existingManifest !== null && existingManifest.target === validTarget;

  if (dirExists && !managedByNexting && !force) {
    throw new SkillInstallerError(
      "unmanaged_skill_conflict",
      `Refusing to overwrite unmanaged skill directory ${paths.targetDir}. Inspect it first or pass force: true.`,
    );
  }

  const existingSkillSha = skillStat ? sha256Buffer(readFileSync(paths.skillPath)) : null;
  const alreadyUpToDate =
    skillStat !== null &&
    managedByNexting &&
    existingSkillSha === bundled.sha256 &&
    existingManifest.skillSha256 === bundled.sha256 &&
    existingManifest.target === validTarget;

  const manifestObj: NextingSkillManifest = {
    schemaVersion: 1,
    managedBy: "nexting",
    skillName: SKILL_NAME,
    target: validTarget,
    skillSha256: bundled.sha256,
    installedAt:
      alreadyUpToDate && existingManifest
        ? existingManifest.installedAt
        : new Date().toISOString(),
    files: [SKILL_FILENAME, SKILL_MANIFEST_FILENAME],
  };
  const manifestBuf = Buffer.from(serializeSkillManifest(manifestObj), "utf8");

  const plannedFiles: SkillPlannedFile[] = [
    {
      path: paths.skillPath,
      action:
        skillStat === null
          ? "create"
          : existingSkillSha === bundled.sha256
            ? "unchanged"
            : "update",
      mode: "0644",
      bytes: bundled.content.byteLength,
    },
    {
      path: paths.manifestPath,
      action: manifestStat === null ? "create" : alreadyUpToDate ? "unchanged" : "update",
      mode: "0600",
      bytes: manifestBuf.byteLength,
    },
  ];

  if (!dryRun) {
    mkdirSync(paths.targetDir, { recursive: true, mode: 0o755 });
    // Re-verify no collision or symlink race after directory creation.
    assertNoForbiddenSkillCollision(paths, opts);
    assertNoSymlinkSegments(paths);
    statRegularFileOrNull(paths.skillPath);
    statRegularFileOrNull(paths.manifestPath);

    writeFileAtomic(paths.skillPath, bundled.content, 0o644);
    writeFileAtomic(paths.manifestPath, manifestBuf, 0o600);
  }

  return {
    ok: true,
    target: validTarget,
    skillName: SKILL_NAME,
    targetDir: paths.targetDir,
    skillPath: paths.skillPath,
    manifestPath: paths.manifestPath,
    dryRun,
    wrote: !dryRun,
    upToDate: dryRun ? alreadyUpToDate : true,
    sha256: bundled.sha256,
    plannedFiles,
    permissionsSummary: buildPermissionsSummary(validTarget, paths.targetDir),
  };
}

export function uninstallSkillAtPaths(
  target: SkillInstallTarget,
  paths: ResolvedSkillPaths,
  opts: Pick<UninstallSkillOptions, "homeDir" | "dryRun"> = {},
): SkillUninstallResult {
  const validTarget = assertSkillInstallTargetCore(target);
  const dryRun = opts.dryRun === true;
  const permissionsSummary = buildPermissionsSummary(validTarget, paths.targetDir);

  assertNoForbiddenSkillCollision(paths, opts);
  assertNoSymlinkSegments(paths);

  if (!existsSync(paths.targetDir)) {
    return {
      ok: true,
      target: validTarget,
      skillName: SKILL_NAME,
      targetDir: paths.targetDir,
      dryRun,
      removed: false,
      alreadyAbsent: true,
      plannedFiles: [],
      removedFiles: [],
      dirRemoved: false,
      retainedEntries: [],
      permissionsSummary,
    };
  }

  const skillStat = statRegularFileOrNull(paths.skillPath);
  const manifestStat = statRegularFileOrNull(paths.manifestPath);
  const manifest = manifestStat ? parseSkillManifest(readFileSync(paths.manifestPath, "utf8")) : null;

  if (!manifest || manifest.target !== validTarget) {
    throw new SkillInstallerError(
      "unmanaged_skill_conflict",
      `Refusing to uninstall unmanaged or mismatched-target skill directory ${paths.targetDir} (missing valid ${SKILL_MANIFEST_FILENAME} for target "${validTarget}").`,
    );
  }

  const plannedFiles: string[] = [];
  if (skillStat) plannedFiles.push(paths.skillPath);
  if (manifestStat) plannedFiles.push(paths.manifestPath);

  const managedNames = new Set<string>([SKILL_FILENAME, SKILL_MANIFEST_FILENAME]);
  const allEntries = readdirSync(paths.targetDir);
  const retainedEntries = allEntries.filter((name) => !managedNames.has(name)).sort();

  if (dryRun) {
    return {
      ok: true,
      target: validTarget,
      skillName: SKILL_NAME,
      targetDir: paths.targetDir,
      dryRun: true,
      removed: false,
      alreadyAbsent: false,
      plannedFiles,
      removedFiles: [],
      dirRemoved: false,
      retainedEntries,
      permissionsSummary,
    };
  }

  const removedFiles: string[] = [];
  for (const filePath of plannedFiles) {
    // Re-verify regular non-symlink file right before unlink.
    if (statRegularFileOrNull(filePath)) {
      unlinkSync(filePath);
      removedFiles.push(filePath);
    }
  }

  let dirRemoved = false;
  const remaining = readdirSync(paths.targetDir);
  if (remaining.length === 0) {
    rmdirSync(paths.targetDir);
    dirRemoved = true;
  }

  return {
    ok: true,
    target: validTarget,
    skillName: SKILL_NAME,
    targetDir: paths.targetDir,
    dryRun: false,
    removed: removedFiles.length > 0 || dirRemoved,
    alreadyAbsent: false,
    plannedFiles,
    removedFiles,
    dirRemoved,
    retainedEntries: remaining.sort(),
    permissionsSummary,
  };
}
