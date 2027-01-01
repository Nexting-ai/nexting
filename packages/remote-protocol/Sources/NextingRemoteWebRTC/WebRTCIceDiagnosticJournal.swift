import Foundation
import Darwin
import NextingRemoteProtocol

/// Local evidence linking controller deadlines to the native ICE attempt.
public enum WebRTCConnectionDiagnostics {
    private static let inputWriter = InputDiagnosticWriter()
    private static let signalBudget = SignalDiagnosticBudget()
    private static let capturePeerID = UUID().uuidString
    public static func recordRejectedTransition(
        state: RemoteControllerState, event: RemoteControllerEvent,
        generation: RemoteConnectionGeneration
    ) {
        // Enum cases only: associated failure reasons are not diagnostic data.
        let stateName = String(describing: state).split(separator: "(").first.map(String.init) ?? "unknown"
        let eventName = String(describing: event).split(separator: "(").first.map(String.init) ?? "unknown"
        _ = WebRTCIceDiagnosticJournal().append(.init(kind: "controllerTransitionRejected", fields: [
            "state": stateName, "event": eventName
        ]), peer: "controller", generation: generation.rawValue)
        // Existing Cloud schema accepts this numeric connection marker. Keep
        // associated reasons and detailed enum labels in the local journal.
        recordConnectionTiming(["errorCode": "10001"], generation: generation)
    }

    public static func recordCaptureStage(_ stage: String, elapsedMilliseconds: Int64,
                                          generation: RemoteConnectionGeneration) {
        _ = WebRTCIceDiagnosticJournal().append(.init(kind: "capture", fields: [
            "stage": stage, "elapsedMs": String(elapsedMilliseconds)
        ]), peer: capturePeerID, generation: generation.rawValue)
    }

    public static func recordCapture(interrupted: Bool, attempt: Int, generation: RemoteConnectionGeneration) {
        _ = WebRTCIceDiagnosticJournal().append(.init(kind: "capture", fields: [
            "state": interrupted ? "interrupted" : "recovered", "attempt": String(attempt)
        ]), peer: capturePeerID, generation: generation.rawValue)
    }

    public static func recordStartupStage(
        _ stage: String, elapsedMilliseconds: Int64, generation: RemoteConnectionGeneration
    ) {
        _ = WebRTCIceDiagnosticJournal().append(.init(kind: "controllerStartup", fields: [
            "stage": String(stage.prefix(64)), "elapsedMs": String(elapsedMilliseconds)
        ]), peer: "controller", generation: generation.rawValue)
    }

    public enum SignalFailurePhase: String, Sendable { case read, write, ping, unknown }
    public static func recordSignalingFailure(_ error: Error, generation: RemoteConnectionGeneration,
                                             phase: SignalFailurePhase = .unknown, closeCode: Int? = nil, host: Bool = false) {
        let pingTimeout = (error as? RemoteSignalPingError) == .timedOut
        let error = error as NSError
        // URLs and userInfo can include the one-use signaling token.
        let domain = [NSURLErrorDomain, NSPOSIXErrorDomain].contains(error.domain) ? error.domain : "other"
        var fields = ["domain": domain, "code": String(error.code), "failurePhase": phase.rawValue, "failureCause": pingTimeout ? "pingTimeout" : domain == NSURLErrorDomain ? "urlError" : domain == NSPOSIXErrorDomain ? "posixError" : "other"]
        if let closeCode { fields["closeCode"] = String(closeCode) }
        _ = WebRTCIceDiagnosticJournal().append(.init(kind: "signalFailure", fields: fields),
            peer: host ? capturePeerID : "controller", generation: generation.rawValue)
    }

    /// Local one-shot socket probe evidence; no URLs or handshake payloads.
    public static func recordSignalStartupProbe(elapsedMilliseconds: Double, generation: RemoteConnectionGeneration) {
        _ = WebRTCIceDiagnosticJournal().append(.init(kind: "connection", fields: [
            "startupPingMs": String(elapsedMilliseconds)
        ]), peer: "controller", generation: generation.rawValue)
    }

