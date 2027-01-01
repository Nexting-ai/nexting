import Testing
@testable import NextingRemoteWebRTC

private let start = ContinuousClock.now
private func at(_ seconds: Int) -> ContinuousClock.Instant { start + .seconds(seconds) }

private extension WebRTCValidatedBitrateFloor {
    @discardableResult
    mutating func clean(_ bps: Int?, rtt: Double = 400, second: Int) -> Int {
        consume(availableBps: bps, loss: 0, roundTripTimeMs: rtt, playoutLimited: false, path: .relay, now: at(second))
    }
}

@Test
func validatedFloorStartsAtTheNativeMinimumWithoutEvidence() {
    var floor = WebRTCValidatedBitrateFloor()
    #expect(floor.floorBps == WebRTCVideoSenderPolicy.floorBitrateBps)
    #expect(floor.consume(availableBps: 16_000_000, loss: nil, roundTripTimeMs: 400,
                          playoutLimited: false, path: .relay, now: at(0)) == WebRTCVideoSenderPolicy.floorBitrateBps)
    #expect(floor.consume(availableBps: 16_000_000, loss: 0, roundTripTimeMs: nil,
                          playoutLimited: false, path: .relay, now: at(1)) == WebRTCVideoSenderPolicy.floorBitrateBps)
    #expect(floor.clean(nil, second: 2) == WebRTCVideoSenderPolicy.floorBitrateBps)
}

@Test
func validatedFloorIsAQuarterOfTheCleanPeakInStepsAndCapped() {
    var floor = WebRTCValidatedBitrateFloor()
    #expect(floor.clean(900_000, second: 0) == WebRTCVideoSenderPolicy.floorBitrateBps)
    #expect(floor.clean(1_200_000, second: 1) == WebRTCVideoSenderPolicy.floorBitrateBps,
            "A 250 kbit/s step never undercuts the shared floor")
    #expect(floor.clean(2_000_000, second: 2) == 500_000)
    #expect(floor.clean(16_000_000, second: 3) == 1_500_000)
}

@Test
func idleTrafficBackoffCannotDropTheBudgetBelowTheEarnedFloor() {
    // Session d3fa88d7: 16 Mbit/s probe-validated, then 271 kbit/s at zero loss.
    var floor = WebRTCValidatedBitrateFloor()
    floor.clean(16_000_000, second: 0)
    #expect(floor.clean(271_000, rtt: 451, second: 1) == 1_500_000)
    #expect(floor.clean(310_000, rtt: 597, second: 2) == 1_500_000)
}

@Test
func validatedFloorDecaysWhenItsEvidenceIsOlderThanOneMinute() {
    var floor = WebRTCValidatedBitrateFloor()
    floor.clean(8_000_000, second: 0)
    for second in 1...59 { floor.clean(2_000_000, second: second) }
    #expect(floor.floorBps == 1_500_000)
    #expect(floor.clean(2_000_000, second: 60) == 1_500_000)
    #expect(floor.clean(2_000_000, second: 61) == 500_000)
}

@Test
func aNewRouteOrStatisticsGapDiscardsTheEvidence() {
    var floor = WebRTCValidatedBitrateFloor()
    floor.clean(16_000_000, second: 0)
    #expect(floor.consume(availableBps: 300_000, loss: 0, roundTripTimeMs: 40, playoutLimited: false,
                          path: .p2p, now: at(1)) == WebRTCVideoSenderPolicy.floorBitrateBps)
    floor.clean(16_000_000, second: 2)
    // More than five seconds without statistics: an idle sample earns nothing.
    #expect(floor.clean(300_000, second: 8) == WebRTCVideoSenderPolicy.floorBitrateBps)
}

