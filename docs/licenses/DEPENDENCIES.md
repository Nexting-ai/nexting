# Dependency Inventory

Resolved versions and declared licenses audited from the checked-in manifests and lockfiles across every package in this repository (`packages/harness/`, `packages/bridge/cc-bridge/`, `packages/bridge/desktop-bridge/`, `packages/relay/`, `packages/push/`, `packages/mcp/`, `packages/connect/`, `apps/web/`, `apps/ios/`, and `apps/android/`). Installer and build tools have separate license terms. Each package retains its upstream copyright notices.

The OpenClaw plugin under `plugin/` also uses `ws` (MIT, `^8.23.4`, locked at `8.23.4`) and `qrcode-terminal` (Apache-2.0). Its host is supplied separately by the user. Development and compatibility checks use OpenClaw 2026.12.20 (MIT), esbuild ^0.28.2 (MIT) and tsx 4.23.16 (MIT). The test host uses npm 12.2.3 (Artistic-2.0) for its patched bundled HTTP client. The npm override in `plugin/package.json` applies to every host version. Remove it when the host asks for npm 12.2.3 or newer, or it holds the newer one back.

The test host pins `ws` 8.23.0. For that version only, the plugin's local npm override reuses the connector's `ws` dependency. Verify the host and connector resolve the same patched package after `npm ci`. Remove the override once the host updates its pin. This setting does not upgrade a user's separate OpenClaw installation.

## Terminal and protocol modules

The [Community desktop lockfile](../../apps/nexting/desktop/package-lock.json) pins Electron 45.0.0 (MIT and Chromium notices), React 18, react-markdown, remark-gfm, xterm.js 6, node-pty 1.1.0, qrcode 1.5.4 (MIT), and the JetBrains Mono typeface (OFL-1.1). The test decodes QR images with jsQR 1.4.0 (Apache-2.0). Build and runtime notices are copied to `Contents/Resources/Licenses` in the local Mac bundle. The WebRTC worker uses the distribution below.

The local hosts in `packages/terminal-host` and `packages/managed-pty-host` use node-pty 1.1.0 (MIT) and the respective local shared package. Both `shared/managed-pty` and `shared/remote-terminal` use @xterm/headless 6.0.0 (MIT). Remote terminal also uses @xterm/xterm 6.0.0 (MIT). Preserve the [xterm notice](../../shared/remote-terminal/NOTICE) and installed dependency notices when bundling. The build uses TypeScript, tsx, @types/node and, for the browser and terminal host, esbuild. Linux native helpers link against system PAM and libsystemd. The Windows helper compiles nlohmann/json 3.11.3 (MIT), one header that you download yourself. The [Swift package](../../packages/remote-protocol/Package.swift) pins its external transport dependency below.

## Remote control

| Dependency | Version | Declared license | Used by | How it arrives |
| --- | --- | --- | --- | --- |
| `LiveKitWebRTC` (`livekit/webrtc-xcframework`) | `144.7559.11` | MIT package, WebRTC under BSD-3-Clause with a patent grant | `packages/remote-protocol` on macOS and iOS | SwiftPM, public GitHub release, checksum pinned |
| `io.github.webrtc-sdk:android` | `144.7559.15` | BSD-3-Clause per published POM | Android community development | Maven Central, size and checksum pinned |
| WebRTC Android custom build | `144.7559.11-nexting3` | BSD-3-Clause with a patent grant and notices in the archive | Optional custom build | `scripts/prepare-webrtc-android.py`, checksum pinned |
| `webrtc-sdk/libwebrtc` Windows build | `m144.7559.09`, one patch | MIT wrapper, WebRTC BSD-3-Clause. Contains FFmpeg `libavcodec` (LGPL 2.1 or later) and OpenH264 (BSD-2-Clause) | `apps/nexting/clients/windows-remote-native` | `scripts/build.ps1` of that folder, checksum pinned |
| `nlohmann/json` | `3.11.3` on Windows, system package on Linux | MIT | Windows and Linux hosts | Downloaded by the build script, checksum pinned |
| GStreamer, GLib, libnice, PipeWire | system packages | LGPL 2.1 or later, PipeWire MIT | `apps/nexting/clients/linux-remote-native` | Installed by you, linked dynamically |

No compiled library is committed. Keep the notices of each one when you hand out an app that contains it. H.264 and H.265 can need a patent licence where you distribute.

## Bridge parts

