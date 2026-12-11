import { bridgeStateDir } from "./bridge-profile.js";
// A recorded native answer remains confirmed after its JSONL row ages out of
// the bounded tail or the bridge restarts. Store only a content digest, never
// question/answer plaintext. One atomic file per receipt avoids worker races.
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
const directory = () =>
  path.join(bridgeStateDir(os.homedir()), "cc-question-receipts");
function receiptPath(
  sessionId: string,
  requestId: string,
  answers: Record<string, unknown>,
  dir: string,
): string {
  const ordered = Object.keys(answers)
    .sort()
    .map((key) => [key, answers[key]]);
  const digest = createHash("sha256")
    .update(JSON.stringify([sessionId, requestId, ordered]))
    .digest("hex");
  return path.join(dir, `${digest}.confirmed`);
}
export function hasRecordedQuestionReceipt(
  sessionId: string,
  requestId: string,
  answers: Record<string, unknown>,
  dir = directory(),
): boolean {
  return (
    Object.keys(answers).length > 0 &&
    existsSync(receiptPath(sessionId, requestId, answers, dir))
  );
}
export function saveRecordedQuestionReceipt(
  sessionId: string,
  requestId: string,
  answers: Record<string, unknown>,
  dir = directory(),
): void {
  if (!Object.keys(answers).length) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = receiptPath(sessionId, requestId, answers, dir);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, "recorded\n", { mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      /* rename consumed it */
    }
  }
  // This is a receipt cache, not an unbounded copy of the transcript.
  const receipts = readdirSync(dir).filter((name) =>
    name.endsWith(".confirmed"),
  );
  if (receipts.length > 2048) {
    const oldest = receipts
      .map((name) => {
        const file = path.join(dir, name);
        try {
          return { file, mtime: statSync(file).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(
        (value): value is { file: string; mtime: number } => value !== null,
      )
      .sort((a, b) => a.mtime - b.mtime);
    for (const entry of oldest.slice(0, receipts.length - 2048)) {
      try {
        unlinkSync(entry.file);
      } catch {
        /* another worker pruned it */
      }
    }
  }
}