    public static func recordConnectionTiming(_ fields: [String: String], generation: RemoteConnectionGeneration) {
        _ = WebRTCIceDiagnosticJournal().append(.init(kind: "connection", fields: fields),
            peer: "controller", generation: generation.rawValue)
    }

    /// Captures time now; bounded background I/O never delays a click.
    public static func recordInputProgress(
        _ fields: [String: String], generation: RemoteConnectionGeneration, host: Bool = false
    ) {
        inputWriter.enqueue(fields, peer: host ? capturePeerID : "controller", generation: generation.rawValue)
    }

    /// One settled picker identity attempt. Fixed vocabulary only: never
    /// session IDs, titles, paths or clipboard data.
    public static func recordAgentResolution(
        _ fields: [String: String], generation: RemoteConnectionGeneration, host: Bool
    ) {
        let fields = RemoteAgentResolutionDiagnostics.sanitized(fields)
        guard !fields.isEmpty else { return }
        _ = WebRTCIceDiagnosticJournal().append(.init(kind: "agentResolution", fields: fields),
            peer: host ? capturePeerID : "controller", generation: generation.rawValue)
    }

    public static func recordHostConnection(_ fields: [String: String], generation: RemoteConnectionGeneration) {
        _ = WebRTCIceDiagnosticJournal().append(.init(kind: "connection", fields: fields),
            peer: capturePeerID, generation: generation.rawValue)
    }

    public static func recordHostAnswerApplied(elapsedMilliseconds: Double, generation: RemoteConnectionGeneration) {
        _ = WebRTCIceDiagnosticJournal().append(.init(kind: "connection", fields: [
            "answerApplyMs": String(elapsedMilliseconds)
        ]), peer: capturePeerID, generation: generation.rawValue)
    }

    public static func recordPresentationProgress(_ fields: [String: String], generation: RemoteConnectionGeneration) {
        _ = WebRTCIceDiagnosticJournal().append(.init(kind: "presentation", fields: fields),
            peer: "controller", generation: generation.rawValue)
    }

    public enum PresentationState: String, Sendable { case paused, resumed }

    public static func recordPresentationState(
        _ state: PresentationState, generation: RemoteConnectionGeneration,
        acceptedVersion: UInt64, presentedVersion: UInt64, transportReady: Bool
    ) {
        _ = WebRTCIceDiagnosticJournal().append(.init(kind: "presentation", fields: [
            "state": state.rawValue, "acceptedVersion": String(acceptedVersion),
            "presentedVersion": String(presentedVersion), "transportReady": String(transportReady)
        ]), peer: "controller", generation: generation.rawValue)
    }

    public enum Timeout: String, Sendable {
        case transportConnect
        case connectionDeadline
        case signalWrite
    }

    public static func recordCandidateSent(_ candidate: RemoteICECandidate, generation: RemoteConnectionGeneration) {
        guard let record = WebRTCIceDiagnostics.candidate(candidate.candidate, direction: "localSignalSent") else { return }
        _ = WebRTCIceDiagnosticJournal().append(record, peer: "controller", generation: generation.rawValue)
    }

    public static func recordPublicProbeWindow(generation: RemoteConnectionGeneration) {
        _ = WebRTCIceDiagnosticJournal().append(
            .init(kind: "publicProbeWindow", fields: ["seconds": String(RemoteTransportConnectTimeout.seconds)]),
            peer: "controller", generation: generation.rawValue
        )
    }

    public static func recordTimeout(_ timeout: Timeout, generation: RemoteConnectionGeneration) {
        if !WebRTCIceDiagnosticJournal().append(
            .init(kind: "controllerTimeout", fields: ["stage": timeout.rawValue]),
            peer: "controller", generation: generation.rawValue
        ) {
            WebRTCDiag.log("ice diagnostic write failed")
        }
    }