`apps/nexting/clients/nexting-origin` has no dependencies. `apps/nexting/clients/hermes-bridge` ships `ws` 8.23.4 (MIT). Its build and tests use typescript 5.9.3 (Apache-2.0), tsx 4.23.5, @types/node 22.20.1 and @types/ws 8.18.1 (all MIT).

## Package Summary

| Package | Path | Direct runtime dependencies | Direct optional runtime dependencies | Direct devDependencies |
| --- | --- | --- | --- | --- |
| `@nexting/agent-harness` | `packages/harness/` | None (Node.js built-ins only) | None | `@types/node`, `tsx`, `typescript`, `vitest` |
| `@nexting/agent-control-bridge` | `packages/bridge/cc-bridge/` | `@agentclientprotocol/sdk`, `chokidar`, `fzstd`, `https-proxy-agent`, `jsonc-parser`, `smol-toml`, `undici`, `ws`, `yaml` | `node-pty` | `@types/node`, `@types/ws`, `tsx`, `typescript`, `vitest` |
| `@nexting/agent-control-guardian` | `packages/bridge/desktop-bridge/` | None (Node.js built-ins only) | None | `@types/node`, `tsx`, `typescript`, `vitest` |
| `@nexting/agent-control-service` | `packages/relay/` | `pg`, `qrcode-terminal`, `ws` | None | `@types/node`, `@types/pg`, `@types/ws`, `tsx`, `typescript` |
| `@nexting/agent-control-push` | `packages/push/` | `pg` | None | `@types/node`, `@types/pg`, `tsx`, `typescript` |
| `@nexting/mcp` | `packages/mcp/` | `@modelcontextprotocol/sdk`, `zod` | None | `@types/node`, `esbuild`, `typescript`, `vite`, `vitest` |
| `@nexting/agent-control-connect` | `packages/connect/` | None (runs on Cloudflare Workers) | None | `@cloudflare/workers-types`, `@types/node`, `tsx`, `typescript` |
| `@nexting/agent-control-web` | `apps/web/` | None (zero third-party runtime packages in browser bundle) | None | `@types/node`, `@types/ws`, `esbuild`, `playwright`, `tsx`, `typescript`, `ws` |
| `AgentControlLite` (iOS) | `apps/ios/project.yml` | `Highlightr`, `SwiftMath` (SwiftPM); Lucide symbol assets (`docs/licenses/THIRD-PARTY-LUCIDE.txt`) | None | Xcode / XcodeGen (external build tools) |
| `org.nexting.community.android` | `apps/nexting/android/build.gradle.kts` | AndroidX Compose Material 3 and core icons, Activity Compose, Lifecycle, WebKit and ZXing Android Embedded | None | Android Gradle and Compose plugins, JUnit, JSON-java, Web build tools |
| `org.agentcontrol.mobile` (Android, experimental) | `apps/android/build.gradle.kts` | `androidx.browser:browser`, `com.journeyapps:zxing-android-embedded` | None | `com.android.application` Gradle plugin |

## JavaScript Direct Runtime Dependencies

Declared in each subpackage `package.json` (`dependencies` and `optionalDependencies`) and resolved in its checked-in `package-lock.json`:

| Package | Declared range | Resolved version | Scope | Declared license | Consumer |
| --- | --- | --- | --- | --- | --- |
| `@agentclientprotocol/sdk` | `2.16.1` | `2.16.1` | Runtime | Apache-2.0 | `packages/bridge/cc-bridge` |
| `@modelcontextprotocol/sdk` | `1.32.3` | `1.32.3` | Runtime | MIT | `packages/mcp` |
| `chokidar` | `^6.0.1` | `6.0.1` | Runtime | MIT | `packages/bridge/cc-bridge` |
| `fzstd` | `0.1.1` | `0.1.1` | Runtime | MIT | `packages/bridge/cc-bridge` |
| `https-proxy-agent` | `^9.1.0` | `9.1.0` | Runtime | MIT | `packages/bridge/cc-bridge` |
| `jsonc-parser` | `3.3.1` | `3.3.1` | Runtime | MIT | `packages/bridge/cc-bridge` |
| `node-pty` | `^1.1.0` | `1.1.0` | Optional runtime | MIT | `packages/bridge/cc-bridge` |
| `pg` | `8.23.1` / `^8.13.1` | `8.23.1` | Runtime | MIT | `relay`, `push` |
| `qrcode-terminal` | `0.12.0` | `0.12.0` | Runtime | Apache-2.0 (upstream `package.json` `licenses` field and LICENSE; bundles QRCode for JavaScript, Copyright (c) 2009 Kazuhiko Arase, MIT) | `relay` |
| `smol-toml` | `1.9.1` | `1.9.1` | Runtime | BSD-3-Clause | `packages/bridge/cc-bridge` |
| `undici` | `^7.30.5` | `7.30.5` | Runtime | MIT | `packages/bridge/cc-bridge` |
| `ws` | `^8.23.4` | `8.23.4` | Runtime | MIT | `packages/bridge/cc-bridge`, `relay` |
| `yaml` | `2.9.1` | `2.9.1` | Runtime | ISC | `packages/bridge/cc-bridge` |
| `zod` | `^4.1.12` | `4.6.7` | Runtime | MIT | `packages/mcp` |

