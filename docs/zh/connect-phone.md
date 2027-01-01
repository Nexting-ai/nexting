# 连接手机（或浏览器）随时看看板

使用 [Mac 社区版](../../apps/nexting/desktop/) 时，直接看[用社区版连接手机](#用社区版连接手机)。应用已在本机启动中转和电脑桥。

使用命令行时，下面的示例会授予 **Scheduler** 查看、派发和审批任务的权限。只在可信设备上打开一次性邀请。浏览器和社区版手机需要查看任务时保留 `scheduler`，只聊天或使用 Lite 版时才去掉 `,scheduler`。已配对的聊天设备需要新邀请才能增加任务权限。

## 用社区版连接手机

1. Mac 先保持默认设置，执行工具全部关闭。在「手机」页只选 **Scheduler**，生成一次性配对码。每次配对都要重新选择权限。
2. 安卓通过 USB 测试时，只连接要测试的手机。确认已授权 USB 调试，在 Mac 终端执行「手机」页显示的 `adb reverse --no-rebind` 命令。iPhone 和安卓也可使用自己管理的 HTTPS 域名，按[电脑端说明](../../apps/nexting/desktop/)转发 HTTPS 和 WebSocket，保存地址并重启社区版。
3. 用手机社区版在五分钟内扫码，核对显示的网址后连接。保持电脑页面打开，直到手机出现在设备列表。手机刷新后有电脑回执就说明连通了，首次任务列表可以为空。
4. 用第二个未配对客户端重复使用同一码，应被拒绝。将手机应用退出后重开，应自动重连。在 Mac 上撤销访问后，手机应断开并要求重新配对。

**Scheduler 还包含派发和审批权限。** 以后在电脑上启用执行工具，已获该权限的手机也能通过调度器使用它们。测试结束后请在电脑上撤销授权，停用工具或清除手机上的数据都会保留电脑端授权。

## 三种连接方案怎么选

| 方案 | 需要自己的服务器吗？ | 电脑重启后需要重扫吗？ | 支持的客户端 | 适合谁 |
| --- | --- | --- | --- | --- |
| **方案 1：Connect 免服务器拉起（推荐）** | 不需要 VPS（只需轻量 Cloudflare Worker 拉起） | **不需要**（固定网址） | iOS、Android、Web | 绝大多数不想维护服务器的开发者，重启/切网自动重连 |
| **方案 2：Tailscale 私有 HTTPS** | 不需要公网服务器 | **不需要**（仅限私有 tailnet） | Web + 自编译 iOS | 已经在用 Tailscale、希望零公网暴露的开发者 |
| **方案 3：自有服务器 Docker Compose** | 需要自有 VPS 与域名 | **不需要** | iOS、Android、Web | 希望完全自主掌控中转、存储与自建推送的团队或个人 |

开始任意方案前，先在你的电脑上构建一次仓库（需要 Node.js 22.13+ 或 24+）：

```sh
cd nexting  # 如果已进入仓库根目录，跳过此行
npm run deps && npm run build
npm run computer -- check   # 只读检查电脑上已发现的原生 Agent CLI
```

## 先用本机浏览器试一遍

在仓库根目录启动本地服务，保持终端打开。此模式只允许本机访问，手机请用下方任一方案。

```sh
npm run computer -- --self-host --no-tunnel --engines cc,codex,scheduler
```

另开一个交互式终端，在仓库根目录生成一次性链接。请勿转发或保存链接。

```sh
npm run service -- invite --owner-bundle "$HOME/.nexting-agent-control-computer/admin/owner.json" --engines cc,codex,scheduler --label browser --format link
```

五分钟内在本机浏览器打开链接，完成配对并点 **Scheduler**。使用手机时，用手机相机扫描下方方案生成的 HTTPS 二维码，在浏览器打开。先核对任务目录和文件范围。**Do it this way** 确认计划，**Approve step** 同意当前步骤，**Deny and cancel task** 终止该任务。工具权限可选 **Allow once** 或 **Deny tool**，只对这次调用生效。按 Ctrl+C 停止前台服务。

---

## 方案 1：免服务器——Connect 拉起（`packages/connect/`）

在这种架构下，**中转仍然跑在你自己电脑上**，轻量的 Cloudflare Worker（`packages/connect/`）只负责「拉起」：

1. 电脑用自己的 X25519 身份公钥完成一次性签名挑战；
2. 拉起服务为这台电脑分配**一个固定 HTTPS 网址**（例如 `k3f9x2.oss.example.com`）和一条只指向本机 `http://localhost:7799` 的 Cloudflare Tunnel；
3. 对话数据通过端到端加密经隧道直达电脑，**拉起服务从不经手聊天内容**；入口边缘层会自动去掉 Cookie 并拦截电脑返回的网页/脚本，防止钓鱼风险。

### 启动电脑端

先在本机安装 `cloudflared`（macOS 上运行 `brew install cloudflared`）。将 `CONNECT_ORIGIN` 设为运营方提供的真实 HTTPS 服务地址。没有该地址时，可改用 `npm run computer -- --self-host --quick-tunnel --engines cc,codex,scheduler`，它会创建临时公网地址，重启后需要重新配对。

```sh
npm run computer -- --self-host --connect-origin "$CONNECT_ORIGIN" --engines cc,codex,scheduler
```

- 启动后会打印一次性配对二维码（5 分钟有效）；
- 电脑重启或手机在 Wi-Fi 与蜂窝网络之间切换时，网址不变、自动重连，无需重新扫码；
- 如果你想用自己的 Cloudflare 账号和域名自建这套拉起服务，详见 [packages/connect/README.md](../../packages/connect/README.md)。

---

## 方案 2：Tailscale 私有 HTTPS（零公网暴露）

使用 `tailscale serve`（仅限你的私有 tailnet，**不要用** `tailscale funnel`）把本机 `127.0.0.1:7799` 发布为私有 HTTPS 网址：

```sh
tailscale serve --bg http://127.0.0.1:7799
tailscale serve status
```

拿到 `https://<你的主机>.<你的tailnet>.ts.net` 后，按 [英文完整步骤](../getting-started/connect-phone.md#option-2-private-tailscale-https-no-public-endpoints) 启动中转、电脑桥并生成 5 分钟配对二维码。

> 注意：不要把 `npm run computer -- --self-host --no-tunnel` 和 `tailscale serve` 混用，否则中转会因为 `Host` 头不匹配返回 `403 host_denied`。

---

## 方案 3：自有服务器（Docker Compose）

在装有 Docker Compose v2 且开放 80/443 端口的 VPS 上，把示例域名换成自己的域名，在仓库根目录运行。

```sh
export AGENT_DOMAIN=relay.example.com
docker compose -f deploy/compose.yaml up -d --build
```

接着按[英文步骤](../getting-started/connect-phone.md#option-3-your-own-server-docker-compose)在服务器上导出仅含引擎凭证的 `bridge.json`（以 `0600` 权限传回你的电脑）、在电脑运行 `npm run bridge`，再在服务器运行 `invite` 生成 5 分钟一次性二维码即可。详细运维、备份与撤销设备步骤见 [运维与恢复参考](../reference/operations.md)。

---

## 自编译手机客户端

- [iPhone 社区版](../../apps/nexting/ios/) 用 `npm run self-build -- ios-community` 构建模拟器版。真机在 Xcode 里选 `NextingCommunity`、自己的开发团队和独立应用标识，通过 HTTPS 连接。
- [安卓社区版](../../apps/nexting/android/) 用 `npm run self-build -- android-community` 构建个人测试包，支持 HTTPS 和 USB 转发。

### Lite 版

开源版手机端使用你自己的开发者证书编译签名，包名、钥匙串与本地存储和正式商业版 Nexting 完全隔离，不需要注册账号。

- **iOS（`apps/ios/`）**：先构建 `apps/web`（`npm --prefix apps/web ci && npm --prefix apps/web run build`），在 `apps/ios/` 运行 `xcodegen generate`，在 Xcode 里配置你的开发者团队与包名。使用方案 1（Connect 拉起）时设置 `NAC_TUNNEL_ZONE` 为对应隧道域（如 `oss.example.com`）；使用方案 2/3 时留空或设置 `NAC_HOSTED_HOST`。
- **Android（`apps/android/`）**：实验性 Gradle 源码；使用 Connect 拉起时在 `build.gradle.kts` 设置 `TUNNEL_ZONE`。
- **锁屏推送（可选）**：苹果要求 APNs `.p8` 密钥与签名 App 的开发者团队一致。自建多电脑中转并需要锁屏唤醒时，可按 [packages/push/README.md](../../packages/push/README.md) 部署推送网关（仅传路由元数据，不含对话正文）。
