import Foundation

/// One page of a v2 directory listing (`ls` / `lsResult`).
public struct RemoteFilePage: Equatable, Sendable {
    public let path: String
    public let entries: [RemoteFileEntry]
    public let offset: Int
    public let total: Int

    public init(path: String, entries: [RemoteFileEntry], offset: Int, total: Int) {
        self.path = path
        self.entries = entries
        self.offset = offset
        self.total = total
    }

    public var nextOffset: Int? {
        let next = offset + entries.count
        return next < total && !entries.isEmpty ? next : nil
    }
}

/// One page of a recursive enumeration (`scan` / `scanResult`).
public struct RemoteFileScanPage: Equatable, Sendable {
    public let items: [RemoteFileScanItem]
    public let offset: Int
    public let total: Int

    public init(items: [RemoteFileScanItem], offset: Int, total: Int) {
        self.items = items
        self.offset = offset
        self.total = total
    }

    public var nextOffset: Int? {
        let next = offset + items.count
        return next < total && !items.isEmpty ? next : nil
    }
}

/// A failed file operation. `failedNames` lists per-item failures of `delete`.
public struct RemoteFileOperationError: Error, Equatable, Sendable {
    public let reason: RemoteFileTransferFailure
    public let failedNames: [String]

    public init(reason: RemoteFileTransferFailure, failedNames: [String] = []) {
        self.reason = reason
        self.failedNames = failedNames
    }
}

/// A readable source file and the attributes a resume compares against.
public struct RemoteFileSourceInfo: Equatable, Sendable {
    public let url: URL
    public let size: UInt64
    public let modifiedMs: Int64
}

/// A mounted volume candidate for the virtual root.
public struct RemoteFileVolume: Equatable, Sendable {
    public let url: URL
    public let name: String
    public let isReadOnly: Bool

    public init(url: URL, name: String, isReadOnly: Bool) {
        self.url = url
        self.name = name
        self.isReadOnly = isReadOnly
    }
}

/// File operations behind both panes and the v2 host. Paths are absolute
/// POSIX strings; `""` is the virtual root ("此电脑"), which is read-only.
/// Every method may block on disk and should run off the main actor.
public protocol RemoteFileSystemServing: Sendable {
    func list(path: String, offset: Int) throws -> RemoteFilePage
    /// Creates exactly `name` under `parent`; `exists` when taken. Returns the name.
    func makeDirectory(in parent: String, name: String) throws -> String
    /// Same-parent rename; `exists` when `to` is taken.
    func rename(in parent: String, from: String, to: String) throws
    /// Recursive, permanent (not Trash). Throws `RemoteFileOperationError` with failed names.
    func delete(paths: [String]) throws
    func existingNames(in directory: String, names: [String]) throws -> [String]
    func scan(path: String, offset: Int) throws -> RemoteFileScanPage
    func readableFile(_ path: String) throws -> RemoteFileSourceInfo
    /// Resolves (and creates intermediate directories for) a receive target.
    /// `dest == nil` uses the default receive directory. Returns the directory
    /// that will contain `rel.last` (for a directory put: its parent).
    func receiveDirectory(dest: String?, rel: [String]) throws -> URL
    /// Paths that may never be deleted or renamed (virtual-root targets).
    func rootTargets() -> [String]
}

/// Classifies a permission failure: a refusal after a long wait means the
/// macOS consent prompt is still on screen (`permission_pending`).
public enum RemoteFilePermissionProbe {
    public static let pendingThreshold: TimeInterval = 2

    public static func classify(
        _ failure: RemoteFileTransferFailure, elapsed: TimeInterval, threshold: TimeInterval = pendingThreshold
    ) -> RemoteFileTransferFailure {
        failure == .permissionDenied && elapsed > threshold ? .permissionPending : failure
    }

