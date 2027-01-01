import Foundation
import Darwin

/// Metadata only. No pixels, SDP, addresses, credentials or input contents.
public struct RemotePathEvent: Codable, Sendable {
    public let stage: String
    public let time: Double
    public let values: [String: Double]
}
public struct RemotePathClock: Codable, Sendable {
    public let c1: Double
    public let c4: Double
    public let s2: Double
    public let s3: Double
    public let node: String
    public let epoch: String
}
public struct RemotePathChunk: Codable, Sendable {
    public var parentEpoch: String? = nil
    public var clock: RemotePathClock? = nil
    public let schema: Int
    public let sessionID: String
    public let epoch: String
    public let role: String
    public let index: Int
    public let createdAt: Double
    public let sdk: String
    public let events: [RemotePathEvent]
    public let dropped: Int
    public let writeFailures: Int
    public let terminal: Bool
    public let packetEventsAvailable: Bool
}

/// A callback only appends numeric metadata under a short lock. Encoding, disk
/// and uploads run elsewhere. Bounded even if disk stalls or upload never works.
public final class RemotePathTrace: @unchecked Sendable {
    public static let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("NextingRemote/path-traces", isDirectory: true)
    private static let stages: Set<String> = ["begin", "sourcePush", "sourceSubmit", "encoderInput", "encoderOutput", "nativeRate", "decoderStart", "decoderRelease", "decoderInput", "decoderOutput", "decoderResult", "sinkCallback", "storeAccepted", "storeRejected", "draw", "drawableUnavailable", "presentSubmit", "presentCallback", "nativeLogStart", "nativeLogEnd", "nativeLogFailure", "nativeRtpSend", "nativeRtpReceive", "nativeRtcpSend", "nativeRtcpReceive", "nativeIceConfig", "nativeIceEvent", "nativeFrameMap"]
    private static let fields: Set<String> = ["wallTime", "rtp", "sourceNs", "captureMs", "bytes", "key", "kbps", "fps", "nativeKbps", "nativeFps", "result", "missing", "pumpDropped", "version", "sequence", "ssrc", "marker", "payloadType", "clockLower", "clockUpper", "packetType", "feedbackType", "pairID", "eventType", "localType", "remoteType", "protocol", "rtpOffset"]
    public let sessionID: String
    public let epoch = UUID().uuidString.lowercased()
    private let parentEpoch: String?
    private let packetEventsAvailable: Bool
    private let role: String
    private let directory: URL
    private let lock = NSLock()
    private let queue = DispatchQueue(label: "ai.nexting.remote.path-trace", qos: .utility)
    private var pending: [RemotePathEvent] = []
    private var dropped = 0
    private var stopped = false
    private var index = 0
    private var bytes = 0
    private var writeFailures = 0
    private let started = ProcessInfo.processInfo.systemUptime
    private var lastClockProbeAt: Double?
    private let duration: Double
    private var timer: DispatchSourceTimer?
    private let maximumPending: Int

    public init?(sessionID: String, role: String, directory: URL = RemotePathTrace.root,
                 duration: Double = 180, maximumPending: Int = 1024, parentEpoch: String? = nil, packetEventsAvailable: Bool = false) {
        guard UUID(uuidString: sessionID) != nil, ["host", "controller"].contains(role),
              duration > 0, duration <= 600, maximumPending > 0, maximumPending <= 1024 else { return nil }
        self.parentEpoch = parentEpoch; self.packetEventsAvailable = packetEventsAvailable
        self.sessionID = sessionID.lowercased(); self.role = role; self.directory = directory
        self.duration = duration; self.maximumPending = maximumPending
        let source = DispatchSource.makeTimerSource(queue: queue)
        source.schedule(deadline: .now() + 1, repeating: 1)
        source.setEventHandler { [weak self] in self?.drain() }
        timer = source; source.resume()
        record("begin", values: ["wallTime": Date().timeIntervalSince1970])
    }
    deinit { timer?.cancel() }

    public func record(_ stage: String, at time: Double = ProcessInfo.processInfo.systemUptime,
                       values: [String: Double] = [:]) {
        guard Self.stages.contains(stage), time.isFinite, time >= 0, values.count <= 12,
              values.allSatisfy({ Self.fields.contains($0.key) && $0.value.isFinite && abs($0.value) <= 1e20 }) else { return }
        lock.withLock {
            guard !stopped else { return }
            if pending.count >= maximumPending { dropped += 1; return }
            pending.append(.init(stage: stage, time: time, values: values))
        }
    }
    public func stop() {
        queue.async { [self] in drain(finish: true) }
    }
    /// Only for isolated verification; never called by a media callback.
    func flushForTesting() { queue.sync { drain() } }

