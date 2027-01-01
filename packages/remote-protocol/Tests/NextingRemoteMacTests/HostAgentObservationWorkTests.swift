import Foundation
import Testing
@testable import NextingRemoteMac

@Test func focusStormRetainsOnlyNewestObservationAndStopFinishesIt() async {
    let signals = HostAgentObservationSignals()
    for _ in 0..<1000 { signals.invalidate() }
    #expect(signals.revision == 1000)
    var iterator = signals.events.makeAsyncIterator()
    #expect(await iterator.next() == 1000)
    let observed = signals.revision
    signals.invalidate()
    #expect(!signals.isCurrent(observed))
    #expect(await iterator.next() == 1001)
    signals.finish()
    signals.invalidate()
    #expect(await iterator.next() == nil)
    #expect(!signals.isCurrent(1001))
}

@Test func cancelledProbeStillOwnsAdmissionUntilTheNativeCallActuallyReturns() async {
    let admission = HostAgentProbeAdmission()
    let entered = AsyncStream<Void>.makeStream()
    let release = AsyncStream<Void>.makeStream()
    let worker = Task {
        #expect(admission.acquire())
        defer { admission.release() }
        entered.continuation.yield(())
        // A native call need not cooperate with Task cancellation.
        await withCheckedContinuation { continuation in
            Task.detached {
                for await _ in release.stream { break }
                continuation.resume()
            }
        }
    }
    for await _ in entered.stream { break }
    worker.cancel()
    for _ in 0..<100 { #expect(!admission.acquire()) }
    release.continuation.yield(())
    await worker.value
    #expect(admission.acquire())
    admission.release()
}

@Test func observationStartsAreSettledAndRateLimited() {
    let now = ContinuousClock.now
    #expect(HostAgentObservationSignals.startTime(now: now, previous: nil) == now.advanced(by: .milliseconds(150)))
    #expect(HostAgentObservationSignals.startTime(now: now, previous: now) == now.advanced(by: .seconds(1)))
}

@Test func slowObservationCoalescesAThousandEventsIntoOneFollowup() async {
    let signals = HostAgentObservationSignals()
    let starts = AsyncStream<UInt64>.makeStream()
    let release = AsyncStream<Void>.makeStream()
    let consumer = Task {
        await signals.consume { revision in
            starts.continuation.yield(revision)
            if revision == 1 {
                for await _ in release.stream { break }
                #expect(!signals.isCurrent(revision), "old results must be discarded")
            } else {
                #expect(revision == 1001)
                signals.finish()
            }
            return true
        }
        starts.continuation.finish()
    }
    signals.invalidate()
    var iterator = starts.stream.makeAsyncIterator()
    #expect(await iterator.next() == 1)
    for _ in 0..<1000 { signals.invalidate() }
    release.continuation.yield(())
    #expect(await iterator.next() == 1001)
    #expect(await iterator.next() == nil)
    await consumer.value
}

@Test func replacementObservationCannotBypassHostRateLimit() {
    let admission = HostAgentProbeAdmission()
    #expect(admission.acquire(minimumInterval: .seconds(1)))
    admission.release()
    #expect(!admission.acquire(minimumInterval: .seconds(1)))
    #expect(admission.acquire(), "explicit second-step lookup can run after observation actually returns")
    admission.release()
}
