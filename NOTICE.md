# Notices

## License

The source code in this repository is released under the MIT License (see [LICENSE](LICENSE)), Copyright (c) 2025-2026 Nexting AI, Inc. The MIT License covers code. It does not grant rights in any trademark, logo or brand asset listed below.

## Nexting trademarks

“Nexting”, “Nexting Agent Control” and the Nexting icons are trademarks of Nexting AI, Inc. The MIT License grants no trademark rights. These files are excluded from the MIT grant:

- `apps/ios/Lite/Assets.xcassets/AppIcon.appiconset/Icon.png` (app icon)
- `apps/ios/Lite/Assets.xcassets/NextingMark.imageset/mark.png` (Nexting mark)
- The Nexting Community mark and product name in the Mac workspace. The build scripts and application code use the repository MIT license. Third-party product names and logos identify compatible tools and belong to their respective owners.

You may say that your work is based on or compatible with Nexting Agent Control. If you distribute a modified or rebuilt app, bridge or service, do not present it as Nexting's. Before you distribute it:

- Use your own product name and display name (`INFOPLIST_KEY_CFBundleDisplayName` in `apps/ios/project.yml`), and replace the two icon files above.
- Use your own bundle identifier instead of `ai.nexting.opensource.sessions` (`PRODUCT_BUNDLE_IDENTIFIER` in `apps/ios/project.yml`; `PushPolicy.officialBundleID` in `apps/ios/Lite/PushNotifications.swift`; `APNS_TOPIC` in `packages/push/src/contract.ts`; `OFFICIAL_PUSH_BUNDLE_ID` in `packages/bridge/cc-bridge/src/selfhost/push-protocol.ts`), and your own Android `applicationId` in `apps/android/build.gradle.kts` or `apps/nexting/android/build.gradle.kts`.
- Use your own Keychain service names instead of `ai.nexting.opensource.sessions.native.v1` (`apps/ios/Lite/SessionKeys.swift`) and `ai.nexting.selfhost.*` (`packages/bridge/cc-bridge/src/selfhost-cli.ts`), and your own URL scheme instead of `nexting-agent-control-oss` (`apps/ios/Config/Lite-Info.plist`, `apps/ios/Shared/HostedPairingCode.swift`, `apps/web/src/client.ts`, `deploy/hosted.mjs`).
- Set your own names, service address and signing team in `packages/remote-protocol/Sources/NextingRemoteProtocol/RemoteProductIdentity.swift`. It ships with placeholders.

Changing these identifiers is also what keeps your build's credentials, Keychain items and notifications separate from Nexting's.

## Agent and model provider marks

The app shows small marks so you can tell which Agent or model provider a conversation uses. The names and marks belong to their owners. They are not covered by the MIT License. Their use here identifies the provider's own product only and does not imply sponsorship, endorsement or affiliation. Native CLIs, accounts and model access come separately from each provider under that provider's terms. If you redistribute these files, follow the owner's terms below or replace the files with plain text names.

| File (`apps/ios/Lite/Assets.xcassets/`) | Owner | Owner's brand terms |
| --- | --- | --- |
| `AgentClaudeMark`, `logo-anthropic` | Anthropic, PBC | <https://www.anthropic.com/legal/trademark-guidelines> |
| `AgentOpenAIMark`, `logo-openai` | OpenAI | <https://openai.com/brand/> |
| `AgentCursorMark`, `logo-cursor` | Anysphere, Inc. (Cursor) | <https://cursor.com/brand> |
| `AgentGrokMark`, `logo-grok` | xAI | <https://x.ai/legal/brand-guidelines> |
| `AgentAntigravityMark` | Google LLC | <https://antigravity.google/press/> and Google's trademark terms |
| `AgentOpenCodeMark` | Anomaly (OpenCode) | <https://opencode.ai/brand> |
| `AgentPiMark` | Earendil (Pi) | <https://pi.dev/press-kit> |
| `logo-deepseek` | DeepSeek | <https://cdn.deepseek.com/policies/en-US/deepseek-terms-of-use.html> (trademark section) |
| `logo-kimi` | Moonshot AI (Kimi) | <https://www.kimi.ai/policies/logo-usage-terms> |
| `logo-hermes` | Nous Research | No published brand terms found |
| `logo-openclaw` | OpenClaw Foundation | <https://github.com/openclaw/carapace/blob/main/brand-kit/README.md> |

## Third-party software

- **Lucide** icons (`Lucide-*.symbolset`), ISC License, including work derived from Feather (MIT). The license text is in [docs/licenses/THIRD-PARTY-LUCIDE.txt](docs/licenses/THIRD-PARTY-LUCIDE.txt), which the iOS app also carries in its bundle. The icon paths in `shared/lucide` come from `lucide-static` with the notice in [shared/lucide/LICENSE](shared/lucide/LICENSE).
- **Highlightr** (MIT, bundling highlight.js under BSD-3-Clause) and **SwiftMath** (MIT, bundling math fonts under their own licenses) are resolved by Xcode as Swift packages. Their license files are in those packages.
- **Android**: AndroidX Browser (Lite), AndroidX Activity, Compose, Lifecycle and WebKit (Community) and ZXing Android Embedded (which depends on ZXing core), all Apache-2.0.
- **WebRTC** for remote control: `LiveKitWebRTC` (MIT package, WebRTC under BSD-3-Clause with a patent grant) is resolved by SwiftPM. The Android and Windows builds carry their own licence files in the archive. The Windows build contains FFmpeg `libavcodec` (LGPL 2.1 or later) and OpenH264 (BSD-2-Clause). Notices for the Windows host are in `apps/nexting/clients/windows-remote-native/third-party`.
- **JavaScript** packages resolve through the checked-in lockfiles. [docs/licenses/DEPENDENCIES.md](docs/licenses/DEPENDENCIES.md) lists runtime dependencies and their licenses. Each package keeps its upstream copyright notices.

## Design acknowledgements

The hosted relay and push gateway follow designs published by **Orca** (<https://github.com/stablyai/orca>, MIT License, Copyright (c) 2026 Lovecast Inc.): the computer id derived from the identity public key (SHA-256, base64url, first 16 characters), the X25519 challenge-and-proof registration, and the default push and admission limits. The MIT permission notice that covers Orca is the same text as in [LICENSE](LICENSE).

## Origin of the iOS display layers

The iOS presentation uses reviewed protocol-neutral declarations from the Nexting iOS source. The Claude Code paper in `apps/ios/CCDisplay` is the Nexting app's Claude Code display layer, published with approval, without its account, crash-reporting, media-service and preview controllers. The Codex paper in `apps/ios/CodexDisplay` is likewise the Nexting app's Codex display layer, without its session model, cloud reads, crash reporting, local-preview tunnel and undo/reapply actions. The ACP agent paper in `apps/ios/AcpDisplay` (Kimi Code, OpenCode, Hermes, OpenClaw, DeepSeek Harness, Pi, Antigravity) is the Nexting app's shared agent transcript cells and per-engine row reductions, without their session stores, composers, attachment pickers and approval cards. The Grok Build paper in `apps/ios/GrokDisplay` is the Nexting app's Grok terminal transcript layer, without its session store, composer, approval cards and media service. The Cursor paper in `apps/ios/CursorDisplay` is the Nexting app's Cursor display layer, without its session controller and stores, cloud API, crash reporting, media cache, localhost preview, merge action and composer chrome. Account controllers, hardware and commercial services are not part of this repository.
