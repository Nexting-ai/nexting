#if os(macOS)
import Foundation
import Testing
@testable import NextingRemoteMac

private actor MarkerExpiryGate {
    private var sleeps: [CheckedContinuation<Void, Never>] = []
    private var observers: [(Int, CheckedContinuation<Void, Never>)] = []

    func sleep() async {
        await withCheckedContinuation { continuation in
            sleeps.append(continuation)
            let ready = observers.filter { sleeps.count >= $0.0 }
            observers.removeAll { sleeps.count >= $0.0 }
            for (_, observer) in ready { observer.resume() }
        }
    }

    func waitForCount(_ count: Int) async {
        if sleeps.count >= count { return }
        await withCheckedContinuation { observers.append((count, $0)) }
    }

    func release(_ index: Int) { sleeps[index].resume() }
}

@Test
func realMarkerDeadlineExpiresWithoutLosingDisplaySwitchResult() async throws {
    let waiter = HostFirstFrameWaiter(markerLifetime: .milliseconds(10))
    let token = await waiter.begin(displayId: "display")
    await waiter.observeEncodedMarker(token: token, displayId: "display")
    #expect(try await waiter.wait(for: token) == token.frameMarkerToken)
    for _ in 0..<100 where waiter.observationToken(displayId: "display") != nil {
        try await Task.sleep(for: .milliseconds(2))
    }
    #expect(waiter.observationToken(displayId: "display") == nil)
}

@Test
func cancelledMarkerTimerCannotExpireReplacementAfterItsSleepReturns() async throws {
    let gate = MarkerExpiryGate()
    let waiter = HostFirstFrameWaiter(markerExpirySleep: { _ in await gate.sleep() })
    let old = await waiter.begin(displayId: "display")
    await waiter.observeEncodedMarker(token: old, displayId: "display")
    _ = try await waiter.wait(for: old)
    await gate.waitForCount(1)

    let replacement = await waiter.begin(displayId: "display")
    await waiter.observeEncodedMarker(token: replacement, displayId: "display")
    _ = try await waiter.wait(for: replacement)
    await gate.waitForCount(2)
    await gate.release(0)
    for _ in 0..<20 { await Task.yield() }
    #expect(waiter.observationToken(displayId: "display") == replacement)

    await gate.release(1)
    for _ in 0..<100 where waiter.observationToken(displayId: "display") != nil {
        await Task.yield()
    }
    #expect(waiter.observationToken(displayId: "display") == nil)
}
#endif
