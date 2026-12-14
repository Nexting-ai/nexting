# Measurements

What the scheduler's decisions cost and what they buy, measured by running the same real tasks two ways on clean copies of a repository. The runner is part of the harness package ([`packages/harness/src/bench/`](../packages/harness/src/bench/)); it prints a token estimate first and runs real agents only when you approve.

```sh
npm --prefix packages/harness ci && npm --prefix packages/harness run build
node packages/harness/dist/cli.js bench run --tasks <tasks.json> --out <dir> --engine simulated
node packages/harness/dist/cli.js bench run --tasks <tasks.json> --out <dir> --engine codex --approve
node packages/harness/dist/cli.js bench compare <previous score.json> <new score.json>
node packages/harness/dist/cli.js redlines --run <dir>
```

The five replica suites pin public commit `c474c898e893b88da9b4147c6f41a8338264dd28`. If a shallow clone lacks it, run this from the repository root:

```sh
git fetch --depth 1 origin c474c898e893b88da9b4147c6f41a8338264dd28
```

After the estimate, an offline preflight checks the repository, commit, shared dependencies, verifier sources and working directories. A failed check exits with code 1 before any engine runs and leaves `--out` untouched, even with `--approve`. Use `--repo` and `--base-ref` to override fixture settings.

The five suites enable `redactBenchFixtures`. Each replica has a single Git commit without source history, verifier files or benchmark reports. Three suites retain placeholder prompts for the harness tests. The runner supplies verifier files only during verification. Each redacted replica links to its own dependency copy. Keep enough disk space for one copy per group and mode. Preflight checks their directories and scripts, rejects absolute or escaping verifier destinations and locks each group to a consistent configuration and commit for both modes.

A successful command means the run finished without red-line failures. Check individual results in `score.json` for task success. The simulated engine supplies neither code changes nor assistant replies. Expect failed tasks on the public suites. The runner stops without writing a score if Vitest cannot report results for the copied tests. Fix the reported error and retry in a new output directory.

The historical tables below used `ea94168`. Compare new scores only with runs on the same baseline (see `environment.replicaBaseSha` in `score.json`).

| Document | What it records |
| --- | --- |
| [BENCHMARK-BASELINE-V1.zh.md](BENCHMARK-BASELINE-V1.zh.md) | The first baseline: twelve engineering tasks, a new session for every task against the scheduler's dispatch |
| [BENCHMARK-SESSION-ROUTING-V2.zh.md](BENCHMARK-SESSION-ROUTING-V2.zh.md) | Seven tasks on one question: continue an existing Codex session or open a new one |
| [BENCHMARK-ACCEPTANCE-V2.zh.md](BENCHMARK-ACCEPTANCE-V2.zh.md) | The fifteen-task acceptance set and a proposed pass line |

These documents are in Chinese. Each states the agent versions, models, dates and task set it was run with; the numbers hold for that setup only. They measure dispatch and session routing. The full path of plan, pledge and independent review on real tasks has not been measured here yet.

Every run is checked against five red lines (`redlines`), and a result only counts when all five are zero:

1. no work dispatched or reported twice;
2. nothing shown as done that was not done;
3. no silent switch to a different agent or computer;
4. no run over its budget;
5. the token ledger agrees with the provider's own usage numbers (within 5%).
