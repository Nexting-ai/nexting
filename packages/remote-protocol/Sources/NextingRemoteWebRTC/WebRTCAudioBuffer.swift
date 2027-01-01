import Foundation

/// Fixed-size PCM queue. Overflow discards old sound rather than growing latency.
/// Shared only by capture and the native audio render callback.
public final class WebRTCAudioBuffer: @unchecked Sendable {
    private let lock = NSLock()
    private var samples: [Float]
    private var head = 0
    private var count = 0
    private var enabled = true
    // Cumulative across resets: proves whether capture delivered audible PCM.
    private var written = WebRTCAudioEvidence()

    var evidence: WebRTCAudioEvidence { lock.withLock { written } }

    public init(capacity: Int = 5_760) {
        precondition(capacity > 0)
        samples = .init(repeating: 0, count: capacity)
    }

    public func write(_ input: UnsafeBufferPointer<Float>) {
        let audible = WebRTCAudioEvidence.isAudible(input) // outside the lock the render thread shares
        lock.withLock {
            guard enabled else { return }
            written.record(frames: input.count, audible: audible)
            for value in input {
                if count == samples.count {
                    head = (head + 1) % samples.count
                    count -= 1
                }
                samples[(head + count) % samples.count] = value.isFinite ? value : 0
                count += 1
            }
        }
    }

    public func read(into output: UnsafeMutableBufferPointer<Float>) {
        lock.withLock {
            for i in output.indices {
                if enabled && count > 0 {
                    output[i] = samples[head]
                    head = (head + 1) % samples.count
                    count -= 1
                } else {
                    output[i] = 0
                }
            }
        }
    }

    public func reset(enabled: Bool) {
        lock.withLock {
            self.enabled = enabled
            count = 0
            head = 0
        }
    }
}
