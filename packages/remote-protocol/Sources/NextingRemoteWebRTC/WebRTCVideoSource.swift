import CoreVideo
import Foundation
import NextingRemoteProtocol
@preconcurrency import LiveKitWebRTC

public enum WebRTCVideoRotation: Int, Sendable {
    case degrees0 = 0
    case degrees90 = 90
    case degrees180 = 180
    case degrees270 = 270
}

private final class PixelBufferBox: @unchecked Sendable {
    let pixelBuffer: CVPixelBuffer

    init(_ pixelBuffer: CVPixelBuffer) {
        self.pixelBuffer = pixelBuffer
    }
}

struct OutboundFrameMarkerRegistration: @unchecked Sendable {
    let pixelBuffer: CVPixelBuffer
    let token: UInt32
    let onEncoded: @Sendable (UInt32) -> Void
}

/// Correlates a source frame with the encoder input by CVPixelBuffer identity.
/// M144's ObjC source adapter creates a new RTCCVPixelBuffer for crop/scale but
/// retains this exact underlying CVPixelBuffer. Holding the reference also
/// prevents ObjectIdentifier reuse; the bounded queue fails closed on drops.
final class OutboundFrameMarkerTracker: @unchecked Sendable {
    let pathTraceSlot: RemotePathTraceSlot
    private let maximumPendingFrames: Int
    private let lock = NSLock()
    private var pending: [OutboundFrameMarkerRegistration] = []
    private var admission = ScreenFrameAdmission()
    private var encoderInputTotal = 0
    private var encoderOutputTotal = 0
    private var encoderDroppedTotal: Int?
    private var encoderErrorTotal = 0
    private var encoderCallSamples = 0
    private var encoderPrepareTotalMs = 0.0
    private var encoderCallTotalMs = 0.0
    private var encoderCallMaxMs = 0.0
    private var keyframeOutputTotal = 0
    private var refreshRequestTotal = 0
    private var encoderTargetKbps: UInt32?
    private var encoderTargetFps: UInt32?
    private var maximumKbps: UInt32?
    private var maximumFps: UInt32?
    private var lastEncoderInput: Double?
    private var lastEncoderOutput: Double?
    private var relayRecoveryEnabled = false
    private var refreshOutputCheckpoint: Int?
    private var refreshAppliedTotal = 0
    private var refreshSuppressedTotal = 0
    private var refreshExpiredTotal = 0
    private var refreshCancelledTotal = 0
    private var refreshPending = false
    private var lastRefreshRequest: Double?

    func setRelayRecoveryEnabled(_ enabled: Bool) {
        lock.withLock {
            guard relayRecoveryEnabled != enabled else { return }
            relayRecoveryEnabled = enabled
            refreshPending = false; lastRefreshRequest = nil; refreshOutputCheckpoint = nil
        }
    }

    @discardableResult
    func receiverDecodedProgress() -> Bool {
        lock.withLock {
            guard relayRecoveryEnabled else { return false }
            if refreshPending { refreshCancelledTotal += 1 }
            refreshPending = false; refreshOutputCheckpoint = nil
            return true
        }
    }

    func requestRefresh(now: Double = ProcessInfo.processInfo.systemUptime) {
        lock.withLock {
            guard lastRefreshRequest.map({ now - $0 >= 2 }) ?? true else { return }
            if relayRecoveryEnabled, let checkpoint = refreshOutputCheckpoint,
                encoderOutputTotal == checkpoint {
                refreshSuppressedTotal += 1
                return
            }
            refreshPending = true; lastRefreshRequest = now; refreshRequestTotal += 1
        }
    }
    func clearRefresh() {
        lock.withLock {
            refreshPending = false; lastRefreshRequest = nil; refreshOutputCheckpoint = nil
            relayRecoveryEnabled = false
        }
    }
    func takeRefresh(now: Double = ProcessInfo.processInfo.systemUptime) -> Bool {
        lock.withLock {
            guard refreshPending else { return false }
            refreshPending = false
            if relayRecoveryEnabled {
                guard let requested = lastRefreshRequest, now - requested <= 3 else {
                    refreshExpiredTotal += 1
                    return false
                }
                refreshOutputCheckpoint = encoderOutputTotal
                refreshAppliedTotal += 1
            }
            return true
        }
    }

    var refreshDiagnosticFields: [String: String] {
        lock.withLock {
            ["relayRefreshPending": refreshPending && relayRecoveryEnabled ? "1" : "0",
             "relayRefreshAppliedTotal": String(refreshAppliedTotal),
             "relayRefreshSuppressedTotal": String(refreshSuppressedTotal),
             "relayRefreshExpiredTotal": String(refreshExpiredTotal),
             "relayRefreshCancelledTotal": String(refreshCancelledTotal)]
        }
    }


    /// Monotonic totals for per-tick codec health deltas.
    var encoderTotals: (inputs: Int, outputs: Int) {
        lock.withLock { (encoderInputTotal, encoderOutputTotal) }
    }

