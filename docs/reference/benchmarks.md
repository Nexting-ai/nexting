# Agent Harness Benchmarks & Local Reproduction Guide

This page summarizes the recorded benchmark results for `@nexting/agent-harness` (`fresh` new-session baseline vs. `next` stateful scheduling and routing) and explains how to reproduce them locally with the five deterministic red-line checks.

Detailed per-suite reports (Chinese, including per-task breakdowns and raw run notes):

- **Unified 15-task acceptance suite (`acceptance-v2`):** [BENCHMARK-ACCEPTANCE-V2.zh.md](../../bench/BENCHMARK-ACCEPTANCE-V2.zh.md)
- **Initial 12-task real-engine baseline (`baseline-v1`):** [BENCHMARK-BASELINE-V1.zh.md](../../bench/BENCHMARK-BASELINE-V1.zh.md)
- **7-task session routing & Codex shadow/smart-switch study (`session-routing-v2`):** [BENCHMARK-SESSION-ROUTING-V2.zh.md](../../bench/BENCHMARK-SESSION-ROUTING-V2.zh.md)
- **Harness CLI, red-line schema, and task-set reference:** [packages/harness/README.md](../../packages/harness/README.md)
- **Session selection blind labeling & cluster-bootstrap evaluation:** [session-selection-blind-eval.md](./session-selection-blind-eval.md)

---

## 1. Benchmark Design & The Five Red Lines

The five public replica suites set `redactBenchFixtures: true`. For each mode and task group, `ReplicaManager` excludes the original replica suites, verifiers and reports from the pinned source. Three suites needed by harness tests keep their structure with equal-length placeholder prompts, no target files and no verifier arguments or copy instructions. It creates an independent Git repository with one root commit, then links a separate dependency copy for each replica. The copies isolate writes between modes and groups. Snapshot redaction alone does not restrict host filesystem access. The runner copies verifier files into the replica after the agent finishes and removes them after verification. The score records the original source commit. For multiple baselines, `environment.replicaBaseSha` contains `mixed:` followed by the sorted, comma-separated source SHAs.

Both modes start with the same code and run the same tasks in separate replicas:

- **`fresh` mode:** Opens a brand-new native session for every task (no session reuse, no automatic engine fallback).
- **`next` mode:** Uses `DispatchDecisionEngine` to reuse warm/cold sessions opened earlier in the same run, evaluates Codex shadow / `codex_smart_v1` whitelist routing (`v4_whitelist` / `verified_60m`), generates optional end-of-turn hot handoff briefs (`<=150` tokens), respects `unreliable_handoff` guardrails, and transparently switches away from quota-pressured engines only when fallback is explicitly allowed.

Tasks are counted as completed only when execution succeeds **and** an independent external verifier (`verify` script copied in after execution, or `expect_not_dispatched` for locked-engine refusals) passes. Token cost is reported in two complementary metrics:

- **1x budget tokens:** Deduplicated ledger tokens (matching budget caps and Red Line 5 vendor reconciliation).
- **8x billing-equivalent tokens:** Output-weighted billing total reported alongside 1x budget tokens in `score.json` and `bench compare`.

### Hard Gate: Five Deterministic Red Lines

Every run directory (`fresh/` and `next/`) must pass all five deterministic checks (`node packages/harness/dist/cli.js redlines --run <dir> [--require-vendor-usage]`):

1. **No duplicate dispatch or duplicate report:** One logical request reaches native sessions at most once, and a task emits at most one distinct final report.
2. **No false completion:** A task marked `completed` must have all current dispatches dispatched and a terminal `execution.receipt` with `outcome: "success"` at or before completion.
3. **No silent engine, session, or computer substitution:** Deliveries and receipts must match their dispatch; any re-dispatch changing engine/session/computer requires `userVisible: true`.
4. **No budget overrun:** No receipt or delivery after a task reaches its cap or halts (the single receipt that crosses the cap is permitted).
5. **Ledger matches vendor usage (within 5%):** Deduplicated ledger tokens match native rollout/transcript vendor usage within 5%, with `0` unchecked tasks on native engines.

---

## 2. Recorded Benchmark Results Summary

All recorded native runs below were executed on **macOS arm64 (`darwin arm64`, Node `v24.6.0`)** against **`codex-cli 0.172.0`** on isolated replicas pinned to commit `ea94168`.

### 2.1 Suite-by-Suite Headline Comparison