    /// Runs `body`, mapping thrown errors to a failure reason and applying `classify`.
    public static func measure<T>(
        threshold: TimeInterval = pendingThreshold,
        now: () -> Date = Date.init,
        _ body: () throws -> T
    ) throws -> T {
        let started = now()
        do {
            return try body()
        } catch let error as RemoteFileOperationError {
            throw RemoteFileOperationError(
                reason: classify(error.reason, elapsed: now().timeIntervalSince(started), threshold: threshold),
                failedNames: error.failedNames)
        } catch {
            let reason = (error as? RemoteFileTransferFailure) ?? RemoteFileSystemBrowser.failure(for: error)
            throw classify(reason, elapsed: now().timeIntervalSince(started), threshold: threshold)
        }
    }
}

/// The local disk. Hosts serve it over v2; controllers browse their own
/// pane with it and receive downloads through it.
public final class RemoteLocalFileSystem: RemoteFileSystemServing, @unchecked Sendable {
    /// Names of in-flight receive files, hidden from listings and scans.
    public static let partialPrefix = ".nexting-"
    public static let partialSuffix = ".part"
    static let cacheLifetime: TimeInterval = 30

    private let home: URL
    private let volumes: @Sendable () -> [RemoteFileVolume]
    private let rootVolumeName: @Sendable () -> String?
    private let defaultReceive: @Sendable () -> URL
    private let pendingThreshold: TimeInterval
    private let lock = NSLock()
    private var listCache: (path: String, at: Date, entries: [RemoteFileEntry])?
    private var scanCache: (path: String, at: Date, items: [RemoteFileScanItem])?

    public init(
        home: URL = RemoteLocalFileSystem.currentUserHome,
        defaultReceiveDirectory: @escaping @Sendable () -> URL,
        volumes: @escaping @Sendable () -> [RemoteFileVolume] = RemoteLocalFileSystem.mountedVolumes,
        rootVolumeName: @escaping @Sendable () -> String? = RemoteLocalFileSystem.systemRootVolumeName,
        pendingThreshold: TimeInterval = RemoteFilePermissionProbe.pendingThreshold
    ) {
        self.home = home
        self.defaultReceive = defaultReceiveDirectory
        self.volumes = volumes
        self.rootVolumeName = rootVolumeName
        self.pendingThreshold = pendingThreshold
    }

    public var defaultReceiveDirectory: URL { defaultReceive() }

    /// `homeDirectoryForCurrentUser` is macOS-only; iOS controllers use the app home.
    public static var currentUserHome: URL {
        #if os(macOS)
        FileManager.default.homeDirectoryForCurrentUser
        #else
        URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
        #endif
    }

    public static let mountedVolumes: @Sendable () -> [RemoteFileVolume] = {
        #if os(macOS)
        let keys: [URLResourceKey] = [.volumeNameKey, .volumeIsReadOnlyKey]
        let urls = FileManager.default.mountedVolumeURLs(includingResourceValuesForKeys: keys, options: [.skipHiddenVolumes]) ?? []
        return urls.compactMap { url in
            let values = try? url.resourceValues(forKeys: Set(keys))
            return RemoteFileVolume(
                url: url, name: values?.volumeName ?? url.lastPathComponent, isReadOnly: values?.volumeIsReadOnly ?? true)
        }
        #else
        return []
        #endif
    }

    public static let systemRootVolumeName: @Sendable () -> String? = {
        try? URL(fileURLWithPath: "/").resourceValues(forKeys: [.volumeNameKey]).volumeName
    }

    // MARK: Virtual root

    static let homeFolders: [(RemoteFileRootKind, String)] = [
        (.desktop, "Desktop"), (.downloads, "Downloads"), (.documents, "Documents"),
        (.pictures, "Pictures"), (.music, "Music"), (.movies, "Movies"),
    ]

