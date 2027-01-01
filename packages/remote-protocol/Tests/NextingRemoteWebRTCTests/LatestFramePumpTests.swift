import CoreVideo
import Foundation
@preconcurrency import LiveKitWebRTC
import NextingRemoteProtocol
import Testing

@testable import NextingRemoteWebRTC

@Test
func framePumpKeepsOnlyTheLatestFrameUnderBackpressure() {
    let entered = DispatchSemaphore(value: 0)
    let resume = DispatchSemaphore(value: 0)
    let consumed = ConsumedValues()
    let pump = LatestFramePump<Int>(label: "test.pump") { value in
        entered.signal()
        resume.wait()
        consumed.append(value)
    }

    pump.submit(1)
    // Wait until the consumer is parked on value 1 — now the queue has
    // drained and the next two submits deterministically pile up in `latest`.
    entered.wait()
    pump.submit(2)
    pump.submit(3)
    resume.signal()
    resume.signal()

    Thread.sleep(forTimeInterval: 0.2)
    let values = consumed.values
    #expect(values == [1, 3])
    #expect(pump.droppedCount == 1)
}

@Test
func framePumpSchedulesAWorkerAgainAfterDraining() async throws {
    let consumed = ConsumedValues()
    let pump = LatestFramePump<Int>(label: "test.pump.redrain") { value in
        consumed.append(value)
    }

    pump.submit(1)
    try await Task.sleep(for: .milliseconds(100))
    pump.submit(2)
    try await Task.sleep(for: .milliseconds(100))

    #expect(consumed.values == [1, 2])
}

@Test
func framePumpCountsSubmissionsUnderTheEnqueueLock() {
    let pump = LatestFramePump<Int>(label: "test.pump.count") { _ in
        // Slow consumer: submissions accumulate.
        Thread.sleep(forTimeInterval: 0.05)
    }
    #expect(pump.submit(1) == 1)
    #expect(pump.submit(2) == 2)
    #expect(pump.submit(3) == 3)
}

@Test
func decodedFrameKeepsReceiverRenderClockSeparateFromRtpIdentity() throws {
    let pixelBuffer = try makePixelBuffer()
    let received = DecodedFrames()
    let sink = WebRTCFrameSink { received.append($0) }
    let frame = LKRTCVideoFrame(
        buffer: LKRTCCVPixelBuffer(pixelBuffer: pixelBuffer),
        rotation: ._0,
        timeStampNs: 9_000_000_000
    )
    frame.timeStamp = Int32(bitPattern: UInt32.max - 1)

    sink.renderFrame(frame)

    #expect(received.waitForFrame())
    let metadata = try #require(received.values.first?.metadata)
    #expect(metadata.renderTimestampNs == 9_000_000_000)
    #expect(metadata.rtpTimestamp == UInt32.max - 1)
}

@Test
func droppedPendingFrameCannotSignalNativeCaptureCompletion() {
    let entered = DispatchSemaphore(value: 0)
    let resume = DispatchSemaphore(value: 0)
    let completions = ConsumedValues()
    let pump = LatestFramePump<(value: Int, ready: @Sendable () -> Void)>(
        label: "test.pump.identity"
    ) { pending in
        entered.signal()
        resume.wait()
        completions.append(pending.value)
        pending.ready()
    }

    pump.submit((1, {}))
    entered.wait()
    pump.submit((2, { completions.append(20) }))
    pump.submit((3, { completions.append(30) }))
    resume.signal()
    resume.signal()

    Thread.sleep(forTimeInterval: 0.2)
    #expect(completions.values == [1, 3, 30])
    #expect(!completions.values.contains(20))
}

@Test
func coalescingNeverLetsAnOrdinaryFrameDropAPriorityMarker() {
    let entered = DispatchSemaphore(value: 0)
    let resume = DispatchSemaphore(value: 0)
    let consumed = ConsumedValues()
    let pump = LatestFramePump<Int>(label: "test.pump.marker") { value in
        entered.signal()
        resume.wait()
        consumed.append(value)
    }

    pump.submit(1)
    entered.wait()
    pump.submit(2, priority: true)
    pump.submit(3)
    pump.submit(4)
    resume.signal()
    resume.signal()
    resume.signal()

    Thread.sleep(forTimeInterval: 0.2)
    #expect(consumed.values == [1, 2, 4])
}

@Test
func priorityMarkerDropsAnAlreadyQueuedOrdinaryFrame() {
    let entered = DispatchSemaphore(value: 0)
    let resume = DispatchSemaphore(value: 0)
    let consumed = ConsumedValues()
    let pump = LatestFramePump<Int>(label: "test.pump.marker-fence") { value in
        entered.signal()
        resume.wait()
        consumed.append(value)
    }

    pump.submit(1)
    entered.wait()
    pump.submit(2)
    pump.submit(3, priority: true)
    resume.signal()
    resume.signal()

    Thread.sleep(forTimeInterval: 0.2)
    #expect(consumed.values == [1, 3])
    #expect(pump.droppedCount == 1)
}

