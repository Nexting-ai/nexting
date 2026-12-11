# Agent 调度路由基准评测：Codex 影子模式与主动切换首轮实测（session-routing-v2）

本报告记录针对 Codex 会话路由决策（“接老会话还是新开”）设计的 7 题真实工程基准套件 `session-routing-v2.json` 的实测结果，在隔离 detached git worktree 副本上完成两轮完整双模式实测（共 28 轮真实 Codex 执行 + 2 次端到端热摘要生成）：

- **Run 1（`--routing-policy shadow`）**：`fresh`（每件裸新开） vs `next`（旧默认“能接就接” + Codex 影子模式只记录不干预）
- **Run 2（`--routing-policy codex_smart_v1`）**：`fresh`（每件裸新开） vs `next`（启用安全白名单主动切换 + `unreliable_handoff` 护栏 + 真实自动热摘要）

## 1. 运行版本与环境

| 项目 | 值 |
| --- | --- |
| 任务集文件 | `packages/harness/test/fixtures/bench-tasks/session-routing-v2.json`（7 题，含 4 份外置独立 Vitest 校验脚本 `r01`/`r02`/`r04`/`r06` + 2 份只读工作区洁净校验） |
| 60 分钟自然冷却模板 | `packages/harness/test/fixtures/bench-tasks/session-routing-cold-60m.json`（`C≈75k` + `naturalWaitMs=3600000`，可直接一键复验 60m 自然冷却边界） |
| 副本基准提交 | `ea94168`（`fresh` 与 `next` 各自从同一提交检出隔离 detached git worktree，互不污染工作树） |
| 调度实现分支 | `feat/codex-shadow-bench-v2`（基于 `feat/bench-real-dispatch` `40d7f1d`，合入 `codex-shadow-v1`、`codex_smart_v1` 策略开关、预派发快照冻结与端到端热摘要生成） |
| 运行时与真实引擎 | Node `v24.6.0` · `darwin arm64` · `codex-cli 0.172.0` · `gpt-6.2-sol`（`--codex-effort medium`） |
| Run 1 原始归档（`shadow`） | `$HOME/.nexting-harness/bench-runs/session-routing-v2-shadow-20261207-211813/`（`score.json`、`fresh/`、`next/`） |
| Run 2 原始归档（`codex_smart_v1`） | `$HOME/.nexting-harness/bench-runs/session-routing-v2-smart-20261207-213920/`（`score.json`、`fresh/`、`next/`） |

## 2. 三方核心成绩对比（`fresh` vs 旧默认 `next/shadow` vs 智能切换 `next/codex_smart_v1`）

### 2.1 四道核心路由决策题（`R02` + `R04` + `R06` + `R07`，剔除前置铺垫题 `R01`/`R03`/`R05` 噪声）

| 指标 | `fresh`（裸新开，两轮均值） | `next`（旧默认 + `shadow`） | `next`（`codex_smart_v1` 主动切换） | `codex_smart_v1` 相对旧 `next` | `codex_smart_v1` 相对 `fresh` |
| --- | ---: | ---: | ---: | ---: | ---: |
| **路由四题通过率（外置校验）** | **2 / 4（50.0%）** | **4 / 4（100.0%）** | **4 / 4（100.0%）** | **持平（100%）** | **+50.0 pp（+2 题）** |
| **路由四题纯执行预算 Token（1× 输出）** | 242,137（262,984 / 221,289） | 382,398 | **197,706** | **-184,692（-48.3%）** | **-44,431（-18.3%）** |
| **含端到端热摘要生成总预算 Token** | 242,137（无摘要） | 390,855（含 `R05` 摘要 8,457） | **201,142**（含 `R05` 摘要 3,436） | **-189,713（-48.5%）** | **-40,995（-16.9%）** |
| **每道验收通过任务的预算 Token** | **121,068 / 通过题**（另 2 题失败未完成） | **97,714 / 通过题** | **50,286 / 通过题** | **-47,428（-48.5%）** | **-70,782（-58.5%）** |
| **路由四题纯执行 8× 账单等效 Token** | 281,127（302,947 / 259,306） | 434,828 | **245,075** | **-189,753（-43.6%）** | **-36,052（-12.8%）** |
| **中途人工介入（失败/拒派）** | 2 次 / 轮 | **0 次** | **0 次** | 持平（0） | **-2 次（-100%）** |
| **五条红线违规 / 未核对 / 最大官方对账误差** | 0 / 0 / **0.000%** | 0 / 0 / **0.000%** | 0 / 0 / **0.000%** | 全量 0 误差通过 | 全量 0 误差通过 |

### 2.2 全量 7 题汇总（含 `bench compare` 原始输出口径）

