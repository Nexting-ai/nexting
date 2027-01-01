import CryptoKit
import Foundation

/// Clipboard sync over the encrypted peer's optional `clipboard` data channel.
/// Content never touches Cloud, logs or diagnostics: callers may record only
/// counters, kinds and byte sizes. Wire contract:
public enum RemoteClipboardPolicy {
    public static let channelLabel = "clipboard"
    public static let scope = "clipboard"
    public static let protocolVersion = 1
    public static let textType = "public.utf8-plain-text"
    public static let pngType = "public.png"
    public static let maxTextBytes = 1_048_576
    public static let maxImageBytes = 4_194_304
    /// Raw bytes per chunk; base64 keeps each JSON frame far below SCTP limits.
    public static let chunkBytes = 16_384
    public static let maxFrameBytes = 32_768
    /// An explicit send that receives no result within this bound fails visibly.
    public static let resultTimeoutSeconds: Double = 20

    public static func limit(for uniformType: String) -> Int? {
        switch uniformType {
        case textType: maxTextBytes
        case pngType: maxImageBytes
        default: nil
        }
    }

    public static func chunkCount(byteCount: Int) -> Int {
        (byteCount + chunkBytes - 1) / chunkBytes
    }
}

public struct RemoteClipboardContent: Equatable, Sendable {
    public let uniformType: String
    public let data: Data
    public let sha256: String

    public init(uniformType: String, data: Data) {
        self.uniformType = uniformType
        self.data = data
        sha256 = Self.digest(data)
    }

    public static func text(_ value: String) -> Self {
        .init(uniformType: RemoteClipboardPolicy.textType, data: Data(value.utf8))
    }

    public var isText: Bool { uniformType == RemoteClipboardPolicy.textType }
    public var text: String? { isText ? String(data: data, encoding: .utf8) : nil }

    public static func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

public struct RemoteClipboardHello: Equatable, Sendable {
    public let version: Int
    public let enabled: Bool
    public let maxTextBytes: Int
    public let maxImageBytes: Int

    public init(
        enabled: Bool,
        version: Int = RemoteClipboardPolicy.protocolVersion,
        maxTextBytes: Int = RemoteClipboardPolicy.maxTextBytes,
        maxImageBytes: Int = RemoteClipboardPolicy.maxImageBytes
    ) {
        self.version = version
        self.enabled = enabled
        self.maxTextBytes = maxTextBytes
        self.maxImageBytes = maxImageBytes
    }

    func accepts(_ uniformType: String, byteCount: Int) -> Bool {
        switch uniformType {
        case RemoteClipboardPolicy.textType: byteCount <= maxTextBytes
        case RemoteClipboardPolicy.pngType: byteCount <= maxImageBytes
        default: false
        }
    }
}

/// Fixed reason codes. They are the only clipboard strings diagnostics may keep.
public struct RemoteClipboardReason: RawRepresentable, Equatable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }

    public static let tooLarge = Self(rawValue: "too_large")
    public static let hashMismatch = Self(rawValue: "hash_mismatch")
    public static let unsupportedType = Self(rawValue: "unsupported_type")
    public static let disabled = Self(rawValue: "disabled")
    public static let writeFailed = Self(rawValue: "write_failed")
    public static let invalid = Self(rawValue: "invalid")
    public static let superseded = Self(rawValue: "superseded")
    public static let unavailable = Self(rawValue: "unavailable")
    public static let timeout = Self(rawValue: "timeout")

    static let known: Set<String> = [
        "too_large", "hash_mismatch", "unsupported_type", "disabled", "write_failed",
        "invalid", "superseded", "unavailable", "timeout",
    ]
}

public enum RemoteClipboardFrame: Equatable, Sendable {
    case hello(RemoteClipboardHello)
    case offer(RemoteClipboardMetadata, chunkCount: Int)
    case chunk(changeId: String, index: Int, data: Data)
    case result(changeId: String, applied: Bool, reason: RemoteClipboardReason?)
    /// The sender observed a change it will not transfer (e.g. too large).
    case skipped(uniformType: String, byteCount: Int, reason: RemoteClipboardReason)
}