@Test(arguments: [false, true])
func encoderMarkerCorrelatesTheAdaptedFrameByPixelBufferIdentity(bgra: Bool) throws {
    let source = try bgra ? makeBGRAPixelBuffer(width: 640, height: 360)
        : makeNV12PixelBuffer(width: 640, height: 360)
    let unrelated = try makeNV12PixelBuffer(width: 640, height: 360)
    let tracker = OutboundFrameMarkerTracker()
    let completions = MarkerCompletions()
    tracker.register(
        pixelBuffer: source,
        token: 0x1234_ABCD,
        onEncoded: { completions.append($0) }
    )
    let inner = RecordingVideoEncoder()
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker)
    let settings = LKRTCVideoEncoderSettings()
    settings.width = 320
    settings.height = 180
    #expect(encoder.startEncode(with: settings, numberOfCores: 1) == 0)

    let oldFrame = LKRTCVideoFrame(
        buffer: LKRTCCVPixelBuffer(pixelBuffer: unrelated),
        rotation: ._0,
        timeStampNs: 10
    )
    #expect(
        encoder.encode(
            oldFrame,
            codecSpecificInfo: nil,
            frameTypes: []
        ) == 0
    )
    #expect(completions.values.isEmpty)
    #expect(
        RemoteVideoFrameMarker.detect(in: oldFrame.buffer.toI420()) == nil
    )

    let adapted = LKRTCCVPixelBuffer(
        pixelBuffer: source,
        adaptedWidth: 320,
        adaptedHeight: 180,
        cropWidth: 600,
        cropHeight: 338,
        cropX: 20,
        cropY: 10
    )
    let targetFrame = LKRTCVideoFrame(
        buffer: adapted,
        rotation: ._0,
        timeStampNs: 20
    )
    targetFrame.timeStamp = 42
    #expect(
        encoder.encode(
            targetFrame,
            codecSpecificInfo: nil,
            frameTypes: []
        ) == 0
    )

    let encoded = try #require(inner.frames.last)
    #expect(encoded.width == 320)
    #expect(encoded.height == 180)
    #expect(encoded.timeStampNs == 20)
    #expect(encoded.timeStamp == 42)
    if bgra {
        let markedCV = try #require(encoded.buffer as? LKRTCCVPixelBuffer)
        #expect(CVPixelBufferGetPixelFormatType(markedCV.pixelBuffer) == kCVPixelFormatType_32BGRA)
    }
    #expect(
        RemoteVideoFrameMarker.detect(in: encoded.buffer.toI420())
            == 0x1234_ABCD
    )
    #expect(
        RemoteVideoFrameMarker.detect(
            in: LKRTCCVPixelBuffer(pixelBuffer: source).toI420()
        ) == nil
    )
    #expect(completions.values == [0x1234_ABCD])
}

@Test(.serialized, arguments: [[1_280, 720], [640, 360], [320, 180], [160, 90], [180, 320], [320, 90], [128, 64], [320, 180, 1], [320, 180, 1, 1], [160, 90, 1, 1]])
func markerSurvivesBundledH264CodecAfterProductionCropAndScale(size: [Int]) throws {
    try verifyMarkerSurvivesBundledCodec(.h264, size: size)
}

/// The same production crop/scale marker path through the SDK's VideoToolbox
/// HEVC encoder (created but not listed by the default factory) and decoder.
@Test(.serialized, .enabled(if: WebRTCVideoCodecSupport.hardwareEncodesHEVC && WebRTCVideoCodecSupport.hardwareDecodesHEVC),
      arguments: [[1_280, 720], [640, 360], [320, 180], [320, 180, 1], [160, 90, 1, 1]])
func markerSurvivesBundledHEVCCodecAfterProductionCropAndScale(size: [Int]) throws {
    try verifyMarkerSurvivesBundledCodec(.h265, size: size)
}