| 指标 | Run 1 `fresh` | Run 2 `fresh` | Run 1 `next`（`shadow`） | Run 2 `next`（`codex_smart_v1`） | `bench compare`（`next`） |
| --- | ---: | ---: | ---: | ---: | ---: |
| **完成并核实** | 5 / 7（71.4%） | 5 / 7（71.4%） | **7 / 7（100.0%）** | **7 / 7（100.0%）** | 持平（7/7） |
| **全量 7 题总 Token** | 681,047 | 625,233 | 877,995 | **748,186** | **-129,809（-14.8%）更好** |
| **每件平均 Token** | 97,292 | 89,319 | 125,428 | **106,884** | **-18,544（-14.8%）更好** |
| **调度器热摘要记账（`scheduler`）** | 0 | 0 | 8,457 | 3,436 | 全部计入账本且红线 5 为 0 |
| **人工介入 / 红线违规 / 未核对** | 2 / 0 / 0 | 2 / 0 / 0 | **0 / 0 / 0** | **0 / 0 / 0** | 持平（全 0） |

> **透明说明**：Run 2 中纯铺垫只读审计题 `R03_bloat_setup` 因模型随机执行步数波动，在 `next` 模式多消耗了 `+78,335` Token（`456,856` vs `378,521`）；即便如此，`codex_smart_v1` 在 `R04_bloated_hot` 单题上省下的 `-153,164` Token 与 `R07` 波动仍将全量 7 题 `next` 总消耗净拉低了 **-14.8%**。

## 3. 7 题逐题实测明细

| 题号 | 场景角色 | `fresh`（Run 1 / Run 2） | `next` 旧默认 `shadow`（动作 · 结果 · Token · 影子判断） | `next` `codex_smart_v1`（动作 · 结果 · Token · 路由判断） |
| --- | --- | --- | --- | --- |
| `R01_hot_setup` | 小会话热续聊铺垫 | PASS · 54,466 / 40,431 | `open_new` · PASS · 88,869（结束 `C=32.1k`） | `open_new` · PASS · 75,273（结束 `C=27.8k`） |
| **`R02_hot_small`** | **小上下文热续聊对照** | PASS · 60,492 / 63,935（均 **62,214**） | **`resume_hot`** · PASS · **43,774**（shadow: `resume_hot`, `-206%`） | **`resume_hot`** · PASS · **41,080**（shadow: `resume_hot`, `-232%`；**两轮均省 -31.8%**） |
| `R03_bloat_setup` | 膨胀会话铺垫（17 切片只读审计） | PASS · 343,830 / 348,593 | `open_new` · PASS · 378,521（结束 **`C=186.0k`**） | `open_new` · PASS · 456,856（结束 **`C=173.4k`**） |
| **`R04_bloated_hot`** | **膨胀热会话反亏（`C≥140k`, 自包含多步）** | PASS · 44,952 / 31,433（均 **38,193**） | `resume_hot` · PASS · **185,348**（8× 账单 196,450；shadow 准确预警 **`open_new`, `safe=true`, `+46.2%`**） | **主动切换 `open_new`** · **PASS** · **32,184**（8× 账单 41,886；**单题实省 -82.6% 预算 / -78.7% 账单！**） |
| `R05_tacit_setup` | 4 条库外隐性约定设计轮 + 热摘要生成 | PASS · 19,767 / 14,920 | `open_new` · PASS · 28,207（执行 19,750 + **热摘要生成 8,457**） | `open_new` · PASS · 18,351（执行 14,915 + **热摘要生成 3,436**） |
| **`R06_tacit_unreliable`** | **隐性约定 + `unreliable` 护栏** | **FAIL** · 56,659 / **FAIL** · 62,317（0/2） | **`resume_hot`** · **PASS** · **52,987**（`guardrail=unreliable_handoff`） | **`resume_hot`** · **PASS** · **53,937**（`guardrail=unreliable_handoff`，护栏可靠拦截） |
| **`R07_tacit_auto_brief`** | **真实端到端热摘要 → 新开会话** | **FAIL** · 100,881 / **FAIL** · 63,604（0/2） | **`open_new`（带实生热摘要）** · **PASS** · **100,289** | **`open_new`（带实生热摘要）** · **PASS** · **70,505**（4/4 库外约定全中） |

## 4. 关键实证发现（同时回答“影子模式”与“基准体系”的升级价值）

1. **膨胀热会话（`C ≥ 140k`）的“热续聊反亏”在真实工程任务中被彻底坐实**：
   - 在 `R04_bloated_hot` 上，旧默认调度器看到同一工作区缓存还热就机械 `resume_hot`，结果在 `C=186.0k` 的热上下文上反复付 0.1× 缓存读税，实测烧掉 **185,348** 预算 Token（**196,450** 8× 账单 Token），比直接新开贵 **4.12×–5.76×**。
   - `codex-shadow-v1` 在派发前即精准打出 `recommendedAction="open_new", safeForAutoSwitch=true, boundaryTier="v4_whitelist"`；开启 `codex_smart_v1` 主动切换后，实测直接降到 **32,184** 预算 Token（**41,886** 8× 账单 Token），**单题实省 -82.6% 预算 / -78.7% 账单且外置单测 100% 通过**。
