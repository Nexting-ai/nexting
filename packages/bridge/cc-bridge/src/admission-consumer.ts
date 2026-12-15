import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type AdmissionClaim = Readonly<{
  accountScope: string | null; operationId: string; dispatchId: string; reservationId: string;
  dispatchAdmittedSeq: number; budgetGeneration: number; grantId: string | null;
}>;

/** One SQLite statement claims both identities, even across independent bridge processes. */
export function createAdmissionConsumer(directory: string): (claim: AdmissionClaim) => boolean {
  return claim => {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path.join(directory, "dispatch-admissions.sqlite"));
    try {
      db.exec(`PRAGMA busy_timeout=1000;
        CREATE TABLE IF NOT EXISTS consumed (
          attempt TEXT PRIMARY KEY, reservation TEXT NOT NULL UNIQUE, approval TEXT UNIQUE
        )`);
      const digest = (...parts: unknown[]) => createHash("sha256")
        .update(JSON.stringify([claim.accountScope, ...parts])).digest("hex");
      return db.prepare("INSERT OR IGNORE INTO consumed VALUES (?, ?, ?)").run(
        digest(claim.operationId, claim.dispatchId),
        digest(claim.reservationId, claim.dispatchAdmittedSeq, claim.budgetGeneration),
        claim.grantId === null ? null : digest(claim.grantId),
      ).changes === 1;
    } finally { db.close(); }
  };
}
