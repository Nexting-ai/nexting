# Nexting Community for iPhone · iPhone 社区版

The [MIT](../../../LICENSE) iPhone target combines the [native session screens](../../ios/Lite/), encrypted messaging and pairing with a SwiftUI task board. It runs the bundled [session protocol](../../web/native/session.js) in JavaScriptCore. A paired computer supplies the available tools, actions and work history. The phone builds no commands from arbitrary approval text. The [Lite target](../../ios/project.yml) remains available separately.

## Build and run

1. Use a Mac with Node.js 24+, Xcode with the iOS SDK and XcodeGen. Run `npm run self-build -- ios-community` at the repository root. This creates `apps/ios/SelfBuildSimulator.xcodeproj` with the `NextingCommunity` scheme. The simulator target uses `org.nexting.community.ios`. The URL scheme, Keychain service and history directory are isolated by build and app sandbox.
2. For an iPhone running iOS 17 or later, run `cd apps/ios && xcodegen generate`. Open `AgentControlLite.xcodeproj`, select **NextingCommunity**, choose a team and an unused personal bundle identifier, then build for your phone. Keep the identifier and signing team stable for upgrades. Keep any local signing choices outside the generated project before regenerating it.
3. On the [Mac](../desktop/), connect the local endpoint to your own trusted HTTPS reverse proxy with WebSocket support. Enter that origin under **Phones** and restart the workspace. For the first check select only **Scheduler** and leave execution tools disabled. Use the community app's scanner on the fresh QR code and verify the displayed hostname before connecting. A loopback URL on the Mac is unreachable on a physical iPhone.
4. Refresh the task list. It should show the computer's receipt and no enabled create or approve controls. A second scan of the same code must fail. Background and reopen the app. It should reconnect without another scan. Revoke this phone on the computer and verify that the list disappears and a fresh code is required.
5. For a writing test use a disposable project and your own authorized test CLI. Enable the intended tool and planner on the computer. Grant only those sessions and the scheduler. Send one small task, check the plan and file scope, decline one action, then verify a permitted action, follow-up and report against the actual project. A live agent can incur usage charges. If a receipt goes missing, inspect the computer before explicitly retrying. Creating the same pending task in the same folder reuses its request ID. A changed draft is a new request.
6. Remove local pairing under Settings. Revoke access on the computer separately. This target uses no operator push service, commercial login, production hardware or store credentials. Incomplete approvals, extra budget and independent verification require the computer.

The iOS targets default to version `0.1.0` and build `1` for local development. Set `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION` in your Xcode build settings or pass them to `xcodebuild` for your own builds. About shows the version from the installed bundle. Pairing and permissions depend on the negotiated protocol and grants, independently of that number.

## Local tests

- From the root run `node --test tests/test/native-ios-session.test.mjs` and `cd apps/web && npm run typecheck && node --import tsx --test test/mobile-tasks.test.ts test/scheduler-report.test.ts` after the first build.
- Select an iOS simulator, choose the **NextingCommunity** scheme and run Test. For the Lite regression suite use **AgentControlLite**.
- The optional `SimulatorPairingTests` requires a disposable simulator and the locally built [Mac app](../desktop/). Use a temporary TLS certificate with the IP subject alternative name `127.0.0.1`. Trust its issuing certificate only in that simulator. From the root run `node apps/nexting/ios/test-loopback.mjs "/path/to/Nexting Community.app" /path/to/test-certificate.pem /path/to/test-key.pem`. Set the printed `COMMUNITY_TEST_ORIGIN` in the scheme's **Test** environment and run within five minutes. The fixture binds only loopback, uses the packaged relay and bridge with a temporary credential store, grants read-only tasks, and checks pairing, duplicate rejection, refresh, reconnect and revocation. Other local processes could reach this test listener. Use no personal data. Stop with Ctrl-C when done and discard the test simulator and test keys.

## 自测

本地 iOS 构建默认使用版本号 `0.1.0` 和构建号 `1`。自行构建时可在 Xcode 中设置或向 `xcodebuild` 传入 `MARKETING_VERSION` 和 `CURRENT_PROJECT_VERSION`。“关于”页读取安装包里的版本号。配对和操作权限由协议协商与授权决定。

从仓库根目录运行 `npm run self-build -- ios-community` 可构建模拟器版。真机需在 Xcode 中选 **NextingCommunity**、自己的开发团队和独立应用标识。手机和电脑各自的 `127.0.0.1` 都指向自己。真机请用自己管理的 HTTPS 域名，按 [Mac 端说明](../desktop/)设置转发。先只开放任务查看，验证配对、刷新、后台重连、重复扫码被拒和撤销后断开。需要测试执行时，再用独立测试项目和自己的工具授权。提交后如果没有回执，先到电脑确认，避免重复执行。