    private func drain(finish: Bool = false) {
        let terminal = finish || ProcessInfo.processInfo.systemUptime - started >= duration
            || bytes >= 16 * 1024 * 1024 || index >= 600
        let batch = lock.withLock { () -> ([RemotePathEvent], Int)? in
            guard !stopped else { return nil }
            if terminal { stopped = true }
            let events = pending; pending.removeAll(keepingCapacity: !terminal)
            return (events, dropped)
        }
        guard let batch else { return }
        if terminal { timer?.cancel(); timer = nil }
        if !batch.0.isEmpty || terminal {
            persist(events: batch.0, dropped: batch.1, terminal: terminal)
        }
        let now = ProcessInfo.processInfo.systemUptime
        if !terminal, parentEpoch == nil, lastClockProbeAt.map({ now - $0 >= 30 }) ?? true {
            persist(events: [], dropped: batch.1, terminal: false)
            lastClockProbeAt = now
        }
    }

    private func persist(events: [RemotePathEvent], dropped: Int, terminal: Bool) {
        // Separate chunks make interrupted uploads resumable without duplicating
        // or overwriting old data. Keep terminal quality even at event budget.
        let chunk = RemotePathChunk(parentEpoch: parentEpoch, schema: 1, sessionID: sessionID, epoch: epoch, role: role,
            index: index, createdAt: Date().timeIntervalSince1970, sdk: "144.7559.11",
            events: events, dropped: dropped, writeFailures: writeFailures, terminal: terminal,
            packetEventsAvailable: packetEventsAvailable)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try Self.prune(directory)
            let data = try JSONEncoder().encode(chunk)
            let name = "\(sessionID)-\(epoch)-\(index).json"
            let target = directory.appendingPathComponent(name)
            let temporary = directory.appendingPathComponent(UUID().uuidString + ".tmp")
            defer { try? FileManager.default.removeItem(at: temporary) }
            guard FileManager.default.createFile(atPath: temporary.path, contents: data, attributes: [.posixPermissions: 0o600]),
                  Darwin.rename(temporary.path, target.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
            bytes += data.count
        } catch { writeFailures += 1 }
        // Missing indices identify failed disk writes even if no later quality
        // event arrives. A terminal artifact is required for complete coverage.
        index += 1
    }
    static func saveClock(_ observation: RemotePathClock, for chunk: RemotePathChunk, directory: URL) throws {
        let epoch = UUID().uuidString.lowercased()
        let value = RemotePathChunk(clock: observation, schema: 1, sessionID: chunk.sessionID,
            epoch: epoch, role: chunk.role, index: 0, createdAt: Date().timeIntervalSince1970,
            sdk: chunk.sdk, events: [], dropped: 0, writeFailures: 0, terminal: true, packetEventsAvailable: false)
        let data = try JSONEncoder().encode(value)
        let url = directory.appendingPathComponent("\(chunk.sessionID)-\(epoch)-0.json")
        let temporary = directory.appendingPathComponent(UUID().uuidString + ".tmp")
        defer { try? FileManager.default.removeItem(at: temporary) }
        guard FileManager.default.createFile(atPath: temporary.path, contents: data, attributes: [.posixPermissions: 0o600]),
              Darwin.rename(temporary.path, url.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
    }

    static func prune(_ directory: URL) throws {
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey, .fileSizeKey], options: [.skipsHiddenFiles])
        var retained: [(URL, Date, Int)] = []
        for url in files where url.pathExtension == "json" || url.pathExtension == "tmp" {
            let value = try url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
            let date = value.contentModificationDate ?? .distantPast
            if date < Date().addingTimeInterval(-86400) { try FileManager.default.removeItem(at: url) }
            else { retained.append((url, date, value.fileSize ?? 0)) }
        }
        var total = retained.reduce(0) { $0 + $1.2 }
        for item in retained.sorted(by: { $0.1 < $1.1 }) where total > 128 * 1024 * 1024 {
            try FileManager.default.removeItem(at: item.0); total -= item.2
        }
    }
}

final class RemotePathTraceSlot: @unchecked Sendable {
    private let lock = NSLock()
    private var trace: RemotePathTrace?
    func set(_ trace: RemotePathTrace?) { lock.withLock { self.trace = trace } }
    var current: RemotePathTrace? { lock.withLock { trace } }
}
