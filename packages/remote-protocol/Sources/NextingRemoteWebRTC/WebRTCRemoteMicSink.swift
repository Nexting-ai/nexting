import AVFoundation
import Foundation
@preconcurrency import LiveKitWebRTC

/// Metadata-only snapshot for inbound remote microphone PCM reception.
/// Audio samples are never logged or persisted.
public struct WebRTCRemoteMicStats: Equatable, Sendable {
    public let frames: Int
    public let nonSilentFrames: Int
    public let callbacks: Int
    public let nonSilentCallbacks: Int
    public let lastSampleRate: Double
    public let lastChannelCount: Int

    public init(
        frames: Int = 0,
        nonSilentFrames: Int = 0,
        callbacks: Int = 0,
        nonSilentCallbacks: Int = 0,
        lastSampleRate: Double = 0,
        lastChannelCount: Int = 0
    ) {
        self.frames = frames
        self.nonSilentFrames = nonSilentFrames
        self.callbacks = callbacks
        self.nonSilentCallbacks = nonSilentCallbacks
        self.lastSampleRate = lastSampleRate
        self.lastChannelCount = lastChannelCount
    }
}

/// Receives decoded uplink microphone PCM buffers from an `LKRTCAudioTrack`
/// attached to the host's independent `.recvOnly` audio transceiver.
/// Tracks metadata counters (never audio content) and forwards raw PCM buffers
/// to the configured handler (e.g. `HostVirtualMicCoordinator`).
public final class WebRTCRemoteMicSink: NSObject, LKRTCAudioRenderer, @unchecked Sendable {
    public typealias PCMBufferHandler = @Sendable (AVAudioPCMBuffer) -> Void

    private let lock = NSLock()
    private var received = WebRTCAudioEvidence()
    private var callbacks = 0
    private var nonSilentCallbacks = 0
    private var lastSampleRate: Double = 0
    private var lastChannelCount: Int = 0
    private var pcmHandler: PCMBufferHandler?

    public init(onPCMBuffer: PCMBufferHandler? = nil) {
        self.pcmHandler = onPCMBuffer
        super.init()
    }

    public func setHandler(_ handler: PCMBufferHandler?) {
        lock.withLock {
            pcmHandler = handler
        }
    }

    var evidence: WebRTCAudioEvidence {
        lock.withLock { received }
    }

    public var stats: WebRTCRemoteMicStats {
        lock.withLock {
            WebRTCRemoteMicStats(
                frames: received.frames,
                nonSilentFrames: received.nonSilentFrames,
                callbacks: callbacks,
                nonSilentCallbacks: nonSilentCallbacks,
                lastSampleRate: lastSampleRate,
                lastChannelCount: lastChannelCount
            )
        }
    }

    public func render(pcmBuffer: AVAudioPCMBuffer) {
        let frameCount = Int(pcmBuffer.frameLength)
        guard frameCount > 0 else { return }

        let nonSilent: Bool
        if let channel = pcmBuffer.floatChannelData?[0] {
            nonSilent = WebRTCAudioEvidence.isAudible(
                UnsafeBufferPointer(start: channel, count: frameCount)
            )
        } else if let channel = pcmBuffer.int16ChannelData?[0] {
            nonSilent = (0..<frameCount).contains { abs(Int(channel[$0])) > 32 }
        } else {
            nonSilent = false
        }

        let sampleRate = pcmBuffer.format.sampleRate
        let channels = Int(pcmBuffer.format.channelCount)

        let (firstAudible, handler): (Bool, PCMBufferHandler?) = lock.withLock {
            let first = nonSilent && received.nonSilentFrames == 0
            received.record(frames: frameCount, audible: nonSilent)
            callbacks += 1
            if nonSilent {
                nonSilentCallbacks += 1
            }
            lastSampleRate = sampleRate
            lastChannelCount = channels
            return (first, pcmHandler)
        }

        if firstAudible {
            WebRTCDiag.log(
                "remote mic decoded non-silent samples rate=\(Int(sampleRate)) ch=\(channels)"
            )
        }

        handler?(pcmBuffer)
    }
}