`packages/harness/`, `packages/bridge/desktop-bridge/`, and `apps/web/` have **zero** runtime dependencies.

## Resolved JavaScript Runtime Lockfile Inventory (Direct + Transitive)

All non-dev packages resolved across `packages/bridge/cc-bridge/package-lock.json`, `packages/relay/package-lock.json`, and `packages/push/package-lock.json`:

| Package | Version | Declared license | Consumer |
| --- | --- | --- | --- |
| `@agentclientprotocol/sdk` | `2.16.1` | Apache-2.0 | `packages/bridge/cc-bridge` |
| `agent-base` | `9.0.0` | MIT | `packages/bridge/cc-bridge` |
| `chokidar` | `6.0.1` | MIT | `packages/bridge/cc-bridge` |
| `debug` | `4.4.3` | MIT | `packages/bridge/cc-bridge` |
| `fzstd` | `0.1.1` | MIT | `packages/bridge/cc-bridge` |
| `https-proxy-agent` | `9.1.0` | MIT | `packages/bridge/cc-bridge` |
| `jsonc-parser` | `3.3.1` | MIT | `packages/bridge/cc-bridge` |
| `ms` | `2.1.3` | MIT | `packages/bridge/cc-bridge` |
| `node-addon-api` | `7.1.1` | MIT (optional) | `packages/bridge/cc-bridge` |
| `node-pty` | `1.1.0` | MIT (optional) | `packages/bridge/cc-bridge` |
| `pg` | `8.23.1` | MIT | `relay`, `push` |
| `pg-cloudflare` | `1.4.1` | MIT (optional) | `relay`, `push` |
| `pg-connection-string` | `2.14.1` | MIT | `relay`, `push` |
| `pg-int8` | `1.0.1` | ISC | `relay`, `push` |
| `pg-pool` | `3.14.0` | MIT | `relay`, `push` |
| `pg-protocol` | `1.16.1` | MIT | `relay`, `push` |
| `pg-types` | `2.2.0` | MIT | `relay`, `push` |
| `pgpass` | `1.0.5` | MIT | `relay`, `push` |
| `postgres-array` | `2.0.0` | MIT | `relay`, `push` |
| `postgres-bytea` | `1.0.1` | MIT | `relay`, `push` |
| `postgres-date` | `1.0.7` | MIT | `relay`, `push` |
| `postgres-interval` | `1.2.0` | MIT | `relay`, `push` |
| `proxy-agent-negotiate` | `1.1.0` | MIT | `packages/bridge/cc-bridge` |
| `qrcode-terminal` | `0.12.0` | Apache-2.0 (upstream `package.json` `licenses` field and LICENSE; bundles QRCode for JavaScript, Copyright (c) 2009 Kazuhiko Arase, MIT) | `relay` |
| `readdirp` | `5.1.1` | MIT | `packages/bridge/cc-bridge` |
| `smol-toml` | `1.9.1` | BSD-3-Clause | `packages/bridge/cc-bridge` |
| `split2` | `4.2.0` | ISC | `relay`, `push` |
| `undici` | `7.30.5` | MIT | `packages/bridge/cc-bridge` |
| `ws` | `8.23.4` | MIT | `packages/bridge/cc-bridge`, `relay` |
| `xtend` | `4.0.2` | MIT | `relay`, `push` |
| `yaml` | `2.9.1` | ISC | `packages/bridge/cc-bridge` |
| `zod` | `4.6.7` | MIT | `packages/bridge/cc-bridge` |

## JavaScript Direct Build and Test Dependencies (`devDependencies`)

Used only during local compilation, typechecking, bundling, and automated testing (never shipped as runtime dependencies):