    var encoderHealthTotals: (inputs: Int, outputs: Int, drops: Int?) {
        lock.withLock { (encoderInputTotal, encoderOutputTotal, encoderDroppedTotal) }
    }

    func admitSourceFrame(enqueuedAt: Double, marked: Bool) -> Bool {
        lock.withLock {
            admission.admit(enqueuedAt: enqueuedAt, now: ProcessInfo.processInfo.systemUptime, marked: marked)
        }
    }
    var admissionDrops: Int { lock.withLock { admission.dropped } }
    func resetAdmission() { lock.withLock { admission.reset() } }

    func recordEncoderInput(stamp: UInt32) {
        lock.withLock {
            let now = ProcessInfo.processInfo.systemUptime
            encoderInputTotal += 1
            lastEncoderInput = now
            admission.input(stamp, now: now)
        }
    }
    func enableEncoderDropReporting() {
        lock.withLock { if encoderDroppedTotal == nil { encoderDroppedTotal = 0 } }
    }
    func recordEncoderDrop() { lock.withLock { encoderDroppedTotal = (encoderDroppedTotal ?? 0) + 1 } }

    func recordEncoderOutput(stamp: UInt32? = nil, keyframe: Bool = false) {
        lock.withLock {
            if let stamp { admission.output(stamp) }
            encoderOutputTotal += 1
            if keyframe { keyframeOutputTotal += 1 }
            lastEncoderOutput = ProcessInfo.processInfo.systemUptime
        }
    }
    func recordEncoderResult(_ result: Int) {
        if result != 0 { lock.withLock { encoderErrorTotal += 1 } }
    }
    func recordEncoderWork(preparationMs: Double, callMs: Double) {
        guard preparationMs.isFinite, callMs.isFinite, preparationMs >= 0, callMs >= 0 else { return }
        lock.withLock {
            encoderCallSamples += 1
            encoderPrepareTotalMs += preparationMs
            encoderCallTotalMs += callMs
            encoderCallMaxMs = max(encoderCallMaxMs, callMs)
        }
    }
    func recordEncoderRate(kbps: UInt32, fps: UInt32) {
        lock.withLock { encoderTargetKbps = kbps; encoderTargetFps = fps }
    }
    func setRateLimits(kbps: UInt32, fps: UInt32) {
        lock.withLock { maximumKbps = max(1, kbps); maximumFps = max(1, fps) }
    }
    func rateLimits() -> (kbps: UInt32, fps: UInt32)? {
        lock.withLock {
            guard let maximumKbps, let maximumFps else { return nil }
            return (maximumKbps, maximumFps)
        }
    }
    var diagnosticFields: [String: String] {
        lock.withLock {
            var fields = ["encoderInputTotal": String(encoderInputTotal),
                "encoderOutputTotal": String(encoderOutputTotal), "encoderErrorTotal": String(encoderErrorTotal),
                "keyframeOutputTotal": String(keyframeOutputTotal), "refreshRequestTotal": String(refreshRequestTotal)]
            // The stats tick exports these totals in a separate bounded record.
            // They separate blocking native submission from encoderInput ->
            // encoderOutput asynchronous callback latency.
            if encoderCallSamples > 0 {
                fields["encoderCallSamples"] = String(encoderCallSamples)
                fields["encoderPrepareTotalMs"] = String(encoderPrepareTotalMs)
                fields["encoderCallTotalMs"] = String(encoderCallTotalMs)
                fields["encoderCallMaxMs"] = String(encoderCallMaxMs)
            }
            if let encoderDroppedTotal { fields["encoderDroppedTotal"] = String(encoderDroppedTotal) }
            let now = ProcessInfo.processInfo.systemUptime
            if let lastEncoderInput { fields["encoderInputAgeMs"] = String(max(0, now - lastEncoderInput) * 1000) }
            if let lastEncoderOutput { fields["encoderOutputAgeMs"] = String(max(0, now - lastEncoderOutput) * 1000) }
            if let encoderTargetKbps { fields["encoderTargetKbps"] = String(encoderTargetKbps) }
            if let encoderTargetFps { fields["encoderTargetFps"] = String(encoderTargetFps) }
            return fields
        }
    }

    init(maximumPendingFrames: Int = 8, pathTraceSlot: RemotePathTraceSlot = RemotePathTraceSlot()) {
        self.pathTraceSlot = pathTraceSlot
        self.maximumPendingFrames = max(1, maximumPendingFrames)
    }

    var pendingCount: Int { lock.withLock { pending.count } }

    func register(
        pixelBuffer: CVPixelBuffer,
        token: UInt32,
        onEncoded: @escaping @Sendable (UInt32) -> Void
    ) {
        lock.withLock {
            pending.removeAll { $0.pixelBuffer === pixelBuffer }
            pending.append(
                .init(
                    pixelBuffer: pixelBuffer,
                    token: token,
                    onEncoded: onEncoded
                )
            )
            if pending.count > maximumPendingFrames {
                pending.removeFirst(pending.count - maximumPendingFrames)
            }
        }
    }

