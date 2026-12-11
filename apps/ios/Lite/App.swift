import AVFoundation
import SwiftUI
import VisionKit

@main struct AgentControlLite: App {
    /// APNs token callbacks and notification taps (PushNotifications.swift).
    @UIApplicationDelegateAdaptor(PushAppDelegate.self) private var pushDelegate
    var body: some Scene {
        WindowGroup {
            #if DEBUG
            if let part = CCPaperFixture.part { CCPaperFixtureScreen(part: part).nextingAppearance() }
            else if let part = CodexPaperFixture.part { CodexPaperFixtureScreen(part: part).nextingAppearance() }
            else if let engine = AcpPaperFixture.engine { AcpPaperFixtureScreen(engine: engine).nextingAppearance() }
            else if let part = GrokPaperFixture.part { GrokPaperFixtureScreen(part: part).nextingAppearance() }
            else if let part = CursorPaperFixture.part { CursorPaperFixtureScreen(part: part).nextingAppearance() }
            else { ChatRoot().nextingAppearance() }
            #else
            ChatRoot().nextingAppearance()
            #endif
        }
    }
}

private struct ChatRoot: View {
    @AppStorage("selfhost.sessions.origin.v1") private var savedOrigin = ""
    @State private var pairing = false
    @State private var scanNow = false
    @State private var forgetError = ""
    @State private var connectionID = UUID()
    /// A pairing code opened from the system Camera (app-only link).
    @State private var openedLink: URL?

    private var server: URL? {
        guard let url = URL(string: savedOrigin), url.fragment == nil, SelfHostedSessions.isOrigin(url) else { return nil }
        return url
    }

    var body: some View {
        NativeSessions(url: server, saved: { savedOrigin = $0 }, pair: { scanNow = false; pairing = true },
                       scan: { scanNow = true; pairing = true }, forgetPairing: {
            Task { @MainActor in
                do { try await SessionTransport.forget(); savedOrigin = ""; connectionID = UUID() }
                catch { forgetError = error.localizedDescription; connectionID = UUID() }
            }
        })
            .id(connectionID)
            .alert(L10n.isZh ? "移除配对失败" : "Could not remove pairing", isPresented: Binding(get: { !forgetError.isEmpty }, set: { if !$0 { forgetError = "" } })) { Button("OK") {} } message: { Text(forgetError) }
            .sheet(isPresented: $pairing) {
                ComputerPairing(replacing: server != nil, scanNow: scanNow, openedLink: openedLink) { origin in
                    savedOrigin = origin.absoluteString
                    pairing = false
                    openedLink = nil
                    connectionID = UUID()
                }
            }
            .onOpenURL { url in
                // Only hosted pairing codes use the app's scheme; anything else is ignored.
                guard url.scheme?.lowercased() == HostedPairingCode.scheme, SelfHostedSessions.invitation(url.absoluteString) != nil else { return }
                openedLink = url; scanNow = false; pairing = true
            }
    }
}

private enum Panel: Identifiable {
    case command, link, confirm(URL)
    var id: String {
        switch self { case .command: "command"; case .link: "link"; case .confirm: "confirm" }
    }
}
private enum AfterDismiss { case camera }
private enum CameraResult { case cancelled, unavailable, link, invite(URL) }

private struct ComputerPairing: View {
    let replacing: Bool
    /// Opened from the scan button: go straight to the camera.
    var scanNow = false
    var openedLink: URL? = nil
    let connected: (URL) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var redeeming = false
    @State private var pairingError = ""
    @State private var codeUsedUp = false
    @State private var panel: Panel?
    @State private var afterDismiss: AfterDismiss?
    @State private var scanning = false
    @State private var requestingCamera = false
    @State private var cameraResult: CameraResult = .cancelled
    @State private var cameraUnavailable = false
    @State private var selected: Set<String> = ["cursor"]
    @State private var copied = false
    @State private var pastedURL: URL?
    @State private var typedLink = ""
    @State private var badPaste = false

