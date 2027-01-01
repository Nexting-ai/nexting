import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test func agentObservationMustSettleAgainAfterEveryInterruption() {
    let start = ContinuousClock.now
    var gate = RemoteAgentObservationGate()
    let result0 = !gate.allows(ready: false, frameVersion: 1, now: start)
    #expect(result0)
    let result1 = !gate.allows(ready: true, frameVersion: 2, now: start)
    #expect(result1)
    let result2 = !gate.allows(ready: true, frameVersion: 3, now: start.advanced(by: .seconds(2)))
    #expect(result2)
    let result3 = gate.allows(ready: true, frameVersion: 4, now: start.advanced(by: .seconds(3)))
    #expect(result3)
    let result4 = !gate.allows(ready: false, frameVersion: 5, now: start.advanced(by: .seconds(4)))
    #expect(result4)
    let result5 = !gate.allows(ready: true, frameVersion: 6, now: start.advanced(by: .seconds(8)))
    #expect(result5)
    let result6 = gate.allows(ready: true, frameVersion: 7, now: start.advanced(by: .seconds(11)))
    #expect(result6)
    gate.reset()
    let result7 = !gate.allows(ready: true, frameVersion: 8, now: start.advanced(by: .seconds(12)))
    #expect(result7)
}

@Test func stalledFramesDisableObservationEvenWhileTransportRemainsConnected() {
    var gate = RemoteAgentObservationGate()
    let now = ContinuousClock.now
    _ = gate.allows(ready: true, frameVersion: 1, now: now)
    _ = gate.allows(ready: true, frameVersion: 2, now: now.advanced(by: .seconds(2)))
    let settled = gate.allows(ready: true, frameVersion: 3, now: now.advanced(by: .seconds(3)))
    #expect(settled)
    let stalled = gate.allows(ready: true, frameVersion: 3, now: now.advanced(by: .seconds(5)))
    #expect(!stalled)
    let resumed = gate.allows(ready: true, frameVersion: 4, now: now.advanced(by: .seconds(6)))
    #expect(!resumed)
}
