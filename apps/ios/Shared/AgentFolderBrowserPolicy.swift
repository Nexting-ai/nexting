import Foundation

enum AgentFolderBrowserPolicy {
    enum Banner: Equatable {
        case none
        case cannotOpenFolder
        case bridgeOffline
    }

    /// First paint (`homePath` still unknown, path still empty) is home so
    /// recent projects stay visible even when `listdir` has not succeeded.
    static func isHome(homePath: String?, currentPath: String) -> Bool {
        if let homePath { return currentPath == homePath }
        return currentPath.isEmpty
    }

    static func showRecentProjects(isHome: Bool, recentCount: Int) -> Bool {
        isHome && recentCount > 0
    }

    static func showEmptyFolder(
        listedSuccessfully: Bool,
        isHome: Bool,
        entriesEmpty: Bool
    ) -> Bool {
        listedSuccessfully && !isHome && entriesEmpty
    }

    static func banner(
        listedSuccessfully: Bool,
        hasCachedListing: Bool,
        hasVisibleTree: Bool,
        recentCount: Int,
        isRefreshingPaintedPath: Bool = false
    ) -> Banner {
        if listedSuccessfully || hasCachedListing || isRefreshingPaintedPath {
            return .none
        }
        if hasVisibleTree || recentCount > 0 { return .cannotOpenFolder }
        return .bridgeOffline
    }

    static let recentLimit = 5

    /// Keep a short list of real project directories. Root, temp, and
    /// Xcode scratch paths must not bury the live folder tree.
    static func visibleRecents(_ cwds: [String], limit: Int = recentLimit) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for raw in cwds {
            let path = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !path.isEmpty, isUsableRecent(path), seen.insert(path).inserted else {
                continue
            }
            out.append(path)
            if out.count == limit { break }
        }
        return out
    }

    private static func isUsableRecent(_ path: String) -> Bool {
        if path == "/" { return false }
        let junk = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"]
        if junk.contains(path) { return false }
        if path.contains("/var/folders/") { return false }
        return true
    }
    // MARK: Display

    /// One tappable ancestor above the current folder. `label == nil` is the
    /// user's home folder (the view localizes it).
    struct Crumb: Equatable {
        let label: String?
        let path: String
    }

    /// Two lines for a recent project: what tells it apart, and where it lives.
    struct RecentLabel: Equatable {
        let title: String
        let subtitle: String
    }

    /// Ancestors of `currentPath`, outermost first. Inside home the trail
    /// starts at home; at or outside home it is the absolute chain so the
    /// user can still climb above home (the old ".." row).
    static func breadcrumbs(currentPath: String, homePath: String?) -> [Crumb] {
        guard !currentPath.isEmpty else { return [] }
        let chain = ancestors(currentPath)
        if let homePath, homePath != currentPath, let start = chain.firstIndex(of: homePath) {
            return [Crumb(label: nil, path: homePath)]
                + chain[(start + 1)...].map { Crumb(label: lastComponent($0), path: $0) }
        }
        return chain.map { Crumb(label: lastComponent($0), path: $0) }
    }

    /// Large title for the current folder; `nil` means home (localized by the view).
    static func title(currentPath: String, homePath: String?) -> String? {
        if currentPath.isEmpty || currentPath == homePath { return nil }
        return lastComponent(currentPath)
    }

    /// Recents often share a folder name (git worktrees all end in the repo
    /// name). The shortest path keeps its own name; deeper duplicates are
    /// titled by their parent folder, which is what tells them apart.
    static func recentLabels(_ recents: [String], homePath: String?) -> [RecentLabel] {
        var shortest: [String: String] = [:]
        var counts: [String: Int] = [:]
        for path in recents {
            let name = lastComponent(path)
            counts[name, default: 0] += 1
            if let kept = shortest[name], kept.count <= path.count { continue }
            shortest[name] = path
        }
        return recents.map { path in
            let name = lastComponent(path)
            let parent = parentPath(path)
            if (counts[name] ?? 0) > 1, shortest[name] != path, let parent {
                let where_ = parentPath(parent).map { abbreviate($0, homePath: homePath) }
                return RecentLabel(
                    title: lastComponent(parent),
                    subtitle: [name, where_].compactMap { $0 }.joined(separator: " · "))
            }
            return RecentLabel(
                title: name,
                subtitle: parent.map { abbreviate($0, homePath: homePath) } ?? "")
        }
    }

    static func abbreviate(_ path: String, homePath: String?) -> String {
        guard let homePath, !homePath.isEmpty else { return path }
        if path == homePath { return "~" }
        let sep = separator(homePath)
        if path.hasPrefix(homePath + sep) { return "~" + path.dropFirst(homePath.count) }
        return path
    }

    // Bridges list macOS/Linux ("/") and Windows ("C:\") paths.
    private static func separator(_ path: String) -> String {
        !path.hasPrefix("/") && path.contains("\\") ? "\\" : "/"
    }

    private static func lastComponent(_ path: String) -> String {
        let sep = separator(path)
        let parts = path.components(separatedBy: sep).filter { !$0.isEmpty }
        guard let last = parts.last else { return path }
        return parts.count == 1 && sep == "\\" ? last + sep : last
    }

    private static func parentPath(_ path: String) -> String? {
        let chain = ancestors(path)
        return chain.last
    }

    /// Strict ancestors, root first: "/a/b" → ["/", "/a"]; "C:\\a\\b" → ["C:\\", "C:\\a"].
    private static func ancestors(_ path: String) -> [String] {
        let sep = separator(path)
        let parts = path.components(separatedBy: sep).filter { !$0.isEmpty }
        guard parts.count > (sep == "/" ? 0 : 1) else { return [] }
        var out: [String] = []
        if sep == "/" {
            var acc = ""
            out.append("/")
            for part in parts.dropLast() {
                acc += "/" + part
                out.append(acc)
            }
        } else {
            var acc = parts[0] + sep
            out.append(acc)
            for part in parts.dropFirst().dropLast() {
                acc += (acc.hasSuffix(sep) ? "" : sep) + part
                out.append(acc)
            }
        }
        return out
    }
}
