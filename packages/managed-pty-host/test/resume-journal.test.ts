import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import test from "node:test";
import { tmpdir } from "node:os";
import { ManagedPtyError } from "@nexting/managed-pty";
import {
  DEFAULT_RESUME_JOURNAL_MAX_AGE_MS,
  DEFAULT_RESUME_JOURNAL_MAX_ENTRIES,
  ResumeJournal,
  type ResumableSessionEntry,
} from "../src/resume-journal.js";

const RUNTIME_BASE = tmpdir();

function withIsolatedDir(label: string, fn: (baseDir: string) => void): void {
  mkdirSync(RUNTIME_BASE, { recursive: true, mode: 0o700 });
  const baseDir = mkdtempSync(path.join(RUNTIME_BASE, `t-${label}-`));
  try {
    fn(baseDir);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
}

test("ResumeJournal records, persists across reload, enforces 0600 permissions, clones argv, and strips non-whitelisted fields", () => {
  withIsolatedDir("rj-persist", (baseDir) => {
    let now = 1_760_000_000_000;
    const journalDir = path.join(baseDir, "state");
    const journal = new ResumeJournal({
      baseDir: journalDir,
      clock: () => now,
    });

    assert.equal(DEFAULT_RESUME_JOURNAL_MAX_ENTRIES, 128);
    assert.equal(DEFAULT_RESUME_JOURNAL_MAX_AGE_MS, 7 * 24 * 60 * 60 * 1000);
    assert.equal(journal.filePath, path.join(path.resolve(journalDir), "resume-journal.json"));
    assert.deepEqual(journal.list(), []);

    const inputArgv = ["claude", "--resume", "sess-001"];
    const secretPayload = {
      ptyId: "pty_alpha",
      pid: 4100,
      argv: inputArgv,
      cwd: "/repo/app",
      reportedAt: now - 500,
      engine: "claude",
      label: "Main Agent",
      workspaceId: "ws-1",
      matterId: "m-1",
      nativeSessionId: "sess-001",
      // Extra fields must NEVER be persisted
      OSC7577_TOKEN: "super-secret-token",
      token: "another-secret",
      terminalOutput: "raw screen dump",
    } as Omit<ResumableSessionEntry, "updatedAt">;

    const saved = journal.record(secretPayload);
    // Mutating caller's argv or returned argv must not mutate internal state
    inputArgv.push("--mutated-caller");
    saved.argv.push("--mutated-return");

    now += 2_000;
    journal.record({
      ptyId: "pty_beta",
      pid: 4200,
      argv: ["codex", "resume", "019b-beta"],
      reportedAt: now - 100,
      engine: "codex",
      nativeSessionId: "019b-beta",
    });

    if (process.platform !== "win32") {
      assert.equal(statSync(journalDir).mode & 0o777, 0o700);
      assert.equal(statSync(journal.filePath).mode & 0o777, 0o600);
    }

    const rawOnDisk = readFileSync(journal.filePath, "utf8");
    assert.equal(rawOnDisk.includes("super-secret-token"), false);
    assert.equal(rawOnDisk.includes("another-secret"), false);
    assert.equal(rawOnDisk.includes("raw screen dump"), false);

    // Reload from disk in a brand-new ResumeJournal instance
    const reloaded = new ResumeJournal({
      baseDir: journalDir,
      clock: () => now + 1_000,
    });
    const list = reloaded.list();
    assert.equal(list.length, 2);
    // Sorted newest updatedAt first
    assert.equal(list[0]?.ptyId, "pty_beta");
    assert.equal(list[1]?.ptyId, "pty_alpha");
    assert.deepEqual(list[1]?.argv, ["claude", "--resume", "sess-001"]);
    assert.equal(list[1]?.workspaceId, "ws-1");
    assert.equal(list[1]?.matterId, "m-1");

    // Mutating returned list item does not affect subsequent list() calls
    list[1]!.argv.push("--mutated-list");
    assert.deepEqual(reloaded.list()[1]?.argv, ["claude", "--resume", "sess-001"]);
  });
});

test("ResumeJournal supports upsert, remove, maxEntries eviction, TTL expiry, and clear", () => {
  withIsolatedDir("rj-lifecycle", (baseDir) => {
    let now = 1_760_000_000_000;
    const journal = new ResumeJournal({
      baseDir,
      maxEntries: 3,
      maxAgeMs: 10_000,
      clock: () => now,
    });

    journal.record({ ptyId: "pty_1", pid: 101, argv: ["claude"], reportedAt: now });
    now += 1_000;
    journal.record({ ptyId: "pty_2", pid: 102, argv: ["codex"], reportedAt: now });
    now += 1_000;
    journal.record({ ptyId: "pty_3", pid: 103, argv: ["pi"], reportedAt: now });
    now += 1_000;
    // Upsert pty_1 so it becomes the newest before inserting pty_4 -> pty_2 should be evicted!
    journal.record({
      ptyId: "pty_1",
      pid: 111,
      argv: ["claude", "--resume", "s1"],
      reportedAt: now,
    });
    now += 1_000;
    journal.record({ ptyId: "pty_4", pid: 104, argv: ["kimi"], reportedAt: now });

    assert.deepEqual(
      journal.list().map((e) => e.ptyId),
      ["pty_4", "pty_1", "pty_3"],
    );
    assert.equal(journal.list()[1]?.pid, 111);

    // remove() deletes entry and persists
    assert.equal(journal.remove("pty_missing"), false);
    assert.equal(journal.remove("pty_1"), true);
    assert.equal(journal.remove("pty_1"), false);
    assert.deepEqual(
      new ResumeJournal({ baseDir, maxEntries: 3, maxAgeMs: 10_000, clock: () => now })
        .list()
        .map((e) => e.ptyId),
      ["pty_4", "pty_3"],
    );

    // Advance clock so pty_3 (recorded at t+2000) expires while pty_4 (recorded at t+4000) survives
    now = 1_760_000_000_000 + 13_000;
    assert.equal(journal.pruneExpired(), 1);
    assert.equal(journal.pruneExpired(), 0);
    assert.deepEqual(
      journal.list().map((e) => e.ptyId),
      ["pty_4"],
    );

    // Advance past pty_4 TTL; list() prunes automatically
    now += 5_000;
    assert.deepEqual(journal.list(), []);

    // Record again then clear()
    journal.record({ ptyId: "pty_5", pid: 105, argv: ["gemini"], reportedAt: now });
    assert.equal(existsSync(journal.filePath), true);
    journal.clear();
    assert.deepEqual(journal.list(), []);
    assert.equal(existsSync(journal.filePath), false);
    assert.deepEqual(new ResumeJournal({ baseDir, clock: () => now }).list(), []);
    // clear() is idempotent
    journal.clear();
  });
});

test("ResumeJournal recovers gracefully from corrupt JSON or invalid entries and rejects bad record inputs", () => {
  withIsolatedDir("rj-corrupt", (baseDir) => {
    const filePath = path.join(baseDir, "resume-journal.json");

    // 1. Corrupt JSON file -> loads empty without throwing
    writeFileSync(filePath, "{not valid json!!!", "utf8");
    const fromCorrupt = new ResumeJournal({ baseDir });
    assert.deepEqual(fromCorrupt.list(), []);

    // 2. Wrong schema version -> loads empty
    writeFileSync(filePath, JSON.stringify({ version: 99, entries: [] }), "utf8");
    assert.deepEqual(new ResumeJournal({ baseDir }).list(), []);

    // 3. Mixed valid and malformed entries -> keeps only valid entries
    const now = Date.now();
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        entries: [
          { ptyId: "", pid: 10, argv: ["claude"], reportedAt: now, updatedAt: now },
          { ptyId: "pty_bad_pid", pid: -1, argv: ["claude"], reportedAt: now, updatedAt: now },
          { ptyId: "pty_bad_argv", pid: 10, argv: [], reportedAt: now, updatedAt: now },
          {
            ptyId: "pty_good",
            pid: 555,
            argv: ["claude", "--resume", "good-1"],
            reportedAt: now,
            updatedAt: now,
            engine: "claude",
          },
        ],
      }),
      "utf8",
    );
    const partial = new ResumeJournal({ baseDir, clock: () => now });
    assert.equal(partial.list().length, 1);
    assert.equal(partial.list()[0]?.ptyId, "pty_good");

    // 4. Invalid record() inputs throw ManagedPtyError("invalid_resume_entry")
    const badInputs: Array<Omit<ResumableSessionEntry, "updatedAt">> = [
      { ptyId: "   ", pid: 100, argv: ["claude"], reportedAt: now },
      { ptyId: "pty_x", pid: 0, argv: ["claude"], reportedAt: now },
      { ptyId: "pty_x", pid: 1.5, argv: ["claude"], reportedAt: now },
      { ptyId: "pty_x", pid: 100, argv: [], reportedAt: now },
      { ptyId: "pty_x", pid: 100, argv: ["   "], reportedAt: now },
      { ptyId: "pty_x", pid: 100, argv: ["claude"], reportedAt: Number.NaN },
    ];
    for (const bad of badInputs) {
      assert.throws(
        () => partial.record(bad),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_resume_entry",
      );
    }
  });
});