    func consume(
        pixelBuffer: CVPixelBuffer
    ) -> OutboundFrameMarkerRegistration? {
        lock.withLock {
            guard let index = pending.firstIndex(where: {
                $0.pixelBuffer === pixelBuffer
            }) else {
                return nil
            }
            return pending.remove(at: index)
        }
    }
}

final class FrameMarkerVideoEncoder: NSObject, LKRTCVideoEncoder,
    @unchecked Sendable
{
    private let inner: any LKRTCVideoEncoder
    private let tracker: OutboundFrameMarkerTracker
    private let trace: RemotePathTrace?
    private var encoderDimensions: (width: Int, height: Int)?
    private let clock: @Sendable () -> Double
    private let codecName: String
    private let codecCounters: WebRTCVideoCodecCounters?
    private var recoverySettings: LKRTCVideoEncoderSettings?
    private var recoveryCores: Int32 = 1
    private var recoveryRate: (kbps: UInt32, fps: UInt32) = (0, 0)
    private var healthWindow: (time: Double, inputs: Int, outputs: Int, drops: Int)?
    private var windowMinimumKbps: UInt32 = .max
    private var starvedMinimumKbps: UInt32?
    private var partialStarvation = false
    private var lastCodecRecovery: Double = -.infinity
    private var lastMarkedKeyframeToken: UInt32?

    init(
        inner: any LKRTCVideoEncoder,
        tracker: OutboundFrameMarkerTracker,
        codecName: String = RemoteVideoCodec.h264.sdpName,
        codecCounters: WebRTCVideoCodecCounters? = nil,
        clock: @escaping @Sendable () -> Double = { ProcessInfo.processInfo.systemUptime }
    ) {
        self.inner = inner
        self.clock = clock
        self.tracker = tracker
        self.codecName = codecName
        self.codecCounters = codecCounters
        self.trace = tracker.pathTraceSlot.current
    }

    /// The source-built SDK reports asynchronous hardware drops through this
    /// optional selector. Forward it through the marker wrapper so WebRTC keeps
    /// the encoder registered for new bandwidth allocations. Older SDKs have
    /// no selector and retain their baseline behavior.
    @objc(setFrameDropCallback:)
    func setFrameDropCallback(_ callback: (() -> Void)?) {
        let selector = NSSelectorFromString("setFrameDropCallback:")
        guard let target = inner as? NSObject, target.responds(to: selector) else { return }
        if let callback {
            tracker.enableEncoderDropReporting()
            let tracker = tracker
            let block: @convention(block) () -> Void = {
                tracker.recordEncoderDrop()
                callback()
            }
            _ = target.perform(selector, with: block as AnyObject)
        } else {
            _ = target.perform(selector, with: nil)
        }
    }

    func setCallback(_ callback: RTCVideoEncoderCallback?) {
        guard let callback else { inner.setCallback(nil); return }
        let tracker = tracker
        let trace = trace
        inner.setCallback { frame, info in
            tracker.recordEncoderOutput(stamp: frame.timeStamp, keyframe: frame.frameType == .videoFrameKey)
            trace?.record("encoderOutput", values: ["rtp": Double(frame.timeStamp), "captureMs": Double(frame.captureTimeMs), "bytes": Double(frame.buffer.count), "key": frame.frameType.rawValue == 3 ? 1 : 0])
            return callback(frame, info)
        }
    }

    func startEncode(
        with settings: LKRTCVideoEncoderSettings,
        numberOfCores: Int32
    ) -> Int {
        if let limits = tracker.rateLimits() {
            settings.maxFramerate = min(settings.maxFramerate, limits.fps)
            settings.maxBitrate = min(settings.maxBitrate == 0 ? limits.kbps : settings.maxBitrate, limits.kbps)
            settings.minBitrate = min(settings.minBitrate, settings.maxBitrate)
            settings.startBitrate = min(settings.startBitrate, settings.maxBitrate)
        }
        recoverySettings = codecName.uppercased() == "H264" && settings.mode == .screensharing ? settings : nil
        recoveryCores = numberOfCores
        recoveryRate = (settings.startBitrate, settings.maxFramerate)
        healthWindow = nil; windowMinimumKbps = settings.startBitrate
        starvedMinimumKbps = nil; partialStarvation = false; lastCodecRecovery = -.infinity
        let started = ContinuousClock.now
        WebRTCDiag.log("video encoder initialization begin codec=\(codecName) width=\(settings.width) height=\(settings.height)")
        tracker.resetAdmission()
        let result = inner.startEncode(with: settings, numberOfCores: numberOfCores)
        if result != 0 { recoverySettings = nil }
        let elapsed = started.duration(to: .now) / .milliseconds(1)
        WebRTCDiag.log("video encoder initialization end codec=\(codecName) durationMs=\(elapsed) result=\(result)")
        codecCounters?.recordEncoderStart(codecName: codecName, result: result)
        encoderDimensions = result == 0 && settings.width > 0 && settings.height > 0
            ? (Int(settings.width), Int(settings.height)) : nil
        lastMarkedKeyframeToken = nil
        return result
    }

    func release() -> Int {
        encoderDimensions = nil
        lastMarkedKeyframeToken = nil
        recoverySettings = nil; healthWindow = nil
        let result = inner.release()
        setFrameDropCallback(nil)
        return result
    }

    func encode(
        _ frame: LKRTCVideoFrame,
        codecSpecificInfo info: (any LKRTCCodecSpecificInfo)?,
        frameTypes: [NSNumber]
    ) -> Int {
        // Recovery changes only the next encoded picture; it does not restart
        // capture or change transport.
        let entered = clock()
        let externallyRequestedKey = frameTypes.contains { $0.intValue == LKRTCFrameType.videoFrameKey.rawValue }
        let codecRecovered = recoverPartialStarvation(now: entered)
        let requestedRefresh = tracker.takeRefresh() || codecRecovered
        let frameTypes = requestedRefresh ? [NSNumber(value: LKRTCFrameType.videoFrameKey.rawValue)] : frameTypes
        tracker.recordEncoderInput(stamp: UInt32(bitPattern: frame.timeStamp))
        trace?.record("encoderInput", values: ["rtp": Double(UInt32(bitPattern: frame.timeStamp)), "sourceNs": Double(frame.timeStampNs), "key": externallyRequestedKey ? 1 : 0])
        guard
            let encoderDimensions,
            let cvBuffer = frame.buffer as? LKRTCCVPixelBuffer,
            let registration = tracker.consume(
                pixelBuffer: cvBuffer.pixelBuffer
            ),
            let marked = RemoteVideoFrameMarker.makeMarkedCopy(
                of: frame,
                token: registration.token,
                encoderWidth: encoderDimensions.width,
                encoderHeight: encoderDimensions.height
            )
        else {
            return submit(frame, info: info, frameTypes: frameTypes, entered: entered)
        }
        let forceMarkerKeyframe = registration.token != lastMarkedKeyframeToken
        let markedFrameTypes = forceMarkerKeyframe
            ? [NSNumber(value: LKRTCFrameType.videoFrameKey.rawValue)]
            : frameTypes
        let result = submit(marked, info: info, frameTypes: markedFrameTypes, entered: entered)
        if result == 0 {
            if forceMarkerKeyframe {
                lastMarkedKeyframeToken = registration.token
            }
            registration.onEncoded(registration.token)
        }
        return result
    }

    private func submit(_ frame: LKRTCVideoFrame, info: (any LKRTCCodecSpecificInfo)?,
                        frameTypes: [NSNumber], entered: Double) -> Int {
        let submitted = clock()
        let result = inner.encode(frame, codecSpecificInfo: info, frameTypes: frameTypes)
        let returned = clock()
        tracker.recordEncoderWork(preparationMs: (submitted - entered) * 1000,
                                  callMs: (returned - submitted) * 1000)
        tracker.recordEncoderResult(result)
        return result
    }

    /// A few successful pictures used to erase the native consecutive-drop
    /// guard while VideoToolbox still discarded >80% of submitted pictures.
    /// Reinitialize only H264 screen encoding, after two poor windows and a
    /// doubled native allocation. Never raise the congestion-control budget.
    /// Encoder entry points run on WebRTC's encoder queue; callback totals are
    /// sampled under the tracker's lock. All-zero starvation remains native.
    private func recoverPartialStarvation(now: Double) -> Bool {
        guard let settings = recoverySettings else { return false }
        let totals = tracker.encoderHealthTotals
        guard let drops = totals.drops else { return false }
        guard let window = healthWindow else {
            healthWindow = (now, totals.inputs, totals.outputs, drops)
            return false
        }
        // A later bitrate increase must not authorize a reset using a stale
        // poor window: output may already have recovered in the meantime.
        guard now - window.time >= 1 else { return false }
        let inputs = totals.inputs - window.inputs
        let outputs = totals.outputs - window.outputs
        let dropped = drops - window.drops
        if inputs >= 15 && dropped * 5 >= inputs * 4 && outputs * 5 <= inputs {
            partialStarvation = outputs > 0 && starvedMinimumKbps != nil
            if windowMinimumKbps > 0 {
                starvedMinimumKbps = min(starvedMinimumKbps ?? .max, windowMinimumKbps)
            }
        } else {
            starvedMinimumKbps = nil; partialStarvation = false
        }
        let completedWindowMinimumKbps = windowMinimumKbps
        healthWindow = (now, totals.inputs, totals.outputs, drops)
        windowMinimumKbps = recoveryRate.kbps
        guard partialStarvation, let minimum = starvedMinimumKbps, minimum > 0,
              UInt64(completedWindowMinimumKbps) >= UInt64(minimum) * 2,
              UInt64(recoveryRate.kbps) >= UInt64(minimum) * 2,
              recoveryRate.fps > 0, now - lastCodecRecovery >= 10 else { return false }
        lastCodecRecovery = now
        partialStarvation = false; starvedMinimumKbps = nil; healthWindow = nil
        windowMinimumKbps = recoveryRate.kbps
        let original = settings.startBitrate
        settings.startBitrate = recoveryRate.kbps
        // The SDK's startEncode destroys only the compression session and
        // preserves callbacks. release() would detach the output callback.
        let result = inner.startEncode(with: settings, numberOfCores: recoveryCores)
        settings.startBitrate = original
        tracker.recordEncoderResult(result)
        WebRTCDiag.log("H264 partial starvation recovery budgetKbps=\(recoveryRate.kbps) result=\(result)")
        if result == 0 { _ = inner.setBitrate(recoveryRate.kbps, framerate: recoveryRate.fps) }
        return result == 0
    }

    func setBitrate(_ bitrateKbit: UInt32, framerate: UInt32) -> Int32 {
        // The codec must encode within the budget the native pacer can deliver.
        // A profile is a ceiling, never a replacement for congestion control.
        let limits = tracker.rateLimits()
        let kbps = min(bitrateKbit, limits?.kbps ?? bitrateKbit)
        let fps = min(framerate, limits?.fps ?? framerate)
        recoveryRate = (kbps, fps)
        windowMinimumKbps = min(windowMinimumKbps, kbps)
        tracker.recordEncoderRate(kbps: kbps, fps: fps)
        trace?.record("nativeRate", values: ["kbps": Double(kbps), "fps": Double(fps),
            "nativeKbps": Double(bitrateKbit), "nativeFps": Double(framerate)])
        return inner.setBitrate(kbps, framerate: fps)
    }

    func implementationName() -> String { inner.implementationName() }
    func scalingSettings() -> LKRTCVideoEncoderQpThresholds? {
        inner.scalingSettings()
    }
    var resolutionAlignment: Int { inner.resolutionAlignment }
    var applyAlignmentToAllSimulcastLayers: Bool {
        inner.applyAlignmentToAllSimulcastLayers
    }
    var supportsNativeHandle: Bool { inner.supportsNativeHandle }
}