    private let engines = [("cc", "Claude Code"), ("codex", "Codex"), ("cursor", "Cursor"), ("grok", "Grok Build"), ("opencode", "OpenCode"), ("kimi", "Kimi Code"), ("hermes", "Hermes"), ("openclaw", "OpenClaw"), ("dsh", "DeepSeek Harness"), ("pi", "Pi"), ("antigravity", "Antigravity")]
    private let accent = NextingTheme.accent
    private let canvas = NextingTheme.background
    private var command: String {
        let arguments = engines.map(\.0).filter(selected.contains).joined(separator: ",")
        return "docker compose exec relay node packages/relay/dist/cli.js invite --owner-bundle /data/admin/owner.json --engines " + arguments + " --label phone"
    }
    private func text(_ zh: String, _ en: String) -> String {
        Locale.preferredLanguages.first?.hasPrefix("zh") == true ? zh : en
    }
    private func host(_ url: URL) -> String {
        let origin = SelfHostedSessions.pairingOrigin(url) ?? url
        return (origin.host(percentEncoded: true) ?? "") + (origin.port.map { ":\($0)" } ?? "")
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image("NextingMark").resizable().frame(width: 26, height: 26).accessibilityHidden(true)
                Text(verbatim: "Nexting").font(.title3.weight(.semibold))
                Spacer()
                Button { dismiss() } label: {
                    Image(lucide: "xmark").frame(width: 44, height: 44)
                }.buttonStyle(.plain).accessibilityLabel(text("关闭", "Close"))
            }.padding(.horizontal, 24).frame(height: 56)
            GeometryReader { geometry in
                ScrollView {
                    VStack(spacing: 0) {
                        PairingArtwork(showsScanner: false)
                            .frame(width: min(geometry.size.width * 0.60, 232)).padding(.bottom, 22)
                        Text(text("连接电脑", "Connect a computer"))
                            .font(.largeTitle.bold()).tracking(-1.3)
                        Text(text("电脑上的 Agent 继续工作。\n你可以在手机上看进度、发消息。", "Your agents work on your computer.\nFollow their progress and reply from your phone."))
                            .foregroundStyle(.secondary).padding(.top, 12)
                        Group {
                            VStack(spacing: 0) {
                                HStack {
                                    step(1, text("在电脑终端生成配对码", "Generate a code on your computer"))
                                    Button(text("查看命令", "Command")) { copied = false; present(.command) }
                                        .font(.subheadline.weight(.semibold)).tint(accent).frame(minHeight: 44)
                                }
                                Divider()
                                step(2, text("用手机扫描终端里的二维码", "Scan the QR code in the terminal"))
                            }.padding(.horizontal, 16).padding(.vertical, 4)
                                .background(NextingTheme.surfaceLight, in: RoundedRectangle(cornerRadius: 20)).padding(.top, 26)
                            if cameraUnavailable {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(text("相机暂不可用，可以使用配对链接。", "Camera unavailable. Use a pairing link."))
                                    if AVCaptureDevice.authorizationStatus(for: .video) == .denied,
                                       let settings = URL(string: UIApplication.openSettingsURLString) {
                                        Link(text("打开相机权限设置", "Open camera settings"), destination: settings)
                                    }
                                }.font(.footnote).foregroundStyle(accent).frame(maxWidth: .infinity, alignment: .leading).padding(.top, 10)
                            }
                        }
                    }.multilineTextAlignment(.center).frame(maxWidth: 490).padding(.horizontal, 32).padding(.vertical, 14)
                        .frame(maxWidth: .infinity, minHeight: geometry.size.height)
                }.scrollBounceBehavior(.basedOnSize)
            }
            VStack(spacing: 4) {
                primary(text("扫描二维码", "Scan QR code"), "qrcode.viewfinder") { Task { await startCamera() } }
                    .disabled(requestingCamera)
                Button { openLinkPanel() } label: { Text(text("使用配对链接", "Use a pairing link")).frame(minHeight: 44) }

            }.buttonStyle(.plain).font(.subheadline.weight(.medium)).foregroundStyle(.secondary)
                .frame(maxWidth: 480).padding(.horizontal, 32).padding(.bottom, 10)
        }
        .background(canvas.ignoresSafeArea())
        .sheet(item: $panel, onDismiss: panelClosed) { displayed in
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    switch displayed {
                    case .command: commandPanel
                    case .link: linkPanel
                    case .confirm(let url): confirmPanel(url)
                    }
                }.padding(.horizontal, 24).padding(.top, 30).padding(.bottom, 12)
            }
            .presentationDragIndicator(.visible).presentationCornerRadius(32).presentationBackground(NextingTheme.surfaceLight)
            .presentationDetents(detents(for: displayed)).interactiveDismissDisabled(redeeming)
        }
        .fullScreenCover(isPresented: $scanning, onDismiss: cameraClosed) {
            PairingCamera(chinese: Locale.preferredLanguages.first?.hasPrefix("zh") == true) { result in
                guard scanning else { return }
                cameraResult = result
                scanning = false
            }
        }
        .interactiveDismissDisabled(redeeming)
        .task {
            if let openedLink { present(.confirm(openedLink)) }
            else if scanNow { await startCamera() }
        }
    }

    private func step(_ number: Int, _ title: String) -> some View {
        HStack(spacing: 12) {
            Text(verbatim: String(number)).font(.footnote.monospaced().bold()).foregroundStyle(.secondary)
            Text(title).font(.subheadline).multilineTextAlignment(.leading)
            Spacer(minLength: 0)
        }.frame(minHeight: 48)
    }

    private func detents(for panel: Panel) -> Set<PresentationDetent> {
        switch panel {
        case .command: [.height(455), .large]
        case .link: [.height(280), .large]
        case .confirm: [.height(340), .large]
        }
    }
    private func heading(_ title: String) -> some View {
        HStack {
            Text(title).font(.title2.bold())
            Spacer()
            Button { panel = nil } label: {
                Image(systemName: "xmark.circle.fill").font(.title2).symbolRenderingMode(.hierarchical).foregroundStyle(.secondary)
            }.buttonStyle(.plain).frame(width: 44, height: 44).accessibilityLabel(text("关闭", "Close"))
        }
    }
    private var commandPanel: some View {
        Group {
            heading(text("在电脑上生成配对码", "Generate a pairing code"))
            Text(text("在部署 Nexting 的电脑上，进入 Docker Compose 目录运行这条命令，终端里会显示二维码。", "Run this command in the Nexting Docker Compose directory. A QR code appears in the terminal."))
                .font(.subheadline).foregroundStyle(.secondary)
            ScrollView(.horizontal) {
                HStack(spacing: 7) {
                    ForEach(engines, id: \.0) { engine in
                        Button {
                            if selected.contains(engine.0) {
                                if selected.count > 1 { selected.remove(engine.0) }
                            } else { selected.insert(engine.0) }
                            copied = false
                        } label: {
                            Text(verbatim: engine.1).font(.footnote.weight(.medium)).padding(.horizontal, 12).frame(height: 34)
                                .foregroundStyle(selected.contains(engine.0) ? .white : .secondary)
                                .background(selected.contains(engine.0) ? .black : canvas, in: Capsule())
                        }.buttonStyle(.plain).accessibilityAddTraits(selected.contains(engine.0) ? .isSelected : [])
                    }
                }
            }.scrollIndicators(.hidden)
            VStack(alignment: .leading, spacing: 9) {
                HStack {
                    Text(verbatim: "Terminal").font(.caption.monospaced().bold())
                    Spacer()
                    ShareLink(item: command) { Label(text("分享", "Share"), systemImage: "square.and.arrow.up") }
                    Button {
                        UIPasteboard.general.string = command; copied = true
                    } label: {
                        Label(copied ? text("已复制", "Copied") : text("复制", "Copy"), systemImage: copied ? "checkmark" : "doc.on.doc")
                    }
                }.font(.caption.weight(.semibold)).frame(minHeight: 40)
                Divider().overlay(.white.opacity(0.3))
                Text(verbatim: command).font(.footnote.monospaced()).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }.padding(.horizontal, 16).padding(.bottom, 15).foregroundStyle(.white).tint(.white)
                .background(Color(white: 0.10), in: RoundedRectangle(cornerRadius: 18))
            Text(text("二维码 5 分钟内有效，只能用一次。服务由别人管理时，请对方为你的手机生成邀请。", "The code works once and expires after five minutes. If someone else manages the service, ask them for an invitation."))
                .font(.footnote).foregroundStyle(.secondary)
            primary(text("扫描二维码", "Scan QR code"), "qrcode.viewfinder") { afterDismiss = .camera; panel = nil }
        }
    }
    private var linkPanel: some View {
        Group {
            heading(text("使用配对链接", "Use a pairing link"))
            Text(text("粘贴电脑上生成的一次性配对链接，下一步确认连接地址。", "Paste the one-time pairing link from your computer, then confirm the address."))
                .font(.subheadline).foregroundStyle(.secondary)
            HStack {
                if let pastedURL {
                    Text(verbatim: host(pastedURL) + "/#invite=••••").font(.subheadline).lineLimit(2)
                } else {
                    SecureField(text("配对链接", "Pairing link"), text: $typedLink)
                        .textContentType(nil).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .onSubmit { acceptPasted(typedLink) }
                }
                Spacer()
                if pastedURL != nil || badPaste || !typedLink.isEmpty {
                    Button(text("清除", "Clear")) { pastedURL = nil; badPaste = false; typedLink = "" }
                } else {
                    PasteButton(payloadType: String.self) { values in
                        acceptPasted(values.first ?? "")
                    }.labelStyle(.titleOnly).tint(NextingTheme.textPrimary)
                }
            }.padding(.horizontal, 14).frame(minHeight: 54).background(canvas, in: RoundedRectangle(cornerRadius: 16))
            Text(badPaste ? text("这不是有效的配对链接，请复制电脑上新生成的完整链接。", "Use the complete pairing link newly generated on your computer.")
                 : pastedURL == nil ? text("也可以直接扫描电脑上显示的二维码。", "You can also scan the code shown on your computer.")
                 : text("邀请码已隐藏。", "The invitation code is hidden."))
                .font(.footnote).foregroundStyle(badPaste ? accent : .secondary)
            primary(text("继续", "Continue"), "arrow.right") {
                if pastedURL == nil { acceptPasted(typedLink) }
                if let pastedURL { present(.confirm(pastedURL)) }
            }.disabled(pastedURL == nil && typedLink.isEmpty)
        }
    }
    private func confirmPanel(_ url: URL) -> some View {
        VStack(alignment: .leading, spacing: 15) {
            Text(replacing ? text("更换当前配对？", "Replace current pairing?") : text("连接到这台电脑？", "Connect to this computer?")).font(.title2.bold())
            VStack(alignment: .leading, spacing: 5) {
                Text(text("连接地址", "Address")).font(.caption).foregroundStyle(.secondary)
                Text(verbatim: host(url)).font(.title3.monospaced().weight(.semibold)).textSelection(.enabled)
            }.frame(maxWidth: .infinity, alignment: .leading).padding(16).background(canvas, in: RoundedRectangle(cornerRadius: 18))
            Text(text("手机会通过这个地址连接你的电脑，内容全程加密。\n这次配对只能用一次。之后可以在电脑上撤销这台手机。", "Your phone connects to your computer through this address, end-to-end encrypted.\nThe code works once. You can revoke this phone on the computer later."))
                .font(.subheadline).foregroundStyle(.secondary)
            if !pairingError.isEmpty { Text(pairingError).font(.footnote).foregroundStyle(accent) }
            if codeUsedUp {
                // This code can never work again; the only way forward is a new one.
                primary(text("重新扫描", "Scan again"), "qrcode.viewfinder") { afterDismiss = .camera; panel = nil }
            } else {
            primary(redeeming ? text("正在连接", "Connecting") : text("连接", "Connect"), "arrow.right") {
                guard !redeeming else { return }
                redeeming = true
                Task { @MainActor in
                    defer { redeeming = false }
                    do { connected(try await SessionTransport.pair(url)) }
                    catch {
                        codeUsedUp = error is PairingCodeUnavailable
                        pairingError = error.localizedDescription
                    }
                }
            }.disabled(redeeming)
            }
            Button(text("取消", "Cancel")) { panel = nil }.disabled(redeeming).frame(maxWidth: .infinity, minHeight: 44).tint(.secondary)
        }
    }
    private func primary(_ title: String, _ icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: icon).font(.headline).frame(maxWidth: .infinity, minHeight: 54)
        }.buttonStyle(PairingButton())
    }

    private func present(_ newPanel: Panel) { pairingError = ""; codeUsedUp = false; panel = newPanel }
    private func acceptPasted(_ value: String) {
        pastedURL = SelfHostedSessions.invitation(value)
        badPaste = pastedURL == nil
        typedLink = ""
    }
    private func openLinkPanel() { typedLink = ""; pastedURL = nil; badPaste = false; present(.link) }
    private func panelClosed() {
        let action = afterDismiss
        afterDismiss = nil; typedLink = ""; pastedURL = nil; badPaste = false
        switch action {
        case .camera: Task { await startCamera() }
        case nil: break
        }
    }
    @MainActor private func startCamera() async {
        guard !requestingCamera, !scanning else { return }
        requestingCamera = true
        defer { requestingCamera = false }
        guard DataScannerViewController.isSupported, await AVCaptureDevice.requestAccess(for: .video),
              DataScannerViewController.isAvailable else { cameraUnavailable = true; return }
        guard panel == nil, !redeeming else { return }
        cameraUnavailable = false; cameraResult = .cancelled; scanning = true
    }
    private func cameraClosed() {
        let result = cameraResult
        cameraResult = .cancelled
        switch result {
        case .invite(let url): present(.confirm(url))
        case .link: openLinkPanel()
        case .unavailable: cameraUnavailable = true
        case .cancelled: break
        }
    }
}

