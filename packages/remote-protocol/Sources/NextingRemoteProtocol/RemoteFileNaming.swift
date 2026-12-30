import Foundation

/// File names cross a trust boundary in both directions. A wire name is a
/// single path component; the receiver still sanitizes it before touching disk.
public enum RemoteFileNaming {
    public static func isValidWireName(_ name: String) -> Bool {
        !name.isEmpty
            && name.utf8.count <= RemoteFileTransferLimits.maximumNameBytes
            && name != "." && name != ".."
            && !name.contains("/") && !name.contains("\u{0}")
    }

    public static func isValidPath(_ path: [String]) -> Bool {
        path.count <= RemoteFileTransferLimits.maximumPathDepth && path.allSatisfy(isValidWireName)
    }

    /// A safe single-component name: separators and control characters are
    /// replaced, leading dots removed (no hidden files), length bounded in
    /// UTF-8 bytes while keeping the extension.
    public static func sanitized(_ raw: String, fallback: String = "file") -> String {
        var scalars = String.UnicodeScalarView()
        for scalar in raw.unicodeScalars {
            if scalar == "/" || scalar == "\\" || scalar == ":" || scalar.properties.generalCategory == .control
                || scalar.properties.generalCategory == .format
            {
                scalars.append("_")
            } else {
                scalars.append(scalar)
            }
        }
        var name = String(scalars).trimmingCharacters(in: .whitespacesAndNewlines)
        while name.hasPrefix(".") { name.removeFirst() }
        name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { name = fallback }
        return truncated(name, maxBytes: RemoteFileTransferLimits.maximumNameBytes)
    }

    /// `name.ext`, `name (2).ext`, … — the first candidate `exists` rejects.
    public static func collisionFreeName(
        for name: String,
        exists: (String) -> Bool
    ) -> String {
        let safe = sanitized(name)
        if !exists(safe) { return safe }
        let (stem, ext) = split(safe)
        for index in 2...999 {
            let suffix = " (\(index))" + (ext.isEmpty ? "" : ".\(ext)")
            let candidate = truncated(stem, maxBytes: RemoteFileTransferLimits.maximumNameBytes - suffix.utf8.count) + suffix
            if !exists(candidate) { return candidate }
        }
        let suffix = " " + UUID().uuidString.prefix(8) + (ext.isEmpty ? "" : ".\(ext)")
        return truncated(stem, maxBytes: RemoteFileTransferLimits.maximumNameBytes - suffix.utf8.count) + suffix
    }

    /// `name (index).ext` for an already-valid wire name (v2 keeps hidden
    /// names as they are). `index < 2` returns `name`.
    public static func indexedName(_ name: String, index: Int) -> String {
        guard index >= 2 else { return name }
        let (stem, ext) = split(name)
        let suffix = " (\(index))" + (ext.isEmpty ? "" : ".\(ext)")
        return truncated(stem, maxBytes: RemoteFileTransferLimits.maximumNameBytes - suffix.utf8.count) + suffix
    }

    /// v2 keep-both: the first of `name`, `name (2)`, … that `exists` rejects.
    public static func keepBothName(for name: String, exists: (String) -> Bool) -> String {
        for index in 1...9_999 {
            let candidate = indexedName(name, index: index)
            if !exists(candidate) { return candidate }
        }
        return indexedName(name, index: Int.random(in: 10_000...999_999))
    }

    static func split(_ name: String) -> (stem: String, ext: String) {
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return (name, "") }
        let ext = String(name[name.index(after: dot)...])
        guard !ext.isEmpty, ext.utf8.count <= 16 else { return (name, "") }
        return (String(name[..<dot]), ext)
    }

    static func truncated(_ name: String, maxBytes: Int) -> String {
        guard name.utf8.count > maxBytes else { return name }
        let (stem, ext) = split(name)
        let tail = ext.isEmpty ? "" : ".\(ext)"
        var result = ""
        for character in stem {
            if result.utf8.count + String(character).utf8.count + tail.utf8.count > maxBytes { break }
            result.append(character)
        }
        return (result.isEmpty ? "file" : result) + tail
    }
}

/// Host-side directory browser limited to fixed user folders. Every resolved
/// path must stay inside its root after symlink resolution.
public protocol RemoteFileBrowsing: Sendable {
    func list(root: RemoteFileRoot, path: [String]) throws -> RemoteFileListing
    func resolveFile(root: RemoteFileRoot, path: [String]) throws -> URL
}

public struct RemoteFileSystemBrowser: RemoteFileBrowsing {
    private let roots: [RemoteFileRoot: URL]