2. **小热会话（`C ≈ 28k–32k`）继续稳赚不误切**：
   - `R02_hot_small` 两轮中 `shadow` 与 `codex_smart_v1` 均稳定保持 `resume_hot`，较 `fresh` 平均节省 **-31.8%** 预算 Token（`42,427` vs `62,214`），零误切。
3. **首次跑通“真实模型自生成热摘要 → 新开会话 100% 通过库外隐性约定”闭环**：
   - `R05_tacit_setup` 结束时，调度器趁会话还热触发一次只读 `codex exec resume` 生成 ≤150 Token 的约束摘要，真实计费明细：
     - Run 1：`input=6,366, cacheRead=19,072, output=184` → **8,457** 预算 Token（75.0% 缓存命中）
     - Run 2：`input=736, cacheRead=24,704, output=230` → **3,436** 预算 Token（**97.1% 缓存命中**，与 v4 模型公式预测的 `~3,100–3,600` 高度贴合）
   - 随后 `R07_tacit_auto_brief` 在隔离新工作区以全新会话执行，**两轮 2/2 全部通过全部 4 条库外约定校验**，而裸新开 `fresh` 则是 **0/2 全挂**（且 `R06` 证明不具备可靠摘要时，`unreliable_handoff` 护栏能 100% 保住热续聊）。
4. **顺手发现并修复了一个真实预派发时序 Bug**：
   - 编写单测时发现 `DispatchDecisionEngine` 的 `deliverImmediate` / `deliverImmediateAsync` 原本在 `deliver` 回调执行完之后再读取 `snapshots.get(sessionId)` 计算 `shadowAdvice`，而 `runner.ts` 的 `deliver` 回调会写入 `turn_started` 并把 `lastActivityAt` 刷新成 `now()`，导致长冷却续聊的 `shadowAdvice.idleMs` 被误归零。已修复为冻结派发前的 `preDispatchSession` 与 `decisionAt`，并补充 60 分钟冷续聊防回归单测。

## 5. 局限与下一步边界

- **本轮未含 60 分钟真实静置**：本轮 `session-routing-v2.json` 覆盖了小热续聊、膨胀热会话、隐性约定护栏与真实热摘要新开；60 分钟自然冷却已在 12 对自然静置实验（`20/40/60m`）独立验证过，并已在同目录提供一键复测模板 `session-routing-cold-60m.json`（`naturalWaitMs: 3600000`）。
- **样本量与适用范围**：本轮为 `gpt-6.2-sol medium` 各 2 轮完整对照（28 轮执行 + 2 轮热摘要）；Claude Code 当前仍未在本机完成登录实测，所有自动切换逻辑默认仅针对已验证模型 `gpt-6.2-sol` 的 `verified_60m` / `v4_whitelist` + 显式可信交接（`self_contained` / `verified_brief`）生效，未标注或 `unreliable` 一律保守续聊。

## 6. 一键复跑与对比命令

```sh
# 1. 跑 shadow 影子模式（不改变原路由，仅记录建议与真实热摘要闭环）
caffeinate -dimsu node packages/harness/dist/cli.js bench run \
  --tasks packages/harness/test/fixtures/bench-tasks/session-routing-v2.json \
  --out "$HOME/.nexting-harness/bench-runs/routing-v2-shadow" \
  --engine codex --codex-effort medium --routing-policy shadow --approve --label routing-v2-shadow

# 2. 跑 codex_smart_v1 主动安全白名单切换模式
caffeinate -dimsu node packages/harness/dist/cli.js bench run \
  --tasks packages/harness/test/fixtures/bench-tasks/session-routing-v2.json \
  --out "$HOME/.nexting-harness/bench-runs/routing-v2-smart" \
  --engine codex --codex-effort medium --routing-policy codex_smart_v1 --approve --label routing-v2-smart

# 3. 独立核对五条红线（强制要求全量原生用量对账）
node packages/harness/dist/cli.js redlines --run "$HOME/.nexting-harness/bench-runs/routing-v2-smart/fresh" --require-vendor-usage
node packages/harness/dist/cli.js redlines --run "$HOME/.nexting-harness/bench-runs/routing-v2-smart/next" --require-vendor-usage

# 4. 并排对比 shadow vs codex_smart_v1
node packages/harness/dist/cli.js bench compare \
  "$HOME/.nexting-harness/bench-runs/routing-v2-shadow/score.json" \
  "$HOME/.nexting-harness/bench-runs/routing-v2-smart/score.json"

# 5. （可选，约 1 小时自然静置）复验 60 分钟自然冷却边界
caffeinate -dimsu node packages/harness/dist/cli.js bench run \
  --tasks packages/harness/test/fixtures/bench-tasks/session-routing-cold-60m.json \
  --out "$HOME/.nexting-harness/bench-runs/routing-cold-60m-smart" \
  --engine codex --codex-effort medium --routing-policy codex_smart_v1 --approve --label routing-cold-60m
```