private struct PairingButton: ButtonStyle {
    @Environment(\.isEnabled) var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.foregroundStyle(enabled ? NextingTheme.onContrastFill : NextingTheme.textTertiary)
            .background(enabled ? NextingTheme.contrastFill : NextingTheme.surfaceHover, in: Capsule())
            .opacity(configuration.isPressed ? 0.72 : 1)
    }
}

private struct PairingCamera: View {
    let chinese: Bool
    let finish: (CameraResult) -> Void
    @State private var wrongCode = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var sweeping = false

    var body: some View {
        ZStack {
            Scanner(onCode: { value in
                if let url = SelfHostedSessions.invitation(value) { finish(.invite(url)) }
            }, onError: { finish(.unavailable) }, shouldAccept: { value in
                let valid = SelfHostedSessions.invitation(value) != nil
                if !valid { wrongCode = true }
                return valid
            }, usesSystemGuidance: false).ignoresSafeArea()
            GeometryReader { geometry in
                let side = min(geometry.size.width * 0.64, geometry.size.height * 0.44, 300)
                VStack(spacing: 16) {
                    Spacer()
                    Text(chinese ? "对准终端里的二维码" : "Point at the QR code in your terminal").font(.title3.bold())
                    ZStack {
                        Image(systemName: "viewfinder").resizable().fontWeight(.ultraLight).accessibilityHidden(true)
                        Rectangle().fill(.red).frame(height: 2).padding(.horizontal, 12)
                            .offset(y: reduceMotion ? 0 : (sweeping ? side : -side) * 0.32)
                    }.frame(width: side, height: side)
                    Text(wrongCode ? (chinese ? "这不是 Nexting 配对码，请继续扫描终端里的码。" : "Scan a Nexting invitation from your terminal.")
                         : (chinese ? "二维码 5 分钟内有效" : "The code expires in five minutes."))
                        .font(.subheadline).padding(8).background(.black.opacity(0.5), in: Capsule())
                    Spacer()
                }.frame(maxWidth: .infinity).allowsHitTesting(false)
            }
            VStack {
                HStack {
                    Button { finish(.cancelled) } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }
                        .background(.black.opacity(0.5), in: Circle()).accessibilityLabel(chinese ? "关闭" : "Close")
                    Spacer()
                }
                Spacer()
                Button(chinese ? "使用配对链接" : "Use a pairing link") { finish(.link) }
                    .frame(maxWidth: .infinity, minHeight: 50).background(.black.opacity(0.55), in: Capsule())
            }.padding(.horizontal, 24).padding(.vertical, 8)
        }.background(.black).foregroundStyle(.white).preferredColorScheme(.dark)
            .onAppear {
                if !reduceMotion {
                    withAnimation(.easeInOut(duration: 1.5).repeatForever(autoreverses: true)) { sweeping = true }
                }
            }
    }
}