    /// 桌面, 下载, 文稿, 图片, 音乐, 影片, the root volume, then writable
    /// external volumes. Missing folders, read-only volumes, system data
    /// volumes and duplicates are skipped.
    public func virtualRootEntries() -> [RemoteFileEntry] {
        let manager = FileManager.default
        var seen = Set<String>()
        var entries: [RemoteFileEntry] = []
        func add(_ url: URL, name: String, kind: RemoteFileRootKind) {
            var isDirectory: ObjCBool = false
            guard manager.fileExists(atPath: url.path, isDirectory: &isDirectory), isDirectory.boolValue else { return }
            let resolved = url.resolvingSymlinksInPath().standardizedFileURL.path
            guard seen.insert(resolved).inserted else { return }
            let safeName = RemoteFileNaming.isValidWireName(name) ? name : RemoteFileNaming.sanitized(name, fallback: "Volume")
            entries.append(.init(
                name: safeName, isDirectory: true, size: 0, modifiedMs: Self.modifiedMs(url), kind: kind,
                target: url.standardizedFileURL.path))
        }
        for (kind, folder) in Self.homeFolders {
            add(home.appendingPathComponent(folder, isDirectory: true), name: folder, kind: kind)
        }
        let rootName = rootVolumeName().flatMap { $0.isEmpty ? nil : $0 } ?? "Macintosh HD"
        add(URL(fileURLWithPath: "/"), name: rootName, kind: .volume)
        for volume in volumes() {
            let path = volume.url.standardizedFileURL.path
            guard !volume.isReadOnly, path != "/", !path.hasPrefix("/System/Volumes/"), path != "/System/Volumes" else {
                continue
            }
            add(volume.url, name: volume.name, kind: .volume)
        }
        return entries
    }

    public func rootTargets() -> [String] {
        virtualRootEntries().compactMap(\.target)
    }

    /// Top-level system directories that are never deleted or renamed.
    static let protectedSystemPaths = [
        "/", "/Volumes", "/Users", "/System", "/Library", "/Applications", "/private", "/usr", "/bin",
        "/sbin", "/etc", "/var", "/tmp", "/opt", "/cores", "/dev",
    ]

    /// Lower-cased paths delete/rename refuse (`forbidden`): system
    /// directories, the home folder, every virtual-root target and mounted
    /// volume root, and all of their ancestors. Each base is added both as
    /// given and symlink-resolved; lower case covers case-insensitive volumes.
    public func protectedPaths() -> Set<String> {
        var bases = Self.protectedSystemPaths.map { URL(fileURLWithPath: $0) }
        bases += Self.forbiddenWriteRoots.map { URL(fileURLWithPath: $0) }
        bases += Self.forbiddenHomeWriteSubpaths.map { home.appendingPathComponent($0) }
        bases.append(home)
        bases += rootTargets().map { URL(fileURLWithPath: $0) }
        bases += volumes().map(\.url)
        var protected = Set<String>()
        for base in bases {
            for form in [base.standardizedFileURL, base.resolvingSymlinksInPath().standardizedFileURL] {
                var path = form.path
                while true {
                    protected.insert(path.lowercased())
                    let parent = RemoteFilePath.parent(of: path)
                    guard !parent.isEmpty, parent != path else { break }
                    path = parent
                }
            }
        }
        return protected
    }

    /// `target` = resolved parent + final name (a final symlink is the link itself).
    static func isProtected(_ target: URL, in protected: Set<String>) -> Bool {
        protected.contains(target.standardizedFileURL.path.lowercased())
    }

    // MARK: Write guard

    /// System trees no transfer or file operation writes into. Both the
    /// `/private` and the short form are listed because
    /// `resolvingSymlinksInPath` strips `/private`.
    static let forbiddenWriteRoots = [
        "/System", "/Library", "/usr", "/bin", "/sbin", "/etc", "/private/etc", "/var/db", "/private/var/db",
        "/dev", "/cores", "/Users/Shared/Nexting", RemoteProductIdentity.sharedDirectoryPath,
    ]

    /// User-home directories that remote file writes/renames/deletes always refuse
    /// (credentials, persistence LaunchAgents, and the app's own state). A build with
    /// its own identity also leaves the official app's folders alone.
    static let forbiddenHomeWriteSubpaths = [
        ".ssh", ".nexting", RemoteProductIdentity.stateDirectoryName,
        "Library/LaunchAgents", "Library/LaunchDaemons", "Library/Keychains",
        "Library/Cookies", "Library/Application Support/Nexting",
        "Library/Application Support/" + RemoteProductIdentity.applicationSupportName,
    ]

    /// Shell startup files directly inside `home` that remote writes/deletes/renames refuse.
    static let forbiddenHomeShellFiles: Set<String> = [
        ".zshrc", ".zprofile", ".zshenv", ".bashrc", ".bash_profile", ".profile",
    ]