final class FrameMarkerVideoEncoderFactory: NSObject,
    LKRTCVideoEncoderFactory, @unchecked Sendable
{
    private let inner: any LKRTCVideoEncoderFactory
    private let tracker: OutboundFrameMarkerTracker
    private let offersHEVC: Bool
    private let codecCounters: WebRTCVideoCodecCounters?

    /// `offersHEVC` exposes the SDK's VideoToolbox H.265 encoder, which the
    /// default factory creates but does not list. Only hosts with a hardware
    /// HEVC encoder set it; per-session offers still filter H.265 out unless
    /// that session negotiated HEVC.
    init(
        inner: any LKRTCVideoEncoderFactory,
        tracker: OutboundFrameMarkerTracker,
        offersHEVC: Bool = false,
        codecCounters: WebRTCVideoCodecCounters? = nil
    ) {
        self.inner = inner
        self.tracker = tracker
        self.offersHEVC = offersHEVC
        self.codecCounters = codecCounters
    }

    func createEncoder(
        _ info: LKRTCVideoCodecInfo
    ) -> (any LKRTCVideoEncoder)? {
        guard let encoder = inner.createEncoder(info) else {
            // Creation failure is an initialization failure for policy purposes.
            codecCounters?.recordEncoderStart(codecName: info.name, result: -1)
            return nil
        }
        return FrameMarkerVideoEncoder(inner: encoder, tracker: tracker,
            codecName: info.name, codecCounters: codecCounters)
    }

    func supportedCodecs() -> [LKRTCVideoCodecInfo] {
        let codecs = inner.supportedCodecs()
        guard offersHEVC, !codecs.contains(where: { RemoteVideoCodec(codecName: $0.name) == .h265 }) else {
            return codecs
        }
        return codecs + [WebRTCVideoCodecSupport.hevcEncoderCodecInfo()]
    }
}