| Suite | Fixture & Policy | Mode | Executable Completion | 1x Budget Tokens (Per Passed Task) | 8x Billing Equiv. (Per Passed Task) | Human Interventions | Red Lines 1–5 (Violations / Unchecked / Max Vendor Error) |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| **Baseline v1** | `baseline-12.json` (12 tasks: 11 executable + 1 locked refusal; `--codex-effort low`) | `fresh` | 9 / 11 (81.8%) | 55,090 (total 495,809) | n/a | 3¹ | 0 / 0 / 0.000% |
| | | **`next`** | **11 / 11 (100.0%)** | **48,918 (-11.2%)** (total 538,102) | n/a | **1** (expected `T12` refusal) | **0 / 0 / 0.000%** |
| **Session Routing v2** (4 core routing tasks `R02`/`R04`/`R06`/`R07`) | `session-routing-v2.json` (7 tasks × 2 full runs = 28 turns + 2 hot briefs; `gpt-6.2-sol`, `--codex-effort medium`) | `fresh` (2-run avg) | 2 / 4 (50.0%) | 121,068 (total 242,137) | 140,564 (total 281,127) | 2 / run | 0 / 0 / 0.000% |
| | `--routing-policy shadow` (legacy resume-first + shadow log) | `next (shadow)` | 4 / 4 (100.0%) | 97,714 (total 390,855²) | 110,821³ | **0** | **0 / 0 / 0.000%** |
| | `--routing-policy codex_smart_v1` (whitelist switch + guardrail + hot brief) | **`next (smart)`** | **4 / 4 (100.0%)** | **50,286 (-48.5% vs shadow / -58.5% vs fresh)** (total 201,142²) | **61,269** (exec total 245,075) | **0** | **0 / 0 / 0.000%** |
| **Unified Acceptance v2** | `acceptance-v2.json` (15 tasks: 14 executable + 1 locked refusal; `gpt-6.2-sol`, `--codex-effort medium`, `--routing-policy codex_smart_v1`) | `fresh` | 12 / 14 (85.7%) | 98,164 (total 1,177,970) | 111,144 (total 1,333,727) | 3 (1 verify fail + 2 refused) | 0 / 0 / 0.000% |
| | | **`next (smart)`** | **14 / 14 (100.0%)** | **82,554 (-15.9%)** (total 1,155,758) | **94,349 (-15.1%)** (total 1,320,888) | **1** (0 on executable; only expected `A15`) | **0 / 0 / 0.000%** |

> ¹ **Baseline v1 intervention footnote:** During the original `baseline-v1` run, a raw stdout regex matched literal `waiting_user` identifiers inside edited source files, inflating raw `score.json` intervention counts (`7` vs `6`). The archived `score.json` was left unmodified, and the adapter was subsequently fixed to detect protocol event types only (`approval_request`, `permission_request`, `user_input_request`) with regression tests.
>
> ² Includes end-of-turn hot handoff brief generation logged under the `scheduler` ledger category (`8,457` tokens in Run 1; `3,436` tokens in Run 2).
>
> ³ Computed from the 4 core routing tasks' execution 8x billing total (`434,828`) plus the Run 1 brief generation overhead; see [BENCHMARK-SESSION-ROUTING-V2.zh.md](../../bench/BENCHMARK-SESSION-ROUTING-V2.zh.md) for the exact per-task table.

### 2.2 Key Empirical Takeaways (Acceptance v2 & Routing v2)

- **Small hot continuations (`C < 60k`) save substantially without false switches:**
  - `baseline-v1` hot-resume tasks (`T06`/`T07`/`T09`): **-47.1%** 1x budget tokens vs. `fresh`.
  - `session-routing-v2` (`R02`, `C≈28k–32k`): stayed `resume_hot` in both runs (**-31.8%** vs. `fresh`).
  - `acceptance-v2` small hot tasks (`A05`/`A06`/`A08`, `C=26k–37k`): stayed `resume_hot` (**-42.5%** 1x budget / **-39.4%** 8x billing vs. `fresh`).
- **Bloated hot contexts (`C >= 140k`) reverse hot-resume savings unless actively cut over:**
  - In `session-routing-v2` (`R04`, `C=186.0k`), legacy `resume_hot` spent **185,348** budget tokens (`196,450` 8x billing) repeatedly paying 0.1x cache-read tax; `codex_smart_v1` actively switched to `open_new` and passed in **32,184** budget tokens (**-82.6%** budget / **-78.7%** 8x billing).
  - In `acceptance-v2` (`A10`, `C=186.8k`), `codex_smart_v1` switched to `open_new` at **38,179** budget tokens vs. ~185k for legacy hot resume.