    /// Credential directories that remote file reads/listings/scans always refuse.
    static let forbiddenReadRoots = [
        "/Users/Shared/Nexting/remote-host", RemoteProductIdentity.sharedDirectoryPath + "/remote-host",
    ]

    static let forbiddenHomeReadSubpaths = [
        ".ssh", "Library/Keychains",
    ]

    /// Signed code bundles: writing inside one breaks its code-signature seal.
    static let codeBundleExtensions: Set<String> = [
        "app", "appex", "framework", "bundle", "plugin", "xpc", "kext", "systemextension", "dext",
    ]

    private static func homeVariants(_ home: URL) -> [URL] {
        let std = home.standardizedFileURL
        let resolved = home.resolvingSymlinksInPath().standardizedFileURL
        return std.path == resolved.path ? [std] : [std, resolved]
    }

    /// `true` when files may not be created, renamed or deleted directly in
    /// `directory`: system trees, credential/persistence directories, the inside
    /// of any code bundle under `/Applications` or `~/Applications`, and the
    /// inside of the running app's own bundle wherever it lives. Writing a
    /// received file into `Nexting.app/Contents` breaks the app's signature.
    /// Checked on the given and symlink-resolved path, case-insensitively.
    public static func isForbiddenWriteDirectory(
        _ directory: URL, home: URL = currentUserHome, ownBundle: URL? = Bundle.main.bundleURL
    ) -> Bool {
        let forms = [directory.standardizedFileURL, directory.resolvingSymlinksInPath().standardizedFileURL]
        let homes = homeVariants(home)
        let homeForbidden = homes.flatMap { base in
            forbiddenHomeWriteSubpaths.map { base.appendingPathComponent($0).standardizedFileURL.path }
        }
        let appRoots = ["/Applications"] + homes.map { $0.appendingPathComponent("Applications").standardizedFileURL.path }
        let own = ownBundle.map { $0.resolvingSymlinksInPath().standardizedFileURL.path }
            .flatMap { $0.lowercased().hasSuffix(".app") ? $0 : nil }
        for form in forms {
            let path = form.path
            if forbiddenWriteRoots.contains(where: { isWithin(path, $0) }) { return true }
            if homeForbidden.contains(where: { isWithin(path, $0) }) { return true }
            if let own, isWithin(path, own) { return true }
            if appRoots.contains(where: { isWithin(path, $0) }),
                form.pathComponents.contains(where: { codeBundleExtensions.contains(($0 as NSString).pathExtension.lowercased()) })
            {
                return true
            }
        }
        return false
    }

    /// `true` when a file or directory target may not be written, renamed or deleted:
    /// every forbidden write directory plus direct home shell startup files.
    public static func isForbiddenWriteTarget(
        _ target: URL, home: URL = currentUserHome, ownBundle: URL? = Bundle.main.bundleURL
    ) -> Bool {
        if isForbiddenWriteDirectory(target, home: home, ownBundle: ownBundle) { return true }
        let forms = [target.standardizedFileURL, target.resolvingSymlinksInPath().standardizedFileURL]
        let shellPaths = Set(homeVariants(home).flatMap { base in
            forbiddenHomeShellFiles.map { base.appendingPathComponent($0).standardizedFileURL.path.lowercased() }
        })
        return forms.contains { shellPaths.contains($0.path.lowercased()) }
    }

    /// `true` when a path may never be read, listed or scanned remotely
    /// (host private keys, Keychains, and SSH keys).
    public static func isForbiddenReadPath(
        _ target: URL, home: URL = currentUserHome
    ) -> Bool {
        let forms = [target.standardizedFileURL, target.resolvingSymlinksInPath().standardizedFileURL]
        let homeForbidden = homeVariants(home).flatMap { base in
            forbiddenHomeReadSubpaths.map { base.appendingPathComponent($0).standardizedFileURL.path }
        }
        for form in forms {
            let path = form.path
            if forbiddenReadRoots.contains(where: { isWithin(path, $0) }) { return true }
            if homeForbidden.contains(where: { isWithin(path, $0) }) { return true }
        }
        return false
    }

