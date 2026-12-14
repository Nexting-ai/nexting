# 两分钟调度上手指南

不用注册 Nexting 账号，不用准备服务器。两分钟把调度能力装进你正在用的 Claude Code、Codex 或其他 MCP 客户端，让它查看本机所有 Agent 的额度与实测表现、派活并拿到承诺、找另一家独立审查。

## 准备条件

- **系统**：macOS 或 Linux（Windows 尚未完成端到端验收）。
- **Node.js**：`22.13+`（22 LTS 系列）或 `24+`。
- **编程 Agent**：电脑上至少装好并登录了两个受支持的 CLI（例如 `claude`、`codex`、`cursor-agent`、`grok`、`kimi`、`opencode`）。

## 1. 一键安装 MCP 服务和 Skill

```sh
git clone https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

脚本会自动完成三件事：
1. 构建免依赖的 MCP 单文件包（`nexting-mcp.mjs`、`nexting-scheduler-host.mjs`、`nexting-scheduler-core.mjs`）。
2. 自动检测已安装的 Claude Code / Codex，登记 `nexting` stdio MCP 服务。
3. 将 `nexting` Skill（`SKILL.md` 及 5 套协作场景模板）安装到用户 Skill 目录。

更新仓库后重新运行安装命令即可从当前源码构建。安装记录保存在 `~/.nexting/mcp-install.json`。遇到同名配置或改过的文件时，安装会停止。首次升级能识别的旧版本时会先备份到 `~/.nexting/before-upgrade-*`。如果旧调度器仍在运行，请等任务完成后重启调度器，再使用先看计划功能。

卸载时请保持原来的 CLI 和配置可用，运行下面的命令。只会移除安装器登记的服务和未经修改的文件，保留用户改动、备份和调度历史。卸载不会强行停止进行中的任务，独立调度器默认空闲约十分钟后退出。手动登记的服务需要在对应客户端中移除。

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

### 其他支持 MCP 的工具

把下面命令登记为 stdio MCP 服务即可：

```sh
node ~/.nexting/mcp/nexting-mcp.mjs
```

更多环境变量（`NEXTING_MCP_AGENT`、`NEXTING_MCP_APPROVALS`、`NEXTING_SCHEDULER_HOME`）见 [packages/mcp/README.md](../../packages/mcp/README.md)。

## 查看本机工作

新开一个对话，问“本机哪些会话还在工作，哪些在等我确认？把我自己启动的也算上”。主 Agent 可以调用 [`nexting_sessions`](../reference/local-sessions.md)，按引擎查看最近的会话状态。默认每种引擎最多 10 条，最多可指定 50 条。它只读本机记录，不发送消息，默认隐藏路径。

`nexting_status` 分开显示调度任务和本机会话数量。两边可能有重叠，不要相加。读取额度时会联系服务商，缺少数据时显示原因。未知状态不能当作空闲。

### 查套餐、剩余额度和续费

可以直接让主 Agent “刷新 Kimi 的额度，告诉我套餐、购买渠道和续费日期”。它会调用 `nexting_status`，参数为 `{"refresh":true,"engine":"kimi"}`。省略 `engine` 就会查所有已安装、已启用的 Agent。查用量不需要发模型消息。服务商限流时，请等到提示的重试时间。

也可以在编译后的仓库根目录运行下面的命令。

```sh
node packages/mcp/dist/nexting-mcp.mjs status --refresh
node packages/mcp/dist/nexting-mcp.mjs status --refresh codex
```

- **先看来源和时间**。服务商、命令行和最近会话的读数可能不同。临时失败时，同一账号上次的读数会标为过期。切换账号或失去访问权限后，旧账号的信息会被隐藏。
- **区分重置和扣款**。额度重置只代表某个用量窗口结束。购买渠道、自动续费和下次续费时间要分别有证据。缺少字段表示未核实。
- **确认能否派活**。`candidate` 表示可以进入任务筛选，`needs_check` 表示还有条件待核实，`blocked` 会列出阻止派活的原因。仅供参考的读数不会给任务增加预算，也不能证明执行网络可用。查看[各家支持情况](../reference/local-sessions.md)。

## 2. 派出第一件带承诺的活

安装完成后，在你的主力 Agent 里**新开一段对话**（旧对话不会重新加载 MCP 配置），直接用自然语言说：

1. **查看团队、额度与历史实测表现**：
   > 「看看我电脑上装了哪些 Agent，各自还剩多少额度，写代码类任务的一次做对率和平均总花费怎么样？」
2. **把一块独立的活交给另一个 Agent**：
   > 「在这个仓库里加一个 `slugify` 函数和单元测试。交给 Codex 做，先把它的承诺给我看，做完再让另一个 Agent 审查。」
3. **要一份独立审查或第二方案**：
   > 「让另一个模型只读审一下我还没提交的改动，指出遗漏的边界情况。」

派活之后会发生什么：
- 负责人在改任何文件前先立下**承诺**（要让什么成真、多少分钟、动哪些文件、依赖什么）；
- 本机调度器作为公证人记录时间戳、盯期限并核对真实文件改动；
- 另一家 Agent 只读审查，最后交回你的主力 Agent 复核并向你汇报。

## 3. 真实环境常见排坑

| 遇到的问题 | 原因 | 解决办法 |
| --- | --- | --- |
| **Codex 或 Claude 被调度器拒绝启动（报代理/出口错误）** | 你电脑上同时开着多个走不同代理出口的会话，调度器无法判断应该继承哪一条代理；按安全设计会直接拒绝，而不是猜错出口导致风控或泄漏。 | 运行 `npm run computer -- check` 查看具体出口诊断码，在目标项目目录显式指定该引擎的网络出口，或单独配置引擎出口策略。 |
| **Codex 在新目录第一次启动很慢** | Codex 在全新项目目录首次运行需要建立会话索引（实测可能需要 30–60 秒）。 | 调度器默认允许最长 180 秒的冷启动等待，同一目录后续运行会快很多。 |
| **先在终端用 MCP 派活，之后再配对手机能看到吗？** | 独立 MCP 调度进程与配对电脑桥默认共用同一份本机账本（`~/.nexting-harness/scheduler`）。启动配对电脑桥时，如果独立 MCP 宿主正处于空闲状态，会自动平滑移交控制权，之前的任务记录与看板会自动出现在手机上。 | 如果独立 MCP 宿主里正有未结束的在办任务，等当前任务结束后再启动电脑桥即可无感接管同一份账本。 |
| **装完后主力 Agent 说找不到 `nexting_*` 工具** | 已打开的旧会话不会热重载 MCP 列表。 | 重开一段新对话即可。 |

## 4. 核对账号、订阅和额度

在主 Agent 中调用 `nexting_status`，传入 `{"refresh":true}` 可以逐一检查已安装且启用的 Agent。只查一家时，可以用 `{"refresh":true,"engine":"grok"}` 或 `{"refresh":true,"engine":"antigravity"}`。查询不会发送模型消息。原生客户端可能会刷新登录。

| 检查项 | 看板和 MCP 怎么读 |
| --- | --- |
| 账号 | `account_state` 显示识别结果。确认身份后才有临时编号 `account_ref`。编号只用于当前进程内区分同一引擎的登录，重启或更换凭证后可能变化。 |
| 订阅 | `subscription_state` 区分已取得套餐名、只有档位、只有状态或计费信息等情况。Grok Build 核对实时账号接口。Antigravity 对照命令行登录和状态栏。只有明确的 `subscription_status`、购买渠道和续费字段才能说明有效状态、购买方式或续费安排。 |
| 额度 | 结合 `quota_freshness`、`quota_error`、`quota_retry_at` 查看。API 余额不能证明购买了会员。额度重置时间不能当作续费日。仅供参考的数字不参与自动派工。 |

若服务商不明确，先查看所选模型和付费来源。对本地模型，云端订阅不适用。若 `subscription_issue` 显示服务暂不可用或限流，已确认的额度仍可单独显示。详细来源见[各引擎支持范围](../reference/local-sessions.md)。

## 下一步

- 了解承诺协议与「什么时候不该派活」：[工作原理（English）](../concepts/how-it-works.md)
- 想在手机上随时看承诺和审批：[手机连接指南](connect-phone.md)
