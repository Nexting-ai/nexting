import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ManagedPtyError } from "@nexting/managed-pty";
import {
  AttachmentStore,
  DEFAULT_ATTACHMENT_TTL_MS,
  DEFAULT_MAX_ATTACHMENT_BYTES,
} from "../src/attachment-store.js";

function withTempBaseDir(fn: (baseDir: string) => void): void {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "managed-pty-att-"));
  try {
    fn(baseDir);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
}

test("AttachmentStore stages PNG, JPEG, PDF, and unknown payloads with pure ASCII UUID names and private permissions", () => {
  withTempBaseDir((baseDir) => {
    const store = new AttachmentStore({ baseDir });

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const pdfBytes = Buffer.from("%PDF-1.7\n%test\n", "utf8");
    const binBytes = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff]);
    const txtBytes = Buffer.from("hello world\n", "utf8");

    const png = store.stage({
      ptyId: "pty_alpha01",
      filename: "capture.PNG",
      mimeType: "image/png",
      dataBase64: pngBytes.toString("base64"),
    });
    const jpeg = store.stage({
      ptyId: "pty_alpha01",
      mimeType: "image/jpeg",
      dataBase64: jpegBytes.toString("base64"),
    });
    const pdf = store.stage({
      ptyId: "pty_alpha01",
      mimeType: "application/pdf",
      dataBase64: pdfBytes.toString("base64"),
    });
    const unknown = store.stage({
      ptyId: "pty_alpha01",
      filename: "binary.exe",
      dataBase64: binBytes.toString("base64"),
    });
    const txt = store.stage({
      ptyId: "pty_alpha01",
      mimeType: "text/plain; charset=utf-8",
      dataBase64: `  ${txtBytes.toString("base64").slice(0, 4)}\n${txtBytes.toString("base64").slice(4)}  `,
    });

    assert.match(png.attachmentId, /^[a-f0-9]{32}$/);
    assert.equal(path.basename(png.path), `${png.attachmentId}.png`);
    assert.equal(png.sizeBytes, pngBytes.length);
    assert.equal(png.mimeType, "image/png");
    assert.deepEqual(readFileSync(png.path), pngBytes);

    assert.equal(path.basename(jpeg.path), `${jpeg.attachmentId}.jpg`);
    assert.equal(jpeg.sizeBytes, jpegBytes.length);
    assert.equal(jpeg.mimeType, "image/jpeg");
    assert.deepEqual(readFileSync(jpeg.path), jpegBytes);

    assert.equal(path.basename(pdf.path), `${pdf.attachmentId}.pdf`);
    assert.equal(pdf.sizeBytes, pdfBytes.length);
    assert.equal(pdf.mimeType, "application/pdf");
    assert.deepEqual(readFileSync(pdf.path), pdfBytes);

    assert.equal(path.basename(unknown.path), `${unknown.attachmentId}.bin`);
    assert.equal(unknown.sizeBytes, binBytes.length);
    assert.equal("mimeType" in unknown, false);
    assert.deepEqual(readFileSync(unknown.path), binBytes);

    assert.equal(path.basename(txt.path), `${txt.attachmentId}.txt`);
    assert.deepEqual(readFileSync(txt.path), txtBytes);

    if (process.platform !== "win32") {
      assert.equal(statSync(store.rootDir).mode & 0o777, 0o700);
      assert.equal(statSync(path.dirname(png.path)).mode & 0o777, 0o700);
      assert.equal(statSync(png.path).mode & 0o777, 0o600);
      assert.equal(statSync(pdf.path).mode & 0o777, 0o600);
    }
  });
});

