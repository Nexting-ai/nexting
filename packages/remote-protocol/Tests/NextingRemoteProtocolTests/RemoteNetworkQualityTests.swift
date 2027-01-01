import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func networkQualityBucketsFollowPressureBands() {
    #expect(
        RemoteNetworkQualityPolicy.level(
            roundTripTimeMs: 30,
            packetLossFraction: 0
        ) == .excellent
    )
    #expect(
        RemoteNetworkQualityPolicy.level(
            roundTripTimeMs: 60,
            packetLossFraction: 0.01
        ) == .excellent
    )
    #expect(
        RemoteNetworkQualityPolicy.level(
            roundTripTimeMs: 90,
            packetLossFraction: 0.02
        ) == .good
    )
    #expect(
        RemoteNetworkQualityPolicy.level(
            roundTripTimeMs: 200,
            packetLossFraction: 0.05
        ) == .fair
    )
    #expect(
        RemoteNetworkQualityPolicy.level(
            roundTripTimeMs: 400,
            packetLossFraction: 0
        ) == .poor
    )
    #expect(
        RemoteNetworkQualityPolicy.level(
            roundTripTimeMs: 40,
            packetLossFraction: 0.2
        ) == .poor
    )
}

@Test
func networkQualityWarningOnlyAppearsWhenTheLinkIsBad() {
    #expect(RemoteNetworkQualityPolicy.showsWarning(.excellent) == false)
    #expect(RemoteNetworkQualityPolicy.showsWarning(.good) == false)
    #expect(RemoteNetworkQualityPolicy.showsWarning(nil) == false)
    #expect(RemoteNetworkQualityPolicy.showsWarning(.fair) == true)
    #expect(RemoteNetworkQualityPolicy.showsWarning(.poor) == true)
    #expect(RemoteNetworkQualityPolicy.warningLevel(.good) == nil)
    #expect(RemoteNetworkQualityPolicy.warningLevel(.fair) == .fair)
    #expect(RemoteNetworkQualityPolicy.warningLevel(.poor) == .poor)
}

@Test
func networkQualityRejectsInvalidSamples() {
    #expect(
        RemoteNetworkQualityPolicy.level(
            roundTripTimeMs: .nan,
            packetLossFraction: 0
        ) == nil
    )
    #expect(
        RemoteNetworkQualityPolicy.level(
            roundTripTimeMs: -1,
            packetLossFraction: 0
        ) == nil
    )
    #expect(
        RemoteNetworkQualityPolicy.level(
            roundTripTimeMs: 10,
            packetLossFraction: 1.5
        ) == nil
    )
}

@Test
func networkQualityTrackerDegradesImmediately() {
    var tracker = RemoteNetworkQualityTracker()
    #expect(tracker.ingest(roundTripTimeMs: 30, packetLossFraction: 0) == .excellent)
    #expect(tracker.ingest(roundTripTimeMs: 500, packetLossFraction: 0.3) == .poor)
}

@Test
func networkQualityTrackerUpgradesOnlyAfterConsecutiveBetterSamples() {
    var tracker = RemoteNetworkQualityTracker(requiredUpgradeSamples: 3)
    _ = tracker.ingest(roundTripTimeMs: 500, packetLossFraction: 0.3)
    #expect(tracker.level == .poor)
    #expect(tracker.ingest(roundTripTimeMs: 30, packetLossFraction: 0) == .poor)
    #expect(tracker.ingest(roundTripTimeMs: 30, packetLossFraction: 0) == .poor)
    // A same-level-as-current sample breaks the upgrade streak.
    #expect(tracker.ingest(roundTripTimeMs: 500, packetLossFraction: 0.3) == .poor)
    #expect(tracker.ingest(roundTripTimeMs: 30, packetLossFraction: 0) == .poor)
    #expect(tracker.ingest(roundTripTimeMs: 30, packetLossFraction: 0) == .poor)
    // The third consecutive better sample completes the upgrade.
    #expect(tracker.ingest(roundTripTimeMs: 30, packetLossFraction: 0) == .excellent)
}

@Test
func networkQualityTrackerHoldsLevelOnInvalidSample() {
    var tracker = RemoteNetworkQualityTracker()
    _ = tracker.ingest(roundTripTimeMs: 200, packetLossFraction: 0.05)
    #expect(tracker.level == .fair)
    #expect(tracker.ingest(roundTripTimeMs: .nan, packetLossFraction: 2) == .fair)
}