public enum RemoteClipboardCodec {
    public static func encode(_ frame: RemoteClipboardFrame) throws -> Data {
        var object: [String: Any]
        switch frame {
        case .hello(let hello):
            object = [
                "type": "clipboard.hello", "v": hello.version, "enabled": hello.enabled,
                "maxTextBytes": hello.maxTextBytes, "maxImageBytes": hello.maxImageBytes,
            ]
        case .offer(let metadata, let chunkCount):
            object = [
                "type": "clipboard.offer", "changeId": metadata.changeId,
                "uniformType": metadata.uniformType, "byteCount": metadata.byteCount,
                "sha256": metadata.sha256, "chunkCount": chunkCount,
            ]
        case .chunk(let changeId, let index, let data):
            object = [
                "type": "clipboard.chunk", "changeId": changeId, "index": index,
                "data": data.base64EncodedString(),
            ]
        case .result(let changeId, let applied, let reason):
            object = [
                "type": "clipboard.result", "changeId": changeId,
                "status": applied ? "applied" : "rejected",
            ]
            if let reason { object["reason"] = reason.rawValue }
        case .skipped(let uniformType, let byteCount, let reason):
            object = [
                "type": "clipboard.skipped", "uniformType": uniformType,
                "byteCount": byteCount, "reason": reason.rawValue,
            ]
        }
        let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        guard data.count <= RemoteClipboardPolicy.maxFrameBytes else { throw RemoteWireError.messageTooLarge }
        return data
    }

    public static func decode(_ data: Data) throws -> RemoteClipboardFrame {
        guard data.count <= RemoteClipboardPolicy.maxFrameBytes else { throw RemoteWireError.messageTooLarge }
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            let type = object["type"] as? String
        else { throw RemoteWireError.invalidValue }
        func int(_ key: String) throws -> Int {
            guard let number = object[key] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                let value = Int(exactly: number.doubleValue) else { throw RemoteWireError.invalidValue }
            return value
        }
        func changeId() throws -> String {
            guard let value = object["changeId"] as? String, isValidChangeId(value) else {
                throw RemoteWireError.invalidValue
            }
            return value
        }
        switch type {
        case "clipboard.hello":
            guard let enabled = object["enabled"] as? Bool else { throw RemoteWireError.invalidValue }
            let version = try int("v"), text = try int("maxTextBytes"), image = try int("maxImageBytes")
            guard version >= 1, text >= 0, image >= 0 else { throw RemoteWireError.invalidValue }
            return .hello(.init(enabled: enabled, version: version, maxTextBytes: text, maxImageBytes: image))
        case "clipboard.offer":
            let id = try changeId(), byteCount = try int("byteCount"), chunkCount = try int("chunkCount")
            guard let uniformType = object["uniformType"] as? String,
                let limit = RemoteClipboardPolicy.limit(for: uniformType),
                let sha = object["sha256"] as? String, isValidDigest(sha),
                byteCount >= 1, byteCount <= limit,
                chunkCount == RemoteClipboardPolicy.chunkCount(byteCount: byteCount)
            else { throw RemoteWireError.invalidValue }
            return .offer(.init(changeId: id, uniformType: uniformType, byteCount: byteCount, sha256: sha),
                          chunkCount: chunkCount)
        case "clipboard.chunk":
            let id = try changeId(), index = try int("index")
            guard index >= 0, let encoded = object["data"] as? String,
                let bytes = Data(base64Encoded: encoded),
                !bytes.isEmpty, bytes.count <= RemoteClipboardPolicy.chunkBytes
            else { throw RemoteWireError.invalidValue }
            return .chunk(changeId: id, index: index, data: bytes)
        case "clipboard.result":
            let id = try changeId()
            guard let status = object["status"] as? String, status == "applied" || status == "rejected"
            else { throw RemoteWireError.invalidValue }
            let reason = (object["reason"] as? String).map {
                RemoteClipboardReason.known.contains($0) ? RemoteClipboardReason(rawValue: $0) : .invalid
            }
            return .result(changeId: id, applied: status == "applied", reason: reason)
        case "clipboard.skipped":
            let byteCount = try int("byteCount")
            guard let uniformType = object["uniformType"] as? String,
                RemoteClipboardPolicy.limit(for: uniformType) != nil, byteCount >= 0,
                let raw = object["reason"] as? String
            else { throw RemoteWireError.invalidValue }
            let reason = RemoteClipboardReason.known.contains(raw) ? RemoteClipboardReason(rawValue: raw) : .invalid
            return .skipped(uniformType: uniformType, byteCount: byteCount, reason: reason)
        default:
            throw RemoteWireError.invalidValue
        }
    }

