#if os(macOS)
import Foundation
import Testing
@testable import NextingRemoteWebRTC

@Test func nativeEncoderWarmupProducesARealH264FrameWithoutCapture() throws {
    let resource = try #require(NativeEncoderWarmupResource.prepare(codec: .h264))
    resource.close()
}

/// The default SDK factory creates, but does not list, the VideoToolbox HEVC
/// encoder; warmup must reach a real H.265 output without a session.
@Test(.enabled(if: WebRTCVideoCodecSupport.hardwareEncodesHEVC))
func nativeEncoderWarmupProducesARealHEVCFrameWithoutCapture() throws {
    let resource = try #require(NativeEncoderWarmupResource.prepare(codec: .h265))
    #expect(resource.codec == .h265)
    resource.close()
}

@Test func abandonedWarmupReleasesItsRetainedResource() {
    let probe = WarmupProbe()
    var warmup: WebRTCEncoderPrewarmer? = WebRTCEncoderPrewarmer { probe.prepare() }
    weak var weakWarmup = warmup
    warmup?.start()
    #expect(probe.entered.wait(timeout: .now() + 2) == .success)
    warmup = nil
    probe.proceed.signal()
    #expect(probe.closed.wait(timeout: .now() + 2) == .success)
    #expect(weakWarmup == nil)
    #expect(probe.closeCount == 1)
}

@Test func encoderWarmupIsAsynchronousDeduplicatedAndRetainedUntilStopped() {
    let probe = WarmupProbe()
    let warmup = WebRTCEncoderPrewarmer { probe.prepare() }
    warmup.start()
    #expect(probe.entered.wait(timeout: .now() + 2) == .success)
    // The native call is blocked. Neither the caller nor repeated starts wait.
    for _ in 0..<20 { warmup.start() }
    #expect(probe.count == 1)
    #expect(probe.closed.wait(timeout: .now()) == .timedOut)
    probe.proceed.signal()
    #expect(probe.finished.wait(timeout: .now() + 2) == .success)
    #expect(probe.closed.wait(timeout: .now()) == .timedOut)
    warmup.stop()
    #expect(probe.closed.wait(timeout: .now() + 2) == .success)
    #expect(probe.closeCount == 1)
}

@Test func stoppedWarmupCannotPublishLateResourceIntoANewEnableCycle() {
    let probe = WarmupProbe()
    let warmup = WebRTCEncoderPrewarmer { probe.prepare() }
    warmup.start()
    #expect(probe.entered.wait(timeout: .now() + 2) == .success)
    warmup.stop()
    warmup.start()
    probe.proceed.signal()
    #expect(probe.closed.wait(timeout: .now() + 2) == .success)
    #expect(probe.entered.wait(timeout: .now() + 2) == .success)
    #expect(probe.count == 2)
    probe.proceed.signal()
    warmup.stop()
    #expect(probe.closed.wait(timeout: .now() + 2) == .success)
    #expect(probe.closeCount == 2)
}

@Test func failedWarmupDoesNotRetryOnEveryAvailabilityRefresh() {
    let probe = WarmupProbe(succeeds: false)
    let warmup = WebRTCEncoderPrewarmer { probe.prepare() }
    warmup.start()
    #expect(probe.entered.wait(timeout: .now() + 2) == .success)
    probe.proceed.signal()
    #expect(probe.finished.wait(timeout: .now() + 2) == .success)
    for _ in 0..<20 { warmup.start() }
    #expect(probe.count == 1)
    warmup.stop()
    warmup.start()
    #expect(probe.entered.wait(timeout: .now() + 2) == .success)
    probe.proceed.signal()
    #expect(probe.finished.wait(timeout: .now() + 2) == .success)
    warmup.stop()
    #expect(probe.count == 2)
    #expect(probe.closeCount == 0)
}

@Test func cancelledQueuedWarmupDoesNotInitializeAnotherEncoder() {
    let probe = WarmupProbe()
    let warmup = WebRTCEncoderPrewarmer { probe.prepare() }
    warmup.start()
    #expect(probe.entered.wait(timeout: .now() + 2) == .success)
    warmup.stop()
    warmup.start()
    warmup.stop()
    probe.proceed.signal()
    #expect(probe.closed.wait(timeout: .now() + 2) == .success)
    #expect(probe.count == 1)
    // A final cycle also proves the cancelled queued cycle has drained.
    warmup.start()
    #expect(probe.entered.wait(timeout: .now() + 2) == .success)
    #expect(probe.count == 2)
    warmup.stop()
    probe.proceed.signal()
    #expect(probe.closed.wait(timeout: .now() + 2) == .success)
}

private final class WarmupProbe: @unchecked Sendable {
    let entered = DispatchSemaphore(value: 0)
    let proceed = DispatchSemaphore(value: 0)
    let finished = DispatchSemaphore(value: 0)
    let closed = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private var preparations = 0
    private var closures = 0
    private let succeeds: Bool
    init(succeeds: Bool = true) { self.succeeds = succeeds }
    var count: Int { lock.withLock { preparations } }
    var closeCount: Int { lock.withLock { closures } }

    func prepare() -> (any EncoderWarmupResource)? {
        lock.withLock { preparations += 1 }
        entered.signal()
        guard proceed.wait(timeout: .now() + 5) == .success else { return nil }
        defer { finished.signal() }
        return succeeds ? WarmupTestResource(probe: self) : nil
    }

    func didClose() {
        lock.withLock { closures += 1 }
        closed.signal()
    }
}

private final class WarmupTestResource: EncoderWarmupResource {
    let probe: WarmupProbe
    init(probe: WarmupProbe) { self.probe = probe }
    func close() { probe.didClose() }
}
#endif
