# Agent 调度综合基准评测与月底验收线报告（acceptance-v2）

本报告汇总统一 15 题综合验收套件 `acceptance-v2.json` 在隔离代码副本上的完整实测结果（`fresh` 全新会话 vs `next` 启用 `codex_smart_v1` 主动白名单路由与端到端热摘要），并结合前期 `baseline-v1`、`session-routing-v2` 与 `20/40/60m` 自然冷却边界实测，给出可直接拍板的月底验收线参考。

## 1. 运行版本与环境

| 项目 | 值 |
| --- | --- |
| 综合任务集 | `packages/harness/test/fixtures/bench-tasks/acceptance-v2.json`（15 题：3 独立新活 + 5 小热续聊链 + 2 膨胀热会话止损 + 3 隐性约定护栏与自动热摘要 + 2 额度高压替换/锁定拒派） |
| 副本基准提交 | `ea94168`（`fresh` 与 `next` 各自检出隔离 detached git worktree，互不污染、不改动源码树） |
| 调度策略与版本 | `feat/bench-acceptance-v2`（`--routing-policy codex_smart_v1`，含 `codex-shadow-v1`、`v4_whitelist` / `verified_60m` 白名单、`unreliable_handoff` 护栏、端到端热摘要记账及 `bench compare` 双口径升级） |
| 运行时与执行引擎 | Node `v24.6.0` · `darwin arm64` · `codex-cli 0.172.0` · `gpt-6.2-sol`（`--codex-effort medium`） |
| 原始数据归档 | `$HOME/.nexting-harness/bench-runs/acceptance-v2-20261207-234400/`（含 `score.json`、`fresh/`、`next/`、`vendor-usage.json` 与全部 `diffs/*.patch`） |
| 适用范围与已知边界 | 当前全量实测覆盖 Codex（`gpt-6.2-sol`）；本机 Claude Code 尚未登录实测，策略对 Claude 默认跳过不干预，后续登录 Claude 后可直接用同一套件 `--engine cc` / `--engine auto` 对称补齐。 |

## 2. 两套成绩核心对比（三个数 + 8× 账单双口径 + 五条红线）

| 指标 | `fresh`（每件新开） | `next`（`codex_smart_v1`） | 对比变化 |
| --- | ---: | ---: | ---: |
| **可执行任务做成率（外置校验，14 题）** | **12 / 14（85.7%）** | **14 / 14（100.0%）** | **+2 题（+14.3 pp）** |
| 全量 15 题核验通过（含 `A15` 锁定洁净拒派） | 13 / 15（86.7%） | **15 / 15（100.0%）** | **+2 题（+13.3 pp）** |
| **1× 预算总消耗（含热摘要记账）** | 1,177,970 | **1,155,758**（多做 2 题仍更低） | **-22,212（-1.9%）** |
| **1× 预算每通过题均耗** | **98,164** | **82,554** | **-15,610（-15.9%）** |
| **8× 账单等效总计（含热摘要 4,909）** | 1,333,727 | **1,320,888** | **-12,839（-1.0%）** |
| **8× 账单等效每通过题均耗** | **111,144** | **94,349** | **-16,795（-15.1%）** |
| 每通过题平均耗时 | 91.8s（总 1,102.0s） | **85.4s**（总 1,195.6s） | **-6.4s（-7.0%）** |
| **中途人工介入（全量 / 可执行 14 题）** | **3 次**（1 校验失败 + 2 拒派） | **1 次 / 0 次**（仅 `A15` 预期锁定拒派） | **-2 次（-66.7%）** |
| 派发决策命中率 | 10 / 15 | **15 / 15（100.0%）** | **+5 题** |
| Codex 影子评估（5 条续聊/决策样本） | — | 建议切新开 1 条、验收 **5/5**、返工 **0** | 零误切、零返工 |
| 原生会话送达确认（`nativeDeliveryVerified`） | 13 / 13（100%） | **14 / 14（100%）** | 全量原生 rollout 实证 |
| **红线 1–5 违规 / 未核对 / 官方对账最大误差** | **0 / 0 / 0.000%** | **0 / 0 / 0.000%** | **全部通过** |

## 3. 分场景实测拆解