final class LatestFramePump<Value: Sendable>: @unchecked Sendable {
    typealias Consumer = @Sendable (Value) -> Void

    private let queue: DispatchQueue
    private let consumer: Consumer
    private let lock = NSLock()
    private var latest: Value?
    private var priorityLatest: Value?
    private var workerScheduled = false
    private var dropped = 0
    private var submitted = 0

    init(
        label: String,
        consumer: @escaping Consumer
    ) {
        queue = DispatchQueue(label: label, qos: .userInteractive)
        self.consumer = consumer
    }

    var droppedCount: Int {
        lock.withLock { dropped }
    }

    var submittedCount: Int { lock.withLock { submitted } }

    /// Returns the running submission count under the same lock acquisition
    /// that enqueues the frame — one lock per frame on the capture hot path.
    @discardableResult
    func submit(_ value: Value, priority: Bool = false) -> Int {
        let (shouldSchedule, count) = lock.withLock {
            () -> (Bool, Int) in
            submitted += 1
            if priority {
                if priorityLatest != nil {
                    dropped += 1
                }
                priorityLatest = value
                if latest != nil {
                    latest = nil
                    dropped += 1
                }
            } else {
                if latest != nil {
                    dropped += 1
                }
                latest = value
            }
            guard !workerScheduled else { return (false, submitted) }
            workerScheduled = true
            return (true, submitted)
        }
        guard shouldSchedule else { return count }
        queue.async { [weak self] in
            self?.drain()
        }
        return count
    }

