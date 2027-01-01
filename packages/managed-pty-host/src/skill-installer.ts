import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ManagedPtyError } from "@nexting/managed-pty";
import {
  SKILL_FILENAME,
  SKILL_NAME,
  SkillInstallerError,
  assertSkillInstallTargetCore,
  discoverNextSkillPaths,
  inspectSkillAtPaths,
  installSkillAtPaths,
  resolveSkillPaths,
  uninstallSkillAtPaths,
  type InstallSkillOptions,
  type ResolvedSkillPaths,
  type SkillInspectResult,
  type SkillInstallResult,
  type SkillInstallTarget,
  type SkillInstallerOptions,
  type SkillUninstallResult,
  type UninstallSkillOptions,
} from "./skill-core.js";

export {
  CANONICAL_COLLAB_SKILL_CONTENT,
  CANONICAL_COLLAB_SKILL_SHA256,
  SKILL_FILENAME,
  SKILL_INSTALL_TARGETS,
  SKILL_MANIFEST_FILENAME,
  SKILL_NAME,
  SkillInstallerError,
  TARGET_RELATIVE_SKILLS_DIRS,
  assertNoForbiddenSkillCollision,
  assertNoSymlinkSegments,
  buildPermissionsSummary,
  discoverNextSkillPaths,
  hasReservedSkillPathSegment,
  inspectSkillAtPaths,
  installSkillAtPaths,
  isSameOrSubpath,
  isSkillInstallTarget,
  parseSkillManifest,
  readCanonicalOrBundledSkill,
  resolveDeepestRealpath,
  resolveRelativeSkillPaths,
  resolveSkillPaths,
  serializeSkillManifest,
  sha256Buffer,
  sha256Text,
  statRegularFileOrNull,
  uninstallSkillAtPaths,
  writeFileAtomic,
  type DiscoveredNextSkillTarget,
  type InstallSkillOptions,
  type LoadedBundledSkill,
  type NextingSkillManifest,
  type ResolvedSkillPaths,
  type SkillInspectResult,
  type SkillInstallResult,
  type SkillInstallTarget,
  type SkillInstallerErrorCode,
  type SkillInstallerOptions,
  type SkillPlannedFile,
  type SkillUninstallResult,
  type UninstallSkillOptions,
} from "./skill-core.js";

function mapSkillError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof SkillInstallerError) {
      throw new ManagedPtyError(err.code, err.message);
    }
    throw err;
  }
}

function resolveTargetPathsList(
  validTarget: SkillInstallTarget,
  opts: SkillInstallerOptions = {},
): ResolvedSkillPaths[] {
  if (validTarget === "next" && !opts.targetRoot) {
    const discovered = discoverNextSkillPaths(opts.homeDir ?? os.homedir(), opts.harnessRoot);
    if (discovered.length > 0) {
      return discovered.map((entry) => entry.paths);
    }
  }
  return [resolveSkillPaths(validTarget, opts)];
}

export function assertSkillInstallTarget(value: unknown): SkillInstallTarget {
  return mapSkillError(() => assertSkillInstallTargetCore(value));
}

export function defaultBundledSkillPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "..", "skills", SKILL_NAME, SKILL_FILENAME);
}

export function inspectSkillInstall(
  target: SkillInstallTarget,
  opts: SkillInstallerOptions = {},
): SkillInspectResult {
  return mapSkillError(() => {
    const validTarget = assertSkillInstallTargetCore(target);
    const pathsList = resolveTargetPathsList(validTarget, opts);
    const results = pathsList.map((paths) => inspectSkillAtPaths(validTarget, paths, opts));
    if (results.length === 1) {
      return results[0]!;
    }
    const primary = results[0]!;
    return {
      ...primary,
      installed: results.some((r) => r.installed),
      managedByNexting:
        results.some((r) => r.managedByNexting) &&
        results.every((r) => !r.installed || r.managedByNexting),
      upToDate: results.every((r) => r.upToDate),
      allTargetDirs: results.map((r) => r.targetDir),
    };
  });
}

export function installSkill(
  target: SkillInstallTarget,
  opts: InstallSkillOptions = {},
): SkillInstallResult {
  return mapSkillError(() => {
    const validTarget = assertSkillInstallTargetCore(target);
    const pathsList = resolveTargetPathsList(validTarget, opts);
    if (pathsList.length === 1) {
      return installSkillAtPaths(validTarget, pathsList[0]!, opts);
    }
    // Pre-flight dryRun across all targets before writing anything so conflicts never partial-write.
    for (const paths of pathsList) {
      installSkillAtPaths(validTarget, paths, { ...opts, dryRun: true });
    }
    const results = pathsList.map((paths) => installSkillAtPaths(validTarget, paths, opts));
    const primary = results[0]!;
    return {
      ...primary,
      wrote: results.some((r) => r.wrote),
      upToDate: results.every((r) => r.upToDate),
      plannedFiles: results.flatMap((r) => r.plannedFiles),
      allTargetDirs: results.map((r) => r.targetDir),
    };
  });
}

export function uninstallSkill(
  target: SkillInstallTarget,
  opts: UninstallSkillOptions = {},
): SkillUninstallResult {
  return mapSkillError(() => {
    const validTarget = assertSkillInstallTargetCore(target);
    const pathsList = resolveTargetPathsList(validTarget, opts);
    if (pathsList.length === 1) {
      return uninstallSkillAtPaths(validTarget, pathsList[0]!, opts);
    }
    // Pre-flight dryRun across all targets before unlinking anything.
    for (const paths of pathsList) {
      uninstallSkillAtPaths(validTarget, paths, { ...opts, dryRun: true });
    }
    const results = pathsList.map((paths) => uninstallSkillAtPaths(validTarget, paths, opts));
    const primary = results[0]!;
    return {
      ...primary,
      removed: results.some((r) => r.removed),
      alreadyAbsent: results.every((r) => r.alreadyAbsent),
      plannedFiles: results.flatMap((r) => r.plannedFiles),
      removedFiles: results.flatMap((r) => r.removedFiles),
      dirRemoved: results.every((r) => r.alreadyAbsent || r.dirRemoved),
      retainedEntries: [...new Set(results.flatMap((r) => r.retainedEntries))].sort(),
      allTargetDirs: results.map((r) => r.targetDir),
    };
  });
}
