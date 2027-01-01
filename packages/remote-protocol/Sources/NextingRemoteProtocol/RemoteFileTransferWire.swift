import Foundation

/// Peer-to-peer file transfer over the session's encrypted WebRTC peer.
///
/// Bytes travel only on the dedicated `file` data channel (ordered,
/// reliable). The host opens that channel only when the claim carries the
/// `file` scope, and advertises `file.transfer.v1` in its claim features so a
/// controller shows file UI only for hosts that understand it. Contents,
/// names and paths are never logged or sent to Cloud.
public enum RemoteFileTransferCapability {
    public static let v1 = "file.transfer.v1"
    /// Whole-disk browsing, folder tasks, mutations, pause/resume.
    /// Hosts list it in claim + presence features; controllers in
    /// `requestedCapabilities.features`. v2 is used only when both sides list it.
    public static let v2 = "file.transfer.v2"
    /// File-only session (no capture, privacy, wake or lock) — host feature.
    public static let fileOnlySession = "session.fileOnly.v1"
    public static let scope = "file"
    public static let channelLabel = "file"

    public static func hostSupportsFileTransfer(hostFeatures: [String]?) -> Bool {
        hostFeatures?.contains(v1) == true || hostSupportsV2(hostFeatures: hostFeatures)
    }

    public static func hostSupportsV2(hostFeatures: [String]?) -> Bool {
        hostFeatures?.contains(v2) == true
    }

    /// Protocol a controller speaks after negotiation: v2 only when the host
    /// advertises it and this controller requested it.
    public static func negotiatedVersion(
        hostFeatures: [String]?, controllerSupportsV2: Bool = true
    ) -> RemoteFileTransferProtocolVersion {
        controllerSupportsV2 && hostSupportsV2(hostFeatures: hostFeatures) ? .v2 : .v1
    }
}

public enum RemoteFileTransferProtocolVersion: String, Codable, Equatable, Sendable {
    case v1
    case v2
}

public enum RemoteFileTransferLimits {
    /// Chunk payload. Small enough that an ordered control message never
    /// waits long behind one file message on a slow relay path.
    public static let chunkBytes = 16 * 1_024
    /// Per-file ceiling for v1 `offer` only; v2 `put` has no size cap.
    public static let maximumFileBytes: UInt64 = 2 * 1_024 * 1_024 * 1_024
    /// Free space the receiver keeps after accepting a file.
    public static let freeSpaceReserveBytes: UInt64 = 256 * 1_024 * 1_024
    public static let maximumFilesPerBatch = 20
    public static let maximumListEntries = 400
    public static let maximumControlFrameBytes = 192 * 1_024
    public static let maximumNameBytes = 255
    public static let maximumPathDepth = 32
    /// v2 absolute host path, in UTF-8 bytes.
    public static let maximumAbsolutePathBytes = 4_096
    /// v2 `rel` component count.
    public static let maximumRelativeDepth = 64
    /// v2 `lsResult` / `scanResult` page size and list-valued request bound.
    public static let maximumPageEntries = 400
    /// Encoded byte budget for one result page, below the control-frame cap.
    public static let pageByteBudget = 150 * 1_024
    /// Interrupted partial files older than this are discarded.
    public static let partialLifetime: TimeInterval = 24 * 60 * 60
    /// v2 `put.size` ceiling (4 EiB). Keeps `size + reserve` and
    /// `offset + chunk` far from UInt64 overflow; larger values are hostile.
    public static let maximumV2FileBytes: UInt64 = 1 << 62
    /// v2 `hashing` keepalive period while a side re-hashes a resume prefix.
    public static let hashingKeepaliveInterval: Duration = .seconds(2)
}

