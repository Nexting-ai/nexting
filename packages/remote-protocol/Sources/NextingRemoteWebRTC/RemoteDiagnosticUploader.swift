import Foundation
import CryptoKit
import Darwin

/// Exports an explicit numeric subset; the ICE journal itself (IP/ports) stays local.
public struct RemoteDiagnosticEvent: Codable, Sendable {
    let id: String
    let timestamp: Double
    let uptime: Double
    let peer: String
    let kind: String
    let fields: [String: RemoteDiagnosticValue]
}
public enum RemoteDiagnosticValue: Codable, Sendable {
    case number(Double), text(String)
    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let n = try? c.decode(Double.self) { self = .number(n) }
        else { self = .text(try c.decode(String.self)) }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self { case .number(let n): try c.encode(n); case .text(let s): try c.encode(s) }
    }
}
struct RemoteDiagnosticExport {
    static let numeric = Set([
        "presentedFps", "firstFrameMs", "maxFrameGapMs", "renewalStage", "renewalMs", "renewalTimeout", "encoderCallSamples", "encoderPrepareTotalMs", "encoderCallTotalMs", "encoderCallMaxMs",
        "inputStage", "inputSequence", "inputEpoch", "inputQueueMs", "inputSendToAckMs", "inputQueuedToAckMs", "inputInjectMs", "inputAckToPresentationMs",
        "sentFrames", "sentPackets", "receivedPackets", "retransmittedPackets", "nacksReceived", "nacksSent", "receiverReportAgeMs", "mediaRttMs",
        "sendQueueMs", "sendCapBps", "sendQueueGate", "presentationPending", "presentationDroppedTotal",
        "httpStatus", "retrySeconds", "serverSocketReceivedAtMs", "serverQueueMs", "serverPendingMessages", "serverPendingBytes", "signalWriteMs", "startupPingMs", "roomCredentialMs", "roomHandshakeMs", "roomWarmMs", "roomWarmAgeMs", "refreshRequested", "intervalSeconds", "rttMs", "loss", "encodeMs", "decodeMs", "jitterMs", "processingMs",
        "availableBps", "bytesSent", "bytesReceived", "encoded", "decoded", "rendered", "dropped", "fps",
        "width", "height", "elapsedMs", "acceptedVersion", "presentedVersion",
        "fpsLimit", "scale", "startup", "rttGate", "rttHigh", "playoutGate", "feedbackAgeMs", "submitted",
        "attempt", "errorCode",
        "localCandidates", "remoteCandidates", "candidatePairs", "localHost", "localSrflx", "localRelay", "remoteHost", "remoteSrflx", "remoteRelay", "succeededPairs", "selectedPairs", "requestsSent", "responsesReceived", "requestsReceived", "responsesSent", "serverReceivedAtMs", "serverProcessingMs", "forwardEnqueued", "serverBuffered", "peerConfigured", "iceRestart", "peerClosed", "closeCode", "recoveryAttempt", "socketAttempt", "roomReused", "code",
        "renderSamples", "decodeToDrawMs", "decodeToDrawMaxMs", "drawSubmitMs", "drawSubmitMaxMs",
        "submitToCallbackMs", "submitToCallbackMaxMs", "callbackToMainMs", "callbackToMainMaxMs",
        "videoRecoveryTimeout", "answerApplyMs", "signalReceiptMs", "signalReceiptTimeout", "startupPingFailed", "socketOpenMs", "dnsMs", "connectMs", "tlsMs", "responseWaitMs", "transportDisconnected",
        "reusedConnection", "proxyConnection", "transactionIndex", "transactionCount",
        "signalElapsedMs", "signalQueueDepth", "signalCount",
        "videoStalled", "receivedFrames", "relayRefreshPending", "relayRefreshAppliedTotal", "relayRefreshSuppressedTotal", "relayRefreshExpiredTotal", "relayRefreshCancelledTotal", "keyframeOutputTotal", "refreshRequestTotal", "encoderInputTotal", "encoderOutputTotal", "encoderErrorTotal", "encoderInputAgeMs", "encoderOutputAgeMs", "encoderTargetKbps", "encoderTargetFps",
        "freshTotal", "replayTotal", "unconfirmedTotal", "freshAgeMs", "sourceDroppedTotal", "pendingContent", "cpuGate", "thermalGate", "acceptedTotal", "rejectedTotal", "acceptedAgeMs", "presentedTotal", "presentedAgeMs", "controlReady", "switchPending",
        "jitterTargetMs", "jitterMinimumMs", "freezes", "freezeMs", "intervalMaxFrameGapMs", "windowVisible", "windowKey", "renderPaused", "renderFps",
        "relayHealthDegraded", "relayHealthDegradedSamples", "relayHealthRefresh", "relayHealthRestart", "mediaPathDowngrade",
        "resolutionAttempt", "replyMs"
    ])
    static let enums: [String: Set<String>] = [
        "roomWarmState": ["idle", "warming", "handshaking", "ready", "failed", "timedOut", "closed"],
        "roomAcquireReason": ["acquired", "warming", "unavailable", "ready", "leased", "releasing", "closed"],
        "dtlsState": ["new", "connecting", "connected", "closed", "failed"],
        "addressFamily": ["unknown", "ipv4", "ipv6"],
        "serverTransport": ["udp", "tcp", "tls"],
        "serverScheme": ["stun", "turn"],
        "failureCause": ["pingTimeout", "urlError", "posixError", "other"],
        "failurePhase": ["read", "write", "ping", "unknown"],
        "protocol": ["udp", "tcp"],
        "relayProtocol": ["udp", "tcp", "tls"],
        "candidateType": ["host", "srflx", "prflx", "relay"],
        "videoCodec": ["h264", "h265"],
        "videoCodecFallback": ["not_negotiated", "encoder_init_failed", "encoder_no_output", "encoder_stalled", "decoder_failed", "decoder_stalled"],
        "direction": ["localGenerated", "localSignalSent", "remoteReceived", "remoteAccepted", "remoteRejected"],
        "domain": ["NSURLErrorDomain", "NSPOSIXErrorDomain", "other"],
        "component": ["ice", "iceGathering", "peerConnection", "signaling", "connection", "dataChannel.control", "dataChannel.motion", "dataChannel.agent-context"],
        "terminalReason": ["controller_closed", "remote_connection_timeout", "peer_unreachable_timeout", "other"],
        "path": ["unknown", "lan", "p2p", "relay", "tcpFallback"],
        "networkPathClass": ["unavailable", "cellular", "wifi", "wired", "other", "mixed"],
        "limited": ["unknown", "none", "cpu", "bandwidth", "other"],
        "state": ["paused", "resumed", "interrupted", "recovered", "new", "checking", "connected", "completed", "disconnected", "failed", "closed", "gathering", "complete", "stable", "haveLocalOffer", "haveRemoteOffer", "haveLocalPrAnswer", "haveRemotePrAnswer", "connecting", "open", "closing", "unknown"],
        "signalEvent": ["queued", "sent", "received", "handled", "dropped", "deferred", "applyFailed"],
        "signalDirection": ["controller", "host"],
        "signalType": ["description.offer", "description.answer", "candidate", "iceServers", "path", "controlReady", "close", "restartRequest", "controlReadyRequest", "natPunch", "roomReady", "join", "leave", "session_offered", "signalDeliveryReady", "signalDeliveryReceipt", "unsupported"],
        "signalReason": ["stale_generation", "socket_replaced", "invalid_wire_value", "peer_apply_failed", "queue_full", "transport_closed", "unsupported", "close_notification", "replay", "superseded_offer", "legacy_ignored"],
        "fromPath": ["unknown", "lan", "p2p", "relay", "tcpFallback"],
        "toPath": ["unknown", "lan", "p2p", "relay", "tcpFallback"],
        "engine": ["claude", "codex", "cursor", "grok", "computer"],
        "resolutionOutcome": ["identified", "busy", "timedOut", "unavailable", "targetChanged", "unsupported", "unconfirmed", "sendFailed", "dropped"],
        "resolutionStep": ["ineligible", "cancelled", "not_current", "foreground_not_codex", "foreground_pid_changed", "copy_route_unavailable", "unsupported_copy_route", "request_expired_before_shortcut_check", "shortcut_overridden_or_unreadable", "unsupported_keyboard_layout", "window_unavailable", "window_changed", "clipboard_unavailable", "request_expired_before_copy", "input_or_focus_changed", "shortcut_unavailable", "timeout_or_cancelled", "clipboard_reply_rejected", "cold_burst_retried", "resolved", "busy", "other"],
        "abandonReason": ["input", "stopped", "transportOutage", "permissionSuspended", "expired", "generation", "inputEpoch", "display", "superseded"],
        "cancelInput": ["pointer.move", "pointer.absolute", "pointer.button", "keyboard.key", "keyboard.text", "pointer.scroll", "display.select", "display.presented", "clipboard.metadata"],
        "stage": ["connection.requested", "session.requested", "session.created", "host.accepted", "host.offerPrepared", "host.offerWriteStarted", "host.offerSent", "host.offerAccepted", "host.answerReceived", "host.answerApplied", "signal.credentialRequested", "webrtc.peerPreparationStarted", "webrtc.peerPreparationFinished", "signal.credential", "signal.socketStarted", "signal.firstMessage", "signal.answerAccepted", "webrtc.offerReceived", "webrtc.answerPrepared", "webrtc.answerWriteStarted", "webrtc.answerSent", "webrtc.connected", "video.firstFrameDecoded", "video.firstDecodedFrameDelivered", "video.firstFramePresented", "control.ready", "video.waitNotice", "video.presentationWaitNotice", "connection.deadlineExpired", "capture.switchRequested", "capture.retargeted", "capture.rebuilding", "capture.targetFrame", "capture.firstSample", "capture.startReturned", "capture.startedBySample", "host.controlReady", "capture.exclusionApplied", "privacy.firstState", "privacy.stateMissing", "cursor.firstState"]
    ]
    static func event(_ entry: WebRTCIceDiagnosticEntry, now: Double) -> RemoteDiagnosticEvent? {
        guard ["media", "adaptation", "controllerStartup", "presentation", "capture", "connection", "iceSummary", "candidate", "candidateError", "state", "signalFailure", "artifactUpload", "agentResolution"].contains(entry.record.kind),
              entry.timestamp.isFinite, entry.timestamp >= now - 7 * 86400, entry.timestamp <= now + 300,
              let uptime = entry.uptime, uptime.isFinite, uptime >= 0, uptime <= 1e12,
              entry.peer == "controller" || UUID(uuidString: entry.peer) != nil else { return nil }
        var fields: [String: RemoteDiagnosticValue] = [:]
        for (key, value) in entry.record.fields {
            if numeric.contains(key), let n = Double(value), n.isFinite, abs(n) <= 1e15 {
                fields[key] = .number(n)
            } else if key == "signalID", let id = UUID(uuidString: value) {
                fields[key] = .text(id.uuidString.lowercased())
            } else if enums[key]?.contains(value) == true { fields[key] = .text(value) }
        }
        guard !fields.isEmpty, fields.count <= 32 else { return nil }
        let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
        // Hash the sanitized identity, never the raw diagnostic record.
        let provisional = RemoteDiagnosticEvent(id: "", timestamp: entry.timestamp, uptime: uptime,
            peer: entry.peer, kind: entry.record.kind, fields: fields)
        guard let bytes = try? encoder.encode(provisional), bytes.count < 1700 else { return nil }
        let id = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        return .init(id: id, timestamp: entry.timestamp, uptime: uptime, peer: entry.peer, kind: entry.record.kind, fields: fields)
    }
}

