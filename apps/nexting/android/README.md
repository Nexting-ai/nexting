# Nexting Community for Android

A native Kotlin and Jetpack Compose client for [Nexting Community on Mac](../desktop/) or a compatible self-hosted relay. The MIT source includes pairing, session history, replies, task creation, tool decisions, progress and reports. [Android Lite](../../android/) uses the browser for sessions. The standalone WebRTC worker is a separate target.

## Build from this repository

Use Node.js 22.13+ on the 22.x line or 24+, JDK 17+, Gradle 9.4.1, Android SDK Platform 36.1 and Build Tools 37.0.0. Set `ANDROID_HOME` and put `gradle` on the path or set `GRADLE_BIN` to its executable. Run from the repository root.

```sh
npm run self-build -- android-community
```

The command installs locked Web build tools, bundles the shared phone protocol and builds `apps/nexting/android/build/outputs/apk/personal/NextingCommunity-personal.apk`. This personal build disables debugging and uses the local Android SDK debug key. Keep the same key for future updates. The command does not install, publish or use an official signing identity. Before installing on a test device, verify the signing certificate with `apksigner verify --print-certs` and confirm the package ID `org.nexting.community.android`. If an installed copy has another signature, stop and locate the original key.

## Pair and verify

1. Use Android 9 or later with a current Android System WebView supporting WebCrypto X25519. The app shows an update message when the required APIs are missing. It does not fall back to an unencrypted session.
2. On the computer, open **Phones**. For USB, authorize debugging on exactly the intended test device and use the port mapping displayed by the computer. With multiple devices, use `adb -s SERIAL reverse --no-rebind tcp:PORT tcp:PORT`. For HTTPS use [your own TLS proxy](../desktop/#pair-a-phone). Never expose the local port over plain HTTP.
3. Start with **Scheduler** alone. Scan the single-use code in the app or paste the full invitation link. Check the origin against the computer and confirm. An encrypted, empty task list is a valid first result. Refresh, background and reopen the app. A duplicate invitation should fail.
4. To create tasks, sign in to a supported planner inside the community terminal, enable it in Settings and grant the necessary tools. Use a disposable project inside the community Projects directory. Check the proposed paths, deny a write, then verify that the refused file is absent. Allow an intended operation once and check the resulting file and report. Running an actual agent may use your provider quota.
5. Revoke the phone on the computer. After reconnecting, the phone should return to the pairing screen. **Remove pairing** clears local credentials, outbox and session data on the phone. Revoke separately on the computer. For USB, remove only your test mapping with `adb -s SERIAL reverse --remove tcp:PORT`.

The app saves one grant using Android Keystore and excludes app data from backups. A non-visible WebView runs the bundled protocol shared with iPhone. The app serves the initial blank document locally, limits network access to the confirmed relay, and exposes no native command interface to relay content. The camera is optional. This build does not include managed push, cloud sign-in, billing, hardware or screen sharing.

## Automated checks

After building, run `gradle --no-daemon testDebugUnitTest lintPersonal` in this directory. For the shared protocol use the repository's Web test setup, then run `npm run typecheck` and `node --import tsx --test --test-name-pattern="Android phone asset" test/android-phone.browser.test.ts test/browser.test.ts` in `apps/web`. The fixtures exercise real encrypted relay traffic, synthetic Codex history and a scheduler that writes only in a temporary project. They make no model calls. See [compatibility](../../../docs/reference/compatibility.md) for coverage limits.

## 安卓社区版自测

在仓库根目录执行 `npm run self-build -- android-community`。使用上面列出的 SDK 和 Gradle 版本。产物为本地签名的独立应用，请保留本机签名密钥。更新前核对应用标识和签名，不要删除原有数据。

- 打开电脑社区版的「手机」页。USB 连接按页面显示的端口做转发。远程连接使用自己管理的 HTTPS 代理。
- 第一次只开放任务调度。在手机社区版扫码或粘贴完整链接，核对地址后连接。看到「已加密连接」并能刷新就说明配对成功。只开放调度时没有新建任务按钮。
- 需要执行任务时，先在社区版的终端登录并在设置中启用规划工具。用专门的空目录检查计划、拒绝一次写入、批准另一次写入，再核对电脑上的实际文件和手机里的报告。真实调用可能消耗模型额度。
- 在电脑上撤销授权，确认手机回到配对页。手机单独移除配对只清除本机数据。USB 测试结束后仅移除自己刚才建立的转发。