    static func isValidChangeId(_ value: String) -> Bool {
        (1...64).contains(value.utf8.count)
            && value.utf8.allSatisfy { $0.isASCIIAlphanumeric || $0 == UInt8(ascii: "-") }
    }

    static func isValidDigest(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy {
            ($0 >= UInt8(ascii: "0") && $0 <= UInt8(ascii: "9")) || ($0 >= UInt8(ascii: "a") && $0 <= UInt8(ascii: "f"))
        }
    }

    /// Offer + ordered chunks for one change. Callers check limits first.
    public static func frames(
        for content: RemoteClipboardContent,
        changeId: String = UUID().uuidString.lowercased()
    ) -> [RemoteClipboardFrame] {
        let count = RemoteClipboardPolicy.chunkCount(byteCount: content.data.count)
        var frames: [RemoteClipboardFrame] = [
            .offer(.init(changeId: changeId, uniformType: content.uniformType,
                         byteCount: content.data.count, sha256: content.sha256), chunkCount: count),
        ]
        frames.reserveCapacity(count + 1)
        for index in 0..<count {
            let start = content.data.startIndex + index * RemoteClipboardPolicy.chunkBytes
            let end = min(start + RemoteClipboardPolicy.chunkBytes, content.data.endIndex)
            frames.append(.chunk(changeId: changeId, index: index, data: content.data.subdata(in: start..<end)))
        }
        return frames
    }
}

private extension UInt8 {
    var isASCIIAlphanumeric: Bool {
        (self >= UInt8(ascii: "0") && self <= UInt8(ascii: "9"))
            || (self >= UInt8(ascii: "a") && self <= UInt8(ascii: "z"))
            || (self >= UInt8(ascii: "A") && self <= UInt8(ascii: "Z"))
    }
}

/// Reassembles one transfer at a time over the ordered reliable channel. A new
/// offer supersedes an incomplete one (latest clipboard wins).
public struct RemoteClipboardAssembler: Sendable {
    public enum Outcome: Equatable, Sendable {
        case pending
        case complete(changeId: String, content: RemoteClipboardContent)
        case rejected(changeId: String, reason: RemoteClipboardReason)
        case ignored
    }

    private var metadata: RemoteClipboardMetadata?
    private var chunkCount = 0
    private var nextIndex = 0
    private var buffer = Data()
    public private(set) var limits: RemoteClipboardHello

    public init(limits: RemoteClipboardHello = .init(enabled: true)) {
        self.limits = limits
    }

    public mutating func updateLimits(_ limits: RemoteClipboardHello) {
        self.limits = limits
        if !limits.enabled { reset() }
    }

    public var isReceiving: Bool { metadata != nil }

    public mutating func receive(_ frame: RemoteClipboardFrame) -> Outcome {
        switch frame {
        case .offer(let offer, let count):
            reset()
            guard limits.enabled else { return .rejected(changeId: offer.changeId, reason: .disabled) }
            guard limits.accepts(offer.uniformType, byteCount: offer.byteCount) else {
                return .rejected(changeId: offer.changeId, reason: .tooLarge)
            }
            metadata = offer
            chunkCount = count
            buffer.reserveCapacity(offer.byteCount)
            return .pending
        case .chunk(let changeId, let index, let data):
            guard let metadata, metadata.changeId == changeId else { return .ignored }
            guard index == nextIndex, buffer.count + data.count <= metadata.byteCount else {
                reset()
                return .rejected(changeId: changeId, reason: .invalid)
            }
            buffer.append(data)
            nextIndex += 1
            guard nextIndex == chunkCount else { return .pending }
            let content = RemoteClipboardContent(uniformType: metadata.uniformType, data: buffer)
            reset()
            guard content.data.count == metadata.byteCount else {
                return .rejected(changeId: changeId, reason: .invalid)
            }
            guard content.sha256 == metadata.sha256 else {
                return .rejected(changeId: changeId, reason: .hashMismatch)
            }
            return .complete(changeId: changeId, content: content)
        case .hello, .result, .skipped:
            return .ignored
        }
    }

