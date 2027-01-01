import Foundation

/// What a controller may offer for the negotiated protocol.
public struct RemoteFileTransferCapabilities: Equatable, Sendable {
    /// Any absolute host path (v2) vs. the three v1 roots.
    public let canBrowseAnyPath: Bool
    /// mkdir / rename / delete on the host.
    public let canMutate: Bool
    public let canPause: Bool
    public let canSendFolders: Bool
    /// `nil` = no cap.
    public let maxFileBytes: UInt64?
    /// Uploads honour the chosen remote directory (v1: fixed `Downloads/Nexting`).
    public let canChooseDestination: Bool

    public static let v1 = Self(
        canBrowseAnyPath: false, canMutate: false, canPause: false, canSendFolders: false,
        maxFileBytes: RemoteFileTransferLimits.maximumFileBytes, canChooseDestination: false)
    public static let v2 = Self(
        canBrowseAnyPath: true, canMutate: true, canPause: true, canSendFolders: true,
        maxFileBytes: nil, canChooseDestination: true)

    public static func forVersion(_ version: RemoteFileTransferProtocolVersion) -> Self {
        version == .v2 ? .v2 : .v1
    }
}

public enum RemoteFileSide: String, Codable, Equatable, Sendable {
    case local
    case remote
}

public struct RemoteFileLocation: Codable, Equatable, Sendable {
    public let side: RemoteFileSide
    public let path: String

    public init(side: RemoteFileSide, path: String) {
        self.side = side
        self.path = path
    }
}

public enum RemoteFileTaskDirection: String, Codable, Equatable, Sendable {
    /// Local → remote (host).
    case upload
    /// Remote (host) → local.
    case download

    public var hostDirection: RemoteFileHostDirection { self == .upload ? .toHost : .fromHost }
}

/// Row state. `waiting` covers queued and "interrupted by a link
/// loss, resumes when the channel returns".
public enum RemoteFileTaskState: Codable, Equatable, Sendable {
    /// 等待中
    case waiting
    /// 正在获取文件信息
    case scanning
    case transferring
    /// 已暂停
    case paused
    /// ✓ 已发送 / ✓ 已接收
    case done
    case failed(RemoteFileTransferFailure)
    /// 已取消
    case cancelled

    public var isTerminal: Bool {
        switch self {
        case .done, .failed, .cancelled: true
        default: false
        }
    }

    public var isActive: Bool { self == .scanning || self == .transferring }

    private enum CodingKeys: String, CodingKey { case state, reason }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .state) {
        case "waiting": self = .waiting
        case "scanning": self = .scanning
        case "transferring": self = .transferring
        case "paused": self = .paused
        case "done": self = .done
        case "cancelled": self = .cancelled
        default: self = .failed(.normalized(try container.decodeIfPresent(String.self, forKey: .reason)))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .waiting: try container.encode("waiting", forKey: .state)
        case .scanning: try container.encode("scanning", forKey: .state)
        case .transferring: try container.encode("transferring", forKey: .state)
        case .paused: try container.encode("paused", forKey: .state)
        case .done: try container.encode("done", forKey: .state)
        case .cancelled: try container.encode("cancelled", forKey: .state)
        case .failed(let reason):
            try container.encode("failed", forKey: .state)
            try container.encode(reason.rawValue, forKey: .reason)
        }
    }
}

public enum RemoteFileTaskFileState: Codable, Equatable, Sendable {
    case pending
    case done
    case skipped
    case failed(RemoteFileTransferFailure)

    private enum CodingKeys: String, CodingKey { case state, reason }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .state) {
        case "pending": self = .pending
        case "done": self = .done
        case "skipped": self = .skipped
        default: self = .failed(.normalized(try container.decodeIfPresent(String.self, forKey: .reason)))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .pending: try container.encode("pending", forKey: .state)
        case .done: try container.encode("done", forKey: .state)
        case .skipped: try container.encode("skipped", forKey: .state)
        case .failed(let reason):
            try container.encode("failed", forKey: .state)
            try container.encode(reason.rawValue, forKey: .reason)
        }
    }
}

/// One file (or empty directory) inside a task. Files of a task transfer
/// serially; `id` is the wire transfer id and stays stable across resumes.
public struct RemoteFileTaskFile: Codable, Equatable, Sendable {
    public let id: UUID
    /// Path below the destination directory; `rel[0]` is the task's top name.
    public var rel: [String]
    public let isDirectory: Bool
    /// Absolute source path (local for uploads, host for downloads).
    public let sourcePath: String
    public var size: UInt64
    public var modifiedMs: Int64
    public var transferred: UInt64
    public var state: RemoteFileTaskFileState
}

