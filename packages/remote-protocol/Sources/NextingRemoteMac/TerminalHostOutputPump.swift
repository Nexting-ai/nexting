#if os(macOS)
import Foundation
import NextingRemoteProtocol
import NextingRemoteWebRTC

/// Ordered per-channel, bounded output scheduler. Its lifetime is one admitted
/// transport. Kept separate so transport authority can revoke queued content
/// even while a native channel is waiting for SCTP credit.
actor TerminalHostOutputPump {
    private let engine: any DataChannelEngine
    private let onFailure: @Sendable (any Error) async -> Void
    private var closed = false
    private var controlQueue: [Data] = []
    private var outputQueue: [Data] = []
    private var controlBytes = 0
    private var outputBytes = 0
    private var outputRevision: UInt64 = 0
    private var controlSender: Task<Void, Never>?
    private var outputSender: Task<Void, Never>?
    init(engine: any DataChannelEngine, onFailure: @escaping @Sendable (any Error) async -> Void) {
        self.engine = engine; self.onFailure = onFailure
    }
    func discardOutput() { outputRevision &+= 1; outputQueue.removeAll(); outputBytes = 0 }
    func close() {
        guard !closed else { return }; closed = true
        controlSender?.cancel(); outputSender?.cancel()
        controlQueue.removeAll(); controlBytes = 0; discardOutput()
    }
    /// Never wait for SCTP drain on the manager's event consumer. Control has
    /// its own worker/budget, so revoke and STOP receipts bypass output backlog.
    func enqueue(_ bytes: Data, channel: String) throws {
        guard !closed else { throw TerminalWireError.closed }
        if channel == TerminalWireCodec.control {
            guard controlQueue.count < 128, controlBytes + bytes.count <= 65536 else { throw TerminalWireError.backpressure }
            controlQueue.append(bytes); controlBytes += bytes.count
            if controlSender == nil { controlSender = Task { [weak self] in await self?.drain(control: true) } }
        } else {
            guard outputQueue.count < 2304, outputBytes + bytes.count <= 18 * 1048576 else { throw TerminalWireError.backpressure }
            outputQueue.append(bytes); outputBytes += bytes.count
            if outputSender == nil { outputSender = Task { [weak self] in await self?.drain(control: false) } }
        }
    }
    private func drain(control: Bool) async {
        defer { if control { controlSender = nil } else { outputSender = nil } }
        let label = control ? TerminalWireCodec.control : TerminalWireCodec.output
        var lastProgress = ContinuousClock.now
        do {
            while !closed && !Task.isCancelled {
                guard let next = control ? controlQueue.first : outputQueue.first else { return }
                let revision = outputRevision
                let buffered = await engine.bufferedAmount(label)
                guard !closed else { return }
                if !control && revision != outputRevision { continue }
                if buffered + UInt64(next.count) > 262144 {
                    guard ContinuousClock.now - lastProgress < .seconds(10) else { throw TerminalWireError.backpressure }
                    try await Task.sleep(for: .milliseconds(2)); continue
                }
                // Remove before awaiting another actor: a revoke may clear the
                // remaining queue while this already-issued send is in flight.
                if control { controlQueue.removeFirst(); controlBytes -= next.count }
                else { outputQueue.removeFirst(); outputBytes -= next.count }
                try await engine.send(next, label: label)
                lastProgress = .now
            }
        } catch { close(); await onFailure(error) }
    }
}
#endif