@Test
func sustainedLossWithdrawsTheFloorAndHoldsOff() {
    var floor = WebRTCValidatedBitrateFloor()
    floor.clean(16_000_000, second: 0)
    for second in 1...2 {
        floor.consume(availableBps: 1_500_000, loss: 0.08, roundTripTimeMs: 400,
                      playoutLimited: false, path: .relay, now: at(second))
    }
    #expect(floor.floorBps == WebRTCVideoSenderPolicy.floorBitrateBps)
    // Clean samples during the holdoff neither restore nor accumulate evidence.
    #expect(floor.clean(16_000_000, second: 6) == WebRTCVideoSenderPolicy.floorBitrateBps)
    #expect(floor.clean(16_000_000, second: 11) == WebRTCVideoSenderPolicy.floorBitrateBps)
    #expect(floor.clean(4_000_000, second: 13) == 1_000_000)
}

@Test
func isolatedLossySamplesAreNotCongestionButTwoOfThreeAre() {
    var floor = WebRTCValidatedBitrateFloor()
    floor.clean(16_000_000, second: 0)
    func lossy(_ second: Int) -> Int {
        floor.consume(availableBps: 1_500_000, loss: 0.08, roundTripTimeMs: 400,
                      playoutLimited: false, path: .relay, now: at(second))
    }
    // An idle RTCP interval: one lost packet of a dozen reads as 8%.
    #expect(lossy(1) == 1_500_000)
    #expect(floor.clean(1_500_000, second: 2) == 1_500_000)
    #expect(floor.clean(1_500_000, second: 3) == 1_500_000)
    #expect(lossy(4) == 1_500_000)
    // Sustained loss alternates with zero-loss samples between receiver reports.
    #expect(floor.clean(1_500_000, second: 5) == 1_500_000)
    #expect(lossy(6) == WebRTCVideoSenderPolicy.floorBitrateBps)
}

@Test
func queueGrowthSeenAsRttInflationWithdrawsTheFloor() {
    var floor = WebRTCValidatedBitrateFloor()
    floor.clean(16_000_000, rtt: 396, second: 0)
    // The production path itself swung 396–597 ms without self-induced queueing.
    #expect(floor.clean(1_500_000, rtt: 597, second: 1) == 1_500_000)
    #expect(floor.clean(1_500_000, rtt: 597, second: 2) == 1_500_000)
    #expect(floor.clean(1_500_000, rtt: 800, second: 3) == 1_500_000)
    #expect(floor.clean(1_500_000, rtt: 820, second: 4) == WebRTCVideoSenderPolicy.floorBitrateBps)
}

@Test
func receiverPlayoutPressureWithdrawsTheFloor() {
    var floor = WebRTCValidatedBitrateFloor()
    floor.clean(16_000_000, second: 0)
    #expect(floor.consume(availableBps: 1_500_000, loss: 0, roundTripTimeMs: 400,
                          playoutLimited: true, path: .relay, now: at(1)) == 1_500_000)
    #expect(floor.consume(availableBps: 1_500_000, loss: 0, roundTripTimeMs: 400,
                          playoutLimited: true, path: .relay, now: at(2)) == WebRTCVideoSenderPolicy.floorBitrateBps)
}

@Test
func resetDiscardsThePreviousPathsEvidence() {
    var floor = WebRTCValidatedBitrateFloor()
    floor.clean(16_000_000, second: 0)
    floor.reset()
    #expect(floor.floorBps == WebRTCVideoSenderPolicy.floorBitrateBps)
    #expect(floor.clean(300_000, second: 1) == WebRTCVideoSenderPolicy.floorBitrateBps)
}

@Test
func oneStaleConsentRttRepeatedAcrossSamplesIsOneObservation() {
    var floor = WebRTCValidatedBitrateFloor()
    floor.clean(16_000_000, rtt: 396, second: 0)
    // A single 720 ms consent check stays the pair RTT for three 1 Hz samples.
    #expect(floor.clean(1_500_000, rtt: 720, second: 1) == 1_500_000)
    #expect(floor.clean(1_500_000, rtt: 720, second: 2) == 1_500_000)
    #expect(floor.clean(1_500_000, rtt: 720, second: 3) == 1_500_000)
}