    static func isWithin(_ path: String, _ root: String) -> Bool {
        let path = path.lowercased()
        let root = root.lowercased()
        return path == root || path.hasPrefix(root + "/")
    }

    private func guardWritable(_ directory: URL) throws {
        if Self.isForbiddenWriteDirectory(directory, home: home) { throw RemoteFileTransferFailure.forbidden }
    }

    private func guardWritableTarget(_ target: URL) throws {
        if Self.isForbiddenWriteTarget(target, home: home) { throw RemoteFileTransferFailure.forbidden }
    }

    private func guardReadable(_ target: URL) throws {
        if Self.isForbiddenReadPath(target, home: home) { throw RemoteFileTransferFailure.forbidden }
    }

    // MARK: Path rules

    /// Absolute, no `..`, symlinks resolved. `""` is the virtual root and
    /// never resolves (callers decide between listing and `forbidden`).
    public func resolve(_ path: String) throws -> URL {
        guard !path.isEmpty else { throw RemoteFileTransferFailure.forbidden }
        guard RemoteFilePath.isValidWirePath(path) else { throw RemoteFileTransferFailure.invalidName }
        guard !path.split(separator: "/").contains("..") else { throw RemoteFileTransferFailure.forbidden }
        let resolved = URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL
        guard resolved.path.hasPrefix("/"), !resolved.pathComponents.contains("..") else {
            throw RemoteFileTransferFailure.forbidden
        }
        return resolved
    }