    public init(roots: [RemoteFileRoot: URL]) {
        self.roots = roots
    }

    #if os(macOS)
    /// The signed-in user's Downloads, Desktop and Documents.
    public static func userFolders(home: URL = FileManager.default.homeDirectoryForCurrentUser) -> Self {
        Self(roots: [
            .downloads: home.appendingPathComponent("Downloads", isDirectory: true),
            .desktop: home.appendingPathComponent("Desktop", isDirectory: true),
            .documents: home.appendingPathComponent("Documents", isDirectory: true),
        ])
    }
    #endif

    public func list(root: RemoteFileRoot, path: [String]) throws -> RemoteFileListing {
        let directory = try resolve(root: root, path: path)
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: directory.path, isDirectory: &isDirectory),
            isDirectory.boolValue
        else { throw RemoteFileTransferFailure.notFound }
        let keys: [URLResourceKey] = [.isDirectoryKey, .isRegularFileKey, .fileSizeKey, .contentModificationDateKey, .isHiddenKey]
        let contents: [URL]
        do {
            contents = try FileManager.default.contentsOfDirectory(
                at: directory, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])
        } catch {
            throw Self.failure(for: error)
        }
        var entries: [RemoteFileEntry] = []
        for url in contents {
            let name = url.lastPathComponent
            guard RemoteFileNaming.isValidWireName(name), !name.hasPrefix("."),
                let values = try? url.resourceValues(forKeys: Set(keys)), values.isHidden != true
            else { continue }
            let isDir = values.isDirectory == true
            guard isDir || values.isRegularFile == true else { continue }
            entries.append(.init(
                name: name, isDirectory: isDir,
                size: isDir ? 0 : UInt64(max(0, values.fileSize ?? 0)),
                modifiedMs: Int64((values.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1_000)))
        }
        entries.sort {
            if $0.isDirectory != $1.isDirectory { return $0.isDirectory }
            return $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
        let limit = RemoteFileTransferLimits.maximumListEntries
        return .init(root: root, path: path, entries: Array(entries.prefix(limit)), truncated: entries.count > limit)
    }

    public func resolveFile(root: RemoteFileRoot, path: [String]) throws -> URL {
        guard !path.isEmpty else { throw RemoteFileTransferFailure.notFound }
        let url = try resolve(root: root, path: path)
        let values: URLResourceValues
        do {
            values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        } catch {
            throw Self.failure(for: error)
        }
        guard values.isRegularFile == true else { throw RemoteFileTransferFailure.notFound }
        guard UInt64(max(0, values.fileSize ?? 0)) <= RemoteFileTransferLimits.maximumFileBytes else {
            throw RemoteFileTransferFailure.tooLarge
        }
        guard FileManager.default.isReadableFile(atPath: url.path) else {
            throw RemoteFileTransferFailure.permissionDenied
        }
        return url
    }

    func resolve(root: RemoteFileRoot, path: [String]) throws -> URL {
        guard let base = roots[root], RemoteFileNaming.isValidPath(path) else {
            throw RemoteFileTransferFailure.notFound
        }
        let resolvedBase = base.resolvingSymlinksInPath().standardizedFileURL
        var target = resolvedBase
        for component in path {
            target.appendPathComponent(component)
        }
        let resolved = target.resolvingSymlinksInPath().standardizedFileURL
        let basePath = resolvedBase.path.hasSuffix("/") ? resolvedBase.path : resolvedBase.path + "/"
        guard resolved.path == resolvedBase.path || resolved.path.hasPrefix(basePath) else {
            throw RemoteFileTransferFailure.notFound
        }
        return resolved
    }

    static func failure(for error: Error) -> RemoteFileTransferFailure {
        let nsError = error as NSError
        if nsError.domain == NSCocoaErrorDomain {
            switch nsError.code {
            case NSFileReadNoPermissionError, NSFileWriteNoPermissionError: return .permissionDenied
            case NSFileReadNoSuchFileError, NSFileNoSuchFileError: return .notFound
            default: break
            }
        }
        if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? NSError,
            underlying.domain == NSPOSIXErrorDomain
        {
            return posixFailure(Int32(underlying.code))
        }
        if nsError.domain == NSPOSIXErrorDomain { return posixFailure(Int32(nsError.code)) }
        return .ioError
    }

    static func posixFailure(_ code: Int32) -> RemoteFileTransferFailure {
        switch code {
        case EPERM, EACCES: .permissionDenied
        case ENOENT, ENOTDIR: .notFound
        case ENOSPC: .diskFull
        default: .ioError
        }
    }
}