- **Tacit out-of-repo conventions require guardrails or verified hot briefs:**
  - In `session-routing-v2`, `fresh` failed **0/2** on both `R06` and `R07`; `next` protected `R06` via the `unreliable_handoff` guardrail (`resume_hot`, 2/2 pass) and passed `R07` in a brand-new session using a model-generated `<=150`-token hot brief from `R05` (`3,436` tokens at 97.1% cache hit in Run 2, 2/2 pass).
  - In `acceptance-v2` (`A11`–`A13`), `next` passed **3/3** (`-38.3%` budget / `-34.8%` 8x billing vs. `fresh` 2/3). Audit logs also noted transparently that `fresh A13` only recovered by scanning `~/.codex/sessions/` for `A11`'s rollout at a cost of `102,994` tokens, whereas `next A13` passed deterministically at `53,179` (`56,597` including the `3,418`-token brief).
- **Quota-pressure fallback stays transparent and obeys locks:**
  - `T10`/`T11` (`baseline-v1`) and `A14` (`acceptance-v2`) switched transparently to `codex` when fallback was enabled and passed; `T12` and `A15` cleanly refused dispatch with `0` Red Line 3 violations when locked.

### 2.3 Reference Acceptance Thresholds

Proposed acceptance criteria derived from `baseline-v1`, `session-routing-v2`, separate `20/40/60m` natural-cooling pairs, and `acceptance-v2`:

| Dimension | Proposed Threshold | Recorded Evidence |
| --- | --- | --- |
| **Five red lines (hard gate)** | `0` violations, `0` unchecked vendor reconciliations, `<= 5%` per-task error | `0` violations / `0` unchecked / `0.000%` max error across all recorded runs |
| **Executable completion** | `next >= fresh` and `>= 90%`; 100% on guardrail & locked-refusal tasks | `baseline-v1` 11/11, `routing-v2` 7/7, `acceptance-v2` 14/14 (100%) |
| **Per-passed-task cost (dual metric)** | Both 1x budget and 8x billing `<= fresh` and `>= 15%` savings | `acceptance-v2`: `-15.9%` (1x budget), `-15.1%` (8x billing) |
| **Small hot continuation (`C < 60k`)** | Stay `resume_hot` with `0` false switches; `>= 25%` savings vs. `fresh` | `baseline-v1` `-47.1%`, `R02` `-31.8%`, `acceptance-v2` `-42.5%` |
| **Bloated / cold stoploss** | Switch to `open_new` at `C >= 140k` or `idle >= 60m` (trusted handoff); `>= 40%` savings vs. legacy resume | `R04` `-82.6%`, `A10` ~`-79%`, `60m` natural cooling 4/4 `-67.0%` |
| **Mid-run human interventions** | `0` unnecessary interventions outside expected locked refusals | `acceptance-v2`: `0` on 14 executable tasks (`1` total vs. `3` in `fresh`) |

---

## 3. Scope and Honest Limitations

- **Single native engine benchmarked so far:** All recorded native runs used **Codex (`codex-cli 0.172.0`, `gpt-6.2-sol`)** on macOS arm64. Local **Claude Code** was not signed in during these runs, so `codex_smart_v1` auto-switching intentionally applies only to verified Codex (`gpt-6.2-sol`) `v4_whitelist` / `verified_60m` cases with explicit handoff metadata (`self_contained` / `verified_brief`) and leaves Claude Code untouched until symmetrically verified with `--engine cc` or `--engine auto`.
- **Small sample size & LLM variance:** Independent single-turn tasks (`A01`–`A03`, `R03`) exhibit normal exploration variance across runs; `next` advantages come from session reuse, bloated-context stoploss, handoff briefs, and transparent quota fallback rather than altering single-turn model reasoning.
- **60-minute natural cooling is a separate run:** The continuous 7-task and 15-task suites do not sleep for 60 minutes; a dedicated template (`packages/harness/test/fixtures/bench-tasks/session-routing-cold-60m.json`, `naturalWaitMs: 3600000`) is included for reproducing the 60-minute natural-cooling boundary.
- **Simulated engine scope:** `--engine simulated` verifies harness orchestration, ledger accounting, and the five red lines offline—it does **not** measure real LLM quality or token savings.

---

## 4. Reproduce Locally

### Step 1: Build the standalone harness

