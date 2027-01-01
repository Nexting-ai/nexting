# 开源与闭源边界清单

软件在本仓库优先开发。每个人都应能独立构建、验证和改进 Nexting，无需等待官方发包。目标是桌面、移动、Web、语音和远控共用公开源码。自营服务、量产硬件和官方签名发行独立维护。

**以下清单记录当前已交付范围。** 完整客户端与远控按模块逐步迁入，先核对许可和隐私，再验证独立构建与兼容性。未迁入的能力仍不能从此仓构建。开发规则见[贡献指南](../../CONTRIBUTING.md)，设备 SDK 和文档许可见[设备声明](../../devices/NOTICE)。

- **开源部分（本仓库，MIT 许可）**：一个开发者在自己电脑上调度多 Agent、审计承诺与安全边界、复跑基准评测，以及自建或免服务器拉起连接自己手机所需的全部核心源码——零账号、零遥测、零厂商锁定。
- **闭源商业部分（私有仓库）**：官方应用商店分发与签名全端 App、多台电脑云端协同、托管远控服务、统一托管模型账单、全局路由先验以及 Nexting Ring 智能硬件。

## 1. 仓库边界与单向引用规则

- **协议与授权边界**：本仓库调度、连接与客户端源码按 [MIT 许可证](../../LICENSE) 开源；依赖包许可清单见 [DEPENDENCIES.md](../licenses/DEPENDENCIES.md)，商标、图标与第三方声明见 [NOTICE.md](../../NOTICE.md)，安全模型见 [SECURITY.md](../../SECURITY.md)。
- **单向依赖与零反向耦合**：商业产品私有仓不开源，但会**单向引用**本开源仓发布的通用桥接、端到端加密协议、调度核心与显示组件；本开源仓**绝不反向引用**商业私有代码，也不内置官方商业服务域名、内部路径或运营凭据。
- **维护者导出与安全门禁**：本仓库内置自动导出门禁与 `EXPORT.json` 清单校验，供维护者在公开导出前核验零密钥与零私有残留；详细维护流程见 [发布与导出卫生 SOP](../maintainers/release-and-export.md)。

## 2. 逐模块开闭清单

### 2.1 开源模块（本仓库交付）

[安卓社区版](../../apps/nexting/android/) 用 Kotlin 提供原生会话、任务、审批和报告。可用自己的 HTTPS 中转或通过 USB 转发连接 Mac，模拟器已验证两端配对和任务处理。

[iPhone 社区版](../../apps/nexting/ios/) 在原生会话界面中增加任务、审批和报告。通过自己的 HTTPS 中转连接，使用独立的应用标识和配对凭证。模拟器已与本地 Mac 构建联测。真机步骤见构建说明。

[Mac 社区版](../../apps/nexting/desktop/) 已提供独立工作台、原生终端、本机会话、任务与审批、[本机听写](../../apps/nexting/mac/)和手机配对。代码采用 MIT，应用保存自己的数据，使用按需启用的电脑桥。托管远控和硬件接入仍按下方边界处理。