    private func drain() {
        while true {
            let next: Value? = lock.withLock {
                if let priorityLatest {
                    self.priorityLatest = nil
                    return priorityLatest
                }
                guard let latest else {
                    workerScheduled = false
                    return nil
                }
                self.latest = nil
                return latest
            }
            guard let next else { return }
            consumer(next)
        }
    }
}

private struct PendingVideoFrame: Sendable {
    let enqueuedAt = ProcessInfo.processInfo.systemUptime
    let pixelBuffer: PixelBufferBox
    let rotation: WebRTCVideoRotation
    let timestampNs: Int64
    let frameMarkerToken: UInt32?
    let onFrameMarkerEncoded: @Sendable (UInt32) -> Void
}

private final class NativeVideoObjects: @unchecked Sendable {
    private let lock = NSLock()
    private var source: LKRTCVideoSource
    private var capturer: LKRTCVideoCapturer

    init(source: LKRTCVideoSource) {
        self.source = source
        capturer = LKRTCVideoCapturer(delegate: source)
    }

    func reattach(source: LKRTCVideoSource) {
        lock.withLock {
            self.source = source
            capturer = LKRTCVideoCapturer(delegate: source)
        }
    }

    func capture(_ frame: LKRTCVideoFrame) {
        let pair = lock.withLock { (source, capturer) }
        pair.0.capturer(pair.1, didCapture: frame)
    }

    func adaptOutputFormat(width: Int32, height: Int32, fps: Int32) {
        lock.withLock { source }.adaptOutputFormat(
            toWidth: width,
            height: height,
            fps: fps
        )
    }
}

/// Replaces the outgoing screen track when capture size changes so the
/// encoder is not asked to resize in place (that wedges after one frame).
final class OutgoingVideoRetarget: @unchecked Sendable {
    private let factory: LKRTCPeerConnectionFactory
    private let videoSource: WebRTCVideoSource
    private let lock = NSLock()
    private var sender: LKRTCRtpSender?

    init(
        factory: LKRTCPeerConnectionFactory,
        videoSource: WebRTCVideoSource
    ) {
        self.factory = factory
        self.videoSource = videoSource
    }

    func attach(sender: LKRTCRtpSender) {
        lock.withLock { self.sender = sender }
    }

    func apply(width: Int, height: Int, framesPerSecond: Int) {
        let native = factory.videoSource(forScreenCast: true)
        videoSource.reattach(
            source: native,
            width: width,
            height: height,
            framesPerSecond: framesPerSecond
        )
        let track = factory.videoTrack(
            with: native,
            trackId: "nexting-screen"
        )
        let sender = lock.withLock { self.sender }
        sender?.track = track
        videoSource.adapt(
            width: width,
            height: height,
            framesPerSecond: framesPerSecond
        )
    }
}

/// Pure geometry for source-relative office limits. No buffer work or upscaling.
enum WebRTCVideoSourceGeometry {
    static func boundedScale(_ scale: Double) -> Double {
        scale.isFinite ? max(1, min(12, scale)) : 1
    }

    static func relativeCeiling(longestEdge: Int, scale: Double) -> Int {
        guard longestEdge > 0 else { return 0 }
        if scale == 1 { return longestEdge }
        return min(longestEdge, max(320, Int(Double(longestEdge) / boundedScale(scale))))
    }

    static func outputSize(
        width: Int, height: Int, scale: Double, maximumDimension: Int?,
        minimumDimension: Int = 0
    ) -> (width: Int, height: Int) {
        guard width > 0, height > 0 else { return (width, height) }
        let edge = max(width, height)
        let requested = min(relativeCeiling(longestEdge: edge, scale: scale),
                            maximumDimension.map { max(2, $0) } ?? edge)
        let cap = max(requested, min(edge, max(0, minimumDimension)))
        if cap >= edge { return (width, height) }
        return (min(width, max(2, width * cap / edge)),
                min(height, max(2, height * cap / edge)))
    }