public struct RemoteFileRoot: RawRepresentable, Codable, Equatable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }

    public static let downloads = Self(rawValue: "downloads")
    public static let desktop = Self(rawValue: "desktop")
    public static let documents = Self(rawValue: "documents")
    public static let all: [Self] = [.downloads, .desktop, .documents]

    public var isKnown: Bool { Self.all.contains(self) }

    public init(from decoder: Decoder) throws {
        rawValue = try decoder.singleValueContainer().decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// Stable machine reason. Clients map it to bilingual copy.
public struct RemoteFileTransferFailure: RawRepresentable, Codable, Equatable, Hashable, Sendable, Error {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }

    public static let tooLarge = Self(rawValue: "too_large")
    public static let diskFull = Self(rawValue: "disk_full")
    public static let invalidName = Self(rawValue: "invalid_name")
    public static let permissionDenied = Self(rawValue: "permission_denied")
    public static let notFound = Self(rawValue: "not_found")
    public static let ioError = Self(rawValue: "io_error")
    public static let hashMismatch = Self(rawValue: "hash_mismatch")
    public static let busy = Self(rawValue: "busy")
    public static let unsupported = Self(rawValue: "unsupported")
    public static let protocolError = Self(rawValue: "protocol")
    public static let timeout = Self(rawValue: "timeout")
    public static let connectionLost = Self(rawValue: "connection_lost")
    /// v2: the source changed (size or modification time) since the transfer began.
    public static let notResumable = Self(rawValue: "not_resumable")
    /// v2: macOS privacy consent prompt still pending on the host (> 2 s).
    public static let permissionPending = Self(rawValue: "permission_pending")
    /// v2: the target name already exists.
    public static let exists = Self(rawValue: "exists")
    /// v2: write on the virtual root, or a path escaping its directory.
    public static let forbidden = Self(rawValue: "forbidden")

    public static let known: [Self] = [
        .tooLarge, .diskFull, .invalidName, .permissionDenied, .notFound, .ioError,
        .hashMismatch, .busy, .unsupported, .protocolError, .timeout, .connectionLost,
        .notResumable, .permissionPending, .exists, .forbidden,
    ]

    /// Denied or still-pending privacy consent: callers explain the permission.
    public var isPermission: Bool { self == .permissionDenied || self == .permissionPending }

    /// Unknown peer reasons collapse to a bounded known value.
    public static func normalized(_ raw: String?) -> Self {
        known.first { $0.rawValue == raw } ?? .ioError
    }

    public init(from decoder: Decoder) throws {
        rawValue = try decoder.singleValueContainer().decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct RemoteFileEntry: Codable, Equatable, Sendable, Identifiable {
    public let name: String
    public let isDirectory: Bool
    public let size: UInt64
    public let modifiedMs: Int64
    /// v2 virtual-root items only (`""` listing).
    public let kind: RemoteFileRootKind?
    /// v2 virtual-root items only: the item's absolute host path.
    public let target: String?

    public var id: String { target ?? name }

    public init(
        name: String, isDirectory: Bool, size: UInt64, modifiedMs: Int64,
        kind: RemoteFileRootKind? = nil, target: String? = nil
    ) {
        self.name = name
        self.isDirectory = isDirectory
        self.size = size
        self.modifiedMs = modifiedMs
        self.kind = kind
        self.target = target
    }

    private enum CodingKeys: String, CodingKey {
        case name
        case isDirectory = "dir"
        case size
        case modifiedMs
        case kind
        case target
    }
}

/// Kind of a v2 virtual-root ("此电脑") item. Unknown kinds decode as-is.
public struct RemoteFileRootKind: RawRepresentable, Codable, Equatable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }

    public static let desktop = Self(rawValue: "desktop")
    public static let downloads = Self(rawValue: "downloads")
    public static let documents = Self(rawValue: "documents")
    public static let pictures = Self(rawValue: "pictures")
    public static let music = Self(rawValue: "music")
    public static let movies = Self(rawValue: "movies")
    public static let volume = Self(rawValue: "volume")

    public init(from decoder: Decoder) throws {
        rawValue = try decoder.singleValueContainer().decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// One `scanResult` item: a file or directory relative to the scanned path.
/// For a scanned file, `rel` is its own name; for a folder, `rel[0]` is the
/// folder's name and the folder itself is the first item.
public struct RemoteFileScanItem: Codable, Equatable, Sendable {
    public let rel: [String]
    public let isDirectory: Bool
    public let size: UInt64
    public let modifiedMs: Int64

    public init(rel: [String], isDirectory: Bool, size: UInt64, modifiedMs: Int64) {
        self.rel = rel
        self.isDirectory = isDirectory
        self.size = size
        self.modifiedMs = modifiedMs
    }

    private enum CodingKeys: String, CodingKey {
        case rel
        case isDirectory = "dir"
        case size
        case modifiedMs
    }
}

/// Receiver policy when the target name already exists.
public enum RemoteFileConflictStrategy: String, Codable, Equatable, Sendable {
    case overwrite
    case keepBoth
    case skip
}

/// Task direction relative to the host (`taskEnd.direction`).
public enum RemoteFileHostDirection: String, Codable, Equatable, Sendable {
    case toHost
    case fromHost
}

/// v2 `put`: announces one file (or empty directory) to the receiver.
public struct RemoteFilePut: Equatable, Sendable {
    public let id: UUID
    public let task: UUID
    /// Receiver directory. `nil`: receiver's default directory (phones, `get` replies).
    public let dest: String?
    public let rel: [String]
    public let isDirectory: Bool
    public let size: UInt64
    public let modifiedMs: Int64
    public let conflict: RemoteFileConflictStrategy

    public init(
        id: UUID, task: UUID, dest: String?, rel: [String], isDirectory: Bool, size: UInt64,
        modifiedMs: Int64, conflict: RemoteFileConflictStrategy
    ) {
        self.id = id
        self.task = task
        self.dest = dest
        self.rel = rel
        self.isDirectory = isDirectory
        self.size = size
        self.modifiedMs = modifiedMs
        self.conflict = conflict
    }
}

/// v2 `taskEnd`: controller → host once per finished task (host notifies).
public struct RemoteFileTaskEnd: Equatable, Sendable {
    public let task: UUID
    public let direction: RemoteFileHostDirection
    public let ok: Int
    public let failed: Int
    public let name: String
    public let count: Int
    /// Host directory: destination (`toHost`) or source parent (`fromHost`).
    public let dir: String

    public init(task: UUID, direction: RemoteFileHostDirection, ok: Int, failed: Int, name: String, count: Int, dir: String) {
        self.task = task
        self.direction = direction
        self.ok = ok
        self.failed = failed
        self.name = name
        self.count = count
        self.dir = dir
    }
}

public struct RemoteFileListing: Equatable, Sendable {
    public let root: RemoteFileRoot
    public let path: [String]
    public let entries: [RemoteFileEntry]
    public let truncated: Bool

    public init(root: RemoteFileRoot, path: [String], entries: [RemoteFileEntry], truncated: Bool) {
        self.root = root
        self.path = path
        self.entries = entries
        self.truncated = truncated
    }
}

public enum RemoteFileMessage: Equatable, Sendable {
    /// Sender → receiver. `sha256` covers the complete file.
    case offer(id: UUID, name: String, size: UInt64, sha256: String)
    /// Receiver → sender. `offset` > 0 resumes a stored partial.
    case accept(id: UUID, offset: UInt64)
    case reject(id: UUID, reason: RemoteFileTransferFailure)
    /// Receiver → sender after the digest matched and the file was saved.
    case done(id: UUID, savedName: String)
    /// Either side; terminal for that transfer.
    case failed(id: UUID, reason: RemoteFileTransferFailure)
    case cancel(id: UUID)
    /// Controller → host: list a directory under a fixed root.
    case list(requestId: UUID, root: RemoteFileRoot, path: [String])
    case listing(requestId: UUID, listing: RemoteFileListing)
    case listFailed(requestId: UUID, reason: RemoteFileTransferFailure)
    /// Controller → host: send this file back with transfer `id`.
    case fetch(id: UUID, root: RemoteFileRoot, path: [String])
    /// Controller → host: show a received file in Finder.
    case reveal(id: UUID)

    // MARK: v2 (`file.transfer.v2`)

    /// List an absolute host directory (`""` = virtual root), one page.
    case ls(requestId: UUID, path: String, offset: Int)
    case lsResult(requestId: UUID, path: String, entries: [RemoteFileEntry], offset: Int, total: Int)
    case mkdir(requestId: UUID, path: String, name: String)
    case rename(requestId: UUID, path: String, from: String, to: String)
    case delete(requestId: UUID, paths: [String])
    case opDone(requestId: UUID, name: String?)
    case opFailed(requestId: UUID, reason: RemoteFileTransferFailure, failedNames: [String]?)
    case exists(requestId: UUID, path: String, names: [String])
    case existsResult(requestId: UUID, existing: [String])
    case scan(requestId: UUID, path: String, offset: Int)
    case scanResult(requestId: UUID, items: [RemoteFileScanItem], offset: Int, total: Int)
    case put(RemoteFilePut)
    case get(id: UUID, task: UUID, path: String)
    /// Sender → receiver after the last chunk; `sha256` covers the whole file.
    case eof(id: UUID, sha256: String)
    /// Either side: stop streaming, keep partials.
    case pause(id: UUID)
    /// Receiver → sender: `conflict: skip` and the target exists.
    case skipped(id: UUID)
    case taskEnd(RemoteFileTaskEnd)
    /// Either side, every ≤ 2 s while it re-hashes a resume prefix (receiver
    /// before `accept`, sender before its first chunk). Resets the peer's
    /// reply / no-progress timers for `id`; no UI state. Older v2 peers
    /// decode it as `ignored`.
    case hashing(id: UUID)

    /// A newer peer's message type; ignored, never fatal.
    case ignored

    var transferID: UUID? {
        switch self {
        case .offer(let id, _, _, _), .accept(let id, _), .reject(let id, _), .done(let id, _),
            .failed(let id, _), .cancel(let id), .fetch(let id, _, _), .reveal(let id),
            .get(let id, _, _), .eof(let id, _), .pause(let id), .skipped(let id), .hashing(let id):
            id
        case .put(let put):
            put.id
        case .list, .listing, .listFailed, .ignored, .ls, .lsResult, .mkdir, .rename, .delete, .opDone,
            .opFailed, .exists, .existsResult, .scan, .scanResult, .taskEnd:
            nil
        }
    }

    /// Messages that exist only in v2. A v2 host routes everything else
    /// (plus chunks and replies for ids it does not own) to its v1 engine.
    public var isV2Only: Bool {
        switch self {
        case .ls, .lsResult, .mkdir, .rename, .delete, .opDone, .opFailed, .exists, .existsResult, .scan,
            .scanResult, .put, .get, .eof, .pause, .skipped, .taskEnd, .hashing:
            true
        default:
            false
        }
    }
}

public enum RemoteFileFrame: Equatable, Sendable {
    case message(RemoteFileMessage)
    case chunk(id: UUID, offset: UInt64, payload: Data)
}

/// v2 path rules shared by codec, host and controller.
public enum RemoteFilePath {
    /// `""` (virtual root) or an absolute POSIX path ≤ 4096 UTF-8 bytes, no NUL.
    public static func isValidWirePath(_ path: String) -> Bool {
        if path.isEmpty { return true }
        return path.hasPrefix("/") && path.utf8.count <= RemoteFileTransferLimits.maximumAbsolutePathBytes
            && !path.contains("\u{0}")
    }

    public static func isValidRelative(_ rel: [String]) -> Bool {
        (1...RemoteFileTransferLimits.maximumRelativeDepth).contains(rel.count)
            && rel.allSatisfy(RemoteFileNaming.isValidWireName)
    }

    /// Parent of an absolute path; `/` and `""` map to `""`.
    public static func parent(of path: String, isWindows: Bool = false) -> String {
        guard path.count > 1, path.hasPrefix("/") else { return "" }
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        if isWindows, trimmed.utf8.count == 3, windowsDisplayPath(trimmed) != nil { return "" }
        guard let slash = trimmed.lastIndex(of: "/") else { return "" }
        return slash == trimmed.startIndex ? "/" : String(trimmed[..<slash])
    }

    public static func windowsDisplayPath(_ path: String) -> String? {
        let drive = path.utf8.prefix(4)
        guard drive.count >= 3, drive.first == 47,
              let letter = drive.dropFirst().first,
              (65...90).contains(letter) || (97...122).contains(letter),
              drive.dropFirst(2).first == 58,
              drive.count == 3 || drive.last == 47 else { return nil }
        let display = path.dropFirst().replacingOccurrences(of: "/", with: "\\")
        return drive.count == 3 ? display + "\\" : display
    }

    public static func appending(_ name: String, to directory: String) -> String {
        directory.hasSuffix("/") ? directory + name : directory + "/" + name
    }

    public static func lastComponent(of path: String) -> String {
        (path as NSString).lastPathComponent
    }
}

/// Binary framing on the `file` channel:
/// - `0x01` + UTF-8 JSON object (control message, `type` discriminator)
/// - `0x02` + 16-byte transfer UUID + big-endian UInt64 offset + payload
public enum RemoteFileFrameCodec {
    static let messageTag: UInt8 = 0x01
    static let chunkTag: UInt8 = 0x02
    static let chunkHeaderBytes = 1 + 16 + 8

    public static func encode(_ message: RemoteFileMessage) throws -> Data {
        let wire = try WireMessage(message)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        var data = Data([messageTag])
        data.append(try encoder.encode(wire))
        guard data.count <= RemoteFileTransferLimits.maximumControlFrameBytes else {
            throw RemoteWireError.messageTooLarge
        }
        return data
    }

    public static func encodeChunk(id: UUID, offset: UInt64, payload: Data) throws -> Data {
        guard !payload.isEmpty, payload.count <= RemoteFileTransferLimits.chunkBytes else {
            throw RemoteWireError.invalidValue
        }
        var data = Data(capacity: chunkHeaderBytes + payload.count)
        data.append(chunkTag)
        withUnsafeBytes(of: id.uuid) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: offset.bigEndian) { data.append(contentsOf: $0) }
        data.append(payload)
        return data
    }

    public static func decode(_ data: Data) throws -> RemoteFileFrame {
        guard let tag = data.first else { throw RemoteWireError.invalidValue }
        switch tag {
        case messageTag:
            guard data.count <= RemoteFileTransferLimits.maximumControlFrameBytes else {
                throw RemoteWireError.messageTooLarge
            }
            let wire = try JSONDecoder().decode(WireMessage.self, from: data.dropFirst())
            return .message(try wire.message())
        case chunkTag:
            guard data.count > chunkHeaderBytes,
                data.count - chunkHeaderBytes <= RemoteFileTransferLimits.chunkBytes
            else { throw RemoteWireError.invalidValue }
            let bytes = [UInt8](data.prefix(chunkHeaderBytes))
            let id = UUID(uuid: (
                bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7], bytes[8],
                bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15], bytes[16]
            ))
            let offset = bytes[17...24].reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
            return .chunk(id: id, offset: offset, payload: Data(data.dropFirst(chunkHeaderBytes)))
        default:
            throw RemoteWireError.invalidValue
        }
    }

    public static func isValidDigest(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy {
            ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102)
        }
    }

    /// `path` is a component array in v1 and an absolute string in v2.
    private enum PathField: Codable, Equatable {
        case components([String])
        case absolute(String)

        init(from decoder: Decoder) throws {
            let container = try decoder.singleValueContainer()
            if let value = try? container.decode(String.self) { self = .absolute(value) }
            else { self = .components(try container.decode([String].self)) }
        }

        func encode(to encoder: Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .components(let value): try container.encode(value)
            case .absolute(let value): try container.encode(value)
            }
        }
    }

    /// `dir` is a Bool in `put` and a host directory string in `taskEnd`.
    private enum DirField: Codable, Equatable {
        case flag(Bool)
        case path(String)

        init(from decoder: Decoder) throws {
            let container = try decoder.singleValueContainer()
            if let value = try? container.decode(Bool.self) { self = .flag(value) }
            else { self = .path(try container.decode(String.self)) }
        }

        func encode(to encoder: Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .flag(let value): try container.encode(value)
            case .path(let value): try container.encode(value)
            }
        }
    }

    private struct WireMessage: Codable {
        var type: String
        var id: UUID?
        var requestId: UUID?
        var name: String?
        var size: UInt64?
        var sha256: String?
        var offset: UInt64?
        var reason: String?
        var savedName: String?
        var root: RemoteFileRoot?
        var path: PathField?
        var entries: [RemoteFileEntry]?
        var truncated: Bool?
        // v2
        var total: UInt64?
        var from: String?
        var to: String?
        var paths: [String]?
        var names: [String]?
        var existing: [String]?
        var failedNames: [String]?
        var items: [RemoteFileScanItem]?
        var task: UUID?
        var dest: String?
        var rel: [String]?
        var dir: DirField?
        var modifiedMs: Int64?
        var conflict: RemoteFileConflictStrategy?
        var direction: RemoteFileHostDirection?
        var ok: Int?
        var failed: Int?
        var count: Int?

        init(type: String) { self.type = type }

        // swiftlint:disable:next cyclomatic_complexity function_body_length
        init(_ message: RemoteFileMessage) throws {
            switch message {
            case .offer(let id, let name, let size, let sha256):
                guard RemoteFileNaming.isValidWireName(name), isValidDigest(sha256),
                    size <= RemoteFileTransferLimits.maximumFileBytes
                else { throw RemoteWireError.invalidValue }
                self.init(type: "offer")
                self.id = id; self.name = name; self.size = size; self.sha256 = sha256
            case .accept(let id, let offset):
                self.init(type: "accept"); self.id = id; self.offset = offset
            case .reject(let id, let reason):
                self.init(type: "reject"); self.id = id; self.reason = reason.rawValue
            case .done(let id, let savedName):
                guard RemoteFileNaming.isValidWireName(savedName) else { throw RemoteWireError.invalidValue }
                self.init(type: "done"); self.id = id; self.savedName = savedName
            case .failed(let id, let reason):
                self.init(type: "failed"); self.id = id; self.reason = reason.rawValue
            case .cancel(let id):
                self.init(type: "cancel"); self.id = id
            case .list(let requestId, let root, let path):
                guard RemoteFileNaming.isValidPath(path) else { throw RemoteWireError.invalidValue }
                self.init(type: "list"); self.requestId = requestId; self.root = root; self.path = .components(path)
            case .listing(let requestId, let listing):
                guard RemoteFileNaming.isValidPath(listing.path),
                    listing.entries.count <= RemoteFileTransferLimits.maximumListEntries
                else { throw RemoteWireError.invalidValue }
                self.init(type: "listing"); self.requestId = requestId
                root = listing.root; path = .components(listing.path); entries = listing.entries
                truncated = listing.truncated
            case .listFailed(let requestId, let reason):
                self.init(type: "listFailed"); self.requestId = requestId; self.reason = reason.rawValue
            case .fetch(let id, let root, let path):
                guard !path.isEmpty, RemoteFileNaming.isValidPath(path) else { throw RemoteWireError.invalidValue }
                self.init(type: "fetch"); self.id = id; self.root = root; self.path = .components(path)
            case .reveal(let id):
                self.init(type: "reveal"); self.id = id
            case .ls(let requestId, let path, let offset):
                guard RemoteFilePath.isValidWirePath(path), offset >= 0 else { throw RemoteWireError.invalidValue }
                self.init(type: "ls"); self.requestId = requestId; self.path = .absolute(path); self.offset = UInt64(offset)
            case .lsResult(let requestId, let path, let entries, let offset, let total):
                guard Self.validListing(path: path, entries: entries, offset: offset, total: total) else {
                    throw RemoteWireError.invalidValue
                }
                self.init(type: "lsResult"); self.requestId = requestId; self.path = .absolute(path)
                self.entries = entries; self.offset = UInt64(offset); self.total = UInt64(total)
            case .mkdir(let requestId, let path, let name):
                guard RemoteFilePath.isValidWirePath(path), RemoteFileNaming.isValidWireName(name) else {
                    throw RemoteWireError.invalidValue
                }
                self.init(type: "mkdir"); self.requestId = requestId; self.path = .absolute(path); self.name = name
            case .rename(let requestId, let path, let from, let to):
                guard RemoteFilePath.isValidWirePath(path), RemoteFileNaming.isValidWireName(from),
                    RemoteFileNaming.isValidWireName(to)
                else { throw RemoteWireError.invalidValue }
                self.init(type: "rename"); self.requestId = requestId; self.path = .absolute(path)
                self.from = from; self.to = to
            case .delete(let requestId, let paths):
                guard Self.validPaths(paths) else { throw RemoteWireError.invalidValue }
                self.init(type: "delete"); self.requestId = requestId; self.paths = paths
            case .opDone(let requestId, let name):
                guard name.map(RemoteFileNaming.isValidWireName) ?? true else { throw RemoteWireError.invalidValue }
                self.init(type: "opDone"); self.requestId = requestId; self.name = name
            case .opFailed(let requestId, let reason, let failedNames):
                guard failedNames.map(Self.validNames) ?? true else { throw RemoteWireError.invalidValue }
                self.init(type: "opFailed"); self.requestId = requestId; self.reason = reason.rawValue
                self.failedNames = failedNames
            case .exists(let requestId, let path, let names):
                guard RemoteFilePath.isValidWirePath(path), !names.isEmpty, Self.validNames(names) else {
                    throw RemoteWireError.invalidValue
                }
                self.init(type: "exists"); self.requestId = requestId; self.path = .absolute(path); self.names = names
            case .existsResult(let requestId, let existing):
                guard Self.validNames(existing) else { throw RemoteWireError.invalidValue }
                self.init(type: "existsResult"); self.requestId = requestId; self.existing = existing
            case .scan(let requestId, let path, let offset):
                guard RemoteFilePath.isValidWirePath(path), offset >= 0 else { throw RemoteWireError.invalidValue }
                self.init(type: "scan"); self.requestId = requestId; self.path = .absolute(path); self.offset = UInt64(offset)
            case .scanResult(let requestId, let items, let offset, let total):
                guard Self.validScan(items: items, offset: offset, total: total) else { throw RemoteWireError.invalidValue }
                self.init(type: "scanResult"); self.requestId = requestId; self.items = items
                self.offset = UInt64(offset); self.total = UInt64(total)
            case .put(let put):
                guard put.dest.map(RemoteFilePath.isValidWirePath) ?? true, RemoteFilePath.isValidRelative(put.rel),
                    put.size <= RemoteFileTransferLimits.maximumV2FileBytes
                else {
                    throw RemoteWireError.invalidValue
                }
                self.init(type: "put"); id = put.id; task = put.task; dest = put.dest; rel = put.rel
                dir = .flag(put.isDirectory); size = put.size; modifiedMs = put.modifiedMs; conflict = put.conflict
            case .get(let id, let task, let path):
                guard !path.isEmpty, RemoteFilePath.isValidWirePath(path) else { throw RemoteWireError.invalidValue }
                self.init(type: "get"); self.id = id; self.task = task; self.path = .absolute(path)
            case .eof(let id, let sha256):
                guard isValidDigest(sha256) else { throw RemoteWireError.invalidValue }
                self.init(type: "eof"); self.id = id; self.sha256 = sha256
            case .pause(let id):
                self.init(type: "pause"); self.id = id
            case .skipped(let id):
                self.init(type: "skipped"); self.id = id
            case .hashing(let id):
                self.init(type: "hashing"); self.id = id
            case .taskEnd(let end):
                guard Self.validTaskEnd(end) else { throw RemoteWireError.invalidValue }
                self.init(type: "taskEnd"); task = end.task; direction = end.direction; ok = end.ok
                failed = end.failed; name = end.name; count = end.count; dir = .path(end.dir)
            case .ignored:
                throw RemoteWireError.invalidValue
            }
        }

        // swiftlint:disable:next cyclomatic_complexity function_body_length
        func message() throws -> RemoteFileMessage {
            func require<T>(_ value: T?) throws -> T {
                guard let value else { throw RemoteWireError.invalidValue }
                return value
            }
            func components() throws -> [String] {
                guard case .components(let value) = try require(path) else { throw RemoteWireError.invalidValue }
                return value
            }
            func absolute() throws -> String {
                guard case .absolute(let value) = try require(path), RemoteFilePath.isValidWirePath(value) else {
                    throw RemoteWireError.invalidValue
                }
                return value
            }
            func intValue(_ value: UInt64?) throws -> Int {
                let value = try require(value)
                guard value <= UInt64(Int32.max) else { throw RemoteWireError.invalidValue }
                return Int(value)
            }
            func check(_ condition: Bool) throws {
                if !condition { throw RemoteWireError.invalidValue }
            }
            switch type {
            case "offer":
                let name = try require(name), digest = try require(sha256), size = try require(size)
                guard RemoteFileNaming.isValidWireName(name), isValidDigest(digest) else {
                    throw RemoteWireError.invalidValue
                }
                return .offer(id: try require(id), name: name, size: size, sha256: digest)
            case "accept":
                return .accept(id: try require(id), offset: try require(offset))
            case "reject":
                return .reject(id: try require(id), reason: .normalized(reason))
            case "done":
                let saved = try require(savedName)
                guard RemoteFileNaming.isValidWireName(saved) else { throw RemoteWireError.invalidValue }
                return .done(id: try require(id), savedName: saved)
            case "failed":
                return .failed(id: try require(id), reason: .normalized(reason))
            case "cancel":
                return .cancel(id: try require(id))
            case "list":
                let path = try components()
                guard RemoteFileNaming.isValidPath(path) else { throw RemoteWireError.invalidValue }
                return .list(requestId: try require(requestId), root: try require(root), path: path)
            case "listing":
                let path = try components(), entries = try require(entries)
                guard RemoteFileNaming.isValidPath(path),
                    entries.count <= RemoteFileTransferLimits.maximumListEntries,
                    entries.allSatisfy({ RemoteFileNaming.isValidWireName($0.name) })
                else { throw RemoteWireError.invalidValue }
                return .listing(requestId: try require(requestId), listing: .init(
                    root: try require(root), path: path, entries: entries, truncated: truncated ?? false))
            case "listFailed":
                return .listFailed(requestId: try require(requestId), reason: .normalized(reason))
            case "fetch":
                let path = try components()
                guard !path.isEmpty, RemoteFileNaming.isValidPath(path) else { throw RemoteWireError.invalidValue }
                return .fetch(id: try require(id), root: try require(root), path: path)
            case "reveal":
                return .reveal(id: try require(id))
            case "ls":
                return .ls(requestId: try require(requestId), path: try absolute(), offset: try intValue(offset))
            case "lsResult":
                let path = try absolute(), entries = try require(entries)
                let offset = try intValue(offset), total = try intValue(total)
                try check(Self.validListing(path: path, entries: entries, offset: offset, total: total))
                return .lsResult(requestId: try require(requestId), path: path, entries: entries, offset: offset, total: total)
            case "mkdir":
                let name = try require(name)
                try check(RemoteFileNaming.isValidWireName(name))
                return .mkdir(requestId: try require(requestId), path: try absolute(), name: name)
            case "rename":
                let from = try require(from), to = try require(to)
                try check(RemoteFileNaming.isValidWireName(from) && RemoteFileNaming.isValidWireName(to))
                return .rename(requestId: try require(requestId), path: try absolute(), from: from, to: to)
            case "delete":
                let paths = try require(paths)
                try check(Self.validPaths(paths))
                return .delete(requestId: try require(requestId), paths: paths)
            case "opDone":
                try check(name.map(RemoteFileNaming.isValidWireName) ?? true)
                return .opDone(requestId: try require(requestId), name: name)
            case "opFailed":
                try check(failedNames.map(Self.validNames) ?? true)
                return .opFailed(requestId: try require(requestId), reason: .normalized(reason), failedNames: failedNames)
            case "exists":
                let names = try require(names)
                try check(!names.isEmpty && Self.validNames(names))
                return .exists(requestId: try require(requestId), path: try absolute(), names: names)
            case "existsResult":
                let existing = try require(existing)
                try check(Self.validNames(existing))
                return .existsResult(requestId: try require(requestId), existing: existing)
            case "scan":
                return .scan(requestId: try require(requestId), path: try absolute(), offset: try intValue(offset))
            case "scanResult":
                let items = try require(items), offset = try intValue(offset), total = try intValue(total)
                try check(Self.validScan(items: items, offset: offset, total: total))
                return .scanResult(requestId: try require(requestId), items: items, offset: offset, total: total)
            case "put":
                let rel = try require(rel)
                guard case .flag(let isDirectory) = try require(dir) else { throw RemoteWireError.invalidValue }
                try check(RemoteFilePath.isValidRelative(rel) && (dest.map(RemoteFilePath.isValidWirePath) ?? true))
                let size = try require(size)
                try check(size <= RemoteFileTransferLimits.maximumV2FileBytes)
                return .put(.init(
                    id: try require(id), task: try require(task), dest: dest, rel: rel, isDirectory: isDirectory,
                    size: size, modifiedMs: try require(modifiedMs), conflict: conflict ?? .keepBoth))
            case "get":
                let path = try absolute()
                try check(!path.isEmpty)
                return .get(id: try require(id), task: try require(task), path: path)
            case "eof":
                let digest = try require(sha256)
                try check(isValidDigest(digest))
                return .eof(id: try require(id), sha256: digest)
            case "pause":
                return .pause(id: try require(id))
            case "skipped":
                return .skipped(id: try require(id))
            case "hashing":
                return .hashing(id: try require(id))
            case "taskEnd":
                guard case .path(let dir) = try require(dir) else { throw RemoteWireError.invalidValue }
                let end = RemoteFileTaskEnd(
                    task: try require(task), direction: try require(direction), ok: try require(ok),
                    failed: try require(failed), name: try require(name), count: try require(count), dir: dir)
                try check(Self.validTaskEnd(end))
                return .taskEnd(end)
            default:
                return .ignored
            }
        }

        static func validNames(_ names: [String]) -> Bool {
            names.count <= RemoteFileTransferLimits.maximumPageEntries && names.allSatisfy(RemoteFileNaming.isValidWireName)
        }

        static func validPaths(_ paths: [String]) -> Bool {
            !paths.isEmpty && paths.count <= RemoteFileTransferLimits.maximumPageEntries
                && paths.allSatisfy { !$0.isEmpty && RemoteFilePath.isValidWirePath($0) }
        }

        static func validListing(path: String, entries: [RemoteFileEntry], offset: Int, total: Int) -> Bool {
            RemoteFilePath.isValidWirePath(path) && offset >= 0 && total >= 0
                && entries.count <= RemoteFileTransferLimits.maximumPageEntries
                && entries.allSatisfy { entry in
                    RemoteFileNaming.isValidWireName(entry.name)
                        && (entry.target.map { !$0.isEmpty && RemoteFilePath.isValidWirePath($0) } ?? true)
                }
        }

        static func validScan(items: [RemoteFileScanItem], offset: Int, total: Int) -> Bool {
            offset >= 0 && total >= 0 && items.count <= RemoteFileTransferLimits.maximumPageEntries
                && items.allSatisfy { RemoteFilePath.isValidRelative($0.rel) }
        }

        static func validTaskEnd(_ end: RemoteFileTaskEnd) -> Bool {
            end.ok >= 0 && end.failed >= 0 && end.count >= 0 && RemoteFilePath.isValidWirePath(end.dir)
                && end.name.utf8.count <= RemoteFileTransferLimits.maximumNameBytes * 2 && !end.name.contains("\u{0}")
        }
    }
}
