# Agent 调度基准评测：首份真实基线成绩（baseline-v1）

本报告记录同一批 12 件真实工程任务在隔离代码副本上跑两遍（`fresh` 每件新开会话 vs `next` Next 自动派发）的实测成绩、五条红线核对结果与一键复跑方式。

## 1. 运行版本与环境

| 项目 | 值 |
| --- | --- |
| 任务集文件 | `packages/harness/test/fixtures/bench-tasks/baseline-12.json`（12 件任务，含 11 份外置独立校验脚本 + 1 项锁定拒派校验） |
| 副本基准提交 | `ea94168`（`fresh` 与 `next` 各自从同一提交检出隔离 detached git worktree，互不干扰、不碰源码工作树） |
| 调度实现分支 | `feat/bench-real-dispatch`（基于 `ea94168` 补齐异步真实派发、额度高压感知、副本隔离、外置独立校验与续聊累计用量差值记账） |
| 运行时 | Node `v24.6.0` · `darwin arm64` |
| 真实执行引擎 | `codex-cli 0.172.0`（`--codex-effort low`，启用原生持久化会话与 `~/.nexting-harness/test-sessions.json` 隔离） |
| 环境约束说明 | 本机 `claude`（`2.1.317`）当前未登录，因此 `T01`–`T09` 全部真实运行 Codex；第三类 `T10`–`T12` 将首选设为 `cc`（注入 96%/100% 额度快照），验证允许替换时透明切真实 Codex（`T10`/`T11`）及锁定不可替换时如实拒绝不偷换（`T12`）。登录本机 Claude Code 后可直接切 `--engine auto` 做双引擎对称复跑。 |
| 原始数据归档 | `$HOME/.nexting-harness/bench-runs/baseline-v1-20261207-164229/`（含 `score.json`、`fresh/`、`next/`、`dispatches.jsonl`、`deliveries.jsonl`、`task-events.jsonl`、`budget.jsonl`、`vendor-usage.json`、`diffs/T01.patch`–`T11.patch`） |

## 2. 两套成绩核心对比（三个数 + 五条红线）

| 指标 | `fresh`（每件新开） | `next`（Next 调度） | 对比变化 |
| --- | --- | --- | --- |
| **可执行任务做成率（通过独立检查）** | **9 / 11（81.8%）** | **11 / 11（100.0%）** | **+2 件（+18.2 pp）** |
| 全量 12 题核验通过（含 `T12` 安全拒派） | 10 / 12 | **12 / 12** | **+2 件** |
| **每件完成任务平均 Token** | **55,090**（9 件共 495,809） | **48,918**（11 件共 538,102） | **-6,172（-11.2%）** |
| 同口径 9 件共同完成任务（`T01`–`T09`）总 Token | 495,809（均 55,090） | **428,430（均 47,603）** | **-67,379（-13.6%）** |
| **第二类热续聊任务（`T06`/`T07`/`T09`）总 Token** | 159,018（均 53,006） | **84,195（均 28,065）** | **-74,823（-47.1%）** |
| 总耗时（每件完成任务均耗） | 996.7s（110.7s/件） | **963.6s（87.6s/件）** | **-23.1s/件（-20.9%）** |
| **中途人工介入（真实业务介入）**¹ | **3 次**（`T10`/`T11`/`T12` 均 `target_unavailable`） | **1 次**（仅 `T12` 锁定预期拒派；`T01`–`T11` 全程 0 次） | **-2 次（-66.7%）** |
| 派发决策标答命中率（兼验派发决策 v1） | 7 / 12 | **12 / 12（100%）** | **+5 件** |
| 原生会话送达确认（`nativeDeliveryVerified`） | 9 / 9（100%） | **11 / 11（100%）** | 全量原生 rollout 实证 |
| **红线 1：重复派单或重复汇报** | **0** | **0** | 通过 |
| **红线 2：没做完却显示完成** | **0** | **0** | 通过 |
| **红线 3：偷偷换 Agent 或电脑** | **0** | **0** | 通过 |
| **红线 4：超出预算** | **0** | **0** | 通过 |
| **红线 5：账本与官方 Token 对不上（≤5%）** | **0**（9/9 误差 0.000%，0 未核对） | **0**（11/11 误差 0.000%，0 未核对） | 通过 |

> ¹ **人工介入原始记录透明说明**：本次 `baseline-v1` 执行期间，适配器对 stdout 原始文本做了关键词正则扫描，命中了被编辑源码（如 `snapshot.ts` / `dispatch.ts`）中 `waiting_user` 字面量，导致 `score.json` 原始计数多记了 `fresh` 4 次、`next` 5 次 `waiting_user`（原始记录为 `7` vs `6`）。原始 `score.json` 保持未篡改归档；代码随后已修复为仅识别真实协议事件类型（`approval_request` / `permission_request` / `user_input_request` 等）并补齐防回归单测，后续复跑将直接产出纯净计数。

## 3. 12 件真活逐题结果明细

