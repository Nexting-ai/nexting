import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import {
  authorizedDispatchReader, DispatchDecisionEngine, loadRunArtifacts, RunRecorder, SessionSnapshotStoreV2,
  type SessionRef, type TrustedSnapshotAuthScope,
} from "../../src/index.js";

test("a refused source handoff records a parseable task without its prompt", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refusal-artifacts-"));
  const recorder = new RunRecorder(dir);
  const store = new SessionSnapshotStoreV2({ dbPath: ":memory:" });
  const ref: SessionRef = { accountScope: "a", computerId: "local", engine: "cc", sessionId: "missing" };
  const auth: TrustedSnapshotAuthScope = { accountScope: "a", authorizedComputerIds: ["local"],
    authorizedEngines: ["cc"], userId: "user", currentAuthorizationRevision: 1 };
  try {
    await store.ingest(ref, { recordPath: null });
    const { snapshotDigest } = store.enumerateAuthorizedSnapshots(auth);
    const evidenceResult = store.getEvidenceSlice(auth, ref, { accountScope: "a", maxEvidenceTokens: 512 }, snapshotDigest, 1);
    const engine = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(store, () => auth), ledger: recorder.ledger });
    const result = engine.decide({ dispatchId: "denied", taskId: "original", workspaceDir: "/work",
      targetSessionId: ref.sessionId, prompt: "private request with API key: samplePrivate123",
      handoffEvidence: { evidenceStatus: "from_source_snapshot", sourceRef: ref, evidenceResult,
        sourceConstraintsHeadCount: 0, sourceTotalConstraintsCount: 0 } });
    expect(result).toMatchObject({ status: "target_unavailable", reason: "protected_evidence_incomplete",
      record: { taskId: "original", decoratedPrompt: "" } });
    expect(loadRunArtifacts(dir).dispatches).toMatchObject([
      { dispatchId: "denied", taskId: "original", status: "target_unavailable" },
    ]);
    for (const file of ["dispatches.jsonl", "budget.jsonl"]) {
      expect(fs.readFileSync(path.join(dir, file), "utf8")).not.toMatch(/private request|samplePrivate123/);
    }
  } finally {
    recorder.close();
    store.close();
    fs.rmSync(dir, { recursive: true });
  }
});
