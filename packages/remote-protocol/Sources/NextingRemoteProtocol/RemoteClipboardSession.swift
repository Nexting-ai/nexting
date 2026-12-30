import Foundation

/// User-visible clipboard outcomes. No content, only kinds/sizes/reasons.
public enum RemoteClipboardEvent: Equatable, Sendable {
    /// Peer support changed: true once both sides have clipboard enabled.
    case availability(Bool)
    /// Remote content was written to the local clipboard.
    case received(uniformType: String, byteCount: Int)
    /// The local clipboard write failed or remote content was rejected locally.
    case receiveFailed(reason: RemoteClipboardReason)
    /// The peer confirmed it applied our content.
    case delivered(changeId: String, explicit: Bool)
    /// Our send failed (peer rejected, transport failure or no result in time).
    case sendFailed(changeId: String?, reason: RemoteClipboardReason, explicit: Bool)
    /// The peer saw a change it will not transfer (e.g. larger than the limit).
    case peerSkipped(uniformType: String, byteCount: Int, reason: RemoteClipboardReason)
}

/// One clipboard sync endpoint per peer. The host initiates `hello`; a
/// controller only answers, so neither side sends content before the other
/// side explicitly announced support. Transport failures never affect media.
public actor RemoteClipboardSession {
    public typealias Send = @Sendable (Data) async throws -> Void
    public typealias Apply = @Sendable (RemoteClipboardContent) async -> Bool
    public typealias EventHandler = @Sendable (RemoteClipboardEvent) async -> Void

    public enum Role: Sendable { case host, controller }

    private let role: Role
    private let sendFrame: Send
    private let apply: Apply
    private let onEvent: EventHandler
    private let retryDelay: Duration
    private let resultTimeout: Duration
    private var localEnabled: Bool
    private var peerHello: RemoteClipboardHello?
    private var assembler: RemoteClipboardAssembler
    private var echo = RemoteClipboardEchoGuard()
    private var transferToken = 0
    private var pending: [String: (explicit: Bool, digest: String, timeout: Task<Void, Never>)] = [:]
    private var closed = false
    public private(set) var counters = RemoteClipboardCounters()

    public init(
        role: Role,
        localEnabled: Bool,
        retryDelay: Duration = .milliseconds(40),
        resultTimeout: Duration = .seconds(RemoteClipboardPolicy.resultTimeoutSeconds),
        send: @escaping Send,
        apply: @escaping Apply,
        onEvent: @escaping EventHandler
    ) {
        self.role = role
        self.localEnabled = localEnabled
        self.retryDelay = retryDelay
        self.resultTimeout = resultTimeout
        sendFrame = send
        self.apply = apply
        self.onEvent = onEvent
        assembler = .init(limits: .init(enabled: localEnabled))
    }

    public var isAvailable: Bool { localEnabled && (peerHello?.enabled ?? false) && !closed }

    /// Host only. Retries while the optional channel is still opening; a peer
    /// that never answers simply never becomes available.
    public func start(attempts: Int = 40, interval: Duration = .milliseconds(250)) async {
        guard role == .host else { return }
        for _ in 0..<attempts {
            guard !closed, peerHello == nil else { return }
            if (try? await sendFrame(RemoteClipboardCodec.encode(.hello(localHello)))) != nil { return }
            try? await Task.sleep(for: interval)
        }
    }

    /// Records the local clipboard digest present when the session began so
    /// connecting never pushes old clipboard content to the other device.
    public func setBaseline(_ digest: String?) {
        echo = .init(baseline: digest)
    }

    public func setLocalEnabled(_ enabled: Bool) async {
        guard enabled != localEnabled else { return }
        let wasAvailable = isAvailable
        localEnabled = enabled
        assembler.updateLimits(localHello)
        if !enabled { transferToken += 1 }
        // Controllers announce only after the host spoke first.
        if role == .host || peerHello != nil {
            _ = await sendWithBackpressure(.hello(localHello))
        }
        if wasAvailable != isAvailable { await onEvent(.availability(isAvailable)) }
    }

    public func close() {
        closed = true
        transferToken += 1
        for entry in pending.values { entry.timeout.cancel() }
        pending.removeAll()
    }

    /// Automatic watcher path: skips unchanged content, echoes and oversize.
    public func localClipboardChanged(_ content: RemoteClipboardContent) async {
        guard echo.shouldSendObserved(content.sha256) else { return }
        guard isAvailable else { return }
        await transfer(content, explicit: false)
    }

    /// Explicit user action ("Paste to computer"): always sends when available.
    /// Returns the change id, or nil when the send could not start.
    @discardableResult
    public func sendExplicit(_ content: RemoteClipboardContent) async -> String? {
        guard isAvailable else {
            counters.failed += 1
            await onEvent(.sendFailed(changeId: nil, reason: .unavailable, explicit: true))
            return nil
        }
        echo.noteSynced(content.sha256)
        return await transfer(content, explicit: true)
    }

    public func observeWithoutSending(_ digest: String?) {
        echo.noteObserved(digest)
    }

    /// Reports an observed local change that cannot be transferred.
    public func localClipboardSkipped(uniformType: String, byteCount: Int, digest: String?) async {
        if let digest, !echo.shouldSendObserved(digest) { return }
        guard isAvailable else { return }
        counters.skipped += 1
        try? await sendFrame(RemoteClipboardCodec.encode(
            .skipped(uniformType: uniformType, byteCount: byteCount, reason: .tooLarge)))
    }

    public func receive(_ data: Data) async {
        guard !closed, let frame = try? RemoteClipboardCodec.decode(data) else { return }
        switch frame {
        case .hello(let hello):
            let wasAvailable = isAvailable
            let firstHello = peerHello == nil
            peerHello = hello
            if role == .controller, firstHello {
                _ = await sendWithBackpressure(.hello(localHello))
            }
            if !hello.enabled { transferToken += 1 }
            if wasAvailable != isAvailable { await onEvent(.availability(isAvailable)) }
        case .offer, .chunk:
            switch assembler.receive(frame) {
            case .pending, .ignored:
                return
            case .rejected(let changeId, let reason):
                counters.rejected += 1
                if reason != .disabled { await onEvent(.receiveFailed(reason: reason)) }
                _ = await sendWithBackpressure(.result(changeId: changeId, applied: false, reason: reason))
            case .complete(let changeId, let content):
                // Record before writing: the local watcher may observe the
                // write before `apply` returns.
                echo.noteSynced(content.sha256)
                let applied = await apply(content)
                if applied {
                    counters.received += 1
                    counters.receivedBytes += content.data.count
                    await onEvent(.received(uniformType: content.uniformType, byteCount: content.data.count))
                } else {
                    counters.failed += 1
                    await onEvent(.receiveFailed(reason: .writeFailed))
                }
                _ = await sendWithBackpressure(.result(changeId: changeId, applied: applied, reason: applied ? nil : .writeFailed))
            }
        case .result(let changeId, let applied, let reason):
            guard let entry = pending.removeValue(forKey: changeId) else { return }
            entry.timeout.cancel()
            if applied {
                await onEvent(.delivered(changeId: changeId, explicit: entry.explicit))
            } else {
                counters.failed += 1
                await onEvent(.sendFailed(changeId: changeId, reason: reason ?? .invalid, explicit: entry.explicit))
            }
        case .skipped(let uniformType, let byteCount, let reason):
            guard isAvailable else { return }
            await onEvent(.peerSkipped(uniformType: uniformType, byteCount: byteCount, reason: reason))
        }
    }

    private var localHello: RemoteClipboardHello { .init(enabled: localEnabled) }

    @discardableResult
    private func transfer(_ content: RemoteClipboardContent, explicit: Bool) async -> String? {
        guard let limit = RemoteClipboardPolicy.limit(for: content.uniformType), !content.data.isEmpty else {
            counters.skipped += 1
            await onEvent(.sendFailed(changeId: nil, reason: .unsupportedType, explicit: explicit))
            return nil
        }
        guard let peer = peerHello, content.data.count <= limit,
            peer.accepts(content.uniformType, byteCount: content.data.count)
        else {
            counters.skipped += 1
            await onEvent(.sendFailed(changeId: nil, reason: .tooLarge, explicit: explicit))
            return nil
        }
        echo.noteSynced(content.sha256)
        transferToken += 1
        let token = transferToken
        let changeId = UUID().uuidString.lowercased()
        // Supersede: an older pending change no longer reports a result.
        for (id, entry) in pending where !entry.explicit {
            entry.timeout.cancel()
            pending.removeValue(forKey: id)
        }
        let timeout = resultTimeout
        pending[changeId] = (explicit, content.sha256, Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            await self?.expire(changeId)
        })
        for frame in RemoteClipboardCodec.frames(for: content, changeId: changeId) {
            guard token == transferToken, !closed else {
                // A newer change, toggle-off or close cut this transfer short.
                // An explicit send still ends visibly instead of "sending…".
                pending.removeValue(forKey: changeId)?.timeout.cancel()
                if explicit {
                    await onEvent(.sendFailed(changeId: changeId, reason: closed ? .unavailable : .superseded, explicit: true))
                }
                return nil
            }
            guard await sendWithBackpressure(frame) else {
                pending.removeValue(forKey: changeId)?.timeout.cancel()
                counters.failed += 1
                await onEvent(.sendFailed(changeId: changeId, reason: .unavailable, explicit: explicit))
                return nil
            }
        }
        counters.sent += 1
        counters.sentBytes += content.data.count
        return changeId
    }

    private func expire(_ changeId: String) async {
        guard let entry = pending.removeValue(forKey: changeId) else { return }
        counters.failed += 1
        await onEvent(.sendFailed(changeId: changeId, reason: .timeout, explicit: entry.explicit))
    }

    /// Bounded wait while the reliable channel drains (~10 s at default delay).
    private func sendWithBackpressure(_ frame: RemoteClipboardFrame) async -> Bool {
        guard let data = try? RemoteClipboardCodec.encode(frame) else { return false }
        for _ in 0..<250 {
            do {
                try await sendFrame(data)
                return true
            } catch let error as RemoteTransportError where error == .dataChannelBackpressure {
                try? await Task.sleep(for: retryDelay)
            } catch {
                return false
            }
        }
        return false
    }
}