test("AttachmentStore strips hostile user filenames so staged paths have zero spaces or shell metacharacters", () => {
  withTempBaseDir((baseDir) => {
    const store = new AttachmentStore({ baseDir });
    const payload = Buffer.from("pixel-data", "utf8").toString("base64");

    const stagedWithMime = store.stage({
      ptyId: "pty_safe_01",
      filename: "My Screenshot (1); rm -rf /.png",
      mimeType: "image/png",
      dataBase64: payload,
    });
    const stagedWithoutMime = store.stage({
      ptyId: "pty_safe_01",
      filename: "My Screenshot (1); rm -rf /.png",
      dataBase64: payload,
    });
    const stagedTraversalName = store.stage({
      ptyId: "pty_safe_01",
      filename: "../../etc/passwd",
      dataBase64: payload,
    });

    for (const staged of [stagedWithMime, stagedWithoutMime]) {
      const base = path.basename(staged.path);
      assert.match(base, /^[a-f0-9]{32}\.png$/);
      assert.equal(/[\s();&|`$"'<>\\]/.test(base), false);
      assert.equal(path.dirname(staged.path), path.join(store.rootDir, "pty_safe_01"));
    }

    assert.match(path.basename(stagedTraversalName.path), /^[a-f0-9]{32}\.bin$/);
    assert.equal(path.dirname(stagedTraversalName.path), path.join(store.rootDir, "pty_safe_01"));
  });
});

test("AttachmentStore rejects invalid/traversal ptyIds, invalid base64, empty payloads, and oversized payloads", () => {
  withTempBaseDir((baseDir) => {
    const store = new AttachmentStore({ baseDir, maxBytes: 16 });
    const validPayload = Buffer.from("hello").toString("base64");

    const badPtyIds = [
      "",
      "../evil",
      "foo/bar",
      "pty_../escape",
      "pty_a/b",
      "pty_",
      "not_pty_123",
      `pty_${"a".repeat(65)}`,
    ];
    for (const badId of badPtyIds) {
      assert.throws(
        () => store.stage({ ptyId: badId, dataBase64: validPayload }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_pty_id",
        `Expected invalid_pty_id for ${JSON.stringify(badId)}`,
      );
    }

    for (const empty of ["", "   \n\t  "]) {
      assert.throws(
        () => store.stage({ ptyId: "pty_valid1", dataBase64: empty }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "empty_attachment",
      );
    }

    for (const badBase64 of ["not!base64", "abc", "====", "A=AA", "YWJj="]) {
      assert.throws(
        () => store.stage({ ptyId: "pty_valid1", dataBase64: badBase64 }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_base64",
        `Expected invalid_base64 for ${JSON.stringify(badBase64)}`,
      );
    }

    // Exact maxBytes limit succeeds; maxBytes + 1 fails with attachment_too_large.
    const exactLimit = store.stage({
      ptyId: "pty_valid1",
      dataBase64: Buffer.alloc(16, 0x41).toString("base64"),
    });
    assert.equal(exactLimit.sizeBytes, 16);

    assert.throws(
      () =>
        store.stage({
          ptyId: "pty_valid1",
          dataBase64: Buffer.alloc(17, 0x42).toString("base64"),
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "attachment_too_large",
    );

    // No partial/temp files left behind after rejected stage call.
    const entries = readdirSync(path.join(store.rootDir, "pty_valid1"));
    assert.deepEqual(entries, [path.basename(exactLimit.path)]);
  });
});

test("AttachmentStore cleanupPty, sweep(activePtyIds), and cleanupAll manage directory and TTL lifecycle safely", () => {
  withTempBaseDir((baseDir) => {
    let nowMs = 1_700_000_000_000;
    const ttlMs = 10_000;
    const store = new AttachmentStore({
      baseDir,
      ttlMs,
      clock: () => nowMs,
    });

    // Defaults remain exported and sensible.
    assert.equal(DEFAULT_MAX_ATTACHMENT_BYTES, 5 * 1024 * 1024);
    assert.equal(DEFAULT_ATTACHMENT_TTL_MS, 6 * 60 * 60 * 1000);

    // Sweep before rootDir exists is a safe no-op.
    assert.deepEqual(store.sweep(new Set()), { removedDirs: 0, removedFiles: 0 });

    const payload = Buffer.from("sample").toString("base64");
    const activeOld = store.stage({ ptyId: "pty_active", filename: "old.png", dataBase64: payload });
    const activeFresh = store.stage({
      ptyId: "pty_active",
      filename: "fresh.png",
      dataBase64: payload,
    });
    const orphanA = store.stage({ ptyId: "pty_orphanA", filename: "a.txt", dataBase64: payload });
    const orphanB = store.stage({ ptyId: "pty_orphanB", filename: "b.txt", dataBase64: payload });

    // Set deterministic mtimes relative to clock().
    const oldSec = (nowMs - ttlMs - 2_000) / 1000;
    const freshSec = (nowMs - 1_000) / 1000;
    utimesSync(activeOld.path, oldSec, oldSec);
    utimesSync(activeFresh.path, freshSec, freshSec);

    // cleanupPty removes orphanA and rejects traversal / already-deleted IDs.
    assert.equal(store.cleanupPty("../evil"), false);
    assert.equal(store.cleanupPty("pty_orphanA"), true);
    assert.equal(existsSync(orphanA.path), false);
    assert.equal(store.cleanupPty("pty_orphanA"), false);

    // sweep removes remaining orphanB dir and expired file in pty_active, keeping activeFresh.
    const sweepRes = store.sweep(new Set(["pty_active"]));
    assert.deepEqual(sweepRes, { removedDirs: 1, removedFiles: 1 });
    assert.equal(existsSync(path.dirname(orphanB.path)), false);
    assert.equal(existsSync(activeOld.path), false);
    assert.equal(existsSync(activeFresh.path), true);

    // Advance clock past fresh file TTL and sweep again.
    nowMs += ttlMs + 5_000;
    assert.deepEqual(store.sweep(new Set(["pty_active"])), {
      removedDirs: 0,
      removedFiles: 1,
    });
    assert.equal(existsSync(activeFresh.path), false);

    // cleanupAll removes the entire attachments root cleanly and is idempotent.
    store.cleanupAll();
    assert.equal(existsSync(store.rootDir), false);
    store.cleanupAll();
  });
});

test(
  "AttachmentStore refuses to follow symlinks during cleanup and sweep",
  { skip: process.platform === "win32" },
  () => {
    withTempBaseDir((baseDir) => {
      const store = new AttachmentStore({ baseDir });
      mkdirSync(store.rootDir, { recursive: true, mode: 0o700 });

      const externalDir = path.join(baseDir, "external-target");
      mkdirSync(externalDir, { recursive: true, mode: 0o700 });
      const sentinel = path.join(externalDir, "keep.txt");
      writeFileSync(sentinel, "do-not-delete", "utf8");

      const symlinkDir = path.join(store.rootDir, "pty_symlink01");
      symlinkSync(externalDir, symlinkDir);
      assert.equal(lstatSync(symlinkDir).isSymbolicLink(), true);

      assert.equal(store.cleanupPty("pty_symlink01"), false);
      assert.deepEqual(store.sweep(new Set()), { removedDirs: 0, removedFiles: 0 });
      assert.equal(existsSync(sentinel), true);
    });
  },
);
