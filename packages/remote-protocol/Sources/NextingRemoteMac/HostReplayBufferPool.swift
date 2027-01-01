#if os(macOS)
import CoreVideo
import Foundation

/// Owns copies independently of ScreenCaptureKit. Consumers retain buffers;
/// CoreVideo can reuse one only after all consumers have released it.
final class HostReplayBufferPool: @unchecked Sendable {
    private let lock = NSLock()
    private let capacity: Int
    private var pool: CVPixelBufferPool?
    private var dimensions: (Int, Int)?

    init(capacity: Int = 3) { self.capacity = max(2, capacity) }

    func copy(_ source: CVPixelBuffer) -> CVPixelBuffer? {
        lock.withLock {
            let width = CVPixelBufferGetWidth(source)
            let height = CVPixelBufferGetHeight(source)
            guard width > 0, height > 0,
                  CVPixelBufferGetPixelFormatType(source) == kCVPixelFormatType_32BGRA else { return nil }
            if dimensions?.0 != width || dimensions?.1 != height {
                pool = nil; dimensions = nil
                let attributes: [CFString: Any] = [
                    kCVPixelBufferWidthKey: width, kCVPixelBufferHeightKey: height,
                    kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
                    kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
                ]
                guard CVPixelBufferPoolCreate(nil, nil, attributes as CFDictionary, &pool) == kCVReturnSuccess else { return nil }
                dimensions = (width, height)
            }
            guard let pool else { return nil }
            var destination: CVPixelBuffer?
            let limits = [kCVPixelBufferPoolAllocationThresholdKey: capacity] as CFDictionary
            guard CVPixelBufferPoolCreatePixelBufferWithAuxAttributes(nil, pool, limits, &destination) == kCVReturnSuccess,
                  let destination else { return nil }
            guard CVPixelBufferLockBaseAddress(source, .readOnly) == kCVReturnSuccess else { return nil }
            defer { CVPixelBufferUnlockBaseAddress(source, .readOnly) }
            guard CVPixelBufferLockBaseAddress(destination, []) == kCVReturnSuccess else { return nil }
            defer { CVPixelBufferUnlockBaseAddress(destination, []) }
            guard let src = CVPixelBufferGetBaseAddress(source),
                  let dst = CVPixelBufferGetBaseAddress(destination) else { return nil }
            let srcStride = CVPixelBufferGetBytesPerRow(source)
            let dstStride = CVPixelBufferGetBytesPerRow(destination)
            for row in 0..<height {
                memcpy(dst.advanced(by: row * dstStride), src.advanced(by: row * srcStride), min(srcStride, dstStride))
            }
            return destination
        }
    }
}

/// Capture progress is observed synchronously, without a Task per frame.
/// A callback from a retired stream cannot make a replacement appear healthy.
final class HostCaptureActivity: @unchecked Sendable {
    struct Snapshot {
        let lastFrameAt: ContinuousClock.Instant?
        let frames: UInt64
        let preparationSamples: UInt64
        let preparationTotalMs: Double
        let preparationMaxMs: Double
    }
    private let lock = NSLock()
    private var epoch = UUID()
    private var active = false
    private var lastFrameAt: ContinuousClock.Instant?
    private var frames: UInt64 = 0
    private var preparationSamples: UInt64 = 0
    private var preparationTotalMs = 0.0
    private var preparationMaxMs = 0.0
    var snapshot: Snapshot {
        lock.withLock { .init(lastFrameAt: lastFrameAt, frames: frames,
            preparationSamples: preparationSamples, preparationTotalMs: preparationTotalMs,
            preparationMaxMs: preparationMaxMs) }
    }
    func recordPreparation(milliseconds: Double, epoch: UUID) {
        guard milliseconds.isFinite, milliseconds >= 0 else { return }
        lock.withLock {
            guard active, self.epoch == epoch else { return }
            preparationSamples &+= 1
            preparationTotalMs += milliseconds
            preparationMaxMs = max(preparationMaxMs, milliseconds)
        }
    }
    func begin() -> UUID {
        lock.withLock {
            epoch = UUID(); active = true; frames = 0
            // A replacement that never produces its first frame must still
            // reach the liveness deadline instead of disabling the watchdog.
            lastFrameAt = .now
            preparationSamples = 0; preparationTotalMs = 0; preparationMaxMs = 0
            return epoch
        }
    }
    func isCurrent(_ epoch: UUID) -> Bool { lock.withLock { active && self.epoch == epoch } }
    @discardableResult func record(epoch: UUID) -> Bool {
        lock.withLock {
            guard active, self.epoch == epoch else { return false }
            lastFrameAt = .now; frames &+= 1
            return true
        }
    }
    func postponeLiveness() { lock.withLock { if active { lastFrameAt = .now } } }
    func clear() { lock.withLock { active = false; lastFrameAt = nil; frames = 0 } }
}
#endif
