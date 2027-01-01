import Foundation
import Testing
@testable import NextingRemoteWebRTC

private actor TerminalQueueGate {
    var release: CheckedContinuation<Void, Never>?
    var entered = false
    var received = 0
    var failed = 0
    func event(_ event: DataChannelEngineEvent) async {
        if case .state(.failed) = event { failed += 1; return }
        if !entered { entered = true; await withCheckedContinuation { release = $0 } }
        received += 1
    }
    func resume() { release?.resume(); release = nil }
}
struct TerminalEventQueueTests {
    @Test func fullSnapshotAndDeltaBurstFitsWhileConsumerIsBusy() async throws {
        let gate = TerminalQueueGate()
        let relay = DataChannelEventRelay(maximumPendingEvents: 2432, maximumPendingBytes: 20 * 1048576)
        relay.setHandler { await gate.event($0) }
        relay.emit(.channelOpened("terminal-output-v1"))
        for _ in 0..<1000 { if await gate.entered { break }; await Task.yield() }
        #expect(await gate.entered)
        // Real wire maximum, not tiny stubs: 8MiB payload + 1MiB delta and
        // all per-frame headers fit at 1152 x 16KiB.
        let bytes = Data(repeating: 0x41, count: 16384)
        for _ in 0..<1152 { relay.emit(.message(label: "terminal-output-v1", data: bytes)) }
        #expect(await gate.failed == 0)
        await gate.resume()
        for _ in 0..<10000 { if await gate.received == 1153 { break }; await Task.yield() }
        #expect(await gate.received == 1153)
        #expect(await gate.failed == 0)
        relay.finish()
    }
    @Test func byteLimitFailsOnceInsteadOfDroppingAndContinuing() async throws {
        let gate = TerminalQueueGate()
        let relay = DataChannelEventRelay(maximumPendingEvents: 2432, maximumPendingBytes: 32768)
        relay.setHandler { await gate.event($0) }
        relay.emit(.channelOpened("terminal-output-v1"))
        for _ in 0..<1000 { if await gate.entered { break }; await Task.yield() }
        let bytes = Data(repeating: 0x41, count: 16384)
        for _ in 0..<10 { relay.emit(.message(label: "terminal-output-v1", data: bytes)) }
        for _ in 0..<1000 { if await gate.failed == 1 { break }; await Task.yield() }
        #expect(await gate.failed == 1)
        await gate.resume(); relay.finish()
    }
}
