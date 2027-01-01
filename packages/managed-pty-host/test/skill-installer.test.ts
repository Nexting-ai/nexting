import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ManagedPtyError } from "@nexting/managed-pty";
import {
  CANONICAL_COLLAB_SKILL_CONTENT,
  CANONICAL_COLLAB_SKILL_SHA256,
  defaultBundledSkillPath,
  discoverNextSkillPaths,
  inspectSkillInstall,
  installSkill,
  SKILL_FILENAME,
  SKILL_INSTALL_TARGETS,
  SKILL_MANIFEST_FILENAME,
  SKILL_NAME,
  uninstallSkill,
  type SkillInstallTarget,
} from "../src/skill-installer.js";

function makeTempHome(label: string): string {
  const dir = path.join(tmpdir(), `nexting-skill-${label}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const EXPECTED_RELATIVE_DIR: Record<SkillInstallTarget, string> = {
  codex: path.join(".codex", "skills", SKILL_NAME),
  claude: path.join(".claude", "skills", SKILL_NAME),
  pi: path.join(".pi", "agent", "skills", SKILL_NAME),
  next: path.join(".nexting-selfhost", "computer-harness", "agents", "skills", SKILL_NAME),
};

test("bundled SKILL.md exists, matches inline canonical content byte-for-byte, and documents core runtime contracts", () => {
  const bundledPath = defaultBundledSkillPath();
  assert.equal(existsSync(bundledPath), true);
  const raw = readFileSync(bundledPath);
  const content = raw.toString("utf8");
  assert.equal(CANONICAL_COLLAB_SKILL_CONTENT, content);
  assert.equal(
    CANONICAL_COLLAB_SKILL_SHA256,
    createHash("sha256").update(raw).digest("hex"),
  );
  assert.match(content, /^---\nname:\s*nexting-agent-collab\n/m);
  assert.match(content, /--isolation inherit/);
  assert.match(content, /--isolation share/);
  assert.match(content, /--isolation branch/);
  assert.match(content, /--access read_only/);
  assert.match(content, /human_intervened/);
  assert.match(content, /orphanedHelperPtyIds/);
  assert.match(content, /hub_and_spoke/);
  assert.match(content, /peer_mesh/);
  assert.match(content, /nexting_wait/);
  assert.match(content, /Prefer MCP tools when available/);
});

test("full lifecycle across all 4 targets (codex, claude, pi, next): inspect -> dryRun -> install -> drift -> reinstall -> uninstall", () => {
  const homeDir = makeTempHome("lifecycle");
  const expectedSha = createHash("sha256")
    .update(readFileSync(defaultBundledSkillPath()))
    .digest("hex");

  try {
    for (const target of SKILL_INSTALL_TARGETS) {
      const expectedTargetDir = path.join(homeDir, EXPECTED_RELATIVE_DIR[target]);

      // 1. Initial status: not installed
      const before = inspectSkillInstall(target, { homeDir });
      assert.equal(before.target, target);
      assert.equal(before.targetDir, expectedTargetDir);
      assert.equal(before.installed, false);
      assert.equal(before.upToDate, false);
      assert.equal(before.managedByNexting, false);
      assert.equal(before.expectedSha256, expectedSha);
      assert.equal(before.actualSha256, null);
      assert.match(before.permissionsSummary, /NEXTING_MEMBER_TOKEN/);

      // 2. Dry-run install previews exact files & sha without writing anything
      const preview = installSkill(target, { homeDir, dryRun: true });
      assert.equal(preview.ok, true);
      assert.equal(preview.dryRun, true);
      assert.equal(preview.wrote, false);
      assert.equal(preview.sha256, expectedSha);
      assert.equal(preview.plannedFiles.length, 2);
      assert.equal(preview.plannedFiles[0]!.action, "create");
      assert.equal(existsSync(expectedTargetDir), false);

      // 3. Real install writes SKILL.md + manifest atomically with expected permissions
      const installed = installSkill(target, { homeDir });
      assert.equal(installed.ok, true);
      assert.equal(installed.dryRun, false);
      assert.equal(installed.wrote, true);
      assert.equal(installed.upToDate, true);
      assert.equal(installed.sha256, expectedSha);
      assert.equal(existsSync(installed.skillPath), true);
      assert.equal(existsSync(installed.manifestPath), true);

      if (process.platform !== "win32") {
        const skillMode = statSync(installed.skillPath).mode & 0o777;
        const manifestMode = statSync(installed.manifestPath).mode & 0o777;
        assert.equal(skillMode, 0o644);
        assert.equal(manifestMode, 0o600);
      }

      // 4. Inspect reports installed + managedByNexting + upToDate + exact checksum
      const after = inspectSkillInstall(target, { homeDir });
      assert.equal(after.installed, true);
      assert.equal(after.managedByNexting, true);
      assert.equal(after.upToDate, true);
      assert.equal(after.actualSha256, expectedSha);
      assert.equal(after.manifest?.target, target);
      assert.equal(after.manifest?.skillSha256, expectedSha);

      // 5. Modify SKILL.md -> drift detected (installed=true, managedByNexting=true, upToDate=false)
      writeFileSync(installed.skillPath, "# Modified by user\n", "utf8");
      const drifted = inspectSkillInstall(target, { homeDir });
      assert.equal(drifted.installed, true);
      assert.equal(drifted.managedByNexting, true);
      assert.equal(drifted.upToDate, false);
      assert.notEqual(drifted.actualSha256, expectedSha);

      // 6. Re-install updates managed skill back to exact checksum
      const repaired = installSkill(target, { homeDir });
      assert.equal(repaired.plannedFiles[0]!.action, "update");
      assert.equal(inspectSkillInstall(target, { homeDir }).upToDate, true);

      // 7. Dry-run uninstall reports planned deletions without touching files
      const uninstallPreview = uninstallSkill(target, { homeDir, dryRun: true });
      assert.equal(uninstallPreview.dryRun, true);
      assert.equal(uninstallPreview.removed, false);
      assert.equal(uninstallPreview.plannedFiles.length, 2);
      assert.equal(existsSync(installed.skillPath), true);

      // 8. Real uninstall removes managed files and empty dir, leaving zero traces
      const removed = uninstallSkill(target, { homeDir });
      assert.equal(removed.ok, true);
      assert.equal(removed.removed, true);
      assert.equal(removed.dirRemoved, true);
      assert.equal(removed.removedFiles.length, 2);
      assert.equal(existsSync(expectedTargetDir), false);

      // 9. Second uninstall is idempotent no-op
      const again = uninstallSkill(target, { homeDir });
      assert.equal(again.alreadyAbsent, true);
      assert.equal(again.removed, false);
    }
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("refuses to overwrite or uninstall user-authored unmanaged skill directory", () => {
  const targetRoot = makeTempHome("unmanaged");
  try {
    const unmanagedDir = path.join(targetRoot, SKILL_NAME);
    const unmanagedSkill = path.join(unmanagedDir, SKILL_FILENAME);
    mkdirSync(unmanagedDir, { recursive: true });
    writeFileSync(unmanagedSkill, "# Custom user skill\n", "utf8");

    const inspected = inspectSkillInstall("codex", { targetRoot });
    assert.equal(inspected.installed, true);
    assert.equal(inspected.managedByNexting, false);
    assert.equal(inspected.upToDate, false);

    // Install refuses without force
    assert.throws(
      () => installSkill("codex", { targetRoot }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "unmanaged_skill_conflict",
    );

    // Uninstall NEVER deletes unmanaged user skills
    assert.throws(
      () => uninstallSkill("codex", { targetRoot }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "unmanaged_skill_conflict",
    );
    assert.equal(readFileSync(unmanagedSkill, "utf8"), "# Custom user skill\n");

    // Explicit force allows taking ownership on install
    const forced = installSkill("codex", { targetRoot, force: true });
    assert.equal(forced.wrote, true);
    assert.equal(inspectSkillInstall("codex", { targetRoot }).managedByNexting, true);
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test("uninstall preserves extra user files inside managed directory while removing managed files", () => {
  const targetRoot = makeTempHome("extra-files");
  try {
    const installed = installSkill("claude", { targetRoot });
    const userNote = path.join(installed.targetDir, "my-notes.md");
    writeFileSync(userNote, "keep me\n", "utf8");

    const removed = uninstallSkill("claude", { targetRoot });
    assert.equal(removed.removed, true);
    assert.equal(removed.dirRemoved, false);
    assert.deepEqual(removed.retainedEntries, ["my-notes.md"]);
    assert.equal(existsSync(installed.skillPath), false);
    assert.equal(existsSync(installed.manifestPath), false);
    assert.equal(readFileSync(userNote, "utf8"), "keep me\n");
  } finally {
    rmSync(targetRoot, { recursive: true, force: true });
  }
});

test("refuses symlinks on skill target paths with insecure_skill_path", () => {
  if (process.platform === "win32") return;
  const base = makeTempHome("symlink");
  const outside = makeTempHome("outside");
  try {
    // Case 1: targetDir itself is a symlink
    const rootA = path.join(base, "root-a");
    mkdirSync(rootA, { recursive: true });
    symlinkSync(outside, path.join(rootA, SKILL_NAME));

    assert.throws(
      () => installSkill("codex", { targetRoot: rootA }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "insecure_skill_path",
    );

    // Case 2: SKILL.md inside targetDir is a symlink
    const rootB = path.join(base, "root-b");
    const dirB = path.join(rootB, SKILL_NAME);
    mkdirSync(dirB, { recursive: true });
    const decoyFile = path.join(outside, "decoy.md");
    writeFileSync(decoyFile, "decoy", "utf8");
    symlinkSync(decoyFile, path.join(dirB, SKILL_FILENAME));

    assert.throws(
      () => installSkill("pi", { targetRoot: rootB, force: true }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "insecure_skill_path",
    );

    // Case 3: manifest is a symlink
    const rootC = path.join(base, "root-c");
    const dirC = path.join(rootC, SKILL_NAME);
    mkdirSync(dirC, { recursive: true });
    symlinkSync(decoyFile, path.join(dirC, SKILL_MANIFEST_FILENAME));

    assert.throws(
      () => inspectSkillInstall("next", { targetRoot: rootC }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "insecure_skill_path",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("fails closed with skill_target_collision_avoided when resolved path lands inside ~/.agents/skills or ~/.gemini/ (direct or via symlink)", () => {
  const homeDir = makeTempHome("collision");
  try {
    const agentsSkillsDir = path.join(homeDir, ".agents", "skills");
    const geminiDir = path.join(homeDir, ".gemini", "skills");
    mkdirSync(agentsSkillsDir, { recursive: true });
    mkdirSync(geminiDir, { recursive: true });

    // 1. Direct targetRoot inside <home>/.agents/skills (fails closed even with force=true)
    assert.throws(
      () => installSkill("codex", { homeDir, targetRoot: agentsSkillsDir, force: true }),
      (err: unknown) =>
        err instanceof ManagedPtyError && err.code === "skill_target_collision_avoided",
    );

    // 2. Direct targetRoot inside <home>/.gemini/
    assert.throws(
      () => installSkill("claude", { homeDir, targetRoot: geminiDir, force: true }),
      (err: unknown) =>
        err instanceof ManagedPtyError && err.code === "skill_target_collision_avoided",
    );

    if (process.platform !== "win32") {
      // 3. Symlinked ~/.codex/skills -> ~/.agents/skills
      mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
      symlinkSync(agentsSkillsDir, path.join(homeDir, ".codex", "skills"));
      assert.throws(
        () => installSkill("codex", { homeDir }),
        (err: unknown) =>
          err instanceof ManagedPtyError && err.code === "skill_target_collision_avoided",
      );

      // 4. Dangling symlink ~/.claude/skills -> ~/.gemini/antigravity-cli/skills (non-existent leaf)
      mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
      symlinkSync(
        path.join(homeDir, ".gemini", "antigravity-cli", "skills"),
        path.join(homeDir, ".claude", "skills"),
      );
      assert.throws(
        () => installSkill("claude", { homeDir }),
        (err: unknown) =>
          err instanceof ManagedPtyError && err.code === "skill_target_collision_avoided",
      );
    }

    // Verify nothing was written to either reserved directory
    assert.equal(existsSync(path.join(agentsSkillsDir, SKILL_NAME)), false);
    assert.equal(existsSync(path.join(geminiDir, SKILL_NAME)), false);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("R2 #2 & P2: next target aligns with computer-harness DSH_AGENTS_HOME (shared + isolated accounts) and enforces manifest.target matching", () => {
  const homeDir = makeTempHome("next-dsh-align");
  const sharedRoot = makeTempHome("target-mismatch");
  try {
    const harnessRoot = path.join(homeDir, ".nexting-selfhost", "computer-harness");
    mkdirSync(path.join(harnessRoot, "dsh"), { recursive: true });
    mkdirSync(path.join(harnessRoot, "accounts", "acct-alpha", "dsh"), { recursive: true });

    const discovered = discoverNextSkillPaths(homeDir);
    assert.deepEqual(
      discovered.map((d) => d.key),
      ["next:shared", "next:account:acct-alpha"],
    );
    assert.equal(
      discovered[0]!.paths.targetDir,
      path.join(harnessRoot, "agents", "skills", SKILL_NAME),
    );
    assert.equal(
      discovered[1]!.paths.targetDir,
      path.join(harnessRoot, "accounts", "acct-alpha", "agents", "skills", SKILL_NAME),
    );

    // CLI install/inspect/uninstall for target "next" manages BOTH shared and isolated account paths
    const installed = installSkill("next", { homeDir });
    assert.equal(installed.wrote, true);
    assert.equal(installed.upToDate, true);
    assert.equal(installed.allTargetDirs?.length, 2);
    assert.equal(
      existsSync(path.join(harnessRoot, "agents", "skills", SKILL_NAME, SKILL_FILENAME)),
      true,
    );
    assert.equal(
      existsSync(
        path.join(harnessRoot, "accounts", "acct-alpha", "agents", "skills", SKILL_NAME, SKILL_FILENAME),
      ),
      true,
    );
    // Legacy ~/.nexting/skills must NOT be written
    assert.equal(existsSync(path.join(homeDir, ".nexting-selfhost", "skills")), false);

    const inspected = inspectSkillInstall("next", { homeDir });
    assert.equal(inspected.installed, true);
    assert.equal(inspected.managedByNexting, true);
    assert.equal(inspected.upToDate, true);

    const removed = uninstallSkill("next", { homeDir });
    assert.equal(removed.removed, true);
    assert.equal(removed.dirRemoved, true);
    assert.equal(
      existsSync(path.join(harnessRoot, "accounts", "acct-alpha", "agents", "skills", SKILL_NAME)),
      false,
    );

    // P2: manifest.target mismatch on a shared --root refuses silent claim or uninstall by another target
    installSkill("codex", { targetRoot: sharedRoot });
    const wrongTargetInspect = inspectSkillInstall("claude", { targetRoot: sharedRoot });
    assert.equal(wrongTargetInspect.installed, true);
    assert.equal(wrongTargetInspect.managedByNexting, false);
    assert.equal(wrongTargetInspect.upToDate, false);

    assert.throws(
      () => uninstallSkill("claude", { targetRoot: sharedRoot }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "unmanaged_skill_conflict",
    );
    // Original codex install remains untouched and uninstalls cleanly under "codex"
    assert.equal(inspectSkillInstall("codex", { targetRoot: sharedRoot }).upToDate, true);
    assert.equal(uninstallSkill("codex", { targetRoot: sharedRoot }).removed, true);

    // R3 P2 #3: CLI target "codex" honors CODEX_HOME (aligned with Desktop engine.ts) with collision guards
    const customCodexHome = path.join(homeDir, "custom-codex-home");
    const codexRes = installSkill("codex", { homeDir, env: { CODEX_HOME: customCodexHome } });
    assert.equal(codexRes.wrote, true);
    assert.equal(
      codexRes.targetDir,
      path.join(customCodexHome, "skills", SKILL_NAME),
    );
    assert.equal(
      existsSync(path.join(customCodexHome, "skills", SKILL_NAME, SKILL_FILENAME)),
      true,
    );
    assert.equal(
      inspectSkillInstall("codex", { homeDir, env: { CODEX_HOME: customCodexHome } }).upToDate,
      true,
    );
    assert.equal(
      uninstallSkill("codex", { homeDir, env: { CODEX_HOME: customCodexHome } }).removed,
      true,
    );
    assert.throws(
      () => installSkill("codex", { homeDir, env: { CODEX_HOME: path.join(homeDir, ".agents") } }),
      (err: unknown) =>
        err instanceof ManagedPtyError && err.code === "skill_target_collision_avoided",
    );
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(sharedRoot, { recursive: true, force: true });
  }
});
