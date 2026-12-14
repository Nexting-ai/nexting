<h1 align="center">
  <a href="https://nexting.ai"><img src=".github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="GitHub stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS and Linux" />
  <img src="https://img.shields.io/badge/Claude%20Code-D97757?style=flat&amp;logo=claude&amp;logoColor=white" alt="Works with Claude Code" />
  <img src="https://img.shields.io/badge/Codex-10A37F?style=flat" alt="Works with Codex" />
  <img src="https://img.shields.io/badge/Cursor-000000?style=flat&amp;logo=cursor&amp;logoColor=white" alt="Works with Cursor" />
  <img src="https://img.shields.io/badge/Grok-000000?style=flat&amp;logo=x&amp;logoColor=white" alt="Works with Grok" />
  <a href="https://nexting.ai"><img src="https://img.shields.io/badge/nexting.ai-E85D26?style=flat" alt="nexting.ai" /></a>
</p>

<p align="center">
  <sub><a href="README.md">English</a> · <a href="docs/readme/README.ja.md">日本語</a> · <a href="docs/readme/README.ko.md">한국어</a> · <a href="docs/readme/README.es.md">Español</a> · <a href="docs/readme/README.fr.md">Français</a> · <a href="docs/readme/README.de.md">Deutsch</a> · <a href="docs/readme/README.pt.md">Português</a> · <a href="docs/readme/README.ru.md">Русский</a> · <a href="docs/readme/README.tr.md">Türkçe</a></sub>
</p>

<h2 align="center">为你正在运行的 Agent 提供实时调度。</h2>

<p align="center">
  开源。赋予 Agent 像你一样调度 Agent 的能力——读懂每个 Agent 的实时上下文，把任务交给最熟悉这项工作的那一个。<br>
  手机或戒指上一句话即可：认知负载更低，注意力留给真正重要的事。
</p>

<h3 align="center">
  <a href="#两分钟上手"><ins>两分钟上手</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai"><ins>下载官方 App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#它怎么防失控">防失控机制</a> ·
    <a href="#离开电脑用手机盯进度">手机看板</a> ·
    <a href="#支持的-agent-与平台">支持矩阵</a> ·
    <a href="docs/README.md">完整文档</a>
  </sub>
</p>

<p align="center">
  <img src=".github/assets/agent-scheduling.zh-CN.png" alt="Nexting — 任意 Agent 都能调度其他 Agent，支持手机远程控制和 Nexting Ring 输入" width="100%">
</p>

<details>
<summary>查看 45 秒真实未剪辑的 Claude Code 终端录屏</summary>
<p align="center">
  <img src=".github/assets/demo/hand-over.gif" alt="真实终端录屏：Claude Code 派任务给 Codex，先看计划范围，再拿回跨模型审查后的结果" width="100%">
</p>
<p align="center"><sub>在真实项目中录制（仅对中间等待过程做 14× 加速）：Codex 先报 2 个文件的修改范围并实现功能与单测，Grok 只读审查通过，Claude 最终复核 7/7 测试全部通过。</sub></p>
</details>

---

如果你同时订阅了两三家 AI 编程工具，下面这些事大概率天天发生：

- **额度浪费**：Claude 周三就限流了，Codex 或 Grok 的额度还剩一大半，手动切窗口、粘上下文太麻烦。
- **并行容易撞车**：同时开几个终端干活，它们互相不知道对方在改什么文件，稍不留神就互相覆盖。
- **离桌心里没底**：一个大任务跑 5 到 10 分钟，离开工位就不知道是不是卡在权限确认或改偏了。

**Nexting** 是跑在你自己电脑上的开源多 Agent 调度层（MIT 许可，**无需 Nexting 账号，直接用你自己的 CLI 登录**）。装进你平时用的主力 Agent 后，它直接多出三项能力：

- **打通多订阅额度与实战表现**：无需额外消耗模型调用，实时汇总本机各家 Agent 的剩余额度、忙碌状态，以及写代码 / 调研 / Review 分开统计的一次通过率与总耗时。
- **大活先定范围再动手，干完换一家 Review**：派出去的任务会先报目标、时限和准备改哪些文件。撞文件自动提醒，试图改范围外的文件或超预算立刻暂停问你，做完后交给另一家模型独立只读审查。
- **出门也能在手机上看进度和点审批**：连上开源手机端或浏览器，后台跑的任务实时同步，端到端加密，不用自己买 VPS。

## 两分钟上手

**环境要求**：macOS 或 Linux · Node.js `^22.13.0 || >=24.0.0` · 电脑上已登录至少 2 个编程 Agent CLI（如 Claude Code、Codex、Cursor、Grok Build 等）。

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

脚本会从当前源码构建本机 MCP 服务，自动登记到已安装的 Claude Code / Codex，并装好 Skill（也支持用构建好的单文件包运行 `nexting-mcp install` / `uninstall`，卸载可执行 `sh nexting/skills/nexting/install.sh --uninstall`）。

第一次试用可以在一个临时 Git 项目里打开 Claude Code，**新开一段对话**，依次试这四句。第二步先核对文件清单，再确认执行。等测试跑完再发第三句。

- 「哪些 Agent 还有额度？谁手上有 Nexting 分配的任务？」
- 「让 Codex 用 JavaScript 写一个 slugify 函数，用 node:test 补测试。先列出准备改的文件，等我确认再写，写完别提交。」
- 「让另一个模型只读审查刚才的 slugify 改动，包括新增文件。」
- 「让另一个 Agent 独立设计一份 slugify 处理 Unicode 的方案，对比一下，别改文件。」

> 手动接入其他 MCP 客户端、常见代理/冷启动排坑见 [中文调度上手指南](docs/zh/quickstart-scheduler.md)。

## 它怎么防失控