    static func effectiveScale(longestEdge: Int, scale: Double) -> Double {
        guard longestEdge > 0 else { return boundedScale(scale) }
        return Double(longestEdge) / Double(relativeCeiling(longestEdge: longestEdge, scale: scale))
    }
}

public final class WebRTCVideoSource: @unchecked Sendable {
    private let native: NativeVideoObjects
    private let encoderTracker: OutboundFrameMarkerTracker
    private let configurationQueue = DispatchQueue(
        label: "com.nexting.remote.webrtc.video-source"
    )
    private let framePump: LatestFramePump<PendingVideoFrame>
    private let adaptLock = NSLock()
    private var adaptGate = RemoteVideoAdaptGate()
    private var frameRateLimit = 60
    private var minimumDimension = 0
    private var maximumDimension: Int?
    private var resolutionScale = 1.0
    private var inputDimensions = (width: 0, height: 0)
    private var contentDemand = WebRTCVideoSourceDemandCounter()
    private var progress = RemoteSourceProgress()
    var sizeChangeHandler: (@Sendable (Int, Int, Int) -> Void)?
    func setRelayRecoveryEnabled(_ enabled: Bool) { encoderTracker.setRelayRecoveryEnabled(enabled) }
    func receiverDecodedProgress() -> Bool { encoderTracker.receiverDecodedProgress() }
    var refreshDiagnosticFields: [String: String] { encoderTracker.refreshDiagnosticFields }
    func requestRefreshFrame() { encoderTracker.requestRefresh() }
    func clearRefreshRequest() { encoderTracker.clearRefresh() }

    init(
        source: LKRTCVideoSource,
        markerTracker: OutboundFrameMarkerTracker
    ) {
        let native = NativeVideoObjects(source: source)
        self.native = native
        self.encoderTracker = markerTracker
        framePump = LatestFramePump(
            label: "com.nexting.remote.webrtc.video-source.frames"
        ) { pending in
            #if os(macOS)
            guard markerTracker.admitSourceFrame(enqueuedAt: pending.enqueuedAt,
                marked: pending.frameMarkerToken != nil) else { return }
            #endif
            if let frameMarkerToken = pending.frameMarkerToken {
                markerTracker.register(
                    pixelBuffer: pending.pixelBuffer.pixelBuffer,
                    token: frameMarkerToken,
                    onEncoded: pending.onFrameMarkerEncoded
                )
            }
            let buffer = LKRTCCVPixelBuffer(
                pixelBuffer: pending.pixelBuffer.pixelBuffer
            )
            let nativeRotation: LKRTCVideoRotation
            switch pending.rotation {
            case .degrees0:
                nativeRotation = ._0
            case .degrees90:
                nativeRotation = ._90
            case .degrees180:
                nativeRotation = ._180
            case .degrees270:
                nativeRotation = ._270
            }
            let frame = LKRTCVideoFrame(
                buffer: buffer,
                rotation: nativeRotation,
                timeStampNs: pending.timestampNs
            )
            markerTracker.pathTraceSlot.current?.record("sourceSubmit", values: ["sourceNs": Double(pending.timestampNs)])
            native.capture(frame)
        }
    }

    func reattach(
        source: LKRTCVideoSource,
        width: Int,
        height: Int,
        framesPerSecond: Int
    ) {
        native.reattach(source: source)
        adaptLock.withLock {
            contentDemand.resetConfiguration()
            adaptGate = RemoteVideoAdaptGate()
            _ = adaptGate.consume(
                width: width,
                height: height,
                fps: framesPerSecond
            )
        }
    }

    func setEncoderRateLimits(kbps: UInt32, fps: UInt32) {
        encoderTracker.setRateLimits(kbps: kbps, fps: fps)
    }

    func setFrameRateLimit(_ fps: Int) {
        adaptLock.withLock {
            let next = max(1, min(60, fps))
            guard frameRateLimit != next else { return }
            frameRateLimit = next
            contentDemand.resetConfiguration()
        }
    }

    /// Caps encoder input before the first frame, without recreating capture.
    /// The existing adaptation lock/gate makes changes visible on the next push.
    func setMinimumDimension(_ dimension: Int) {
        adaptLock.withLock { minimumDimension = max(0, dimension) }
    }

    func setMaximumDimension(_ dimension: Int?) {
        adaptLock.withLock {
            guard maximumDimension != dimension else { return }
            maximumDimension = dimension
            contentDemand.resetConfiguration()
        }
    }

    /// Modern office pixel tiers are applied once at source submission time.
    func setResolutionScale(_ scale: Double) {
        adaptLock.withLock {
            let next = WebRTCVideoSourceGeometry.boundedScale(scale)
            guard resolutionScale != next else { return }
            resolutionScale = next
            contentDemand.resetConfiguration()
        }
    }