    /// A frame that failed local wire validation was dropped. This is a
    /// sender-side bug signal, never a transport verdict — the session must
    /// survive it, so the evidence lives here instead of a reconnect.
    public static func recordSignalDrop(reason: String, generation: RemoteConnectionGeneration) {
        _ = WebRTCIceDiagnosticJournal().append(
            .init(kind: "signalDrop", fields: ["reason": reason]),
            peer: "controller", generation: generation.rawValue
        )
    }

    /// Records the safe lifecycle of a signaling frame. The wire label is
    /// allowlisted and contains no SDP, ICE, credentials or delivery IDs.
    public static func recordSignalLifecycle(
        _ event: SignalLifecycleEvent,
        kind: String,
        generation: RemoteConnectionGeneration,
        direction: SignalLifecycleDirection,
        elapsedMilliseconds: Double? = nil,
        queueDepth: Int? = nil,
        reason: String? = nil,
        signalID: UUID? = nil
    ) {
        guard RemoteDiagnosticExport.enums["signalType"]?.contains(kind) == true,
              let count = signalBudget.admit(generation: generation.rawValue + "/" + direction.rawValue,
                                            kind: kind, event: event.rawValue) else { return }
        var fields: [String: String] = [
            "signalEvent": event.rawValue,
            "signalType": kind,
            "signalDirection": direction.rawValue,
            "signalCount": String(count),
        ]
        if let elapsedMilliseconds, elapsedMilliseconds.isFinite,
           elapsedMilliseconds >= 0, elapsedMilliseconds <= 600_000 {
            fields["signalElapsedMs"] = String(elapsedMilliseconds)
        }
        if let queueDepth, (0...128).contains(queueDepth) {
            fields["signalQueueDepth"] = String(queueDepth)
        }
        if let signalID { fields["signalID"] = signalID.uuidString.lowercased() }
        if let reason, RemoteDiagnosticExport.enums["signalReason"]?.contains(reason) == true {
            fields["signalReason"] = reason
        }
        _ = WebRTCIceDiagnosticJournal().append(
            .init(kind: "connection", fields: fields),
            peer: direction == .host ? capturePeerID : "controller",
            generation: generation.rawValue
        )
    }

    public enum SignalLifecycleEvent: String, Sendable {
        case queued, sent, received, handled, dropped, deferred, applyFailed
    }

    public enum SignalLifecycleDirection: String, Sendable {
        case controller, host
    }
}

/// Observation is bounded independently of signaling. Counters never drive recovery.
final class SignalDiagnosticBudget: @unchecked Sendable {
    private let lock = NSLock()
    private var generations: [String] = []
    private var counts: [String: [String: Int]] = [:]
    func admit(generation: String, kind: String, event: String) -> Int? {
        lock.withLock {
            if counts[generation] == nil {
                if generations.count == 32 { counts.removeValue(forKey: generations.removeFirst()) }
                generations.append(generation)
                counts[generation] = [:]
            }
            let key = kind + "/" + event
            let count = min((counts[generation]?[key] ?? 0) + 1, 1_000_000)
            counts[generation]?[key] = count
            // Candidate progress at 1, 2, 4, 8...; other repeated stages at most 64.
            return kind == "candidate" ? (count & (count - 1) == 0 ? count : nil) : (count <= 64 ? count : nil)
        }
    }
}

struct WebRTCIceDiagnosticEntry: Codable, Sendable {
    let timestamp: Double
    let uptime: Double?
    let peer: String
    let generation: String
    let record: WebRTCIceDiagnosticRecord
}

struct WebRTCIceDiagnosticJournal: Sendable {
    static let defaultURL = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("NextingRemote", isDirectory: true)
        .appendingPathComponent("ice-diagnostics.jsonl")

    static let performanceURL = defaultURL.deletingLastPathComponent()
        .appendingPathComponent("performance-diagnostics.jsonl")

    let url: URL
    let maximumBytes: Int
    private let performanceMirrorURL: URL?

    init(url: URL = defaultURL, maximumBytes: Int = 2 * 1024 * 1024, performanceMirrorURL: URL? = nil) {
        self.url = url
        self.performanceMirrorURL = performanceMirrorURL ?? (url == Self.defaultURL ? Self.performanceURL : nil)
        self.maximumBytes = max(1024, min(maximumBytes, 2 * 1024 * 1024))
    }