    private mutating func reset() {
        metadata = nil
        chunkCount = 0
        nextIndex = 0
        buffer = Data()
    }
}

/// Loop prevention for automatic watchers. Both sides hold `syncedDigest`
/// after a send or an applied receive, so the watcher's observation of our
/// own write — or a snapshot/restore of unchanged content — never re-sends.
public struct RemoteClipboardEchoGuard: Equatable, Sendable {
    public private(set) var syncedDigest: String?
    public private(set) var observedDigest: String?

    public init(baseline: String? = nil) {
        observedDigest = baseline
    }

    /// Returns true when an automatically observed local change should be sent.
    public mutating func shouldSendObserved(_ digest: String) -> Bool {
        defer { observedDigest = digest }
        guard digest != observedDigest, digest != syncedDigest else { return false }
        return true
    }

    /// Records a local state that must not be sent (suppressed or unsupported).
    public mutating func noteObserved(_ digest: String?) {
        observedDigest = digest
    }

    public mutating func noteSynced(_ digest: String) {
        syncedDigest = digest
        observedDigest = digest
    }
}

/// Content-free counters for diagnostics.
public struct RemoteClipboardCounters: Equatable, Sendable {
    public var sent = 0
    public var sentBytes = 0
    public var received = 0
    public var receivedBytes = 0
    public var rejected = 0
    public var skipped = 0
    public var failed = 0

    public init() {}

    public var diagnosticSummary: String {
        "sent=\(sent) sentBytes=\(sentBytes) received=\(received) receivedBytes=\(receivedBytes) "
            + "rejected=\(rejected) skipped=\(skipped) failed=\(failed)"
    }
}

/// Shared bilingual clipboard copy for Apple controllers (Android mirrors it
/// in `util/L10n.kt`). Never interpolates clipboard content.
public enum RemoteClipboardCopy {
    public static func toggleTitle(chinese: Bool) -> String { chinese ? "同步剪贴板" : "Sync clipboard" }
    public static func toggleSubtitle(chinese: Bool) -> String {
        chinese ? "电脑和手机之间同步复制的文字和图片" : "Sync copied text and images between computer and phone"
    }
    public static func pasteButton(chinese: Bool) -> String { chinese ? "粘贴到电脑" : "Paste to computer" }
    public static func sending(chinese: Bool) -> String { chinese ? "正在发送到电脑…" : "Sending to computer…" }
    public static func empty(chinese: Bool) -> String { chinese ? "剪贴板为空" : "Clipboard is empty" }

    /// A short toast for a session event, or nil when it should stay silent.
    /// `localIsPhone` picks the wording for the controller's own clipboard.
    public static func notice(for event: RemoteClipboardEvent, chinese: Bool, localIsPhone: Bool) -> String? {
        switch event {
        case .availability:
            return nil
        case .received:
            return chinese ? "已同步电脑剪贴板" : "Copied from computer"
        case .receiveFailed(let reason):
            guard reason != .disabled else { return nil }
            if localIsPhone { return chinese ? "无法写入手机剪贴板" : "Couldn't update phone clipboard" }
            return chinese ? "无法写入本机剪贴板" : "Couldn't update this Mac's clipboard"
        case .delivered(_, let explicit):
            guard explicit else { return nil }
            return chinese ? "已复制到电脑剪贴板" : "Copied to computer clipboard"
        case .sendFailed(_, let reason, _):
            if reason == .tooLarge { return chinese ? "内容过大，无法发送" : "Too large to send" }
            return chinese ? "发送到电脑失败" : "Couldn't send to computer"
        case .peerSkipped:
            return chinese ? "电脑剪贴板内容过大，未同步" : "Computer clipboard is too large to sync"
        }
    }
}

/// Controller-side persisted preference; obvious capability, default on.
public enum RemoteClipboardPreference {
    public static let defaultsKey = "remote.clipboardSync.enabled"

    public static func isEnabled(_ defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: defaultsKey) as? Bool ?? true
    }
}