```text
你 ──► 你常用的主力 Agent（Claude Code / Codex / ...）
            │  nexting_status     查额度、调度任务和本机会话数量
            │  nexting_sessions   查看各引擎的本机会话活动
            │  nexting_dispatch   派发独立任务 + 目录 + 执行方 + Token 上限
            ▼
      本机调度器（管范围、防文件冲突、记账本）
            │
   ┌────────┼─────────┐
   ▼        ▼         ▼
 Codex    Cursor    Grok Build …     用你自己的登录在项目目录里运行
   │
   └─ 先报计划与文件范围 ► 干活 ► 另一家只读 Review ► 交回主力 Agent 核实
```

> **什么时候该派活，什么时候直接做？**
> 几分钟能直接搞定的小改动，让当前 Agent 自己写最快；跨模型调度最适合**独立模块开发、并行分工、均衡多订阅额度、或者需要换一家模型独立 Review** 的场景（纯只读调研会自动走轻量单步路径）。
> 底层的任务承诺与本机控制入口都是开放规范（[spec/pledge.md](spec/pledge.md) · [spec/local-door.md](spec/local-door.md)），更多原理与评测数据见 [工作原理](docs/concepts/how-it-works.md) 和 [实测基准](docs/reference/benchmarks.md)。

## 离开电脑用手机盯进度

配对开源手机端或浏览器后，你在终端里派出的任务会**自动同步到同一份本机账本**（`~/.nexting-harness/scheduler`），离桌也能看进度、点审批、接着聊：

- **免 VPS（Connect 隧道）**：中转跑在你自己电脑上，轻量 Cloudflare Worker（`packages/connect/`）只给电脑提供固定 HTTPS 入口。对话内容全程端到端加密、不经拉起服务解密，重启或切网不用重新扫码。
- **自有服务器 / Tailscale**：把 `packages/relay/` 跑在自己的 Docker VPS 上，或走私有 `tailscale serve`，零第三方参与。

详细配置与 iOS / Android 自编译见 [手机连接指南](docs/zh/connect-phone.md)。

## 支持的 Agent 与平台

| 类别 | 当前状态 | 说明 |
| --- | --- | --- |
| **主力编程 Agent** | **已支持** | Claude Code、Codex、Cursor、Grok Build、OpenCode、Kimi Code、Pi |
| **更多 ACP / CLI Agent** | **基础接入 / 推进中** | Antigravity、Hermes、OpenClaw、DeepSeek Harness，以及任意兼容 ACP 协议的 Agent |
| **桌面与调度平台** | **macOS 已实测** | Linux / Windows 持续完善中 |
| **随身客户端** | **Web / iOS 可自建** | 浏览器客户端与 iOS 开源版可编译运行；Android 开源版为实验阶段 |

详细的逐引擎验证记录、未完成项与测试证据见 [兼容性矩阵](docs/reference/compatibility.md)；与 `agent-cast`、Orca、T3 Code、Autoloop 的定位取舍见 [和同类的区别](docs/zh/comparison.md)。

## 仓库结构

| 模块 | 路径 | 作用 |
| --- | --- | --- |
| **Agent 入口（Skill + MCP）** | [skills/nexting/](skills/nexting/) · [packages/mcp/](packages/mcp/README.md) | 装进 Claude Code / Codex 的 Skill 与本机 MCP 服务（支持 `install` / `uninstall`） |
| **调度核心** | [packages/harness/](packages/harness/README.md) | 额度感知、计划范围检查、文件冲突拦截、独立审查与 Token 账本 |
| **本机桥与引擎适配** | [packages/bridge/](packages/bridge/README.md) | 各家 CLI / ACP Agent 适配器与本机守护进程 |
| **手机通道与自建中转** | [packages/connect/](packages/connect/README.md) · [packages/relay/](packages/relay/) · [packages/push/](packages/push/) | 免 VPS 隧道拉起、端到端加密中转与锁屏推送网关 |
| **开源随身客户端** | [apps/web/](apps/web/) · [apps/ios/](apps/ios/) · [apps/android/](apps/android/) | 浏览器客户端与自编译移动端看板 |

<details>
<summary>开放协议、基准评测、开闭源边界与硬件 / 早期生态模块</summary>

- **协议与评测**：[spec/](spec/)（承诺与本机入口规范）· [bench/](bench/)（调度基准复跑）
- **对比与边界**：[和同类的区别](docs/zh/comparison.md) · [开源与闭源边界](docs/zh/open-vs-closed.md)（[English](docs/concepts/open-vs-closed.md)）
- **硬件与早期生态**：[devices/](devices/)（开放硬件设备 SDK）· [hardware-opensource/](hardware-opensource/)（开源 DIY 语音 PIN）· [plugin/](plugin/)（OpenClaw 频道插件）

</details>

## 官方应用与硬件

单人在自己电脑上调度和监管多 Agent 所需的全部核心代码都在本仓库以 MIT 开源。如果你不想自己编译运维，或需要多台电脑云端协同、远程桌面、统一托管模型账单与可穿戴语音交互：

- **[Nexting App](https://nexting.ai)**（iPhone、Android、Mac、Windows）：官方签名全端应用，开箱即用。
- **[Nexting Ring](https://nexting.ai/ring)**：开发中——不掏手机就能直接和你的主力 Agent 对话。

## 参与贡献与许可

欢迎提 Issue 与 PR，详见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [SECURITY.md](SECURITY.md)。

[MIT License](LICENSE)，版权归 Nexting AI, Inc. 所有。"Nexting" 名称与图标为商标（见 [NOTICE.md](NOTICE.md)）。各第三方 Agent 与模型名称归各自所有者所有。

> 部分包名和内部标识保留历史代号 `pinclaw`，为有意保留的内部标识；对外品牌统一为 Nexting。
