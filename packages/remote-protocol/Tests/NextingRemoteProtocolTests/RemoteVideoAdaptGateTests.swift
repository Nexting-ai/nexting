import Testing

@testable import NextingRemoteProtocol

@Test
func videoAdaptGateEmitsOnlyWhenTheEncodedSizeChanges() {
    var gate = RemoteVideoAdaptGate()
    let first = gate.consume(width: 1_920, height: 1_080, fps: 60)
    #expect(first?.width == 1_920)
    #expect(first?.height == 1_080)
    #expect(first?.fps == 60)
    #expect(gate.consume(width: 1_920, height: 1_080, fps: 60) == nil)
    let second = gate.consume(width: 2_560, height: 1_440, fps: 60)
    #expect(second?.width == 2_560)
    #expect(second?.height == 1_440)
    #expect(gate.consume(width: 0, height: 1_080, fps: 60) == nil)
}