    private func existingDirectory(_ path: String) throws -> URL {
        let url = try resolve(path)
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory) else {
            throw RemoteFileTransferFailure.notFound
        }
        guard isDirectory.boolValue else { throw RemoteFileTransferFailure.notFound }
        return url
    }

    /// Entry exists without following a final symlink.
    static func entryExists(_ url: URL) -> Bool {
        (try? FileManager.default.attributesOfItem(atPath: url.path)) != nil
    }

    private func measured<T>(_ body: () throws -> T) throws -> T {
        try RemoteFilePermissionProbe.measure(threshold: pendingThreshold, body)
    }

    // MARK: Listing

    public func list(path: String, offset: Int) throws -> RemoteFilePage {
        guard offset >= 0 else { throw RemoteFileTransferFailure.protocolError }
        if path.isEmpty {
            let entries = virtualRootEntries()
            return .init(path: "", entries: Array(entries.dropFirst(offset)), offset: offset, total: entries.count)
        }
        let entries: [RemoteFileEntry]
        if offset > 0, let cached = cached(list: path) {
            entries = cached
        } else {
            entries = try measured { try readDirectory(path) }
            lock.withLock { listCache = (path, Date(), entries) }
        }
        let page = Self.page(entries, offset: offset) { Self.jsonCost($0.name) + 96 + ($0.target.map(Self.jsonCost) ?? 0) }
        return .init(path: path, entries: page, offset: offset, total: entries.count)
    }

    private func cached(list path: String) -> [RemoteFileEntry]? {
        lock.withLock {
            guard let cache = listCache, cache.path == path, Date().timeIntervalSince(cache.at) < Self.cacheLifetime
            else { return nil }
            return cache.entries
        }
    }

    private func readDirectory(_ path: String) throws -> [RemoteFileEntry] {
        let directory = try existingDirectory(path)
        try guardReadable(directory)
        let keys: [URLResourceKey] = [
            .isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey, .contentModificationDateKey,
        ]
        let contents = try FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])
        var entries: [RemoteFileEntry] = []
        for url in contents {
            if Self.isForbiddenReadPath(url, home: home) { continue }
            let name = url.lastPathComponent
            guard RemoteFileNaming.isValidWireName(name), !name.hasPrefix("."),
                var values = try? url.resourceValues(forKeys: Set(keys))
            else { continue }
            if values.isSymbolicLink == true {
                // Shown as what it points to; browsing follows it.
                let resolved = url.resolvingSymlinksInPath()
                if Self.isForbiddenReadPath(resolved, home: home) { continue }
                guard let target = try? resolved.resourceValues(forKeys: Set(keys)) else { continue }
                values = target
            }
            let isDir = values.isDirectory == true
            guard isDir || values.isRegularFile == true else { continue }
            entries.append(.init(
                name: name, isDirectory: isDir, size: isDir ? 0 : UInt64(max(0, values.fileSize ?? 0)),
                modifiedMs: Self.milliseconds(values.contentModificationDate)))
        }
        entries.sort {
            if $0.isDirectory != $1.isDirectory { return $0.isDirectory }
            return $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
        return entries
    }

    // MARK: Mutations

    public func makeDirectory(in parent: String, name: String) throws -> String {
        try measured {
            guard RemoteFileNaming.isValidWireName(name) else { throw RemoteFileTransferFailure.invalidName }
            let directory = try existingDirectory(parent)
            try guardWritable(directory)
            let target = directory.appendingPathComponent(name, isDirectory: true)
            try guardWritableTarget(target)
            guard !Self.entryExists(target) else { throw RemoteFileTransferFailure.exists }
            try FileManager.default.createDirectory(at: target, withIntermediateDirectories: false)
            invalidateCaches()
            return name
        }
    }

    public func rename(in parent: String, from: String, to: String) throws {
        try measured {
            guard RemoteFileNaming.isValidWireName(from), RemoteFileNaming.isValidWireName(to) else {
                throw RemoteFileTransferFailure.invalidName
            }
            let directory = try existingDirectory(parent)
            try guardWritable(directory)
            let source = directory.appendingPathComponent(from)
            let target = directory.appendingPathComponent(to)
            try guardWritableTarget(source)
            try guardWritableTarget(target)
            guard !Self.isProtected(source, in: protectedPaths()) else { throw RemoteFileTransferFailure.forbidden }
            guard Self.entryExists(source) else { throw RemoteFileTransferFailure.notFound }
            if from == to { return }
            // A case-only rename on a case-insensitive volume names the same item.
            if Self.entryExists(target), !Self.sameItem(source, target) { throw RemoteFileTransferFailure.exists }
            try FileManager.default.moveItem(at: source, to: target)
            invalidateCaches()
        }
    }

    public func delete(paths: [String]) throws {
        let protected = protectedPaths()
        var failed: [String] = []
        var firstReason: RemoteFileTransferFailure?
        for path in paths {
            let name = RemoteFilePath.lastComponent(of: path)
            do {
                try measured {
                    guard RemoteFileNaming.isValidWireName(name) else { throw RemoteFileTransferFailure.forbidden }
                    // Resolve the parent only: deleting a symlink removes the link.
                    let parent = try existingDirectory(RemoteFilePath.parent(of: path))
                    try guardWritable(parent)
                    let target = parent.appendingPathComponent(name)
                    try guardWritableTarget(target)
                    guard !Self.isProtected(target, in: protected) else { throw RemoteFileTransferFailure.forbidden }
                    guard Self.entryExists(target) else { throw RemoteFileTransferFailure.notFound }
                    try FileManager.default.removeItem(at: target)
                }
            } catch {
                failed.append(name)
                if firstReason == nil { firstReason = Self.reason(error) }
            }
        }
        invalidateCaches()
        if let firstReason { throw RemoteFileOperationError(reason: firstReason, failedNames: failed) }
    }

    public func existingNames(in directory: String, names: [String]) throws -> [String] {
        try measured {
            let base = try existingDirectory(directory)
            try guardReadable(base)
            return names.filter {
                RemoteFileNaming.isValidWireName($0)
                    && !Self.isForbiddenReadPath(base.appendingPathComponent($0), home: home)
                    && Self.entryExists(base.appendingPathComponent($0))
            }
        }
    }

    // MARK: Scan

    public func scan(path: String, offset: Int) throws -> RemoteFileScanPage {
        guard offset >= 0 else { throw RemoteFileTransferFailure.protocolError }
        let items: [RemoteFileScanItem]
        if offset > 0, let cached = cached(scan: path) {
            items = cached
        } else {
            items = try measured {
                let url = try resolve(path)
                try guardReadable(url)
                var name = RemoteFilePath.lastComponent(of: path)
                if !RemoteFileNaming.isValidWireName(name) { name = rootVolumeName() ?? "Macintosh HD" }
                return try Self.enumerate(url, name: name, home: home).map(\.item)
            }
            lock.withLock { scanCache = (path, Date(), items) }
        }
        let page = Self.page(items, offset: offset) { item in item.rel.reduce(64) { $0 + Self.jsonCost($1) + 3 } }
        return .init(items: page, offset: offset, total: items.count)
    }

    private func cached(scan path: String) -> [RemoteFileScanItem]? {
        lock.withLock {
            guard let cache = scanCache, cache.path == path, Date().timeIntervalSince(cache.at) < Self.cacheLifetime
            else { return nil }
            return cache.items
        }
    }

    /// Recursive enumeration of `url` named `name`: the item itself first,
    /// then descendants (hidden files included, symlinks and in-flight
    /// receive files skipped, empty directories included).
    /// A selected top-level symlink is followed (listings show it as its
    /// target); symlinks inside folders are not.
    public static func enumerate(
        _ selected: URL, name: String, home: URL = currentUserHome
    ) throws -> [(item: RemoteFileScanItem, url: URL)] {
        let keys: [URLResourceKey] = [
            .isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey, .contentModificationDateKey,
        ]
        let url = followingTopLevelSymlink(selected)
        if isForbiddenReadPath(url, home: home) { throw RemoteFileTransferFailure.forbidden }
        let values = try url.resourceValues(forKeys: Set(keys))
        guard RemoteFileNaming.isValidWireName(name) else { throw RemoteFileTransferFailure.invalidName }
        if values.isRegularFile == true {
            guard FileManager.default.isReadableFile(atPath: url.path) else { throw RemoteFileTransferFailure.permissionDenied }
            return [(.init(rel: [name], isDirectory: false, size: UInt64(max(0, values.fileSize ?? 0)),
                modifiedMs: milliseconds(values.contentModificationDate)), url)]
        }
        guard values.isDirectory == true else { throw RemoteFileTransferFailure.notFound }
        // Unreadable top-level folders fail loudly instead of scanning empty.
        _ = try FileManager.default.contentsOfDirectory(atPath: url.path)
        var result: [(item: RemoteFileScanItem, url: URL)] = [
            (.init(rel: [name], isDirectory: true, size: 0, modifiedMs: milliseconds(values.contentModificationDate)), url)
        ]
        let base = url.standardizedFileURL.pathComponents.count
        guard let enumerator = FileManager.default.enumerator(
            at: url, includingPropertiesForKeys: keys, options: [], errorHandler: { _, _ in true })
        else { return result }
        for case let child as URL in enumerator {
            if isForbiddenReadPath(child, home: home) {
                enumerator.skipDescendants()
                continue
            }
            let childName = child.lastPathComponent
            guard let values = try? child.resourceValues(forKeys: Set(keys)) else { continue }
            if values.isSymbolicLink == true { continue }
            if childName.hasPrefix(partialPrefix), childName.hasSuffix(partialSuffix) { continue }
            let components = Array(child.standardizedFileURL.pathComponents.dropFirst(base))
            let rel = [name] + components
            guard RemoteFilePath.isValidRelative(rel) else {
                if values.isDirectory == true { enumerator.skipDescendants() }
                continue
            }
            if values.isDirectory == true {
                result.append((.init(rel: rel, isDirectory: true, size: 0,
                    modifiedMs: milliseconds(values.contentModificationDate)), child))
            } else if values.isRegularFile == true {
                result.append((.init(rel: rel, isDirectory: false, size: UInt64(max(0, values.fileSize ?? 0)),
                    modifiedMs: milliseconds(values.contentModificationDate)), child))
            }
        }
        return result
    }

    // MARK: Transfer support

    public func readableFile(_ path: String) throws -> RemoteFileSourceInfo {
        try measured {
            let url = try resolve(path)
            try guardReadable(url)
            let values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey])
            guard values.isRegularFile == true else { throw RemoteFileTransferFailure.notFound }
            guard FileManager.default.isReadableFile(atPath: url.path) else {
                throw RemoteFileTransferFailure.permissionDenied
            }
            return .init(url: url, size: UInt64(max(0, values.fileSize ?? 0)),
                modifiedMs: Self.milliseconds(values.contentModificationDate))
        }
    }

    public func receiveDirectory(dest: String?, rel: [String]) throws -> URL {
        try measured {
            guard RemoteFilePath.isValidRelative(rel) else { throw RemoteFileTransferFailure.invalidName }
            let base: URL
            if let dest {
                base = try existingDirectory(dest)
            } else {
                let fallback = defaultReceive()
                // Checked before creating it: a stored receive folder inside a bundle is never made.
                try guardWritable(fallback)
                try FileManager.default.createDirectory(at: fallback, withIntermediateDirectories: true)
                base = fallback.resolvingSymlinksInPath().standardizedFileURL
            }
            try guardWritable(base)
            let basePath = base.path.hasSuffix("/") ? base.path : base.path + "/"
            var directory = base
            for component in rel.dropLast() {
                directory.appendPathComponent(component, isDirectory: true)
                // Before creating it: never leave folders behind a refused write.
                try guardWritable(directory)
                var isDirectory: ObjCBool = false
                if FileManager.default.fileExists(atPath: directory.path, isDirectory: &isDirectory) {
                    guard isDirectory.boolValue else { throw RemoteFileTransferFailure.exists }
                } else {
                    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
                }
                // A symlinked component must not lead outside the destination.
                let resolved = directory.resolvingSymlinksInPath().standardizedFileURL
                guard resolved.path.hasPrefix(basePath) else { throw RemoteFileTransferFailure.forbidden }
                directory = resolved
            }
            try guardWritable(directory)
            if let leaf = rel.last {
                try guardWritableTarget(directory.appendingPathComponent(leaf))
            }
            invalidateCaches()
            return directory
        }
    }

    public func invalidateCaches() {
        lock.withLock {
            listCache = nil
            scanCache = nil
        }
    }

    // MARK: Helpers

    /// `url`, or what it points to when `url` itself is a symlink.
    public static func followingTopLevelSymlink(_ url: URL) -> URL {
        guard (try? url.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true else { return url }
        return url.resolvingSymlinksInPath().standardizedFileURL
    }

    /// Upper bound of `value`'s JSON-encoded size: `"`, `\` and `/` take
    /// 2 bytes, control characters 6 (`\u00XX`), everything else its UTF-8.
    static func jsonCost(_ value: String) -> Int {
        value.utf8.reduce(2) { total, byte in
            switch byte {
            case 0x22, 0x5C, 0x2F: total + 2
            case 0..<0x20: total + 6
            default: total + 1
            }
        }
    }

    static func page<T>(_ all: [T], offset: Int, cost: (T) -> Int) -> [T] {
        guard offset < all.count else { return [] }
        var result: [T] = []
        var bytes = 0
        for item in all[offset...] {
            let itemCost = cost(item)
            if result.count == RemoteFileTransferLimits.maximumPageEntries
                || (!result.isEmpty && bytes + itemCost > RemoteFileTransferLimits.pageByteBudget)
            {
                break
            }
            result.append(item)
            bytes += itemCost
        }
        return result
    }

    static func milliseconds(_ date: Date?) -> Int64 {
        Int64(((date?.timeIntervalSince1970 ?? 0) * 1_000).rounded(.down))
    }

    static func modifiedMs(_ url: URL) -> Int64 {
        milliseconds(try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate)
    }

    static func sameItem(_ lhs: URL, _ rhs: URL) -> Bool {
        guard let a = try? FileManager.default.attributesOfItem(atPath: lhs.path),
            let b = try? FileManager.default.attributesOfItem(atPath: rhs.path)
        else { return false }
        return (a[.systemFileNumber] as? NSNumber) == (b[.systemFileNumber] as? NSNumber)
            && (a[.systemNumber] as? NSNumber) == (b[.systemNumber] as? NSNumber)
    }

    static func reason(_ error: Error) -> RemoteFileTransferFailure {
        if let failure = error as? RemoteFileTransferFailure { return failure }
        if let operation = error as? RemoteFileOperationError { return operation.reason }
        return RemoteFileSystemBrowser.failure(for: error)
    }
}
