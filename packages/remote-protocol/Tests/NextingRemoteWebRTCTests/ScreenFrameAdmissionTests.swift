import Testing
@testable import NextingRemoteWebRTC

@Test func staleQueuedScreenPicturesExpireButIdentityMarkersArePreserved() {
    var gate = ScreenFrameAdmission()
    #expect(gate.admit(enqueuedAt: 0, now: 0.080, marked: false) == true)
    #expect(gate.admit(enqueuedAt: 0, now: 0.081, marked: false) == false)
    #expect(gate.admit(enqueuedAt: 0, now: 0.250, marked: true) == true)
    #expect(gate.dropped == 1)
}

@Test func slowNativeFramesBackOffWithoutStrandingTheEncoderOrReplayingTheQueue() {
    var gate = ScreenFrameAdmission()
    gate.input(.max, now: 0)
    #expect(gate.admit(enqueuedAt: 0.030, now: 0.033, marked: false) == true)
    gate.input(0, now: 0.034)
    #expect(gate.admit(enqueuedAt: 0.065, now: 0.067, marked: false) == false)
    #expect(gate.admit(enqueuedAt: 0.065, now: 0.067, marked: true) == true)
    gate.output(42) // Late callback from before the two newest inputs.
    #expect(gate.admit(enqueuedAt: 0.090, now: 0.100, marked: false) == false)
    #expect(gate.admit(enqueuedAt: 0.135, now: 0.136, marked: false) == true)
    gate.input(1, now: 0.137)
    gate.output(.max)
    #expect(gate.admit(enqueuedAt: 0.160, now: 0.166, marked: false) == false)
    gate.output(0)
    #expect(gate.admit(enqueuedAt: 0.190, now: 0.200, marked: false) == true)
    gate.input(2, now: 0.201)
    gate.output(2) // The SDK silently dropped input 1.
    gate.input(3, now: 0.230)
    #expect(gate.admit(enqueuedAt: 0.260, now: 0.266, marked: false) == true)
    gate.input(4, now: 0.267)
    gate.reset()
    #expect(gate.admit(enqueuedAt: 0.268, now: 0.269, marked: false) == true)
    #expect(gate.dropped == 3)
}

@Test func healthySixtyHertzPipeliningDoesNotTripAdmission() {
    var gate = ScreenFrameAdmission()
    for index in 0..<600 {
        let now = Double(index) / 60
        if index >= 2 { gate.output(UInt32(index - 2)) }
        #expect(gate.admit(enqueuedAt: now - 0.001, now: now, marked: false) == true)
        gate.input(UInt32(index), now: now)
    }
    #expect(gate.dropped == 0)
}