private func verifyMarkerSurvivesBundledCodec(_ videoCodec: RemoteVideoCodec, size: [Int]) throws {
    let outputWidth = size[0]
    let outputHeight = size[1]
    let source = try size.count == 4 ? makeBGRAPixelBuffer(width: 1_600, height: 900)
        : makeNoisyNV12PixelBuffer(width: 1_600, height: 900)
    let token: UInt32 = 0xC0DE_1440
    let wrongToken: UInt32 = 0xC0DE_1441
    let tracker = OutboundFrameMarkerTracker()
    let completions = MarkerCompletions()
    tracker.register(
        pixelBuffer: source,
        token: token,
        onEncoded: { completions.append($0) }
    )

    let encoderFactory = LKRTCDefaultVideoEncoderFactory()
    let decoderFactory = LKRTCDefaultVideoDecoderFactory()
    let codec = try #require(videoCodec == .h265 ? WebRTCVideoCodecSupport.hevcEncoderCodecInfo()
        : encoderFactory.supportedCodecs().first {
            $0.name.caseInsensitiveCompare("H264") == .orderedSame
        }
    )
    let nativeEncoder = try #require(encoderFactory.createEncoder(codec))
    let decoder = try #require(decoderFactory.createDecoder(codec))
    let encoder = FrameMarkerVideoEncoder(
        inner: nativeEncoder,
        tracker: tracker
    )
    defer {
        _ = encoder.release()
        _ = decoder.release()
    }

    let decoded = RealCodecResult()
    let decodeReturned = DispatchSemaphore(value: 0)
    let decodedFrame = DispatchSemaphore(value: 0)
    decoder.setCallback { frame in
        decoded.recordDecoded(frame)
        decodedFrame.signal()
    }
    #expect(decoder.startDecode(withNumberOfCores: 4) == 0)

    encoder.setCallback { image, info in
        decoded.recordEncoded(image)
        let result = decoder.decode(
            image,
            missingFrames: false,
            codecSpecificInfo: info,
            renderTimeMs: 0
        )
        decoded.recordDecodeResult(result)
        decodeReturned.signal()
        return true
    }
    let settings = LKRTCVideoEncoderSettings()
    settings.name = codec.name
    settings.width = UInt16(outputWidth)
    settings.height = UInt16(outputHeight)
    settings.startBitrate = 10
    settings.maxBitrate = 10
    settings.minBitrate = 1
    settings.maxFramerate = 30
    settings.qpMax = 56
    settings.mode = .screensharing
    #expect(encoder.startEncode(with: settings, numberOfCores: 4) == 0)
    #expect(encoder.setBitrate(10, framerate: 30) == 0)

    // The native pipeline can leave CV resizing to VideoToolbox even when the
    // encoder session is small. This is the previously crashing production
    // case: frame dimensions are larger than the encoder's pixel-buffer pool.
    let nativeResize = size.count >= 3
    let adapted = LKRTCCVPixelBuffer(
        pixelBuffer: source,
        adaptedWidth: Int32(nativeResize ? 1_600 : outputWidth),
        adaptedHeight: Int32(nativeResize ? 900 : outputHeight),
        cropWidth: 1_440,
        cropHeight: 810,
        cropX: 80,
        cropY: 44
    )
    let frame = LKRTCVideoFrame(
        buffer: adapted,
        rotation: ._0,
        timeStampNs: 123_000_000
    )
    frame.timeStamp = 90_000
    #expect(
        encoder.encode(
            frame,
            codecSpecificInfo: nil,
            frameTypes: [NSNumber(value: 3)]
        ) == 0
    )

    #expect(decodeReturned.wait(timeout: .now() + 10) == .success)
    #expect(decodedFrame.wait(timeout: .now() + 10) == .success)
    let snapshot = decoded.snapshot
    #expect(nativeEncoder.implementationName().localizedCaseInsensitiveContains("VideoToolbox"))
    #expect(decoder.implementationName().localizedCaseInsensitiveContains("VideoToolbox"))
    #expect(snapshot.encodedByteCount > 0)
    // The 10 kbit/s budget forces coarse H.264 quantization; HEVC reports its
    // own QP scale, so only H.264 keeps that bound.
    if videoCodec == .h264 { #expect(snapshot.qp >= 39) }
    #expect(snapshot.decodeResult == 0)
    #expect(snapshot.width == outputWidth)
    #expect(snapshot.height == outputHeight)
    #expect(completions.values == [token])
    #expect(snapshot.markerToken == token)
    #expect(snapshot.markerToken != wrongToken)
    #expect(tracker.diagnosticFields["encoderInputTotal"] == "1")
    #expect(tracker.diagnosticFields["encoderOutputTotal"] == "1")
    #expect(tracker.diagnosticFields["encoderErrorTotal"] == "0")
    print("REAL_MARKER_CODEC codec=\(videoCodec.rawValue) width=\(snapshot.width) height=\(snapshot.height) qp=\(snapshot.qp) marker_matches=\(snapshot.markerToken == token) encoded_bytes=\(snapshot.encodedByteCount)")
}

@Test
func encoderFailureNeverCompletesTheMarkerBarrier() throws {
    let source = try makeNV12PixelBuffer(width: 640, height: 360)
    let tracker = OutboundFrameMarkerTracker()
    let completions = MarkerCompletions()
    tracker.register(
        pixelBuffer: source,
        token: 77,
        onEncoded: { completions.append($0) }
    )
    let inner = RecordingVideoEncoder(encodeResult: -1)
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker)
    let settings = LKRTCVideoEncoderSettings()
    settings.width = 320
    settings.height = 180
    #expect(encoder.startEncode(with: settings, numberOfCores: 1) == 0)
    let frame = LKRTCVideoFrame(
        buffer: LKRTCCVPixelBuffer(pixelBuffer: source),
        rotation: ._0,
        timeStampNs: 1
    )

    #expect(
        encoder.encode(frame, codecSpecificInfo: nil, frameTypes: []) == -1
    )
    #expect(tracker.diagnosticFields["encoderInputTotal"] == "1")
    #expect(tracker.diagnosticFields["encoderOutputTotal"] == "0")
    #expect(tracker.diagnosticFields["encoderErrorTotal"] == "1")
    #expect(completions.values.isEmpty)
}

@Test
func adapterDropWithoutEncoderCallNeverCompletesTheMarkerBarrier() throws {
    let source = try makeNV12PixelBuffer(width: 640, height: 360)
    let tracker = OutboundFrameMarkerTracker()
    let completions = MarkerCompletions()
    tracker.register(
        pixelBuffer: source,
        token: 78,
        onEncoded: { completions.append($0) }
    )

    #expect(tracker.pendingCount == 1)
    #expect(completions.values.isEmpty)
}

