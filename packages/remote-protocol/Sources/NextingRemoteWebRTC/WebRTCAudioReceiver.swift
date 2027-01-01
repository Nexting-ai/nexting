import AVFoundation
@preconcurrency import LiveKitWebRTC

/// Metadata-only receipt that distinguishes negotiated audio from decoded sound.
final class WebRTCAudioReceiver: NSObject, LKRTCAudioRenderer, @unchecked Sendable {
    private let lock = NSLock()
    private var received = WebRTCAudioEvidence()
    var evidence: WebRTCAudioEvidence { lock.withLock { received } }
    func render(pcmBuffer: AVAudioPCMBuffer) {
        let nonSilent: Bool
        if let channel = pcmBuffer.floatChannelData?[0] {
            nonSilent = WebRTCAudioEvidence.isAudible(UnsafeBufferPointer(start: channel, count: Int(pcmBuffer.frameLength)))
        } else if let channel = pcmBuffer.int16ChannelData?[0] {
            nonSilent = (0..<Int(pcmBuffer.frameLength)).contains { abs(Int(channel[$0])) > 32 }
        } else { nonSilent = false }
        let first = lock.withLock {
            let first = nonSilent && received.nonSilentFrames == 0
            received.record(frames: Int(pcmBuffer.frameLength), audible: nonSilent)
            return first
        }
        if first { WebRTCDiag.log("remote audio decoded non-silent samples") }
    }
}