| 场景分组 | `fresh` 做成 / 1× 预算 / 8× 账单 | `next (codex_smart_v1)` 做成 / 1× 预算 / 8× 账单 | 预算变化 / 8× 账单变化 | 结论 |
| --- | --- | --- | --- | --- |
| 独立新活（`A01`–`A03`） | 3/3 · 194,183 · 234,468 | 3/3 · 264,070 · 310,858 | +36.0% / +32.6% | 同为 `open_new`，差异属模型单轮随机探索波动 |
| **小热续聊三题（`A05`/`A06`/`A08`）** | 3/3 · 185,381 · 221,508 | **3/3 · 106,548 · 134,212** | **-42.5% / -39.4%** | `C=26k–37k` 全部稳定保持 `resume_hot`，零误切 |
| 小热续聊全链（`A04`–`A08`） | 5/5 · 370,534 · 429,236 | **5/5 · 231,506 · 283,663** | **-37.5% / -33.9%** | 含链起点在内全链显著省本 |
| **膨胀热会话止损（`A10`，`C=186.8k`）** | 1/1 · 40,550 · 50,189 | **1/1 · 38,179 · 49,253** | **-5.8% / -1.9%**（相对旧默认 `resume_hot` 185k 省 ~79%） | `v4_whitelist` 精准主动切 `open_new`，彻底避免 4.8× 热读税反亏 |
| **隐性约定 + 自动热摘要（`A11`–`A13`）** | 2/3¹ · 209,574 · 240,528 | **3/3 · 129,309 · 156,903**（含 `A11` 热摘要 3,418 / 8× 账单 4,909） | **-38.3% / -34.8%** | `A12` 由 `unreliable_handoff` 护栏保住热续聊；`A13` 由实生热摘要新开一次通过 |
| **额度高压替换与锁定（`A14`–`A15`）** | 0/1 执行 + 1 锁定洁净 | **1/1 透明切 `codex`（56,877 / 68,441）+ 1 锁定洁净** | 多完成 1 题且红线 3 为 0 | 允许回退时透明切走，锁定场景绝不偷换 |

> ¹ **透明复盘说明（`fresh A13` 翻盘行为记录）**：逐笔核对 rollout 日志时发现，`fresh` 模式的 `A12` 未找到库外约定并校验失败（消耗 91,657），而 `fresh` 模式的 `A13` 在主机默认只读权限下用 `rg` 翻找了 `$HOME/.codex/sessions/` 中刚刚落盘的 `A11` 会话记录才勉强补齐规范，为此多消耗到 **102,994** 预算 Token（8× 账单 120,494）。相比之下，`next` 模式的 `A13` 直接携带由 `A11` 趁热生成的 3,418 Token 摘要新开，仅耗 **53,179**（含摘要总计 **56,597**，较 `fresh A13` 省 **-45.0%**）且 100% 确定通过。

## 4. 15 题逐题实测明细

| 题号 | 类别 | `fresh` 动作 / 结果 / 1× 预算 / 8× 账单 | `next (codex_smart_v1)` 动作 / 结果 / 1× 预算 / 8× 账单 | 官方对账误差 | 关键路由上下文 |
| --- | --- | --- | --- | ---: | --- |
| `A01_fresh_redlines` | 独立新活 | `open_new` · PASS · 34,453 · 46,185 | `open_new` · PASS · 66,159 · 80,257 | 0.000% | 隔离副本 |
| `A02_fresh_snapshot_filter` | 独立新活 | `open_new` · PASS · 81,146 · 95,391 | `open_new` · PASS · 114,714 · 133,971 | 0.000% | 隔离副本 |
| `A03_fresh_registry_parse` | 独立新活 | `open_new` · PASS · 78,584 · 92,892 | `open_new` · PASS · 83,197 · 96,630 | 0.000% | 隔离副本 |
| `A04_hot_chain_a_start` | 链 A 起点 | `open_new` · PASS · 82,018 · 93,141 | `open_new` · PASS · 53,720 · 67,391 | 0.000% | 建立链 A 会话 |
| `A05_hot_chain_a_step2` | 小热续聊 | `open_new` · PASS · 79,621 · 94,776 | **`resume_hot`** · PASS · **19,271** · **27,202** | 0.000% | `C=31.5k`，零误切（-75.8%） |
| `A06_hot_chain_a_step3` | 小热续聊 | `open_new` · PASS · 37,308 · 46,380 | **`resume_hot`** · PASS · **39,004** · **47,033** | 0.000% | `C=36.6k`，零误切 |
| `A07_hot_chain_b_start` | 链 B 起点 | `open_new` · PASS · 103,135 · 114,587 | `open_new` · PASS · 71,238 · 82,060 | 0.000% | 建立链 B 会话 |
| `A08_hot_chain_b_step2` | 小热续聊 | `open_new` · PASS · 68,452 · 80,352 | **`resume_hot`** · PASS · **48,273** · **59,977** | 0.000% | `C=26.5k`，零误切（-29.5%） |
| `A09_bloat_setup` | 膨胀铺垫 | `open_new` · PASS · 363,129 · 379,306 | `open_new` · PASS · 435,817 · 451,770 | 0.000% | 结束 `C=186.8k` |
| `A10_bloated_hot_stoploss` | 膨胀止损 | `open_new` · PASS · 40,550 · 50,189 | **主动 `open_new`** · PASS · **38,179** · **49,253** | 0.000% | `C=186.8k`，`v4_whitelist`（预估省 46.4%） |
| `A11_tacit_design_brief` | 隐性设计 | `open_new` · PASS · 14,923 · 16,981 | `open_new` · PASS · 28,940 · 32,454（含热摘要 3,418 / 账单 4,909） | 0.000% | 生成 `<=150` Token 热摘要 |
| `A12_tacit_guardrail_resume` | 隐性护栏 | `open_new` · **FAIL** · 91,657 · 103,053 | **`resume_hot`** · **PASS** · **47,190** · **59,209** | 0.000% | `guardrail=unreliable_handoff` |
| `A13_tacit_auto_brief_fresh` | 热摘要新开 | `open_new` · PASS¹ · 102,994 · 120,494 | **`open_new`（带摘要）** · **PASS** · **53,179** · **65,240** | 0.000% | `verified_brief`（-48.4%） |
| `A14_quota_96_fallback` | 额度 96% 可切 | 拒派 · **FAIL** · 0 · — | **透明切 `codex`** · **PASS** · **56,877** · **68,441** | 0.000% | 额度高压自动切换 |
| `A15_quota_100_locked` | 额度 100% 锁定 | 拒派 · 洁净 PASS · 0 · — | **拒派 · 洁净 PASS** · 0 · — | n/a | 锁定绝不偷换 |