@Test(arguments: [false, true])
func encoderReleaseOrFailedRestartCannotReuseMarkerDimensions(failedRestart: Bool) throws {
    let tracker = OutboundFrameMarkerTracker(maximumPendingFrames: 2)
    let completions = MarkerCompletions()
    let inner = RecordingVideoEncoder()
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker)
    let settings = LKRTCVideoEncoderSettings()
    settings.width = 320
    settings.height = 180
    #expect(encoder.startEncode(with: settings, numberOfCores: 1) == 0)

    let firstSource = try makeNV12PixelBuffer(width: 640, height: 360)
    tracker.register(pixelBuffer: firstSource, token: 10, onEncoded: { completions.append($0) })
    let first = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: firstSource),
                               rotation: ._0, timeStampNs: 1)
    #expect(encoder.encode(first, codecSpecificInfo: nil, frameTypes: []) == 0)
    #expect(inner.frames.last?.width == 320)
    #expect(inner.frames.last?.height == 180)
    #expect(completions.values == [10])

    if failedRestart {
        inner.setStartResult(-1)
        settings.width = 160
        settings.height = 90
        #expect(encoder.startEncode(with: settings, numberOfCores: 1) == -1)
    } else {
        #expect(encoder.release() == 0)
    }

    for index in 0..<4 {
        let source = try makeNV12PixelBuffer(width: 640, height: 360)
        tracker.register(pixelBuffer: source, token: UInt32(20 + index),
                         onEncoded: { completions.append($0) })
        let frame = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: source),
                                   rotation: ._0, timeStampNs: Int64(2 + index))
        #expect(encoder.encode(frame, codecSpecificInfo: nil, frameTypes: []) == 0)
        let forwarded = try #require(inner.frames.last)
        #expect(forwarded === frame) // Preserve the native CV path after losing valid dimensions.
        #expect(forwarded.width == 640 && forwarded.height == 360)
        #expect(RemoteVideoFrameMarker.detect(in: forwarded.buffer.toI420()) == nil)
        #expect(completions.values == [10])
        #expect(tracker.pendingCount == min(index + 1, 2))
    }

    // A later successful start uses only its new dimensions and can complete
    // a newly registered marker without reviving the previous pending tokens.
    inner.setStartResult(0)
    settings.width = 160
    settings.height = 90
    #expect(encoder.startEncode(with: settings, numberOfCores: 1) == 0)
    let resumedSource = try makeNV12PixelBuffer(width: 640, height: 360)
    tracker.register(pixelBuffer: resumedSource, token: 99, onEncoded: { completions.append($0) })
    let resumed = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: resumedSource),
                                 rotation: ._0, timeStampNs: 10)
    #expect(encoder.encode(resumed, codecSpecificInfo: nil, frameTypes: []) == 0)
    let marked = try #require(inner.frames.last)
    #expect(marked.width == 160 && marked.height == 90)
    #expect(RemoteVideoFrameMarker.detect(in: marked.buffer.toI420()) == 99)
    #expect(completions.values == [10, 99])
    #expect(tracker.pendingCount <= 2)
}

@Test
func trackerBoundsRetainedSourceFrames() throws {
    let buffers = try (0..<9).map { _ in
        try makeNV12PixelBuffer(width: 320, height: 180)
    }
    let tracker = OutboundFrameMarkerTracker()
    for (index, buffer) in buffers.enumerated() {
        tracker.register(
            pixelBuffer: buffer,
            token: UInt32(index + 1),
            onEncoded: { _ in }
        )
    }

    #expect(tracker.pendingCount == 8)
    #expect(tracker.consume(pixelBuffer: buffers[0]) == nil)
    #expect(tracker.consume(pixelBuffer: buffers[8])?.token == 9)
}

@Test
func pumpDroppedFrameNeverRegistersForEncoderCorrelation() throws {
    let first = try makeNV12PixelBuffer(width: 640, height: 360)
    let dropped = try makeNV12PixelBuffer(width: 640, height: 360)
    let latest = try makeNV12PixelBuffer(width: 640, height: 360)
    let tracker = OutboundFrameMarkerTracker()
    let entered = DispatchSemaphore(value: 0)
    let resume = DispatchSemaphore(value: 0)
    let pump = LatestFramePump<MarkerPumpValue>(
        label: "test.pump.encoder-correlation"
    ) { pending in
        entered.signal()
        resume.wait()
        tracker.register(
            pixelBuffer: pending.pixelBuffer,
            token: pending.token,
            onEncoded: { _ in }
        )
    }

    pump.submit(.init(pixelBuffer: first, token: 1))
    entered.wait()
    pump.submit(.init(pixelBuffer: dropped, token: 2))
    pump.submit(.init(pixelBuffer: latest, token: 3))
    resume.signal()
    resume.signal()
    Thread.sleep(forTimeInterval: 0.2)

    #expect(tracker.consume(pixelBuffer: dropped) == nil)
    #expect(tracker.consume(pixelBuffer: first)?.token == 1)
    #expect(tracker.consume(pixelBuffer: latest)?.token == 3)
}