public struct RemoteFileTask: Identifiable, Codable, Equatable, Sendable {
    public let id: UUID
    public let direction: RemoteFileTaskDirection
    /// Top-level name as saved at the destination.
    public var name: String
    public let isDirectory: Bool
    public let source: RemoteFileLocation
    /// Destination directory (its side is the opposite of `source`).
    public var destination: RemoteFileLocation
    public let conflict: RemoteFileConflictStrategy
    public var state: RemoteFileTaskState
    public var totalBytes: UInt64
    public var transferredBytes: UInt64
    /// Regular files only (directories are not counted).
    public var fileCount: Int
    public var doneFileCount: Int
    public var failedFileCount: Int
    public var skippedFileCount: Int
    /// Sliding 3 s average, bytes per second; 0 when not transferring.
    public var bytesPerSecond: Double
    /// Remaining seconds at the current speed; `nil` without a speed sample.
    public var etaSeconds: Double?
    /// Downloads: the saved top-level item (打开所在文件夹).
    public var savedLocalURL: URL?
    public let createdAt: Date
    /// Enumerated files; empty until the scan finishes.
    public var files: [RemoteFileTaskFile]
    /// File currently (or last) streaming; owns the resumable partials.
    public var currentFileID: UUID?
    /// v1 transfer id backing this task (legacy mode only).
    var legacyTransferID: UUID?

    public var fractionCompleted: Double {
        totalBytes == 0 ? (state == .done ? 1 : 0) : min(1, Double(transferredBytes) / Double(totalBytes))
    }

    /// Pieces of `8.0MB/s - 25% (剩余00:00:14)`.
    public var remainingClock: String {
        guard let eta = etaSeconds, eta.isFinite, eta >= 0 else { return "00:00:00" }
        let seconds = Int(eta.rounded(.up))
        return String(format: "%02d:%02d:%02d", seconds / 3_600, (seconds / 60) % 60, seconds % 60)
    }
}

/// Persisted per account × host by the controller window.
public struct RemoteFileTaskSnapshot: Codable, Equatable, Sendable {
    public static let currentVersion = 1
    public let version: Int
    public let tasks: [RemoteFileTask]

    public init(tasks: [RemoteFileTask]) {
        version = Self.currentVersion
        self.tasks = tasks
    }

    public func encoded() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return try encoder.encode(self)
    }

    public static func decode(_ data: Data) throws -> Self {
        try JSONDecoder().decode(Self.self, from: data)
    }
}

/// Upload one local file or folder into a remote directory.
public struct RemoteFileUploadRequest: Sendable {
    public let localURL: URL
    public let remoteDirectory: String
    public let conflict: RemoteFileConflictStrategy
    /// Phones sending from 此电脑: `put` omits `dest`, so the host
    /// stores into its 移动设备传输文件存储路径. `remoteDirectory` is `""`.
    public let usesReceiverDefault: Bool

    public init(localURL: URL, remoteDirectory: String, conflict: RemoteFileConflictStrategy = .keepBoth) {
        self.localURL = localURL
        self.remoteDirectory = remoteDirectory
        self.conflict = conflict
        usesReceiverDefault = false
    }

    /// Upload into the host's default receive directory (no `dest`).
    public static func receiverDefault(localURL: URL, conflict: RemoteFileConflictStrategy = .keepBoth) -> Self {
        Self(localURL: localURL, conflict: conflict)
    }

    private init(localURL: URL, conflict: RemoteFileConflictStrategy) {
        self.localURL = localURL
        remoteDirectory = ""
        self.conflict = conflict
        usesReceiverDefault = true
    }
}

/// Download one remote file or folder into a local directory.
public struct RemoteFileDownloadRequest: Sendable {
    public let remotePath: String
    public let isDirectory: Bool
    /// From the listing; used for totals before the scan and the resume check.
    public let size: UInt64
    public let modifiedMs: Int64
    public let localDirectory: URL
    public let conflict: RemoteFileConflictStrategy

    public init(
        remotePath: String, isDirectory: Bool, size: UInt64 = 0, modifiedMs: Int64 = 0, localDirectory: URL,
        conflict: RemoteFileConflictStrategy = .keepBoth
    ) {
        self.remotePath = remotePath
        self.isDirectory = isDirectory
        self.size = size
        self.modifiedMs = modifiedMs
        self.localDirectory = localDirectory
        self.conflict = conflict
    }
}

/// 3 s sliding-window speed from cumulative byte samples.
struct RemoteFileSpeedMeter: Sendable {
    static let window: TimeInterval = 3
    private var samples: [(at: TimeInterval, bytes: UInt64)] = []

    mutating func record(bytes: UInt64, at time: TimeInterval) {
        if let last = samples.last, bytes < last.bytes { samples.removeAll() }
        samples.append((time, bytes))
        while let first = samples.first, time - first.at > Self.window, samples.count > 2 { samples.removeFirst() }
    }

    mutating func reset() { samples.removeAll() }

    func bytesPerSecond(at time: TimeInterval) -> Double {
        guard let first = samples.first, let last = samples.last, last.at > first.at else { return 0 }
        // A stalled stream decays to zero instead of showing the last speed.
        if time - last.at > Self.window { return 0 }
        return Double(last.bytes - first.bytes) / (last.at - first.at)
    }
}
