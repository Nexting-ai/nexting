#if os(macOS)
import CoreVideo
import Foundation
@preconcurrency import LiveKitWebRTC
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

/// Real pinned-SDK peers on loopback (no capture, input, STUN or TURN): the
/// actual VideoToolbox H.265 encoder/decoder and H.265 RTP packetization.
private let hevcHardware = WebRTCVideoCodecSupport.hardwareEncodesHEVC
    && WebRTCVideoCodecSupport.hardwareDecodesHEVC

@Test(.enabled(if: hevcHardware))
func hevcFramesEncodeDecodeAndFallBackToH264InTheSameSession() async throws {
    let pair = try await LoopbackPair(hostCodec: .h265)
    defer { pair.stopFeeding() }
    do {
        let offer = try await pair.connect()
        #expect(firstVideoCodec(in: offer.sdp) == "H265")
        #expect(offeredVideoCodecs(in: offer.sdp).contains("H264"))
        try await pair.waitUntil("HEVC frames") {
            await pair.host.currentVideoCodec() == .h265 && pair.frames.count > 20
        }
        #expect(await pair.receiver.currentVideoCodec() == .h265)

        // A controller decoder failure arrives as sticky receiver feedback.
        let generation = pair.generation
        try await pair.host.receiveVideoReceiverFeedback(
            .init(sequence: 1, decodePressure: .unknown, thermalLimited: false,
                  codecFallback: RemoteVideoCodecFallbackReason.decoderFailed.rawValue),
            generation: generation)
        #expect(await pair.host.preferredVideoCodec() == .h264)
        try await pair.waitUntil("renegotiation request") { pair.renegotiationRequested.value }
        let renegotiated = try await pair.renegotiate()
        #expect(!offeredVideoCodecs(in: renegotiated.sdp).contains("H265"))
        let beforeFallback = pair.frames.count
        try await pair.waitUntil("H.264 frames after fallback") {
            let hostCodec = await pair.host.currentVideoCodec()
            let receiverCodec = await pair.receiver.currentVideoCodec()
            return hostCodec == .h264 && receiverCodec == .h264 && pair.frames.count > beforeFallback + 20
        }
        let journal = try String(contentsOf: pair.directory.appendingPathComponent("host.jsonl"), encoding: .utf8)
        #expect(journal.contains(#""videoCodecFallback":"decoder_failed""#))
        #expect(journal.contains(#""videoCodec":"h265""#) && journal.contains(#""videoCodec":"h264""#))
    } catch {
        await pair.close()
        throw error
    }
    await pair.close()
}

@Test
func h264SessionsOfferNoH265AndStillStream() async throws {
    let pair = try await LoopbackPair(hostCodec: .h264)
    defer { pair.stopFeeding() }
    do {
        let offer = try await pair.connect()
        #expect(firstVideoCodec(in: offer.sdp) == "H264")
        #expect(!offeredVideoCodecs(in: offer.sdp).contains("H265"))
        try await pair.waitUntil("H.264 frames") {
            await pair.host.currentVideoCodec() == .h264 && pair.frames.count > 20
        }
    } catch {
        await pair.close()
        throw error
    }
    await pair.close()
}

/// The HEVC encoder fails to initialize: native WebRTC switches to the
/// negotiated H.264 fallback without renegotiation, and the session records it.
@Test
func hevcEncoderInitializationFailureSwitchesToH264WithoutStrandingVideo() async throws {
    let pair = try await LoopbackPair(hostCodec: .h265, innerEncoderFactory: FailingHEVCEncoderFactory())
    defer {
        pair.stopFeeding()
        WebRTCVideoCodecHealth.shared.resetForTesting()
    }
    do {
        let offer = try await pair.connect()
        #expect(firstVideoCodec(in: offer.sdp) == "H265")
        try await pair.waitUntil("H.264 frames after native fallback") {
            await pair.host.currentVideoCodec() == .h264 && pair.frames.count > 20
        }
        try await pair.waitUntil("fallback recorded") { await pair.host.preferredVideoCodec() == .h264 }
        #expect(!pair.renegotiationRequested.value)
        let journal = try String(contentsOf: pair.directory.appendingPathComponent("host.jsonl"), encoding: .utf8)
        #expect(journal.contains(#""videoCodecFallback":"encoder_init_failed""#))
    } catch {
        await pair.close()
        throw error
    }
    await pair.close()
}

private final class LockedValue<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Value
    init(_ value: Value) { stored = value }
    var value: Value { lock.withLock { stored } }
    func set(_ value: Value) { lock.withLock { stored = value } }
}

private final class FrameCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var total = 0
    func increment() { lock.withLock { total += 1 } }
    var count: Int { lock.withLock { total } }
}

private final class LoopbackPair: @unchecked Sendable {
    let directory: URL
    let host: NativeWebRTCEngine
    let receiver: NativeWebRTCEngine
    let frames = FrameCounter()
    let renegotiationRequested = LockedValue(false)
    let generation = RemoteConnectionGeneration(rawValue: UUID().uuidString.lowercased())
    private var feeder: Task<Void, Never>?