@Test
func i420MarkerHandlesOddStridesAndRejectsSmallFrames() {
    let odd = makeI420(width: 321, height: 181, strideY: 337)
    #expect(RemoteVideoFrameMarker.write(token: 0x89AB_CDEF, to: odd))
    #expect(RemoteVideoFrameMarker.detect(in: odd) == 0x89AB_CDEF)

    let tooNarrow = makeI420(width: 127, height: 180, strideY: 137)
    let tooShort = makeI420(width: 320, height: 63, strideY: 329)
    #expect(!RemoteVideoFrameMarker.write(token: 1, to: tooNarrow))
    #expect(!RemoteVideoFrameMarker.write(token: 1, to: tooShort))
    #expect(RemoteVideoFrameMarker.detect(in: tooNarrow) == nil)
    #expect(RemoteVideoFrameMarker.detect(in: tooShort) == nil)

    let storage = [UInt8](repeating: 128, count: 4_096)
    storage.withUnsafeBytes { bytes in
        #expect(
            RemoteVideoFrameMarker.detect(
                dataY: bytes.baseAddress!.assumingMemoryBound(to: UInt8.self),
                width: 320,
                height: 180,
                strideY: 100
            ) == nil
        )
    }
}

@Test(arguments: [[320, 180], [160, 90], [129, 65]])
func i420MarkerToleratesQuantizationAndRejectsCorruptedPayload(size: [Int]) {
    let marker = makeI420(width: size[0], height: size[1], strideY: size[0] + 11)
    #expect(RemoteVideoFrameMarker.write(token: 0xCAFE_BABE, to: marker))
    applyCodecLikeLumaLoss(to: marker)
    #expect(RemoteVideoFrameMarker.detect(in: marker) == 0xCAFE_BABE)

    corruptSamePayloadBitInEveryCopy(marker)
    #expect(RemoteVideoFrameMarker.detect(in: marker) == nil)
}

@Test(arguments: [[320, 180, 8], [160, 90, 4], [129, 65, 4]])
func i420MarkerRequiresTwoSpatialCopies(size: [Int]) {
    let width = size[0], height = size[1], cell = size[2]
    let marker = makeI420(width: width, height: height, strideY: width + 11)
    #expect(RemoteVideoFrameMarker.write(token: 0xCAFE_BABE, to: marker))
    // Destroy one full copy: the other two still identify the display.
    for row in 0..<(cell * 8) {
        memset(marker.mutableDataY + row * Int(marker.strideY), 128, cell * 16)
    }
    #expect(RemoteVideoFrameMarker.detect(in: marker) == 0xCAFE_BABE)
    // A lone valid copy must never authorize a display transition.
    for row in 0..<(cell * 8) {
        memset(marker.mutableDataY + row * Int(marker.strideY) + width - cell * 16,
               128, cell * 16)
    }
    #expect(RemoteVideoFrameMarker.detect(in: marker) == nil)
}

@Test
func decodedFrameDetectsMarkerFromI420BeforeRenderingConversion() {
    let marker = makeI420(width: 320, height: 180, strideY: 329)
    #expect(RemoteVideoFrameMarker.write(token: 7_654, to: marker))
    let received = DecodedFrames()
    let sink = WebRTCFrameSink { received.append($0) }
    let frame = LKRTCVideoFrame(
        buffer: marker,
        rotation: ._0,
        timeStampNs: 1
    )

    sink.renderFrame(frame)

    #expect(received.waitForFrame())
    #expect(received.values.first?.markerToken == 7_654)
}

@Test
func decodedI420UsesNV12PlanesWithoutSwiftChromaLoop() throws {
    let source = makeI420(width: 4, height: 4, strideY: 8)
    source.mutableDataY[0] = 42
    source.mutableDataU[0] = 17
    source.mutableDataV[0] = 219
    let received = DecodedFrames()
    let sink = WebRTCFrameSink { received.append($0) }

    sink.renderFrame(
        LKRTCVideoFrame(
            buffer: source,
            rotation: ._0,
            timeStampNs: 2
        )
    )

    #expect(received.waitForFrame())
    let pixelBuffer = try #require(received.values.first?.pixelBuffer)
    #expect(
        CVPixelBufferGetPixelFormatType(pixelBuffer)
            == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
    )
    #expect(CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly) == kCVReturnSuccess)
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
    let y = try #require(
        CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0)?
            .assumingMemoryBound(to: UInt8.self)
    )
    let uv = try #require(
        CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 1)?
            .assumingMemoryBound(to: UInt8.self)
    )
    #expect(y[0] == 42)
    #expect(uv[0] == 17)
    #expect(uv[1] == 219)
}

@Test
func decodedFrameDetectsMarkerFromNV12WithoutI420Conversion() throws {
    let marker = makeI420(width: 320, height: 180, strideY: 329)
    #expect(RemoteVideoFrameMarker.write(token: 8_765, to: marker))
    let pixelBuffer = try makeNV12PixelBuffer(width: 320, height: 180)
    let lockStatus = CVPixelBufferLockBaseAddress(pixelBuffer, [])
    guard lockStatus == kCVReturnSuccess else {
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(lockStatus))
    }
    let destination = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0)!
        .assumingMemoryBound(to: UInt8.self)
    let destinationStride = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
    for row in 0..<180 {
        memcpy(
            destination + row * destinationStride,
            marker.dataY + row * Int(marker.strideY),
            320
        )
    }
    CVPixelBufferUnlockBaseAddress(pixelBuffer, [])

    let received = DecodedFrames()
    let sink = WebRTCFrameSink { received.append($0) }
    sink.renderFrame(
        LKRTCVideoFrame(
            buffer: LKRTCCVPixelBuffer(pixelBuffer: pixelBuffer),
            rotation: ._0,
            timeStampNs: 1
        )
    )

    #expect(received.waitForFrame())
    #expect(received.values.first?.markerToken == 8_765)
}