test(
  "ResumeJournal refuses symlinks for both the journal file and baseDir without reading or modifying targets",
  { skip: process.platform === "win32" },
  () => {
    withIsolatedDir("rj-symlink", (baseDir) => {
      const now = 1_760_000_000_000;
      const externalDir = path.join(baseDir, "external");
      mkdirSync(externalDir, { recursive: true, mode: 0o700 });
      const externalTarget = path.join(externalDir, "secret.json");
      const originalTargetContent = JSON.stringify({
        version: 1,
        entries: [
          {
            ptyId: "pty_from_external",
            pid: 777,
            argv: ["claude", "--resume", "ext-1"],
            reportedAt: now,
            updatedAt: now,
          },
        ],
      });
      writeFileSync(externalTarget, originalTargetContent, "utf8");

      // Case A: resume-journal.json itself is a symlink
      const dirWithSymlinkFile = path.join(baseDir, "dir-a");
      mkdirSync(dirWithSymlinkFile, { recursive: true, mode: 0o700 });
      symlinkSync(externalTarget, path.join(dirWithSymlinkFile, "resume-journal.json"));

      const journalA = new ResumeJournal({ baseDir: dirWithSymlinkFile, clock: () => now });
      // Must refuse to read through symlink
      assert.deepEqual(journalA.list(), []);
      // Must refuse to write through/over symlink
      assert.throws(
        () =>
          journalA.record({
            ptyId: "pty_new",
            pid: 888,
            argv: ["claude"],
            reportedAt: now,
          }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "insecure_journal_path",
      );
      // Must refuse clear() on symlink
      assert.throws(
        () => journalA.clear(),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "insecure_journal_path",
      );
      assert.equal(readFileSync(externalTarget, "utf8"), originalTargetContent);

      // Case B: baseDir itself is a symlink
      const symlinkBaseDir = path.join(baseDir, "dir-b-link");
      symlinkSync(externalDir, symlinkBaseDir);
      const journalB = new ResumeJournal({ baseDir: symlinkBaseDir, clock: () => now });
      assert.deepEqual(journalB.list(), []);
      assert.throws(
        () =>
          journalB.record({
            ptyId: "pty_new",
            pid: 889,
            argv: ["codex"],
            reportedAt: now,
          }),
        (err: unknown) => err instanceof ManagedPtyError,
      );
      assert.equal(readFileSync(externalTarget, "utf8"), originalTargetContent);
    });
  },
);