| 模块 | 开或闭 | 原因 | 代码位置 / 边界说明 |
| --- | --- | --- | --- |
| 终端、会话与本机宿主 | 开源（MIT） | 终端解析、断线重连、会话管理和本机辅助程序可单独编译和测试 | [托管终端](../../shared/managed-pty/)、[远程终端](../../shared/remote-terminal/)、[托管宿主](../../packages/managed-pty-host/)、[终端宿主](../../packages/terminal-host/) |
| 远控通用协议与显示逻辑 | 开源（MIT） | 独立验证协议、文件传输与授权状态，复用显示偏好、用量、聊天排版和本地化 | [Swift 协议](../../packages/remote-protocol/)、[共享组件](../../shared/)、[构建入口](../../scripts/self-build.mjs)、[自助构建说明](../getting-started/self-build.md) |
| 远控传输与受控端 | 开源（MIT） | 画面采集、编码、输入、文件、剪贴板、声音和加密连接可单独编译和测试，服务地址与产品身份集中在一个可替换文件 | [Swift 包](../../packages/remote-protocol/)（含[视频库补丁与重编步骤](../../packages/remote-protocol/WebRTC/README.md)）、[Windows 与 Linux 受控端](../../apps/nexting/README.md) |
| 连接校验与本地模型桥 | 开源（MIT） | 先验证证书再发请求，并把本机的 OpenAI 兼容服务接到中继。服务地址由使用者自己填写 | [nexting-origin](../../apps/nexting/clients/nexting-origin/README.md)、[hermes-bridge](../../apps/nexting/clients/hermes-bridge/README.md) |
| 第一方 Agent Harness 独立调度核心与自有模型运行框架 | 开源（MIT） | 让使用者不依赖官方账号与模型网关即可独立构建并运行调度内核、承诺公证、分类型与端到端性能统计、会话快照、派发决策、Token 账本与自有模型受限工具执行，并作为电脑桥与上层服务的单一代码源 | [packages/harness/](../../packages/harness/)（构建与用法见 [packages/harness/README.md](../../packages/harness/README.md)；核心源码见 [packages/harness/src/scheduler/](../../packages/harness/src/scheduler/)、[portable/](../../packages/harness/src/portable/)、[cli.ts](../../packages/harness/src/cli.ts)） |
| 给现有 Agent 用的 Skill 与 MCP 服务 | 开源（MIT） | 让使用者正在用的 Claude Code、Codex 等 Agent 直接调用本机调度核心：查看各 Agent 额度、分类型一次做对率与端到端真实花费，派活拿承诺并取回审查结果；无需账号与服务器 | [skills/nexting/](../../skills/nexting/)（[SKILL.md](../../skills/nexting/SKILL.md)、[install.sh](../../skills/nexting/install.sh)）、[packages/mcp/](../../packages/mcp/)（[server.ts](../../packages/mcp/src/server.ts)、[README.md](../../packages/mcp/README.md)）；本机入口见 [scheduler-local.ts](../../packages/bridge/cc-bridge/src/selfhost/scheduler-local.ts) 与独立宿主 [scheduler-host-cli.ts](../../packages/bridge/cc-bridge/src/scheduler-host-cli.ts) |
| 会话协作 Skill | 开源（MIT） | 让本机终端宿主启动的 Agent 在同一工作区内查找、读取会话并互相发消息 | [skills/nexting-agent-collab/](../../skills/nexting-agent-collab/)，由[托管宿主](../../packages/managed-pty-host/)提供命令与权限检查 |
| 承诺与本机入口公开规范 | 开源（MIT） | 将承诺的数据结构、规则、生命周期与本机控制入口协议独立于实现公开，方便第三方工具兼容接入 | [spec/](../../spec/)（[pledge.md](../../spec/pledge.md)、[local-door.md](../../spec/local-door.md)） |
| 本机电脑桥守护进程 | 开源（MIT） | 在用户电脑本地启停、监管各 Agent 桥子进程，维护崩溃退避重启与推送信号转发，确保本机进程控制完全透明可审 | [packages/bridge/](../../packages/bridge/)、[packages/bridge/desktop-bridge/](../../packages/bridge/desktop-bridge/) |
| 各家 Agent 适配、无头调度执行器与配对加密协议 | 开源（MIT） | 适配本机 Claude Code、Codex、Cursor、Grok Build 及 ACP 引擎，同源引用调度核心并公开无头执行器、审批与端到端加密通道供独立审计 | [packages/bridge/cc-bridge/](../../packages/bridge/cc-bridge/)（调度重导出 [src/scheduler/](../../packages/bridge/cc-bridge/src/scheduler/)、无头执行器 [src/scheduler-runners/](../../packages/bridge/cc-bridge/src/scheduler-runners/)、自建加密协议 [src/selfhost/](../../packages/bridge/cc-bridge/src/selfhost/)） |
| 免服务器 Connect 拉起服务（Cloudflare Worker） | 开源（MIT） | 让没有 VPS 的用户在本机运行中转的同时获得固定 HTTPS 网址与 Cloudflare 隧道，并公开边缘防钓鱼与去 Cookie 过滤代码供审计 | [packages/connect/](../../packages/connect/)（说明与自部署见 [packages/connect/README.md](../../packages/connect/README.md)） |
| 电脑端一键启动、配对与容器部署样例 | 开源（MIT） | 支持本机一键拉起桥进程与 Connect 隧道，或在自有服务器上使用容器独立部署，不绑定官方云环境 | [deploy/](../../deploy/)（含 [deploy/compose.yaml](../../deploy/compose.yaml)） |
| 独立 iPhone 客户端与五套引擎聊天显示组件 | 开源（MIT） | 允许开发者使用个人或团队证书自签名编译独立 iPhone 应用扫码直连自有中转或 Connect 隧道，公开脱敏后的五套引擎显示组件 | [apps/ios/](../../apps/ios/)（[apps/ios/Lite/](../../apps/ios/Lite/)、[apps/ios/CCDisplay/](../../apps/ios/CCDisplay/)、[apps/ios/CodexDisplay/](../../apps/ios/CodexDisplay/)、[apps/ios/CursorDisplay/](../../apps/ios/CursorDisplay/)、[apps/ios/GrokDisplay/](../../apps/ios/GrokDisplay/)、[apps/ios/AcpDisplay/](../../apps/ios/AcpDisplay/)） |
| Android Lite 实验客户端源码 | 开源（MIT） | 提供跨平台移动端扫码配对与自建会话访问的基础源码，便于社区参考与扩展 | [apps/android/](../../apps/android/) |
| 浏览器备用客户端与共享加密会话协议 | 开源（MIT） | 为自建中转与 Connect 边缘提供零安装浏览器入口，公开跨端复用的端到端加密信封、密钥包装与审批协议 | [apps/web/](../../apps/web/)（共享协议见 [apps/web/native/](../../apps/web/native/)） |
| 自建单机与多电脑密文中转服务 | 开源（MIT） | 让第三方用自有 HTTPS 域名转发密文帧、管理授权与离线缓存，服务端不持有会话明文密钥 | [packages/relay/](../../packages/relay/) |
| 自建 APNs 推送网关 | 开源（MIT） | 供自建多电脑中转的开发者使用自有 Apple `.p8` 推送密钥发送锁屏唤醒通知，仅处理路由元数据、不含消息正文 | [packages/push/](../../packages/push/) |
| 文档与调度基准评测报告 | 开源（MIT） | 公开上手指南、架构安全白皮书、兼容矩阵、评测报告与复跑命令，让每项结论都可独立复验 | [docs/](../README.md)、[bench/](../../bench/)（[README.md](../../bench/README.md)） |
| 导出清单生成、自动边界门禁与端到端测试 | 开源（MIT） | 自动化校验逐文件 SHA-256 清单、零私有残留边界与全链路回归，让贡献者可在本地一键复验 | [.github/export/](../../.github/export/)（[export-gate.mjs](../../.github/export/export-gate.mjs)、[regen-export.py](../../.github/export/regen-export.py)、[EXPORT.json](../../.github/export/EXPORT.json)）、[tests/test/](../../tests/test/)、[tests/integration/](../../tests/integration/) |