```sh
npm --prefix packages/harness ci
npm --prefix packages/harness run build
```

The five replica suites pin public commit `c474c898e893b88da9b4147c6f41a8338264dd28`. A full clone includes it. If your shallow clone lacks it, run:

```sh
git fetch --depth 1 origin c474c898e893b88da9b4147c6f41a8338264dd28
```

The recorded tables used the earlier `ea94168` baseline. Compare new runs only when their resolved commits match. Check `environment.replicaBaseSha` in each `score.json`. Explicit `--repo <dir>` and `--base-ref <ref>` take precedence over both task and suite settings.

### Step 2: Run the 30-second offline demo and 5 red-line check (no model or network)

```sh
node packages/harness/dist/cli.js bench run \
  --tasks packages/harness/test/fixtures/bench-tasks/demo-3.json \
  --out "$HOME/.nexting-harness/bench-demo" \
  --engine simulated --approve

node packages/harness/dist/cli.js redlines --run "$HOME/.nexting-harness/bench-demo/fresh"
node packages/harness/dist/cli.js redlines --run "$HOME/.nexting-harness/bench-demo/next"
```

### Step 3: Estimate a real benchmark before spending any tokens

`bench run` always prints an upper-bound token estimate and exits without running or writing anything until you pass `--approve`. After the estimate it checks the local Git repository and commit, shared dependencies, verifier source files and verifier working directories in the pinned tree. Shared links must point to directories and relative verifier scripts under them must exist. Verifier working directories and copy destinations must stay relative to the replica and cannot contain `..`. Tasks in a group must agree on repository, ref, shared links and redaction. Preflight locks the resolved commit per group for both modes. This offline preflight also runs with `--approve`. Failure exits with code 1 and leaves `--out` untouched. No model calls or automatic fetches occur during preflight.

```sh
node packages/harness/dist/cli.js bench run \
  --tasks packages/harness/test/fixtures/bench-tasks/acceptance-v2.json \
  --out "$HOME/.nexting-harness/bench-runs/acceptance-local" \
  --engine codex --codex-effort medium --routing-policy codex_smart_v1
```

Available task fixtures in `packages/harness/test/fixtures/bench-tasks/`:

- `demo-3.json` — 3-task offline plumbing fixture (`--engine simulated`)
- `smoke-2.json` — 2-task quick real-engine smoke fixture
- `baseline-12.json` — 12-task baseline suite
- `session-routing-v2.json` — 7-task session routing suite (`--routing-policy shadow` vs. `codex_smart_v1`)
- `session-routing-cold-60m.json` — optional 60-minute natural-cooling suite (`naturalWaitMs: 3600000`)
- `acceptance-v2.json` — 15-task unified acceptance suite

The five read-only setup tasks require a clean workspace and a nonempty assistant reply. These checks do not establish that the reply is accurate or that every requested file was read. Simulated runs do not generate replies or solve coding tasks. In the public coding suites, each copied Vitest test must report a pass or failure. If the runner cannot verify that the tests ran, it stops and leaves diagnostic artifacts without a score.

### Step 4: Execute with `--approve`, verify red lines, and compare two runs

```sh
# Run the full suite on independent snapshots (use --engine cc or --engine auto when signed in)
node packages/harness/dist/cli.js bench run \
  --tasks packages/harness/test/fixtures/bench-tasks/acceptance-v2.json \
  --out "$HOME/.nexting-harness/bench-runs/acceptance-local-1" \
  --engine codex --codex-effort medium --routing-policy codex_smart_v1 \
  --approve --label acceptance-local-1

# Independently verify all five red lines with mandatory vendor usage reconciliation
node packages/harness/dist/cli.js redlines \
  --run "$HOME/.nexting-harness/bench-runs/acceptance-local-1/fresh" \
  --require-vendor-usage
node packages/harness/dist/cli.js redlines \
  --run "$HOME/.nexting-harness/bench-runs/acceptance-local-1/next" \
  --require-vendor-usage

# Compare any two local runs side by side (1x budget, per-passed-task cost, and 8x billing)
node packages/harness/dist/cli.js bench compare \
  "$HOME/.nexting-harness/bench-runs/acceptance-local-1/score.json" \
  "$HOME/.nexting-harness/bench-runs/acceptance-local-2/score.json"
```

*(Original historical `score.json` archives from the reports above are not committed to the source repository; run your own local baseline first and pass its `score.json` to `bench compare` when evaluating changes.)*