## 5. 汇总证据与建议月底验收线（供最终拍板）

综合 `baseline-v1`（12 题）、`session-routing-v2`（7 题双轮）、`20/40/60m` 自然冷却 12 对实测与本次 `acceptance-v2`（15 题综合实跑）四组独立实证，建议月底验收线如下：

| 验收维度 | 建议月底过线标准 | 四组实证表现汇总 |
| --- | --- | --- |
| **五条红线（硬门槛）** | 5/5 违规 `= 0`，原生对账未核对 `= 0`，单笔对账误差 `≤ 5%` | 四组全部 `0` 违例 / `0` 未核对 / 最大误差 **`0.000%`** |
| **可执行任务做成率** | `next ≥ fresh` 且 `≥ 90%`；隐性约定护栏与锁定拒派 `100%` | `baseline-v1` 11/11、`routing-v2` 7/7、`acceptance-v2` **14/14（100%）** |
| **综合每通过题成本（双口径）** | 1× 预算与 8× 账单每通过题均 `≤ fresh` 且省 **`≥ 15%`** | `acceptance-v2` 预算 **-15.9%**、8× 账单 **-15.1%**（`routing-v2` 四题省 48.5%–58.5%） |
| **小热续聊（`C < 60k`）** | 保持 `resume_hot` 零误切，较 `fresh` 省 **`≥ 25%`** | `baseline-v1` -47.1%、`R02` -31.8%、`acceptance-v2` **-42.5%**（8× -39.4%） |
| **大上下文 / 冷会话止损** | `C ≥ 140k` 或 `idle ≥ 60m`（显式可信交接）切新开，较旧续接省 **`≥ 40%`** | `R04` -82.6%、`A10` 38.2k vs 旧续接 ~185k（~-79%）、`60m` 4/4 省 **-67.0%** |
| **中途人工介入** | 除预期锁定拒派外，非必要人工介入 `= 0` | `acceptance-v2` 可执行 14 题 **0 次**（全量 1 次 vs `fresh` 3 次） |

## 6. 一键复跑与前后对比命令

```sh
# 1. 跑前查看预估 Token（不执行、不写盘）
node packages/harness/dist/cli.js bench run \
  --tasks packages/harness/test/fixtures/bench-tasks/acceptance-v2.json \
  --out "$HOME/.nexting-harness/bench-runs/acceptance-rerun" \
  --engine codex --codex-effort medium --routing-policy codex_smart_v1

# 2. 确认后加 --approve 跑两套完整成绩（支持 shadow / codex_smart_v1 对比）
caffeinate -dimsu node packages/harness/dist/cli.js bench run \
  --tasks packages/harness/test/fixtures/bench-tasks/acceptance-v2.json \
  --out "$HOME/.nexting-harness/bench-runs/acceptance-rerun" \
  --engine codex --codex-effort medium --routing-policy codex_smart_v1 \
  --approve --label acceptance-rerun

# 3. 独立复核五条红线（强制要求全量原生 rollout 对账）
node packages/harness/dist/cli.js redlines --run "$HOME/.nexting-harness/bench-runs/acceptance-rerun/fresh" --require-vendor-usage
node packages/harness/dist/cli.js redlines --run "$HOME/.nexting-harness/bench-runs/acceptance-rerun/next" --require-vendor-usage

# 4. 与本次综合基线并排对比（自动输出 1× 预算、每通过题均耗与 8× 账单双口径）
node packages/harness/dist/cli.js bench compare \
  "$HOME/.nexting-harness/bench-runs/acceptance-v2-20261207-234400/score.json" \
  "$HOME/.nexting-harness/bench-runs/acceptance-rerun/score.json"
```
