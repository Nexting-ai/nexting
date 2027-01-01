#if os(macOS)
    import AppKit
    import Foundation

    /// An installed or running application the voice session may open by name.
    public struct HostVoiceAppEntry: Equatable, Sendable {
        public let bundleId: String
        /// Localized display name first, then the bundle's own names.
        public let names: [String]
        public let url: URL

        public init(bundleId: String, names: [String], url: URL) {
            self.bundleId = bundleId
            self.names = names
            self.url = url
        }
    }

    public enum HostVoiceAppOpenResult: Equatable, Sendable {
        case opened(HostVoiceApp, frontmost: Bool)
        case failed
    }

    public protocol HostVoiceAppLaunching: Sendable {
        func catalog() async -> [HostVoiceAppEntry]
        func open(_ app: HostVoiceAppEntry) async -> HostVoiceAppOpenResult
    }

    public enum HostVoiceApps {
        public static let maximumName = 80

        static func fold(_ text: String) -> String {
            var folded = text.trimmingCharacters(in: .whitespacesAndNewlines)
                .folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
            if folded.hasSuffix(".app") { folded.removeLast(4) }
            return folded
        }

        /// Exact bundle identifier, then an exact name, then a prefix that fits one
        /// application only. Two different applications under one name match nothing.
        public static func resolve(_ query: String, in catalog: [HostVoiceAppEntry]) -> HostVoiceAppEntry? {
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
            guard (1...maximumName).contains(trimmed.count) else { return nil }
            if let match = catalog.first(where: {
                !$0.bundleId.isEmpty && $0.bundleId.compare(trimmed, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
            }) { return match }
            let wanted = fold(trimmed)
            guard !wanted.isEmpty else { return nil }
            // The same application can be listed twice (installed and running).
            var seen = Set<String>()
            let apps = catalog.filter { seen.insert($0.bundleId.isEmpty ? $0.url.path : $0.bundleId).inserted }
            let exact = apps.filter { $0.names.contains { fold($0) == wanted } }
            if !exact.isEmpty { return exact.count == 1 ? exact[0] : nil }
            let prefixed = apps.filter { $0.names.contains { fold($0).hasPrefix(wanted) } }
            return prefixed.count == 1 ? prefixed[0] : nil
        }
    }

    /// NSWorkspace only: no shell, no AppleScript.
    public struct HostLiveVoiceApps: HostVoiceAppLaunching {
        static let frontmostWait: Duration = .seconds(3)

        public init() {}

        public func catalog() async -> [HostVoiceAppEntry] {
            await Task.detached {
                let files = FileManager.default
                // Running applications first, so a name opens the copy already in use.
                var urls = NSWorkspace.shared.runningApplications
                    .filter { $0.activationPolicy == .regular && !$0.isTerminated }.compactMap(\.bundleURL)
                let home = files.homeDirectoryForCurrentUser.appendingPathComponent("Applications", isDirectory: true)
                // Safari ships in the system cryptex; a listing of /Applications leaves it out.
                let folders = [
                    "/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities",
                    "/System/Cryptexes/App/System/Applications",
                ].map { URL(fileURLWithPath: $0, isDirectory: true) } + [home]
                for folder in folders {
                    let found = (try? files.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])) ?? []
                    urls += found.filter { $0.pathExtension == "app" }.sorted { $0.path < $1.path }
                }
                var seen = Set<String>()
                return urls.filter { seen.insert($0.standardizedFileURL.path).inserted }.map(Self.entry)
            }.value
        }

        static func entry(_ url: URL) -> HostVoiceAppEntry {
            let info = Bundle(url: url)?.infoDictionary
            let names = [
                FileManager.default.displayName(atPath: url.path), info?["CFBundleDisplayName"] as? String,
                info?["CFBundleName"] as? String, url.deletingPathExtension().lastPathComponent,
            ].compactMap { $0 }.filter { !$0.isEmpty }
            return HostVoiceAppEntry(bundleId: info?["CFBundleIdentifier"] as? String ?? "", names: names, url: url)
        }

        public func open(_ app: HostVoiceAppEntry) async -> HostVoiceAppOpenResult {
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = true
            guard let running = try? await NSWorkspace.shared.openApplication(at: app.url, configuration: configuration)
            else { return .failed }
            let opened = HostVoiceApp(
                name: running.localizedName ?? app.names.first ?? "", bundleId: running.bundleIdentifier ?? app.bundleId)
            let deadline = ContinuousClock.now + Self.frontmostWait
            while ContinuousClock.now < deadline {
                if NSWorkspace.shared.frontmostApplication?.processIdentifier == running.processIdentifier {
                    return .opened(opened, frontmost: true)
                }
                try? await Task.sleep(for: .milliseconds(50))
            }
            return .opened(opened, frontmost: false)
        }
    }
#endif
