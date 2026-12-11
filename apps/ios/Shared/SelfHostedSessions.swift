import AVFoundation
#if !NATIVE_SELFHOST
import SafariServices
#endif
import SwiftUI
import VisionKit

/// The host app supplies only its display language. The relay never receives its account or device credentials.
struct SelfHostedSessions: View {
    let chinese: Bool
    var canDismiss = true
    @AppStorage("selfhost.sessions.origin.v1") private var savedOrigin = ""
    @State private var scanning = false
    @State private var scannedCode: String?
    @State private var pasted = ""
    @State private var destination: Destination?
    @State private var proposed: URL?
    @State private var error = ""
    @Environment(\.dismiss) private var dismiss

    private func label(_ en: String, _ zh: String) -> String { chinese ? zh : en }
    var body: some View {
        NavigationStack {
            Form {
                if let url = URL(string: savedOrigin), Self.isOrigin(url) {
                    Section {
                        Button(label("Open conversations", "打开会话")) { destination = Destination(url: url) }
                        Text(url.host ?? savedOrigin).font(.footnote).foregroundStyle(.secondary)
                    }
                }
                Section {
                    Button(label("Scan pairing code", "扫描配对码")) {
                        Task { await startScanner() }
                    }
                    SecureField(label("Or paste a pairing link", "或粘贴配对链接"), text: $pasted)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                    Button(label("Connect", "连接")) { receive(pasted); pasted = "" }.disabled(pasted.isEmpty)
                } footer: {
                    Text(label("Use the pairing code shown on your computer.", "使用电脑上显示的配对码。"))
                }
                if !error.isEmpty { Text(error).foregroundStyle(.red) }
            }
            .navigationTitle(label("Self-hosted sessions", "自建服务器会话"))
            .toolbar { if canDismiss { ToolbarItem(placement: .cancellationAction) { Button(label("Close", "关闭")) { dismiss() } } } }
        }
        .sheet(isPresented: $scanning, onDismiss: {
            if let code = scannedCode { scannedCode = nil; receive(code) }
        }) {
            Scanner(onCode: { scannedCode = $0; scanning = false }, onError: scannerFailed)
        }
        #if NATIVE_SELFHOST
        .fullScreenCover(item: $destination) { NativeSessions(url: $0.url, saved: { savedOrigin = $0 }, pair: { destination = nil }, closeWorkspace: { destination = nil }) }
        #else
        .fullScreenCover(item: $destination) { SessionBrowser(url: $0.url).ignoresSafeArea() }
        #endif
        .alert(label("Connect to this computer?", "连接到这台电脑？"), isPresented: Binding(
            get: { proposed != nil }, set: { if !$0 { proposed = nil } }
        ), presenting: proposed) { url in
            Button(label("Connect", "连接")) {
                #if !NATIVE_SELFHOST
                savedOrigin = url.absoluteString.components(separatedBy: "#")[0]
                #endif
                destination = Destination(url: url)
            }
            Button(label("Cancel", "取消"), role: .cancel) {}
        } message: { url in
            let origin = Self.pairingOrigin(url) ?? url
            Text(verbatim: origin.host(percentEncoded: true).map { $0 + (origin.port.map { ":\($0)" } ?? "") } ?? "")
        }
    }