private func makeNoisyNV12PixelBuffer(
    width: Int,
    height: Int
) throws -> CVPixelBuffer {
    let buffer = try makeNV12PixelBuffer(width: width, height: height)
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    guard
        let yPlane = CVPixelBufferGetBaseAddressOfPlane(buffer, 0)?
            .assumingMemoryBound(to: UInt8.self),
        let uvPlane = CVPixelBufferGetBaseAddressOfPlane(buffer, 1)?
            .assumingMemoryBound(to: UInt8.self)
    else {
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(kCVReturnInvalidArgument))
    }
    let yStride = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
    let uvStride = CVPixelBufferGetBytesPerRowOfPlane(buffer, 1)
    var state: UInt32 = 0x1440_C0DE
    func nextByte() -> UInt8 {
        state ^= state << 13
        state ^= state >> 17
        state ^= state << 5
        return UInt8(16 + state % 220)
    }
    for row in 0..<height {
        for column in 0..<width {
            yPlane[row * yStride + column] = nextByte()
        }
    }
    for row in 0..<(height / 2) {
        for column in 0..<width {
            uvPlane[row * uvStride + column] = nextByte()
        }
    }
    return buffer
}

private func makeBGRAPixelBuffer(width: Int, height: Int) throws -> CVPixelBuffer {
    var result: CVPixelBuffer?
    let status = CVPixelBufferCreate(kCFAllocatorDefault, width, height,
                                    kCVPixelFormatType_32BGRA, nil, &result)
    guard status == kCVReturnSuccess, let result else {
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }
    CVPixelBufferLockBaseAddress(result, [])
    defer { CVPixelBufferUnlockBaseAddress(result, []) }
    let base = CVPixelBufferGetBaseAddress(result)!.assumingMemoryBound(to: UInt8.self)
    let stride = CVPixelBufferGetBytesPerRow(result)
    for row in 0..<height {
        for column in 0..<width {
            let value = UInt8(truncatingIfNeeded: (column * 11) ^ (row * 19))
            let offset = row * stride + column * 4
            base[offset] = value; base[offset + 1] = value; base[offset + 2] = value
            base[offset + 3] = 255
        }
    }
    return result
}

private func makeNV12PixelBuffer(
    width: Int,
    height: Int
) throws -> CVPixelBuffer {
    var result: CVPixelBuffer?
    let status = CVPixelBufferCreate(
        kCFAllocatorDefault,
        width,
        height,
        kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        nil,
        &result
    )
    guard status == kCVReturnSuccess, let result else {
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }
    CVPixelBufferLockBaseAddress(result, [])
    for plane in 0..<CVPixelBufferGetPlaneCount(result) {
        guard let base = CVPixelBufferGetBaseAddressOfPlane(result, plane) else {
            continue
        }
        memset(
            base,
            128,
            CVPixelBufferGetBytesPerRowOfPlane(result, plane)
                * CVPixelBufferGetHeightOfPlane(result, plane)
        )
    }
    CVPixelBufferUnlockBaseAddress(result, [])
    return result
}

private func makeI420(
    width: Int,
    height: Int,
    strideY: Int
) -> LKRTCMutableI420Buffer {
    let chromaWidth = (width + 1) / 2
    let buffer = LKRTCMutableI420Buffer(
        width: Int32(width),
        height: Int32(height),
        strideY: Int32(strideY),
        strideU: Int32(chromaWidth + 7),
        strideV: Int32(chromaWidth + 9)
    )
    memset(buffer.mutableDataY, 128, strideY * height)
    memset(
        buffer.mutableDataU,
        128,
        Int(buffer.strideU) * Int(buffer.chromaHeight)
    )
    memset(
        buffer.mutableDataV,
        128,
        Int(buffer.strideV) * Int(buffer.chromaHeight)
    )
    return buffer
}

private func applyCodecLikeLumaLoss(to buffer: LKRTCMutableI420Buffer) {
    let stride = Int(buffer.strideY)
    for row in 0..<Int(buffer.height) {
        for column in 0..<Int(buffer.width) {
            let value = Int(buffer.mutableDataY[row * stride + column])
            let noise = ((row + column) % 9) - 4
            buffer.mutableDataY[row * stride + column] = UInt8(
                clamping: ((value + noise * 3) / 16) * 16
            )
        }
    }
}