    init(hostCodec: RemoteVideoCodec, innerEncoderFactory: (any LKRTCVideoEncoderFactory & Sendable)? = nil) async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("nexting-hevc-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let frames = frames
        host = NativeWebRTCEngine(outgoingVideoProfile: .balanced, supportsAdaptiveInput: true,
            videoCodec: hostCodec, diagnosticJournal: .init(url: directory.appendingPathComponent("host.jsonl")),
            innerEncoderFactory: innerEncoderFactory)
        receiver = NativeWebRTCEngine(onFrame: { _ in frames.increment() },
            diagnosticJournal: .init(url: directory.appendingPathComponent("receiver.jsonl")))
        let host = host, receiver = receiver, flag = renegotiationRequested
        await host.setEventHandler { event in
            switch event {
            case .localCandidate(_, let candidate): Task { try? await receiver.addRemoteCandidate(candidate) }
            case .videoCodecRenegotiationRequired: flag.set(true)
            default: break
            }
        }
        await receiver.setEventHandler { event in
            if case .localCandidate(_, let candidate) = event { Task { try? await host.addRemoteCandidate(candidate) } }
        }
    }

    func connect() async throws -> RemoteSessionDescription {
        try await host.configure(iceServers: [], generation: generation)
        try await receiver.configure(iceServers: [], generation: generation)
        try await host.addVideoTransceiver(direction: .sendOnly)
        try await receiver.addVideoTransceiver(direction: .receiveOnly)
        let offer = try await negotiate()
        let source = host.videoSource
        feeder = Task.detached {
            var tick = 0
            while !Task.isCancelled {
                var storage: CVPixelBuffer?
                guard CVPixelBufferCreate(kCFAllocatorDefault, 1280, 720, kCVPixelFormatType_32BGRA,
                    [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &storage) == kCVReturnSuccess,
                    let pixels = storage else { return }
                CVPixelBufferLockBaseAddress(pixels, [])
                if let address = CVPixelBufferGetBaseAddress(pixels) {
                    memset(address, Int32(tick % 200 + 20), CVPixelBufferGetDataSize(pixels))
                }
                CVPixelBufferUnlockBaseAddress(pixels, [])
                source.push(pixelBuffer: pixels, timestampNs: Int64(DispatchTime.now().uptimeNanoseconds))
                tick += 1
                try? await Task.sleep(for: .milliseconds(33))
            }
        }
        return offer
    }

    func renegotiate() async throws -> RemoteSessionDescription { try await negotiate() }

    private func negotiate() async throws -> RemoteSessionDescription {
        let offer = try await host.makeDescription(type: .offer)
        try await receiver.setRemoteDescription(offer)
        let answer = try await receiver.makeDescription(type: .answer)
        try await host.setRemoteDescription(answer)
        return offer
    }

    func waitUntil(_ label: String, seconds: Int = 20, _ condition: @Sendable () async -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(seconds)
        while ContinuousClock.now < deadline {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(200))
        }
        Issue.record("Timed out waiting for \(label)")
        throw CancellationError()
    }

    func stopFeeding() { feeder?.cancel() }

    func close() async {
        stopFeeding()
        await host.close()
        await receiver.close()
    }
}

/// Payload types in m=video order mapped to their rtpmap codec names.
private func offeredVideoCodecs(in sdp: String) -> [String] {
    let lines = sdp.components(separatedBy: .newlines)
    guard let media = lines.first(where: { $0.hasPrefix("m=video") }) else { return [] }
    let types = media.split(separator: " ").dropFirst(3).map(String.init)
    let names = Dictionary(lines.compactMap { line -> (String, String)? in
        guard line.hasPrefix("a=rtpmap:") else { return nil }
        let parts = line.dropFirst("a=rtpmap:".count).split(separator: " ")
        guard parts.count == 2 else { return nil }
        return (String(parts[0]), String(parts[1].split(separator: "/")[0]))
    }, uniquingKeysWith: { first, _ in first })
    return types.compactMap { names[$0] }
}

private func firstVideoCodec(in sdp: String) -> String? { offeredVideoCodecs(in: sdp).first }

/// Delegates everything to the SDK's default factory except H.265, whose
/// encoder fails initialization exactly like an unavailable VideoToolbox HEVC
/// session would.
private final class FailingHEVCEncoderFactory: NSObject, LKRTCVideoEncoderFactory, @unchecked Sendable {
    private let inner = LKRTCDefaultVideoEncoderFactory()
    func createEncoder(_ info: LKRTCVideoCodecInfo) -> (any LKRTCVideoEncoder)? {
        info.name == "H265" ? FailingEncoder() : inner.createEncoder(info)
    }
    func supportedCodecs() -> [LKRTCVideoCodecInfo] { inner.supportedCodecs() }
}

private final class FailingEncoder: NSObject, LKRTCVideoEncoder, @unchecked Sendable {
    func setCallback(_ callback: RTCVideoEncoderCallback?) {}
    func startEncode(with settings: LKRTCVideoEncoderSettings, numberOfCores: Int32) -> Int { -1 }
    func release() -> Int { 0 }
    func encode(_ frame: LKRTCVideoFrame, codecSpecificInfo info: (any LKRTCCodecSpecificInfo)?,
                frameTypes: [NSNumber]) -> Int { -1 }
    func setBitrate(_ bitrateKbit: UInt32, framerate: UInt32) -> Int32 { 0 }
    func implementationName() -> String { "failing-hevc" }
    func scalingSettings() -> LKRTCVideoEncoderQpThresholds? { nil }
    var resolutionAlignment: Int { 1 }
    var applyAlignmentToAllSimulcastLayers: Bool { false }
    var supportsNativeHandle: Bool { false }
}
#endif