    // The Mac GUI and host can write concurrently. Lock the open inode, avoid
    // following file symlinks, and reset only this bounded diagnostic journal.
    // It is a private local cache, never sent over signaling or Cloud APIs.
    func append(_ record: WebRTCIceDiagnosticRecord, peer: String, generation: String,
                timestamp: Double = Date().timeIntervalSince1970,
                uptime: Double = ProcessInfo.processInfo.systemUptime) -> Bool {
        let written = appendBatch([record], peer: peer, generation: generation, timestamp: timestamp, uptime: uptime)
        // Only allowlisted performance fields enter this separate ring. ICE
        // snapshots can no longer evict startup/media evidence before upload.
        if let performanceMirrorURL, performanceMirrorURL != url {
            let now = timestamp
            let entry = WebRTCIceDiagnosticEntry(timestamp: now, uptime: uptime,
                peer: peer, generation: generation, record: record)
            if let event = RemoteDiagnosticExport.event(entry, now: now) {
                let fields = event.fields.mapValues { value in
                    switch value { case .number(let n): String(n); case .text(let s): s }
                }
                _ = Self(url: performanceMirrorURL).appendBatch(
                    [.init(kind: record.kind, fields: fields)], peer: peer, generation: generation, timestamp: timestamp, uptime: uptime)
            }
        }
        return written
    }

    /// A snapshot and its referenced candidates rotate and append together.
    /// Never block ICE on the file lock; a failed batch remains visibly absent.
    func appendBatch(_ records: [WebRTCIceDiagnosticRecord], peer: String, generation: String,
                     timestamp: Double = Date().timeIntervalSince1970,
                     uptime: Double = ProcessInfo.processInfo.systemUptime) -> Bool {
        guard !records.isEmpty, records.count <= 129 else { return false }
        var data = Data()
        for record in records {
            guard let line = try? JSONEncoder().encode(WebRTCIceDiagnosticEntry(
                timestamp: timestamp, uptime: uptime, peer: peer, generation: generation, record: record
            )), line.count + 1 < maximumBytes - data.count else { return false }
            data.append(line)
            data.append(10)
        }
        do {
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(), withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
        } catch { return false }
        let descriptor = open(url.path, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { return false }
        defer { Darwin.close(descriptor) }
        // Diagnostics must not stall ICE if another process holds this file.
        guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else { return false }
        defer { flock(descriptor, LOCK_UN) }
        var info = stat()
        guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
              info.st_uid == getuid(), info.st_nlink == 1,
              fchmod(descriptor, 0o600) == 0 else { return false }
        if info.st_size > maximumBytes - data.count {
            guard ftruncate(descriptor, 0) == 0 else { return false }
        }
        return data.withUnsafeBytes { bytes in
            var written = 0
            while written < bytes.count {
                let count = Darwin.write(descriptor, bytes.baseAddress!.advanced(by: written), bytes.count - written)
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { return false }
                written += count
            }
            return true
        }
    }
}

/// A slow disk may lose diagnostics, never accumulate unbounded input work.
private final class InputDiagnosticWriter: @unchecked Sendable {
    private let lock = NSLock()
    private let queue = DispatchQueue(label: "ai.nexting.remote.input-diagnostics", qos: .utility)
    private var pending = 0

    func enqueue(_ fields: [String: String], peer: String, generation: String) {
        let admitted = lock.withLock {
            guard pending < 128 else { return false }
            pending += 1
            return true
        }
        guard admitted else { return }
        let timestamp = Date().timeIntervalSince1970
        let uptime = ProcessInfo.processInfo.systemUptime
        queue.async { [self] in
            defer { lock.withLock { pending -= 1 } }
            _ = WebRTCIceDiagnosticJournal().append(.init(kind: "connection", fields: fields),
                peer: peer, generation: generation, timestamp: timestamp, uptime: uptime)
        }
    }
}