### 2.2 当前在公开仓之外的模块

| 模块 | 开或闭 | 原因 | 代码位置 / 边界说明 |
| --- | --- | --- | --- |
| 官方账号登录、鉴权、会员订阅与用户登录凭据 | 闭源 | 涉及商业账户体系、支付订阅计费、多端风控策略及真实用户登录凭据隐私保护 | 位于商业产品私有仓服务端与客户端账户层，用户凭据留在持有方（开源版使用本地配对授权与公钥身份） |
| 商业云服务与托管 Agent 平台 | 闭源 | 承载面向商业订阅用户的多租户云端任务托管、多电脑协同编排与运营服务，包含专有业务策略 | 位于商业产品私有仓云端服务模块（区别于本仓已开源的 [packages/relay/](../../packages/relay/) 与 [packages/connect/](../../packages/connect/)） |
| 自营模型服务、官方模型网关与平台 Token 结算 | 闭源 | 涉及上游模型供应商商业合约密钥、托管配额调度风控及平台 Token 账单结算逻辑 | 位于商业产品私有仓模型网关与计费服务层（开源版由使用者在本机提供自有 CLI 登录或自有模型连接） |
| 商业版完整桌面客户端与正式版移动应用宿主壳层 | 闭源 | 承载商业账号登录、云端媒体存储、崩溃诊断上报、多产品线集成及官方应用商店分发身份 | 位于商业产品私有仓桌面端与移动端正式应用目录（开源版独立提供 [apps/ios/Lite/](../../apps/ios/Lite/)、[apps/android/](../../apps/android/) 与 [apps/web/](../../apps/web/)） |
| 托管远程桌面服务（账号、信令与中转），以及 App 里的远控界面 | 闭源 | 涉及账号登录、会话认领、信令与 TURN 运营。界面随桌面与移动 App 分模块迁入 | 采集、编码、输入与加密连接已公开，见上表 |
| 智能穿戴硬件（Ring 等）联动、固件配套与语音交互正式版实现 | 闭源 | 涉及专有穿戴硬件蓝牙通信协议、固件升级链路、正式版语音交互链路与传感器数据处理 | 位于商业产品私有仓智能硬件、固件与语音模块 |
| 官方托管环境部署配置、生产数据库与日志、真实会话记录、签名证书及推送私钥 | 闭源 | 属于运营方基础设施安全凭据、真实用户会话与生产数据库／运行日志隐私数据，以及开发者签名证书与 APNs 私钥 | 仅存于受控运维环境与持有方密钥管理系统（严禁进入任何源码仓，由自动门禁拦截） |

## 3. 当前分工与迁移方向

- **开源层负责**：建立开发者最低摩擦入口（Skill + MCP）、提供完全透明可审计的信任底座（承诺公证、文件范围核对、端到端加密、本机隔离）、定义开放协议与可复现评测标准。
- **官方团队维护**自营账号、托管计算与账单、量产设备及签名发行。通用客户端和远控软件逐步迁到公开仓，官方版本按经过验证的提交单向采用。

英文版见 [docs/concepts/open-vs-closed.md](../concepts/open-vs-closed.md)。
