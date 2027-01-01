# Nexting Community for Mac · Mac 社区版

This is the [MIT](../../../LICENSE) desktop workspace for a self-hosted computer. It runs an Electron and React workspace, a terminal host, a local relay, a bridge supervisor, the scheduler, and a [native Swift helper](../mac). The encrypted Agents view is shared with [the browser client](../../web). History and Terminal are desktop components. The desktop process handles file access, invites and revocation. The browser frame cannot invoke the desktop API.

## Build from a public checkout

Use an Apple silicon Mac, the macOS 26 SDK or newer, Swift, Git and Node.js 24 or newer. Run from a clean checkout at the repository root.

```sh
npm run self-build -- mac
```

The local build writes `apps/nexting/desktop/release/Nexting Community.app`. It uses ad hoc signing for this computer. Check `Contents/Resources/source.json` for the exact source revision and dirty flag. Inspect it with `codesign --verify --deep --strict`. Build to a new directory with `COMMUNITY_OUTPUT` if a copy already exists. The script never overwrites a bundle, registers a service or installs a system extension. `SWIFT_WRAPPER` optionally names a local executable taking a build name followed by the Swift arguments.

Open your own build or copy it to a separate Applications folder. The app identity is `org.nexting.community.mac`. Quit the workspace to stop its helper processes, relay and terminals. Quit before moving or removing the app. Your private profile and authorized devices persist across launches. Revoke devices from Phones before retiring a profile.

## First use

1. Home shows the local project folder and the bridge process status. Only Scheduler starts by default. Open Agents to check the actual connection. A running process does not guarantee that a CLI can start a paid request.
2. Set up the desired CLI in Terminal. The default terminal opens in `Engine/Projects` under `~/Library/Application Support/Nexting Community`. Its profile lives under `Engine/Home`. Place local executables in `$HOME/.local/bin` or use the system PATH. Choose tools in Settings and apply. This restarts the community bridge. Sign in to an enabled planner (Claude Code or Codex) to dispatch scheduled work.
3. Open Agents for live sessions, tasks and approvals. History separately reads Claude Code and Codex transcripts in the community profile. History cannot resume external CLI sessions. [Session ownership](../../../docs/zh/session-ownership.md) still applies.
4. Dictation can use an installed on-device language model on macOS 26+. It starts only after you request it. Alternatively configure a compatible speech server and token for this session. That service receives the submitted audio. Disconnect to clear the token. There is no default cloud endpoint.

The separate home, ports, keys and process lifetime isolate app state. A shell or CLI still runs as your macOS user and can access other files or a third-party login in the system Keychain. Grant access only to trusted programs and devices. Never paste a token or pairing code into a log or issue.

## Pair a phone

For native tasks on an [iPhone](../ios/), use the Community target and an HTTPS invitation. It supports both scheduler-only and mixed grants.

The relay only binds to IPv4 loopback. In Phones, select the engines for this device. Each invitation starts with no permissions selected. Scheduler grants dispatch and approval rights with enabled planners, including planners enabled later. Codes expire in five minutes, are single-use and are canceled on leaving or reloading the page. Revoke already paired devices separately.

- **USB with Android**. Connect one trusted, USB-debugging-authorized device. Run the exact `adb reverse --no-rebind` command shown in Phones. Scan the code with [Android Community](../android/) or open the link in the phone browser. The forwarded port must match on both sides. When finished, revoke access, then remove only the mapping you added with `adb reverse --remove tcp:<port>`.
- **iPhone or Android over HTTPS**. Use a domain and a private reverse proxy you control. Forward the HTTPS and WebSocket traffic to the displayed loopback address and preserve the original Host and Origin headers. Configure the HTTPS origin without a path in Phones, quit and reopen the app, and check it from the phone before creating a code. Do not forward a port directly over unencrypted HTTP. The app never creates a tunnel automatically. The [iPhone](../ios/) and [Android](../android/) Community apps and phone browser support Scheduler. For the [Lite clients](../../README.md), select supported chat tools without Scheduler.
- **Check the result**. Verify a single device appears on the computer. Reload the paired page to verify reconnect. A second scan must fail. Revoke access in Phones. The active phone connection must close while the workspace stays online. An offline copy may still have local history, so disconnect there as well.

The package includes the native remote worker and its dependencies. The worker alone does not provision a remote-control session. The hosted account, device hardware, billing, commercial update channel and local proprietary agent are outside this target.

## Validation

```sh
# After the Mac build, from the repository root
npm --prefix apps/nexting/desktop run typecheck
npm --prefix apps/nexting/desktop test
apps/web/node_modules/.bin/playwright install chromium
npm --prefix apps/nexting/desktop run smoke
```

The hidden Electron check uses an isolated profile with a test credential store. It creates a synthetic local history, opens a terminal, decodes real QR pixels, redeems the code in a second browser with a phone viewport and waits for a decrypted scheduler snapshot. It also checks duplicate redemption, reconnect, revocation and cleanup. This test does not operate a physical phone, use the microphone or send a model request. Run the phone checks above separately.

## 中文上手

在装有 Xcode 和 Node.js 24 以上版本的 Apple 芯片 Mac 上，从仓库根目录执行 `npm run self-build -- mac`。构建产物在 `apps/nexting/desktop/release/Nexting Community.app`。保留原有应用，单独打开社区版。默认只启用任务调度。

首次[配对测试](../../../docs/zh/connect-phone.md#用社区版连接手机)建议先保持默认设置。在「手机」页只勾选 Scheduler。测试后撤销手机访问，再在社区版终端配置命令行工具，到设置中勾选需要的工具并应用。此前持有 Scheduler 权限的手机如果没有撤销，也能通过调度器派发和审批任务。

[安卓社区版](../android/)通过 USB 测试时，按电脑「手机」页显示的命令转发端口，再用手机社区版扫码。iPhone 和安卓也可以通过你自己管理的 HTTPS 代理连接，代理要保留原始 Host 和 Origin，并支持 WebSocket。切换网址后重启社区版。配对时只选需要的权限。能在手机上看到任务状态、刷新重连、第二次扫码被拒、电脑撤销后手机断开，才算完成配对测试。真实发消息另用测试项目和有权限的测试账号验证。

社区版按自己的目录和端口运行。命令行工具仍拥有当前 macOS 用户的文件权限，有些还会自行使用系统钥匙串。退出社区版会结束它启动的电脑桥与终端。手机授权跨重启保留，需要单独撤销。