public struct RemoteDiagnosticCredential: Sendable {
    public let ownerID: String
    public let token: String
    public let deviceID: String
    public init(ownerID: String, token: String, deviceID: String) {
        self.ownerID = ownerID.lowercased(); self.token = token; self.deviceID = deviceID
    }
}

public struct RemoteDiagnosticBatch: Codable, Sendable {
    let role: RemoteDiagnosticUploader.Role
    let platform: String
    let version: String
    let events: [RemoteDiagnosticEvent]
}

/// Bounded, off-media-path upload. Journal rotation can lose old evidence; neither
/// acknowledgement nor missing samples assert complete coverage or zero latency.
public actor RemoteDiagnosticUploader {
    public enum Role: String, Codable, Sendable { case controller, host }
    public typealias Credentials = @Sendable () async throws -> RemoteDiagnosticCredential
    struct Binding: Codable, Sendable {
        let sessionID: String
        let ownerID: String
        let boundAt: Double
        var acknowledged: [String] = []
        // Rejected is not acknowledged. Keep local evidence and retry after server repair.
        var deferred: [String: Double]? = nil
    }
    private struct Receipt: Decodable { let ok: Bool; let accepted: [String] }
    let role: Role
    let pathDirectory: URL
    let journalURL: URL
    private let stateURL: URL
    let baseURL: URL
    let session: URLSession
    let mediaActivity: RemoteMediaActivity
    var bindings: [Binding] = []
    private var restored = false
    var credentials: Credentials?
    public typealias HostUpload = @Sendable (String, String, RemoteDiagnosticBatch) async throws -> [String]
    private var hostUpload: HostUpload?
    public typealias HostPathUpload = @Sendable (String, String, RemotePathChunk) async throws -> RemotePathArtifactReceipt
    var hostPathUpload: HostPathUpload?
    let uploadDiagnosticPeer = UUID().uuidString
    var pathRetry = RemotePathUploadRetry()
    private var diagnosticRetry = RemotePathUploadRetry()
    let uploadClock: @Sendable () -> TimeInterval
    var pathUploading = false
    private var pathWorker: Task<Void, Never>?
    private var worker: Task<Void, Never>?
    private var flushing = false
    private var pendingFullFlush = false
    private var pendingSessionFlushes = Set<String>()

    public init(role: Role, baseURL: URL,
                directory: URL? = nil, journalURL: URL? = nil,
                session: URLSession = .shared,
                mediaActivity: RemoteMediaActivity = .shared,
                uploadClock: @escaping @Sendable () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.role = role; self.baseURL = baseURL; self.session = session
        self.mediaActivity = mediaActivity
        self.uploadClock = uploadClock
        self.pathDirectory = directory?.appendingPathComponent("path-artifacts") ?? RemotePathTrace.root
        self.journalURL = journalURL ?? WebRTCIceDiagnosticJournal.performanceURL
        let directory = directory ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("NextingRemote/diagnostic-upload", isDirectory: true)
        stateURL = directory.appendingPathComponent("\(role.rawValue).json")
    }
    private func restoreIfNeeded() {
        guard !restored else { return }
        restored = true
        if let data = try? Data(contentsOf: stateURL), data.count <= 4 * 1024 * 1024,
           let saved = try? JSONDecoder().decode([Binding].self, from: data) {
            let cutoff = Date().timeIntervalSince1970 - 7 * 86400
            bindings = Array(saved.filter { UUID(uuidString: $0.sessionID) != nil && UUID(uuidString: $0.ownerID) != nil && $0.boundAt >= cutoff }.suffix(32))
        }
    }
    deinit { worker?.cancel(); pathWorker?.cancel() }

    public func start(credentials: @escaping Credentials) {
        restoreIfNeeded()
        self.credentials = credentials
        if pathWorker == nil {
            pathWorker = Task(priority: .utility) { [weak self] in
                while !Task.isCancelled {
                    await self?.uploadPathArtifacts()
                    do { try await Task.sleep(for: .seconds(2)) } catch { return }
                }
            }
        }
        guard worker == nil else { return }
        worker = Task(priority: .utility) { [weak self] in
            while !Task.isCancelled {
                await self?.flush()
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
    }
    /// Background hosts authenticate with their enrolled key, never a user JWT.
    /// The UUID scope is the host identity; the Cloud resolves its account.
    public func startHost(scope: @escaping @Sendable () async throws -> String,
                          upload: @escaping HostUpload, pathUpload: HostPathUpload? = nil) {
        guard role == .host else { return }
        hostUpload = upload
        hostPathUpload = pathUpload
        start { .init(ownerID: try await scope(), token: "", deviceID: "") }
    }

    public func stop() { worker?.cancel(); worker = nil; pathWorker?.cancel(); pathWorker = nil; credentials = nil; hostUpload = nil; hostPathUpload = nil }

    /// Called only after a session belongs to the captured authenticated account.
    public func bind(sessionID: String, ownerID: String) {
        restoreIfNeeded()
        guard UUID(uuidString: sessionID) != nil, UUID(uuidString: ownerID) != nil else { return }
        let owner = ownerID.lowercased()
        if bindings.contains(where: { $0.sessionID == sessionID && $0.ownerID == owner }) { return }
        bindings.removeAll { $0.sessionID == sessionID || $0.boundAt < Date().timeIntervalSince1970 - 7 * 86400 }
        bindings.append(.init(sessionID: sessionID, ownerID: owner, boundAt: Date().timeIntervalSince1970))
        bindings = Array(bindings.suffix(32))
        persist()
    }

    public func flush(sessionID: String? = nil) async {
        if let sessionID, UUID(uuidString: sessionID) == nil { return }
        if flushing {
            if let sessionID { pendingSessionFlushes.insert(sessionID) }
            else { pendingFullFlush = true }
            return
        }
        guard !bindings.isEmpty, let credentials else { return }
        flushing = true
        defer {
            flushing = false
            let fullFlush = pendingFullFlush
            let sessionFlushes = pendingSessionFlushes
            pendingFullFlush = false
            pendingSessionFlushes.removeAll()
            if fullFlush || !sessionFlushes.isEmpty {
                Task { [weak self] in
                    guard let self else { return }
                    if fullFlush { await self.flush() }
                    else {
                        for sessionID in sessionFlushes {
                            await self.flush(sessionID: sessionID)
                        }
                    }
                }
            }
        }
        do {
            let auth = try await credentials()
            guard (hostUpload != nil || (!auth.token.isEmpty && !auth.deviceID.isEmpty)), UUID(uuidString: auth.ownerID) != nil,
                  let data = try? Data(contentsOf: journalURL), data.count <= 2 * 1024 * 1024 else { return }
            let now = Date().timeIntervalSince1970
            let decoder = JSONDecoder()
            let entries = data.split(separator: 10).compactMap { try? decoder.decode(WebRTCIceDiagnosticEntry.self, from: Data($0)) }
            let eligibleBindings = bindings.filter {
                $0.ownerID == auth.ownerID && $0.boundAt >= now - 7 * 86400
                    && (sessionID == nil || $0.sessionID == sessionID)
            }
            let eligible = Set(eligibleBindings.map(\.sessionID))
            diagnosticRetry.retain(Set(bindings.filter { $0.ownerID == auth.ownerID }.map(\.sessionID)))
            var retainedBySession: [String: [RemoteDiagnosticEvent]] = [:]
            for entry in entries where eligible.contains(entry.generation) {
                if let event = RemoteDiagnosticExport.event(entry, now: now) {
                    retainedBySession[entry.generation, default: []].append(event)
                }
            }
            // Sanitize/hash each retained record once per tick, not once per batch.
            // Fair one-batch-per-session pass, at most four requests per tick.
            var sent = 0
            for binding in (0..<4).flatMap({ _ in eligibleBindings.reversed() }) {
                guard sent < 4, !Task.isCancelled else { break }
                guard diagnosticRetry.canAttempt(binding.sessionID, now: uploadClock()) else { continue }
                let saved = bindings.first(where: { $0.sessionID == binding.sessionID && $0.ownerID == auth.ownerID })
                let ack = Set(saved?.acknowledged ?? [])
                let deferred = saved?.deferred ?? [:]
                var seen = Set<String>()
                let retained = retainedBySession[binding.sessionID] ?? []
                let retainedIDs = Set(retained.map(\.id))
                let events = retained.filter { !ack.contains($0.id) && (deferred[$0.id] ?? 0) <= now && seen.insert($0.id).inserted }
                guard !events.isEmpty else { continue }
                let batch = Array(events.prefix(32))
                // Recheck ownership immediately before sending, including account changes during I/O.
                let current = try await credentials()
                guard current.ownerID == auth.ownerID, !Task.isCancelled else { return }
                var request = URLRequest(url: baseURL.appendingPathComponent("api/v1/remote/sessions/\(binding.sessionID)/diagnostics"))
                request.httpMethod = "POST"; request.timeoutInterval = 8
                request.setValue("Bearer \(current.token)", forHTTPHeaderField: "Authorization")
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.setValue(current.deviceID, forHTTPHeaderField: "X-Device-Id")
                #if os(iOS)
                let platform = "ios"
                #else
                let platform = "macos"
                #endif
                let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown"
                let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "unknown"
                let label = String("\(version)(\(build))".prefix(64))
                let payload = RemoteDiagnosticBatch(role: role, platform: platform, version: label, events: batch)
                let acknowledged: [String]
                sent += 1 // Failures consume the same bounded request budget.
                do {
                    if let hostUpload {
                        acknowledged = try await hostUpload(binding.sessionID, auth.ownerID, payload)
                    } else {
                        request.httpBody = try JSONEncoder().encode(payload)
                        let (responseData, response) = try await session.data(for: request)
                        guard let http = response as? HTTPURLResponse else { return }
                        guard http.statusCode == 200 else {
                            throw RemoteDiagnosticUploadFailure(statusCode: http.statusCode,
                                retryAfter: http.value(forHTTPHeaderField: "Retry-After"))
                        }
                        guard responseData.count <= 8192,
                              let receipt = try? decoder.decode(Receipt.self, from: responseData), receipt.ok else { return }
                        acknowledged = receipt.accepted
                    }
                } catch {
                    guard !Task.isCancelled,
                          let index = bindings.firstIndex(where: { $0.sessionID == binding.sessionID && $0.ownerID == auth.ownerID }) else { return }
                    let status = (error as? RemoteDiagnosticUploadFailure)?.statusCode ?? 0
                    if [400, 413, 422].contains(status) {
                        // A mixed-version schema failure must not head-of-line block
                        // later startup/presentation evidence. Never fake server ACKs.
                        var pending = deferred.filter { retainedIDs.contains($0.key) && $0.value > now }
                        for event in batch { pending[event.id] = now + 86400 }
                        bindings[index].deferred = pending
                        persist()
                    } else {
                        _ = diagnosticRetry.failed(binding.sessionID, error: error, now: uploadClock())
                    }
                    WebRTCDiag.log("remote diagnostic upload deferred http=\(status)")
                    continue
                }
                diagnosticRetry.entries.removeValue(forKey: binding.sessionID)
                let accepted = Set(acknowledged).intersection(batch.map(\.id))
                guard let index = bindings.firstIndex(where: { $0.sessionID == binding.sessionID && $0.ownerID == auth.ownerID }) else { continue }
                bindings[index].acknowledged = Array(ack.intersection(retainedIDs).union(accepted)).sorted()
                bindings[index].deferred = deferred.filter { retainedIDs.contains($0.key) && !accepted.contains($0.key) && $0.value > now }
                persist()
            }
        } catch {
            // Preserve evidence for the next tick/relaunch, independent of media recovery.
            WebRTCDiag.log("remote diagnostic upload deferred")
        }
    }
    private func persist() {
        do {
            let directory = stateURL.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let data = try JSONEncoder().encode(bindings)
            let temporary = directory.appendingPathComponent(UUID().uuidString + ".tmp")
            defer { try? FileManager.default.removeItem(at: temporary) }
            guard FileManager.default.createFile(atPath: temporary.path, contents: data, attributes: [.posixPermissions: 0o600]),
                  Darwin.rename(temporary.path, stateURL.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
        } catch { WebRTCDiag.log("remote diagnostic upload acknowledgement not persisted") }
    }
}