private func corruptSamePayloadBitInEveryCopy(
    _ buffer: LKRTCMutableI420Buffer
) {
    let width = Int(buffer.width)
    let height = Int(buffer.height)
    let stride = Int(buffer.strideY)
    let cellSize = width >= 256 && height >= 128 ? 8 : 4
    let origins = [
        (0, 0),
        (width - cellSize * 16, 0),
        (0, height - cellSize * 8),
    ]
    let bitIndex = 20
    let xOffset = (bitIndex % 8) * cellSize * 2
    let yOffset = (bitIndex / 8) * cellSize
    for origin in origins {
        for row in 0..<cellSize {
            memset(
                buffer.mutableDataY
                    + (origin.1 + yOffset + row) * stride
                    + origin.0 + xOffset,
                72,
                cellSize
            )
            memset(
                buffer.mutableDataY
                    + (origin.1 + yOffset + row) * stride
                    + origin.0 + xOffset + cellSize,
                184,
                cellSize
            )
        }
    }
}

private func makePixelBuffer() throws -> CVPixelBuffer {
    var result: CVPixelBuffer?
    let status = CVPixelBufferCreate(
        kCFAllocatorDefault,
        2,
        2,
        kCVPixelFormatType_32BGRA,
        nil,
        &result
    )
    guard status == kCVReturnSuccess, let result else {
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }
    return result
}

private struct MarkerPumpValue: @unchecked Sendable {
    let pixelBuffer: CVPixelBuffer
    let token: UInt32
}

private final class RecordingVideoEncoder: NSObject, LKRTCVideoEncoder,
    @unchecked Sendable
{
    private let lock = NSLock()
    private let encodeResult: Int
    private var startResult = 0
    private var storedFrames: [LKRTCVideoFrame] = []
    private var storedFrameTypes: [[NSNumber]] = []
    var requestedTypes: [[NSNumber]] { lock.withLock { storedFrameTypes } }

    init(encodeResult: Int = 0) {
        self.encodeResult = encodeResult
    }

    var frames: [LKRTCVideoFrame] { lock.withLock { storedFrames } }

    func setCallback(_ callback: RTCVideoEncoderCallback?) {}

    func setStartResult(_ result: Int) {
        lock.withLock { startResult = result }
    }

    func startEncode(
        with settings: LKRTCVideoEncoderSettings,
        numberOfCores: Int32
    ) -> Int { lock.withLock { startResult } }

    func release() -> Int { 0 }

    func encode(
        _ frame: LKRTCVideoFrame,
        codecSpecificInfo info: (any LKRTCCodecSpecificInfo)?,
        frameTypes: [NSNumber]
    ) -> Int {
        lock.withLock { storedFrames.append(frame); storedFrameTypes.append(frameTypes) }
        return encodeResult
    }

    func setBitrate(_ bitrateKbit: UInt32, framerate: UInt32) -> Int32 { 0 }
    func implementationName() -> String { "recording" }
    func scalingSettings() -> LKRTCVideoEncoderQpThresholds? { nil }
    var resolutionAlignment: Int { 1 }
    var applyAlignmentToAllSimulcastLayers: Bool { false }
    var supportsNativeHandle: Bool { false }
}

private struct RealCodecSnapshot: Sendable {
    var encodedByteCount = 0
    var qp = 0
    var decodeResult: Int?
    var width = 0
    var height = 0
    var markerToken: UInt32?
}

private final class RealCodecResult: @unchecked Sendable {
    private let lock = NSLock()
    private var storage = RealCodecSnapshot()

    var snapshot: RealCodecSnapshot { lock.withLock { storage } }

    func recordEncoded(_ image: LKRTCEncodedImage) {
        lock.withLock {
            storage.encodedByteCount = image.buffer.count
            storage.qp = image.qp.intValue
        }
    }

    func recordDecodeResult(_ result: Int) {
        lock.withLock {
            storage.decodeResult = result
        }
    }

    func recordDecoded(_ frame: LKRTCVideoFrame) {
        lock.withLock {
            storage.width = Int(frame.width)
            storage.height = Int(frame.height)
            storage.markerToken = RemoteVideoFrameMarker.detect(
                in: frame.buffer.toI420()
            )
        }
    }
}

private final class MarkerCompletions: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [UInt32] = []

    var values: [UInt32] { lock.withLock { storage } }

    func append(_ value: UInt32) {
        lock.withLock { storage.append(value) }
    }
}

private final class DecodedFrames: @unchecked Sendable {
    private let lock = NSLock()
    private let available = DispatchSemaphore(value: 0)
    private var storage: [WebRTCDecodedVideoFrame] = []

    var values: [WebRTCDecodedVideoFrame] { lock.withLock { storage } }

    func append(_ value: WebRTCDecodedVideoFrame) {
        lock.withLock { storage.append(value) }
        available.signal()
    }

    func waitForFrame() -> Bool {
        available.wait(timeout: .now() + 2) == .success
    }
}

private final class ConsumedValues: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [Int] = []

    var values: [Int] { lock.withLock { storage } }

    func append(_ value: Int) {
        lock.withLock { storage.append(value) }
    }
}

@Test func receiverRefreshForcesOneKeyframeAndCoalescesRepeatedRequests() throws {
    let tracker = OutboundFrameMarkerTracker()
    let inner = RecordingVideoEncoder()
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker)
    let source = try makeNV12PixelBuffer(width: 640, height: 360)
    let frame = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: source), rotation: ._0, timeStampNs: 10)
    tracker.requestRefresh(now: 10); tracker.requestRefresh(now: 10.1)
    _ = encoder.encode(frame, codecSpecificInfo: nil, frameTypes: [])
    _ = encoder.encode(frame, codecSpecificInfo: nil, frameTypes: [])
    #expect(inner.requestedTypes == [[NSNumber(value: LKRTCFrameType.videoFrameKey.rawValue)], []])
    tracker.requestRefresh(now: 10.2)
    #expect(tracker.takeRefresh() == false)
    tracker.requestRefresh(now: 12.1)
    tracker.clearRefresh()
    #expect(tracker.takeRefresh() == false)
}

