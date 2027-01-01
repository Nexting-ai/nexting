import Testing
@testable import NextingRemoteWebRTC

@Test func audioBufferBoundsLatencyAndZeroFillsUnderflow() {
    let queue = WebRTCAudioBuffer(capacity: 4)
    [Float(1), 2, 3, 4, 5, 6].withUnsafeBufferPointer { queue.write($0) }
    var result = [Float](repeating: -1, count: 6)
    result.withUnsafeMutableBufferPointer { queue.read(into: $0) }
    #expect(result == [3, 4, 5, 6, 0, 0])
}

@Test func audioBufferTeardownDropsLateSamplesAndOldSound() {
    let queue = WebRTCAudioBuffer(capacity: 4)
    [Float(1), 2].withUnsafeBufferPointer { queue.write($0) }
    queue.reset(enabled: false)
    [Float(3), 4].withUnsafeBufferPointer { queue.write($0) }
    queue.reset(enabled: true)
    var result = [Float](repeating: -1, count: 4)
    result.withUnsafeMutableBufferPointer { queue.read(into: $0) }
    #expect(result == [0, 0, 0, 0])
}
