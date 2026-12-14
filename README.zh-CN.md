<h1 align="center">
  <a href="https://nexting.ai"><img src=".github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="GitHub stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS and Linux" />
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
  <a href="#两分钟上手"><ins>两分钟上手</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai/download"><ins>下载官方 App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#它怎么防失控">防失控机制</a> ·
    <a href="#离开电脑用手机盯进度">手机看板</a> ·
    <a href="#支持的-agent">支持的 Agent</a> ·
    <a href="docs/README.md">完整文档</a>
  </sub>
</p>

<p align="center">
  <img src=".github/assets/agent-scheduling.zh-CN.png" alt="Nexting 让任意 Agent 调度其他 Agent，支持手机远程控制和 Nexting Ring 输入" width="100%">
</p>

<details>
<summary>看 3 个 Agent 如何分工 · 12 秒</summary>

![Claude Code 把任务交给 Codex · Codex 编写 slugify 函数和测试 · Grok 独立审查改动 · Claude Code 复核，7 项测试全部通过](.github/assets/demo/agent-handoff.zh-CN.gif)

[查看原始终端录屏（等待已加速）](.github/assets/demo/hand-over.gif)

</details>

## 两分钟上手

Nexting 在本机运行，直接使用你已登录的 Agent，无需注册 Nexting 账号。

**环境要求** · macOS 或 Linux · Node.js `^22.13.0 || >=24.0.0` · 本例需要先登录 Claude Code 和 Codex。

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

在临时 Git 仓库里，用 Claude Code **新建对话**，发送下面的请求。

> 让 Codex 用 JavaScript 写一个把文章标题转成网址路径的函数，补上测试。先列出要改的文件，等我确认再动手，不要提交。

核对文件清单，再确认执行。

<details>
<summary>安装详情、其他客户端与卸载</summary>

安装脚本从源码构建本机 MCP 服务，为已安装的 Claude Code 和 Codex 注册服务并安装 Nexting Skill。其他客户端配置和常见问题见[上手指南](docs/zh/quickstart-scheduler.md)。

在运行安装命令的目录里执行以下命令，移除脚本管理的文件和注册项。

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

</details>

## 它怎么防失控

- **分配任务前**，查看各个 Agent 的忙碌状态、剩余额度和同类任务表现。
- **修改文件时**，Nexting 会提醒文件冲突。如果超出约定范围或预算，任务会暂停，等你确认。
- **交付前**，可请另一个模型只读审查，再由发起任务的 Agent 核实结果。

[工作原理](docs/concepts/how-it-works.md) · [实测基准](docs/reference/benchmarks.md) · [任务计划规范](spec/pledge.md) · [本机控制接口](spec/local-door.md)

## 离开电脑用手机盯进度

用手机或浏览器配对电脑，就能查看进度、批准请求、继续对话。Connect 支持端到端加密，无需自备服务器。

[连接手机](docs/zh/connect-phone.md) · [自建中转](packages/relay/)

<a name="支持的-agent-与平台"></a>

## 支持的 Agent

Nexting 既能通过 CLI 启动 Agent，也能**读取已有会话，接着上次的进度继续工作**。

![Claude Code](.github/assets/agents/claude-code.svg)
![Codex](.github/assets/agents/codex.svg)
![Grok Build](.github/assets/agents/grok-build.svg)
![OpenCode](.github/assets/agents/opencode.svg)
![Kimi Code](.github/assets/agents/kimi-code.svg)
![Cursor](.github/assets/agents/cursor.svg)
![Pi](.github/assets/agents/pi.svg)

**初步接入**

![Antigravity](.github/assets/agents/antigravity.svg)
![DeepSeek Harness](.github/assets/agents/deepseek-harness.svg)
![OpenClaw](.github/assets/agents/openclaw.svg)
![Hermes](.github/assets/agents/hermes.svg)

[各 Agent 的会话支持情况](docs/reference/compatibility.md#3-agent-engine-matrix-bridge--phone-sessions) · [工具对比](docs/zh/comparison.md)

<details>
<summary>平台支持</summary>

- **桌面端** · macOS 已验证，Linux 和 Windows 支持仍在完善。
- **随身客户端** · Web 和 iOS 版可自行构建，Android 版处于实验阶段。

</details>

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

- **[Nexting App](https://nexting.ai/download)**（iPhone、Android、Mac、Windows）：官方签名全端应用，开箱即用。

  <a href="https://nexting.ai/download"><img src=".github/assets/download/desktop.png" alt="下载 Mac 和 Windows 版" width="212" /></a> <a href="https://nexting.ai/ios"><img src=".github/assets/download/ios.png" alt="在 App Store 下载" width="124" /></a> <a href="https://nexting.ai/android"><img src=".github/assets/download/android.png" alt="下载 Android APK" width="124" /></a><br>开源客户端 &nbsp; <a href="apps/ios/">iOS</a> · <a href="apps/android/">Android（实验版）</a> · <a href="apps/web/">Web</a>

- **[Nexting Ring](https://nexting.ai/ring)**：开发中——不掏手机就能直接和你的主力 Agent 对话。

## 参与贡献与许可

欢迎提 Issue 与 PR，详见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [SECURITY.md](SECURITY.md)。

[MIT License](LICENSE)，版权归 Nexting AI, Inc. 所有。"Nexting" 名称与图标为商标（见 [NOTICE.md](NOTICE.md)）。各第三方 Agent 与模型名称归各自所有者所有。

> 部分包名和内部标识保留历史代号 `pinclaw`，为有意保留的内部标识；对外品牌统一为 Nexting。