@Test(arguments: [
    (paddedWidth: 1520, paddedHeight: 992, cropX: 0, cropY: 0, cropWidth: 1512, cropHeight: 982),
    (paddedWidth: 1936, paddedHeight: 1088, cropX: 8, cropY: 4, cropWidth: 1920, cropHeight: 1080),
])
func croppedPaddedNV12BufferDetectsMarkerInsideVisibleWindow(
    paddedWidth: Int,
    paddedHeight: Int,
    cropX: Int,
    cropY: Int,
    cropWidth: Int,
    cropHeight: Int
) throws {
    let token: UInt32 = 0x51A2_B3C4
    let visible = try makeNV12PixelBuffer(width: cropWidth, height: cropHeight)
    let visibleFrame = LKRTCVideoFrame(
        buffer: LKRTCCVPixelBuffer(pixelBuffer: visible),
        rotation: ._0,
        timeStampNs: 1
    )
    let markedVisible = try #require(
        RemoteVideoFrameMarker.makeMarkedCopy(
            of: visibleFrame,
            token: token,
            encoderWidth: cropWidth,
            encoderHeight: cropHeight
        )
    )
    let markedI420 = markedVisible.buffer.toI420()
    let padded = try makeNV12PixelBuffer(width: paddedWidth, height: paddedHeight)
    CVPixelBufferLockBaseAddress(padded, [])
    defer {
        CVPixelBufferUnlockBaseAddress(padded, [])
    }
    let dstY = try #require(CVPixelBufferGetBaseAddressOfPlane(padded, 0))
    let dstStride = CVPixelBufferGetBytesPerRowOfPlane(padded, 0)
    let srcStride = Int(markedI420.strideY)
    for row in 0..<cropHeight {
        memcpy(
            dstY.advanced(by: (cropY + row) * dstStride + cropX),
            markedI420.dataY.advanced(by: row * srcStride),
            cropWidth
        )
    }
    // Raw uncropped buffer dimensions shift the bottom/right marker copies out of alignment.
    #expect(RemoteVideoFrameMarker.detect(in: padded) == nil)
    let croppedBuffer = LKRTCCVPixelBuffer(
        pixelBuffer: padded,
        adaptedWidth: Int32(cropWidth),
        adaptedHeight: Int32(cropHeight),
        cropWidth: Int32(cropWidth),
        cropHeight: Int32(cropHeight),
        cropX: Int32(cropX),
        cropY: Int32(cropY)
    )
    #expect(RemoteVideoFrameMarker.detect(in: croppedBuffer) == token)

    let received = DecodedFrames()
    let sink = WebRTCFrameSink { received.append($0) }
    sink.renderFrame(
        LKRTCVideoFrame(buffer: croppedBuffer, rotation: ._0, timeStampNs: 42)
    )
    #expect(received.waitForFrame())
    #expect(received.values.first?.markerToken == token)
}

@Test
func bgraCVPixelBufferDetectsMarkerViaI420Fallback() throws {
    let token: UInt32 = 0x2468_ACE0
    let bgra = try makePixelBuffer()
    let marked = try #require(
        RemoteVideoFrameMarker.makeMarkedCopy(
            of: LKRTCVideoFrame(
                buffer: LKRTCCVPixelBuffer(pixelBuffer: bgra),
                rotation: ._0,
                timeStampNs: 1
            ),
            token: token,
            encoderWidth: 320,
            encoderHeight: 180
        )
    )
    let cvBuffer = try #require(marked.buffer as? LKRTCCVPixelBuffer)
    #expect(RemoteVideoFrameMarker.detect(in: cvBuffer) == token)
}

@Test
func firstMarkedFramePerSwitchTokenForcesKeyframeOnce() throws {
    let tracker = OutboundFrameMarkerTracker()
    let inner = RecordingVideoEncoder()
    let encoder = FrameMarkerVideoEncoder(inner: inner, tracker: tracker)
    let settings = LKRTCVideoEncoderSettings()
    settings.width = 640
    settings.height = 360
    #expect(encoder.startEncode(with: settings, numberOfCores: 1) == 0)

    for (index, token) in [UInt32(101), 101, 102].enumerated() {
        let source = try makeNV12PixelBuffer(width: 640, height: 360)
        tracker.register(pixelBuffer: source, token: token, onEncoded: { _ in })
        let frame = LKRTCVideoFrame(
            buffer: LKRTCCVPixelBuffer(pixelBuffer: source),
            rotation: ._0,
            timeStampNs: Int64(index + 1)
        )
        #expect(encoder.encode(frame, codecSpecificInfo: nil, frameTypes: []) == 0)
    }

    let key = [NSNumber(value: LKRTCFrameType.videoFrameKey.rawValue)]
    #expect(inner.requestedTypes == [key, [], key])
}
