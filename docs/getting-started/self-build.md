# Build your own copy · 团队自助构建

Use Git and Node.js 24 or newer. Start from a clean checkout. Each command installs its own build dependencies and prints the revision. Compare it with the revision you intended to test. Use an independent copy for local development. Keep any signed project and official install separate.

首次使用先克隆仓库。已有干净的主干检出可运行 `git pull --ff-only origin main` 更新。有未提交改动时请另建目录，保留原来的工作。一次选一个目标，等它完成再构建下一个。

```sh
git clone https://github.com/Nexting-ai/nexting.git
cd nexting
git rev-parse HEAD
npm run self-build -- computer
npm run computer -- check
```

| Target | Local command | Result and setup |
| --- | --- | --- |
| Computer · 电脑桥 | `npm run self-build -- computer` | Builds the self-hosted bridge, web app, relay and tools. Check available engines with `npm run computer -- check`. See [pairing](connect-phone.md) for relay configuration. |
| Web | `npm run self-build -- web` | Static assets in `apps/web/dist`. Use the matching relay. |
| Mac Community · Mac 社区版 | `npm run self-build -- mac` | Local macOS build with Xcode and the macOS 26 SDK or newer. [Build, pair, revoke and test](../../apps/nexting/desktop/). |
| Android Lite | `npm run self-build -- android` | JDK 17+, Gradle 9.4.1 on PATH or set GRADLE_BIN to its executable. Set ANDROID_HOME with platform 36.1 and build tools 37.0.0. Produces a debug APK. |
| Android Community · 安卓社区版 | `npm run self-build -- android-community` | Same Android tools. [Build and check the personal APK](../../apps/nexting/android/). |
| iOS Lite | `npm run self-build -- ios` | macOS, Xcode with iOS SDK and XcodeGen. Builds the simulator project `apps/ios/SelfBuildSimulator.xcodeproj` without distribution credentials. |
| iPhone Community · iPhone 社区版 | `npm run self-build -- ios-community` | Same prerequisites. [Native sessions, tasks, approvals and integration tests](../../apps/nexting/ios/). Use scheme `NextingCommunity` for this target. |
| Terminal · 终端 | `npm run self-build -- terminal` | Builds and tests both terminal libraries and local hosts. macOS requires Xcode command line tools. Linux requires a C compiler, pkg-config, libsystemd and PAM headers. Windows helpers require a separate native toolchain, see [their build notes](../../packages/terminal-host/native/windows/README.md). |

Both iOS simulator targets use local ad hoc signing so they can save and replace pairing credentials in the Keychain. No developer team is needed. Keep signing enabled if you run the simulator tests from Xcode.

If Xcode cannot find Node.js, run `node -p process.execPath` in your terminal. In Xcode, add a user-defined build setting called `NODE_BINARY` with that full path. The build phase checks this setting first, then the shell path and standard Homebrew and local install directories. An invalid override stops the build.

两个 iOS 模拟器版本都用本地临时签名，才能在钥匙串里保存和更新配对凭证。模拟器无需选择开发团队。在 Xcode 中运行测试时请保留签名设置。

如果 Xcode 找不到 Node.js，在终端运行 `node -p process.execPath`。将输出的完整路径填入 Xcode「Build Settings」里新增的自定义设置 `NODE_BINARY`。未指定时，脚本先找当前环境，再找常用安装目录。指定的路径无效时，构建会停下并提示修正。

## Install on your own test device · 在自己的测试设备上安装

- **Android Community** — Check the signature and `org.nexting.community.android` before installing `apps/nexting/android/build/outputs/apk/personal/NextingCommunity-personal.apk`. Retain the local signing key for updates. See [USB and HTTPS pairing](../../apps/nexting/android/).
- **Android Lite** — Use a local build with your own stable debug key for repeat updates. Verify the package `org.agentcontrol.lite.example` and signing certificate with the Android SDK first. Substitute your device serial in `adb -s SERIAL install -r apps/android/build/outputs/apk/debug/AgentControlLite-debug.apk`. If the signature differs, stop. Keep the data and use the original key or a different application ID.
- **iPhone** — The simulator bundle cannot run on a phone. After the first build, run `cd apps/ios && xcodegen generate` in a separate checkout. Open `AgentControlLite.xcodeproj`, choose your own development team, unique bundle identifier and device, then Run. Save your signing settings separately before regenerating that project.
- **电脑** — 在自己的测试环境按[连接说明](../zh/connect-phone.md)配置中转。确认引擎、端口、目录与现有安装互不冲突。支持后台服务的系统可先用 `npm run computer -- install --dry-run` 预览，确认后再执行 `npm run computer -- install`。用 `npm run computer -- status` 核对，`npm run computer -- uninstall` 仅用于自己安装的这份服务。
- **验收** — 配对自己的手机，发送一条测试消息，再断开重连，确认没有重复回复。撤销配对并验证原连接失效。不要把测试日志、二维码、令牌或个人签名文件提交到仓库。

## GitHub Actions · 按需构建

Maintainers can select **Actions → Self-build → Run workflow → main** and choose one target. Web, Android debug and iOS Simulator outputs have a five-day retention period. Verify `REVISION` and run `shasum -a 256 -c SHA256SUMS` in the extracted directory. Computer and terminal jobs check the build on Linux. Build locally for your own OS.

公开仓的构建产物可由有权查看该次运行的人下载。云端 Android 调试签名随运行环境变化，只适合独立测试环境。长期覆盖更新请用自己的本地签名。工作流不使用官方签名、发号、安装或部署。这里的电脑桥和移动 Lite 客户端与完整商业 App 的[功能范围](../zh/open-vs-closed.md)有差异。

## Module checks

After `npm run self-build -- computer`, run `npm run test:shared` for display helpers, translations and terminal schema consistency. Regenerate catalogs with `node shared/i18n/scripts/generate-desktop-i18n.mjs` and the Swift schema with `node packages/remote-protocol/scripts/terminal-schema.mjs`. On macOS with Swift 6, run `swift test --package-path packages/remote-protocol` to check the protocol, the WebRTC peer and the Mac host. The [package README](../../packages/remote-protocol/README.md) lists its targets and the one file that holds your product identity. Windows and Linux hosts have [their own build notes](../../apps/nexting/README.md). Consumers supply their own authenticated endpoints and transport.