    /// Ordinary relative limit after its 320-pixel floor; excludes startup cap.
    var effectiveResolutionScale: Double {
        adaptLock.withLock {
            WebRTCVideoSourceGeometry.effectiveScale(
                longestEdge: max(inputDimensions.width, inputDimensions.height), scale: resolutionScale)
        }
    }

    var submittedDimensions: (width: Int, height: Int) {
        adaptLock.withLock { inputDimensions }
    }

    /// Preserve both relative scaling and the temporary startup/profile cap
    /// when the startup policy hands the picture to ordinary adaptation.
    var cappedResolutionScale: Double {
        adaptLock.withLock {
            let output = WebRTCVideoSourceGeometry.outputSize(
                width: inputDimensions.width, height: inputDimensions.height,
                scale: resolutionScale, maximumDimension: maximumDimension,
                minimumDimension: minimumDimension)
            let edge = max(output.width, output.height)
            guard edge > 0 else { return resolutionScale }
            return Double(max(inputDimensions.width, inputDimensions.height)) / Double(edge)
        }
    }

    /// Reuses the submission counter already maintained by the capture queue.
    var submittedFrameCount: Int { framePump.submittedCount }

    var encoderTotals: (inputs: Int, outputs: Int) { encoderTracker.encoderTotals }

    var diagnosticFields: [String: String] {
        var fields = adaptLock.withLock { progress.fields(now: ProcessInfo.processInfo.systemUptime) }
        fields["sourceDroppedTotal"] = String(framePump.droppedCount + encoderTracker.admissionDrops)
        fields.merge(encoderTracker.diagnosticFields) { _, new in new }
        return fields
    }

    var contentDemandSnapshot: WebRTCVideoSourceDemandSnapshot {
        adaptLock.withLock { contentDemand.snapshot }
    }

    public func adapt(width: Int, height: Int, framesPerSecond: Int) {
        applyAdapt(
            width: width,
            height: height,
            framesPerSecond: framesPerSecond,
            synchronously: false
        )
    }

    private func applyAdapt(
        width: Int,
        height: Int,
        framesPerSecond: Int,
        synchronously: Bool
    ) {
        guard
            (1...7_680).contains(width),
            (1...4_320).contains(height),
            (1...120).contains(framesPerSecond)
        else {
            return
        }
        let native = native
        let work: @Sendable () -> Void = {
            native.adaptOutputFormat(
                width: Int32(width),
                height: Int32(height),
                fps: Int32(framesPerSecond)
            )
        }
        if synchronously {
            configurationQueue.sync(execute: work)
        } else {
            configurationQueue.async(execute: work)
        }
    }

    /// Switching 1512×982 → 1920×1080 must reconfigure the encoder *before*
    /// the first new-size frame is submitted. An async adapt races the
    /// encode and leaves ScreenCaptureKit holding both queueDepth buffers.
    public func push(
        pixelBuffer: CVPixelBuffer,
        rotation: WebRTCVideoRotation = .degrees0,
        timestampNs: Int64,
        hasNewContent: Bool = true,
        isReplay: Bool = false,
        frameMarkerToken: UInt32? = nil,
        onFrameMarkerEncoded: @escaping @Sendable (UInt32) -> Void = { _ in }
    ) {
        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        let adapted = adaptLock.withLock {
            if inputDimensions != (width, height) {
                contentDemand.resetConfiguration()
            }
            inputDimensions = (width, height)
            contentDemand.submit(hasNewContent: hasNewContent)
            progress.submit(fresh: hasNewContent, replay: isReplay, now: ProcessInfo.processInfo.systemUptime)
            let output = WebRTCVideoSourceGeometry.outputSize(
                width: width, height: height, scale: resolutionScale, maximumDimension: maximumDimension,
                minimumDimension: minimumDimension)
            return adaptGate.consume(width: output.width, height: output.height, fps: frameRateLimit)
        }
        if let adapted {
            if let sizeChangeHandler {
                sizeChangeHandler(
                    adapted.width,
                    adapted.height,
                    adapted.fps
                )
            } else {
                applyAdapt(
                    width: adapted.width,
                    height: adapted.height,
                    framesPerSecond: adapted.fps,
                    synchronously: true
                )
            }
        }
        encoderTracker.pathTraceSlot.current?.record("sourcePush", values: ["sourceNs": Double(timestampNs), "pumpDropped": Double(framePump.droppedCount)])
        let count = framePump.submit(
            .init(
                pixelBuffer: PixelBufferBox(pixelBuffer),
                rotation: rotation,
                timestampNs: timestampNs,
                frameMarkerToken: frameMarkerToken,
                onFrameMarkerEncoded: onFrameMarkerEncoded
            ),
            priority: frameMarkerToken != nil
        )
        if count == 1 || count % 100 == 0 {
            WebRTCDiag.log(
                "videoSource push #\(count) dropped=\(framePump.droppedCount)"
            )
        }
    }
}