    /// The hosted open-source relay this build was made for (`NACHostedHost`
    /// in Info.plist, from the `NAC_HOSTED_HOST` build setting). Empty: none.
    static let hostedHost: String = {
        let value = Bundle.main.object(forInfoDictionaryKey: "NACHostedHost") as? String ?? ""
        return value.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ". "))
    }()

    /// Parent name of the stable computer addresses this build accepts
    /// (`NACTunnelZone`, from `NAC_TUNNEL_ZONE`). Empty: none.
    static let tunnelZone: String = {
        let value = Bundle.main.object(forInfoDictionaryKey: "NACTunnelZone") as? String ?? ""
        return value.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ". "))
    }()

    /// The relay origin a pairing link connects to.
    static func pairingOrigin(_ url: URL) -> URL? {
        if let hosted = HostedPairingCode.parse(url) { return hosted.origin }
        guard invitation(url.absoluteString) != nil, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        parts.fragment = nil
        return parts.url
    }

    static func isOrigin(_ url: URL, hostedHost: String = hostedHost, tunnelZone: String = tunnelZone) -> Bool {
        guard let c = URLComponents(url: url, resolvingAgainstBaseURL: false),
              c.scheme == "https", let host = c.host, !host.isEmpty, c.user == nil, c.password == nil,
              c.query == nil, c.path == "/" || c.path.isEmpty else { return false }
        let name = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        // Nexting's own product hosts are refused even when a build names one
        // as its hosted relay.
        let reserved = ["nexting.ai", "pinclaw.ai"].flatMap { [$0, "api." + $0, "bridge." + $0, "media." + $0] }
        if reserved.contains(name) { return false }
        // Other Nexting names only for the exact hosted relay.
        if !hostedHost.isEmpty && name == hostedHost { return true }
        // A computer address from the connect service: one label, nothing deeper.
        if !tunnelZone.isEmpty && name.hasSuffix("." + tunnelZone) {
            let label = name.dropLast(tunnelZone.count + 1)
            return label.range(of: #"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$"#, options: .regularExpression) != nil
        }
        return !["nexting.ai", "pinclaw.ai"].contains { name == $0 || name.hasSuffix("." + $0) }
    }

    /// A self-hosted `https://…/#invite=` link or a hosted app-only
    /// `nexting-agent-control-oss://pair?v2=` code.
    static func invitation(_ text: String) -> URL? {
        guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)) else { return nil }
        if url.scheme?.lowercased() == HostedPairingCode.scheme { return HostedPairingCode.parse(url) == nil ? nil : url }
        guard isOrigin(url), let fragment = url.fragment, fragment.utf8.count == 50,
              fragment.range(of: #"^invite=[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil else { return nil }
        return url
    }

    private func receive(_ text: String) {
        scanning = false
        guard let url = Self.invitation(text) else {
            error = label("Scan a fresh pairing code from your computer.", "请扫描电脑上新生成的配对码。"); return
        }
        #if !NATIVE_SELFHOST
        // The browser path cannot carry a hosted code's secret safely.
        if HostedPairingCode.parse(url) != nil {
            error = label("Open this code in Nexting Open Source.", "请用 Nexting 开源版打开这个配对码。"); return
        }
        #endif
        error = ""; proposed = url
    }
    @MainActor private func startScanner() async {
        guard DataScannerViewController.isSupported, await AVCaptureDevice.requestAccess(for: .video),
              DataScannerViewController.isAvailable else { scannerFailed(); return }
        scanning = true
    }
    private func scannerFailed() {
        scanning = false
        error = label("Camera unavailable. Allow camera access or paste a pairing link.", "相机暂不可用。请允许使用相机，或粘贴配对链接。")
    }
}
struct Destination: Identifiable { let id = UUID(); let url: URL }

#if !NATIVE_SELFHOST
struct SessionBrowser: UIViewControllerRepresentable {
    let url: URL
    @Environment(\.dismiss) var dismiss
    func makeCoordinator() -> Coordinator { Coordinator { dismiss() } }
    func makeUIViewController(context: Context) -> SFSafariViewController {
        let view = SFSafariViewController(url: url)
        view.delegate = context.coordinator
        return view
    }
    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
    final class Coordinator: NSObject, SFSafariViewControllerDelegate {
        let close: () -> Void
        init(close: @escaping () -> Void) { self.close = close }
        func safariViewControllerDidFinish(_ controller: SFSafariViewController) { close() }
    }
}

#endif

struct Scanner: UIViewControllerRepresentable {
    let onCode: (String) -> Void
    let onError: () -> Void
    var shouldAccept: (String) -> Bool = { _ in true }
    var usesSystemGuidance = true
    func makeCoordinator() -> Coordinator { Coordinator(onCode, onError, shouldAccept) }
    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
                                               isGuidanceEnabled: usesSystemGuidance, isHighlightingEnabled: usesSystemGuidance)
        scanner.delegate = context.coordinator
        do { try scanner.startScanning() } catch { DispatchQueue.main.async { onError() } }
        return scanner
    }
    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {}
    static func dismantleUIViewController(_ controller: DataScannerViewController, coordinator: Coordinator) { controller.stopScanning() }
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let accept: (String) -> Void
        let failed: () -> Void
        var received = false
        let shouldAccept: (String) -> Bool
        init(_ accept: @escaping (String) -> Void, _ failed: @escaping () -> Void, _ shouldAccept: @escaping (String) -> Bool) {
            self.accept = accept; self.failed = failed; self.shouldAccept = shouldAccept
        }
        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            guard !received else { return }
            for case let .barcode(code) in items {
                guard let text = code.payloadStringValue, shouldAccept(text) else { continue }
                received = true
                scanner.stopScanning()
                accept(text)
                return
            }
        }
        func dataScanner(_ scanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) { failed() }
    }
}