| Package | Resolved versions | Declared license | Consumers |
| --- | --- | --- | --- |
| `@cloudflare/workers-types` | `5.20261223.1` | MIT OR Apache-2.0 | `packages/connect` |
| `@types/node` | `26.6.12` | MIT | `harness`, `packages/bridge/cc-bridge`, `packages/bridge/desktop-bridge`, `relay`, `push`, `web`, `packages/mcp`, `packages/connect` |
| `@types/pg` | `8.23.1` | MIT | `relay`, `push` |
| `@types/ws` | `8.18.2` | MIT | `packages/bridge/cc-bridge`, `relay`, `web` |
| `esbuild` | `0.28.2` | MIT | `web` (bundles browser and native session script), `packages/mcp` |
| `playwright` | `1.66.1` | Apache-2.0 | `web` (browser test harness) |
| `tsx` | `4.23.16` | MIT | `harness`, `packages/bridge/cc-bridge`, `packages/bridge/desktop-bridge`, `relay`, `push`, `web`, `packages/connect` |
| `typescript` | `7.1.2` | Apache-2.0 | `harness`, `packages/bridge/cc-bridge`, `packages/bridge/desktop-bridge`, `relay`, `push`, `web`, `packages/mcp`, `packages/connect` |
| `vite` | `8.4.6` | MIT | `packages/mcp` (Vitest peer) |
| `vitest` | `5.1.2` | MIT | `harness`, `packages/bridge/cc-bridge`, `packages/bridge/desktop-bridge`, `packages/mcp` |
| `ws` | `8.23.4` | MIT | `web` and the OpenClaw test host in `plugin` |

## iOS Swift Packages and Bundled Assets

Declared in `apps/ios/project.yml` and resolved by Xcode. Used only by the Claude Code paper (`apps/ios/CCDisplay`), the Codex paper (`apps/ios/CodexDisplay`), whose cells the ACP agent paper (`apps/ios/AcpDisplay`) reuses, and the Cursor paper (`apps/ios/CursorDisplay`).

| Package / Asset | Version | Declared license | Bundled third-party content | Consumer |
| --- | --- | --- | --- | --- |
| Highlightr (`raspu/Highlightr`) | `2.3.0` | MIT | `highlight.js`, BSD-3-Clause | `CCMarkdownNSRenderer` and shared Codex/Cursor `PaperMarkdownRenderer` code highlighting |
| SwiftMath (`mgriebling/SwiftMath`) | `1.7.3` | MIT | Math fonts under their own licenses in `mathFonts.bundle` (iosMath MathChat MIT notice plus each font's license file) | `MathRenderer` LaTeX blocks |
| Lucide icons (`Lucide-*.symbolset`) | Vendored assets | ISC (with Feather MIT derivations) | Full notice in [`THIRD-PARTY-LUCIDE.txt`](THIRD-PARTY-LUCIDE.txt), bundled in the iOS app | `apps/ios/Lite` UI iconography |
| Lucide icon paths (`shared/lucide/icons.ts`) | `0.576.0` | ISC (with Feather MIT derivations) | Full notice in [`shared/lucide/LICENSE`](../../shared/lucide/LICENSE) | Icon data for React clients |

## Android Dependencies

Declared in `apps/android/build.gradle.kts` (Lite) and `apps/nexting/android/build.gradle.kts` (Community). The two targets share the scanner and Android Gradle plugin.

| Package / Plugin | Version | Scope | Declared license | Use |
| --- | --- | --- | --- | --- |
| `androidx.compose:compose-bom` | `2026.02.01` | Runtime dependency alignment | Apache-2.0 | Material 3 and Material core icons in Community |
| `androidx.activity:activity-compose` | `1.8.2` | Runtime | Apache-2.0 | Native activity and back navigation |
| `androidx.lifecycle:lifecycle-viewmodel-compose` | `2.9.4` | Runtime | Apache-2.0 | Screen model and lifecycle |
| `androidx.webkit:webkit` | `1.15.0` | Runtime | Apache-2.0 | Origin-scoped messaging and local data cleanup |
| `org.jetbrains.kotlin.plugin.compose` | `2.2.10` | Build plugin | Apache-2.0 | Compose compiler |
| `androidx.browser:browser` | `1.8.0` | Runtime | Apache-2.0 | Opens the session page in a Custom Tab |
| `com.journeyapps:zxing-android-embedded` | `4.3.0` | Runtime | Apache-2.0 | Pairing-code scanner; depends on `com.google.zxing:core` (Apache-2.0) |
| `com.android.application` | `9.2.0` | Build plugin | Apache-2.0 | Android Gradle build plugin |
