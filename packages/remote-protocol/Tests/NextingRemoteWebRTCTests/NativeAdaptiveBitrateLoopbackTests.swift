#if os(macOS)
import CoreVideo
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

private final class DecodedSizeTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var total = 0
    private var latestSize: (width: Int, height: Int) = (0, 0)

    func record(width: Int, height: Int) {
        lock.withLock {
            total += 1
            latestSize = (width, height)
        }
    }

    var snapshot: (count: Int, width: Int, height: Int) {
        lock.withLock { (total, latestSize.width, latestSize.height) }
    }
}

/// Real pinned-SDK host ↔ controller WebRTC loopback verifying:
/// 1) 4-preset live switching via `RemoteVideoReceiverFeedback`,
/// 2) Option A controller viewport-matched scaling through real VideoToolbox H.264 encode/decode,
/// 3) TURN relay-only soft bitrate cap (`4M / 8M / 8M / 12M`) vs uncapped P2P direct (`4M / 16M / 10M / 30M`).
@Test
func nativeLoopbackAppliesPresetsViewportScalingAndRelayBitrateCap() async throws {
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("nexting-adaptive-loopback-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }

    let tracker = DecodedSizeTracker()
    let host = NativeWebRTCEngine(
        outgoingVideoPreset: .auto,
        supportsAdaptiveInput: true,
        videoCodec: .h264,
        diagnosticJournal: .init(url: directory.appendingPathComponent("host.jsonl"))
    )
    let receiver = NativeWebRTCEngine(
        onFrame: { frame in
            tracker.record(width: frame.metadata.width, height: frame.metadata.height)
        },
        diagnosticJournal: .init(url: directory.appendingPathComponent("receiver.jsonl"))
    )
    let generation = RemoteConnectionGeneration(rawValue: UUID().uuidString.lowercased())

    await host.setEventHandler { event in
        if case .localCandidate(_, let candidate) = event {
            Task { try? await receiver.addRemoteCandidate(candidate) }
        }
    }
    await receiver.setEventHandler { event in
        if case .localCandidate(_, let candidate) = event {
            Task { try? await host.addRemoteCandidate(candidate) }
        }
    }

    var feeder: Task<Void, Never>?
    let waitUntil: (String, Int, @Sendable () async -> Bool) async throws -> Void = { label, seconds, check in
        let deadline = ContinuousClock.now + .seconds(seconds)
        while ContinuousClock.now < deadline {
            if await check() { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        Issue.record("Timed out waiting for \(label)")
        throw CancellationError()
    }

    do {
        try await host.configure(iceServers: [], generation: generation)
        try await receiver.configure(iceServers: [], generation: generation)
        try await host.addVideoTransceiver(direction: .sendOnly)
        try await receiver.addVideoTransceiver(direction: .receiveOnly)

        let offer = try await host.makeDescription(type: .offer)
        try await receiver.setRemoteDescription(offer)
        let answer = try await receiver.makeDescription(type: .answer)
        try await host.setRemoteDescription(answer)

        let source = host.videoSource
        feeder = Task.detached {
            var tick = 0
            while !Task.isCancelled {
                var storage: CVPixelBuffer?
                guard CVPixelBufferCreate(
                    kCFAllocatorDefault,
                    1_920,
                    1_080,
                    kCVPixelFormatType_32BGRA,
                    [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary,
                    &storage
                ) == kCVReturnSuccess, let pixels = storage else { return }
                CVPixelBufferLockBaseAddress(pixels, [])
                if let address = CVPixelBufferGetBaseAddress(pixels) {
                    memset(address, Int32((tick * 17) % 200 + 25), CVPixelBufferGetDataSize(pixels))
                }
                CVPixelBufferUnlockBaseAddress(pixels, [])
                source.push(pixelBuffer: pixels, timestampNs: Int64(DispatchTime.now().uptimeNanoseconds))
                tick += 1
                try? await Task.sleep(for: .milliseconds(33))
            }
        }

        // 1. Auto preset streams full 1920x1080 source (never upscaled) at 30 fps / 16 Mbps P2P ceiling.
        try await waitUntil("initial 1920x1080 decoded frames", 20) {
            let snap = tracker.snapshot
            return snap.count >= 10 && snap.width == 1_920 && snap.height == 1_080
        }
        let initial = await host.senderEncodingParametersForTesting()
        #expect(initial.preset == .auto)
        #expect(initial.maxBitrateBps == 16_000_000)
        #expect(initial.maxFramerate == 30)
        #expect(!initial.isRelayPath)

        // 2. Switch to sharp: 60 fps / 30 Mbps uncapped on direct path.
        try await host.receiveVideoReceiverFeedback(
            .init(sequence: 1, decodePressure: .normal, thermalLimited: false, qualityPreset: "sharp"),
            generation: generation
        )
        let onSharp = await host.senderEncodingParametersForTesting()
        #expect(onSharp.preset == .sharp)
        #expect(onSharp.maxBitrateBps == 30_000_000)
        #expect(onSharp.maxFramerate == 60)

        // 3. Switch to smooth with 960px controller viewport -> real decoded frames downscale to 960x540.
        try await host.receiveVideoReceiverFeedback(
            .init(
                sequence: 2,
                decodePressure: .normal,
                thermalLimited: false,
                qualityPreset: "smooth",
                viewportLongestEdge: 960
            ),
            generation: generation
        )
        let onSmooth = await host.senderEncodingParametersForTesting()
        #expect(onSmooth.preset == .smooth)
        #expect(onSmooth.maxBitrateBps == 10_000_000)
        #expect(onSmooth.maxFramerate == 60)
        #expect(onSmooth.maxDimension == 960)
        try await waitUntil("960x540 viewport-matched decoded frames", 15) {
            let snap = tracker.snapshot
            return snap.width == 960 && snap.height == 540
        }

        // 4. Freeze background 1 Hz loopback LAN stats to test deterministic relay <-> direct bitrate cap.
        await host.pauseStatisticsSamplingForTesting()
        var now = ContinuousClock.now
        let makeSample: (RemoteTransportPath, Int) -> WebRTCStatisticsSample = { path, encoded in
            WebRTCStatisticsSample(
                sampleIntervalSeconds: 1.0,
                roundTripTimeMs: path == .lan ? 8 : 65,
                packetLossFraction: 0,
                availableOutgoingBitrateBps: 25_000_000,
                bytesSentDelta: 200_000,
                bytesReceivedDelta: nil,
                averageEncodeTimeMs: 4,
                averageDecodeTimeMs: nil,
                averageJitterBufferDelayMs: nil,
                framesPerSecond: 30,
                frameWidth: 960,
                frameHeight: 540,
                framesSentDelta: encoded,
                framesEncodedDelta: encoded,
                framesDecodedDelta: nil,
                framesRenderedDelta: nil,
                framesDroppedDelta: 0,
                averageProcessingDelayMs: nil,
                qualityLimitationReason: .none,
                icePath: path
            )
        }

        // Confirmed TURN relay caps smooth from 10M -> 8M even on an idle tick (0 encoded frames).
        now += .seconds(1)
        await host.adaptOutgoingVideo(using: makeSample(.relay, 0), now: now)
        let smoothRelay = await host.senderEncodingParametersForTesting()
        #expect(smoothRelay.isRelayPath)
        #expect(smoothRelay.maxBitrateBps == 8_000_000)

        // TURN over TCP/TLS (`.tcpFallback`) keeps the relay cap active.
        now += .seconds(1)
        await host.adaptOutgoingVideo(using: makeSample(.tcpFallback, 15), now: now)
        let smoothTcpRelay = await host.senderEncodingParametersForTesting()
        #expect(smoothTcpRelay.isRelayPath)
        #expect(smoothTcpRelay.maxBitrateBps == 8_000_000)

        // Switching to sharp while on relay caps at 12M (not 30M) AND restores full 1920x1080 source!
        try await host.receiveVideoReceiverFeedback(
            .init(sequence: 3, decodePressure: .normal, thermalLimited: false, qualityPreset: "sharp"),
            generation: generation
        )
        let sharpRelay = await host.senderEncodingParametersForTesting()
        #expect(sharpRelay.preset == .sharp)
        #expect(sharpRelay.isRelayPath)
        #expect(sharpRelay.maxBitrateBps == 12_000_000)
        #expect(sharpRelay.maxFramerate == 60)
        try await waitUntil("1920x1080 restored on sharp", 15) {
            let snap = tracker.snapshot
            return snap.width == 1_920 && snap.height == 1_080
        }

        // Transitioning back to direct P2P immediately restores the uncapped 30 Mbps ceiling.
        now += .seconds(1)
        await host.adaptOutgoingVideo(using: makeSample(.lan, 15), now: now)
        let sharpDirect = await host.senderEncodingParametersForTesting()
        #expect(!sharpDirect.isRelayPath)
        #expect(sharpDirect.maxBitrateBps == 30_000_000)
    } catch {
        feeder?.cancel()
        await host.close()
        await receiver.close()
        throw error
    }

    feeder?.cancel()
    await host.close()
    await receiver.close()
}
#endif
