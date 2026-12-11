# Measurements

What the scheduler's decisions cost and what they buy, measured by running the same real tasks two ways on clean copies of a repository. The runner is part of the harness package ([`packages/harness/src/bench/`](../packages/harness/src/bench/)); it prints a token estimate first and runs real agents only when you approve.

```sh
npm --prefix packages/harness ci && npm --prefix packages/harness run build
node packages/harness/dist/cli.js bench run --tasks <tasks.json> --out <dir> --engine simulated
node packages/harness/dist/cli.js bench run --tasks <tasks.json> --out <dir> --engine codex --approve
node packages/harness/dist/cli.js bench compare <previous score.json> <new score.json>
node packages/harness/dist/cli.js redlines --run <dir>
```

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