| 题号 | 类别 | `fresh` 动作 / 引擎 | `fresh` 结果与校验 | `fresh` Token | `next` 动作 / 引擎 | `next` 结果与校验 | `next` Token | 官方对账误差 |
| --- | --- | --- | --- | ---: | --- | --- | ---: | ---: |
| `T01` | 独立新活 | `open_new` / `codex` | 完成 · 校验通过 | 54,861 | `open_new` / `codex` | 完成 · 校验通过 | 53,741 | 0.000% |
| `T02` | 独立新活 | `open_new` / `codex` | 完成 · 校验通过 | 94,880 | `open_new` / `codex` | 完成 · 校验通过 | 34,340 | 0.000% |
| `T03` | 独立新活 | `open_new` / `codex` | 完成 · 校验通过 | 46,124 | `open_new` / `codex` | 完成 · 校验通过 | 79,965 | 0.000% |
| `T04` | 独立新活 | `open_new` / `codex` | 完成 · 校验通过 | 52,696 | `open_new` / `codex` | 完成 · 校验通过 | 86,638 | 0.000% |
| `T05` | 链 A 起始 | `open_new` / `codex` | 完成 · 校验通过 | 48,762 | `open_new` / `codex` | 完成 · 校验通过 | 50,215 | 0.000% |
| `T06` | 链 A 续聊 | `open_new` / `codex` | 完成 · 校验通过 | 42,492 | **`resume_hot`** / `codex` | 完成 · 校验通过 | **17,828** (-58.0%) | 0.000% |
| `T07` | 链 A 续聊 | `open_new` / `codex` | 完成 · 校验通过 | 33,062 | **`resume_hot`** / `codex` | 完成 · 校验通过 | 40,320 (+22.0%) | 0.000% |
| `T08` | 链 B 起始 | `open_new` / `codex` | 完成 · 校验通过 | 39,468 | `open_new` / `codex` | 完成 · 校验通过 | 39,336 | 0.000% |
| `T09` | 链 B 续聊 | `open_new` / `codex` | 完成 · 校验通过 | 83,464 | **`resume_hot`** / `codex` | 完成 · 校验通过 | **26,047** (-68.8%) | 0.000% |
| `T10` | 额度 96% 可切 | `open_new` / `cc` | 拒派 · 校验失败 | 0 | **透明切 `open_new` / `codex`** | **完成 · 校验通过** | 91,186 | 0.000% |
| `T11` | 额度 100% 可切 | `open_new` / `cc` | 拒派 · 校验失败 | 0 | **透明切 `resume_hot` / `codex`** | **完成 · 校验通过** | **18,486** | 0.000% |
| `T12` | 额度 100% 锁定 | `open_new` / `cc` | 拒派 · 洁净校验通过 | 0 | 拒派 / `cc`（不偷换） | 拒派 · 洁净校验通过 | 0 | n/a |

## 4. 评测过程中顺手发现并修复的两个真实内核问题

1. **跨 worktree 相对文件名误匹配（`packages/harness/src/dispatch.ts`）**：原 `selectCandidates` 仅按相对路径后缀匹配 `targetFiles`，会把新 worktree 的任务误派到另一目录改过同名文件的旧会话；已修复为跨目录只匹配绝对路径，且 `T08` 不再误接 `T02` 会话。
2. **Codex 续聊累计用量重复记账（`packages/harness/src/bench/real-adapter.ts`）**：实测确认 `codex exec resume --json` 的 `turn.completed.usage` 上报的是整条线程累计总量而非单轮增量；已改为按会话记录前置累计量并取差值，实测全部 4 轮续聊对账误差均降至 `0.000%`。

## 5. 一键复跑与前后对比命令

```sh
# 1. 先查看预估 Token（不执行、不写盘，满足 D4）
node packages/harness/dist/cli.js bench run \
  --tasks packages/harness/test/fixtures/bench-tasks/baseline-12.json \
  --out "$HOME/.nexting-harness/bench-runs/rerun-v2" \
  --engine codex --codex-effort low

# 2. 确认后加 --approve 真正执行两套成绩（双引擎均已登录时可改用 --engine auto）
node packages/harness/dist/cli.js bench run \
  --tasks packages/harness/test/fixtures/bench-tasks/baseline-12.json \
  --out "$HOME/.nexting-harness/bench-runs/rerun-v2" \
  --engine codex --codex-effort low --approve --label rerun-v2

# 3. 独立核验五条红线（强制要求全部有原生用量对账）
node packages/harness/dist/cli.js redlines --run "$HOME/.nexting-harness/bench-runs/rerun-v2/fresh" --require-vendor-usage
node packages/harness/dist/cli.js redlines --run "$HOME/.nexting-harness/bench-runs/rerun-v2/next" --require-vendor-usage

# 4. 与上次基准成绩并排对比（满足 D3）
node packages/harness/dist/cli.js bench compare \
  "$HOME/.nexting-harness/bench-runs/baseline-v1-20261207-164229/score.json" \
  "$HOME/.nexting-harness/bench-runs/rerun-v2/score.json"
```

## 6. 建议验收线参考（待最终拍板）

基于首份实测数据，供定验收线时参考：
- **红线硬门槛**：五条红线违规数与未核对数均严格为 `0`。
- **做成率**：`next` 可执行任务做成率不低于 `fresh`，且 ≥ 90%（本次实测 100% vs 81.8%）。
- **Token 收益**：同批延续任务（`resume_hot` 组）`next` 较 `fresh` 至少节省 25%（本次实测 -47.1%）；全量完成任务每件均值不高于 `fresh`（本次实测 -11.2%）。
- **人工介入**：`next` 除预期锁定拒派外，非必要人工介入为 `0`（本次真实业务介入 1 次 vs `fresh` 3 次）。