@Test
func inputBufferPrependRestoresDrainedOrder() {
    var buffer = RemoteInputBuffer(maxReliableEvents: 8)
    let first = RemoteInputEvent.keyboard(
        sequence: 1,
        keyCode: 0x00,
        modifiers: [],
        isDown: true
    )
    let second = RemoteInputEvent.keyboard(
        sequence: 2,
        keyCode: 0x00,
        modifiers: [],
        isDown: false
    )
    buffer.append(first)
    buffer.append(second)
    let drained = buffer.drain()
    let newer = RemoteInputEvent.keyboard(
        sequence: 3,
        keyCode: 0x01,
        modifiers: [],
        isDown: true
    )
    buffer.append(newer)
    buffer.prepend(contentsOf: drained)

    #expect(buffer.drain() == [first, second, newer])
}

@Test
func batchSendFailureReportsSentPrefix() async {
    let events = [
        RemoteInputEvent.keyboard(
            sequence: 1,
            keyCode: 0x00,
            modifiers: [],
            isDown: true
        ),
        RemoteInputEvent.keyboard(
            sequence: 2,
            keyCode: 0x01,
            modifiers: [],
            isDown: true
        ),
        RemoteInputEvent.keyboard(
            sequence: 3,
            keyCode: 0x02,
            modifiers: [],
            isDown: true
        ),
    ]
    do {
        try await RemoteInputSendBatchOperation.run(
            events: events,
            canSend: { _ in true },
            send: { event in
                if event.sequence == 2 {
                    throw RemoteTransportError.dataChannelBackpressure
                }
            }
        )
        Issue.record("expected the batch to throw")
    } catch let failure as RemoteInputSendBatchFailure {
        #expect(failure.sentCount == 1)
        #expect(
            (failure.underlying as? RemoteTransportError)
                == .dataChannelBackpressure
        )
    } catch {
        Issue.record("unexpected error: \(error)")
    }
}

@Test
func displaySwitchFirstStageRebuildsOnlyForLegacyFences() {
    #expect(
        RemoteDisplaySwitchTimeoutPolicy.firstStage(
            fenceRequiresRebuild: true
        ) == .rebuildSession
    )
    #expect(
        RemoteDisplaySwitchTimeoutPolicy.firstStage(
            fenceRequiresRebuild: false
        ) == .admitSlowNetwork
    )
    #expect(RemoteDisplaySwitchTimeoutPolicy.slowNetworkAfter == .seconds(8))
    #expect(
        RemoteDisplaySwitchTimeoutPolicy.rollbackAfterSlowNetwork
            == .seconds(12)
    )
}

@Test
func displayFenceRequiresRebuildOnlyForMarkerlessAcknowledgement() {
    var attempts = RemoteConnectionAttemptFence()
    let attempt = attempts.begin()
    var fence = RemoteDisplayPresentationFence()
    let token = fence.beginSwitch(attempt: attempt)
    #expect(!fence.requiresRebuildOnTimeout(token: token))

    _ = fence.acknowledge(token: token, frameMarkerToken: 42)
    #expect(!fence.requiresRebuildOnTimeout(token: token))

    var legacyFence = RemoteDisplayPresentationFence()
    let legacyToken = legacyFence.beginSwitch(attempt: attempt)
    _ = legacyFence.acknowledge(token: legacyToken, frameMarkerToken: nil)
    #expect(legacyFence.requiresRebuildOnTimeout(token: legacyToken))
}

@Test
func qualityWarningExpiresWithoutNewEvidenceAndRecoversWithoutStaleHysteresis() {
    var tracker = RemoteNetworkQualityTracker()
    let now = ContinuousClock.now
    #expect(tracker.ingest(roundTripTimeMs: 500, packetLossFraction: 0.2, now: now) == .poor)
    #expect(tracker.expire(now: now.advanced(by: .seconds(4))) == .poor)
    #expect(tracker.ingest(roundTripTimeMs: .nan, packetLossFraction: 0,
        now: now.advanced(by: .seconds(4))) == .poor)
    #expect(tracker.expire(now: now.advanced(by: .seconds(5))) == nil)
    #expect(tracker.ingest(roundTripTimeMs: 30, packetLossFraction: 0,
        now: now.advanced(by: .seconds(6))) == .excellent)
}
