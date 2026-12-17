# Session Selection Blind Labeling & Sealed Evaluation Protocol

This document defines the blind gold-standard labeling workflow, privacy isolation rules, and cluster-bootstrap paired evaluation protocol for Next's session selection (`DispatchDecisionEngine` and Cloud `planDispatchDecision`).

## 1. Core Principles & Redlines

1. **Decision-Pre-Evidence Only**: Human annotators see *only* information available strictly before dispatch (`SessionCard` snapshots + current request `prompt`, `workspaceDir`, `targetFiles`, `computerId`, `engine`, `now`). Model replies, downstream edits, token bills, and router outputs are hidden during labeling.
2. **Double-Blind Version & Suggestion Hiding**: Candidate ordering is anonymized (`Cand-1..Cand-k` in randomized presentation order during review) and both baseline/candidate versions and model recommendations are stripped from annotation packets.
3. **Separation of Offline Ranking vs. End-to-End Execution**:
   - Offline suites measure **Offline First-Choice Hit Rate (`离线首选命中率`)**, **Top-5 Recall (`前五召回率`)**, **False-Resume Rate (`应新开误续率`)**, and **Clarify / Guardrail Accuracy**.
   - **Once-Correct Continuation Rate (`一次正确续接率`)** and **User Correction Rate (`用户纠正率`)** require real execution outcome evidence (`accepted && !reworkRequired`, `userCorrected`). Offline runs MUST keep them `null` / `"未测"` and MUST NOT extrapolate them from synthetic delivery mocks.
4. **Target Acceptance Thresholds**:
   - Auto-resume (`expectedOutcome = "resume"` and not `@pinned`):
     - Top-5 recall `>= 98%`
     - Offline first-choice hit rate `>= 90%` (strictly `<= 10%` miss)
   - Fresh-new (`expectedOutcome = "fresh_new"`): false-resume rate `<= 3%`
   - Real user correction rate (when measured): `<= 5%`
   - Redlines / Critical guardrail violations: `0`, and zero new regressions on key slices (`0` regress)

## 2. Privacy, De-identification & Dual-Repo Isolation

Raw private user messages, filesystem home paths (`/Users/...`, `/home/...`), account/user IDs, open IDs, emails, API tokens, and private Cloud URLs MUST NOT be committed to git (neither public nor private) or uploaded to external issue trackers/boards.

1. **Before saving any trace for labeling**: Run `nexting-harness bench redact --in <raw.json> --out <redacted.json>` (or `redactSessionSelectionTrace`).
2. **Automatic privacy audit (`auditBlindDatasetPrivacy`)** rejects:
   - Absolute personal home paths (`/Users/<user>`, `/home/<user>`, `C:\Users\<user>`)
   - Email addresses, OpenID/Feishu IDs (`ou_...`), bearer/API secret prefixes (`sk-...`, `ghp_...`, `gho_...`, `xoxb-...`)
   - Private Cloud hostnames or internal ticket links
3. **Public vs. Private Datasets**:
   - Checked-in `packages/harness/test/fixtures/bench-tasks/session-selection-blind-v1.json` contains **only de-identified/synthetic-safe pilot task groups** verifying schema, contamination exclusion, and cluster bootstrap mechanics.
   - Real user blind holdout packs live outside git (`~/.nexting-harness/private-blind/`) and undergo audit before local evaluation.

## 3. Contamination Guard & Cluster Grouping

To prevent public overfitting and inflated sample confidence:

1. **Public Regression Exclusion**: Every blind holdout item's normalized input hash (`computeSelectionInputHash`) is checked against banned public suite hashes (e.g., `SG-1.0`, `SG-1.1`, `General`). Overlap causes validation failure.
2. **Cluster & Split Assignment**:
   - Each item carries `clusterGroupId`, `userGroupId`, `taskChainId`, `templateFamilyId`, and `split` (`"dev"` or `"blind_holdout"`).
   - Mirrors (e.g., hot/cold state swaps, language mirrors), follow-up chains, and correlated items from the same task template/session chain MUST share the same `clusterGroupId` and MUST NOT span `dev` and `blind_holdout`.
   - Temporal split: when timestamps exist on both splits, `blind_holdout` items come from a strictly later capture window than `dev` tuning items.
3. **Sample Maturity Gate**:
   - **Pilot (`10–99` independent `clusterGroupId`s)**: Validates methodology, inter-rater agreement, and regression checks; reported explicitly as `pilot_only`.
   - **Sealed Certification (`>= 100` independent `clusterGroupId`s)**: Required before formal version lock.

## 4. Two-Stage Labeling & Disagreement Adjudication

1. **Annotator A & B Independent Pass**: Each annotator inspects only the blinded pre-decision view (`prompt`, normalized workspace, session snapshots without IDs/router hints) and assigns `{ expectedOutcome, expectedTargetIndex, isExplicitPin, reasonTag }`.
2. **Adjudication**: Any disagreement on `expectedOutcome` or target session enters `disputed` status and requires an independent adjudicator note (`adjudicatedBy`, `adjudicationNote`) before entering `blind_holdout`.

## 5. Statistical Evaluation (Cluster Bootstrap Paired Difference)

Paired baseline vs. candidate comparison resamples whole `clusterGroupId` groups with replacement (`B = 2000` replicates by default, deterministic seed) to preserve intra-group correlation across mirrored variants and task chains:

- For each metric (First-Choice Hit, Top-5 Recall, False-Resume Rate, Overall Pass Rate):
  - Point difference `Delta = score(candidate) - score(baseline)`
  - Two-sided 95% confidence interval `[CI_low, CI_high]`
  - Paired contingency counts (`fixed / regressed / both_pass / both_fail`)
- Worst-performing subgroup slice is reported alongside overall metrics so overall gains cannot hide regression in a specific scenario class (e.g., cross-lingual, multi-window fresh, path-mismatch, or ambiguity clarification).

## 6. CLI Commands

```bash
# Run paired cluster-bootstrap evaluation against an independent baseline build
nexting-harness bench blind-eval \
  --dataset packages/harness/test/fixtures/bench-tasks/session-selection-blind-v1.json \
  --baseline /path/to/baseline/packages/harness/dist/dispatch.js \
  --split blind_holdout --bootstrap 2000 --seed 42 --out /tmp/blind-eval-out

# Redact a raw local trace before human labeling
nexting-harness bench redact --in /tmp/raw-trace.json --out ~/.nexting-harness/private-blind/pilot-01.json
```
