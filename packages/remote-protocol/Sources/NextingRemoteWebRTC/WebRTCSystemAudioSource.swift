#if os(macOS)
import AVFoundation
@preconcurrency import LiveKitWebRTC

/// A device-free ADM input. Only ScreenCaptureKit PCM enters this graph;
/// no microphone or host speaker is opened, including during negotiation.
public final class WebRTCSystemAudioSource: NSObject, LKRTCAudioDeviceModuleDelegate, @unchecked Sendable {
    private let buffer = WebRTCAudioBuffer()
    private var source: AVAudioSourceNode?

    public func push(_ pcm: AVAudioPCMBuffer) {
        guard pcm.format.sampleRate == 48_000, pcm.format.channelCount == 1,
              let samples = pcm.floatChannelData?[0] else { return }
        buffer.write(UnsafeBufferPointer(start: samples, count: Int(pcm.frameLength)))
    }

    public func stop() { buffer.reset(enabled: false) }

    var evidence: WebRTCAudioEvidence { buffer.evidence }

    public func audioDeviceModule(_ module: LKRTCAudioDeviceModule, didCreateEngine engine: AVAudioEngine) -> Int { 0 }
    public func audioDeviceModule(_ module: LKRTCAudioDeviceModule, willEnableEngine engine: AVAudioEngine, isPlayoutEnabled: Bool, isRecordingEnabled: Bool) -> Int { 0 }
    public func audioDeviceModule(_ module: LKRTCAudioDeviceModule, willStartEngine engine: AVAudioEngine, isPlayoutEnabled: Bool, isRecordingEnabled: Bool) -> Int {
        WebRTCDiag.log("audio source engine starting")
        buffer.reset(enabled: true)
        return 0
    }
    public func audioDeviceModule(_ module: LKRTCAudioDeviceModule, didStopEngine engine: AVAudioEngine, isPlayoutEnabled: Bool, isRecordingEnabled: Bool) -> Int {
        WebRTCDiag.log("audio source engine stopped")
        buffer.reset(enabled: false)
        return 0
    }
    public func audioDeviceModule(_ module: LKRTCAudioDeviceModule, didDisableEngine engine: AVAudioEngine, isPlayoutEnabled: Bool, isRecordingEnabled: Bool) -> Int { 0 }
    public func audioDeviceModule(_ module: LKRTCAudioDeviceModule, willReleaseEngine engine: AVAudioEngine) -> Int {
        if let source { engine.detach(source) }
        source = nil
        return 0
    }
    public func audioDeviceModule(_ module: LKRTCAudioDeviceModule, engine: AVAudioEngine, configureInputFromSource input: AVAudioNode?, toDestination destination: AVAudioNode, format: AVAudioFormat, context: [AnyHashable: Any]) -> Int {
        // Manual rendering has no device input. Refuse any accidental device path.
        guard engine.isInManualRenderingMode, input == nil,
              let pcmFormat = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1) else { return -1 }
        if let source { engine.detach(source) }
        let queue = buffer
        let node = AVAudioSourceNode(format: pcmFormat) { _, _, count, data in
            let list = UnsafeMutableAudioBufferListPointer(data)
            guard let first = list.first, let bytes = first.mData else { return noErr }
            queue.read(into: UnsafeMutableBufferPointer(start: bytes.assumingMemoryBound(to: Float.self), count: Int(count)))
            return noErr
        }
        source = node
        engine.attach(node)
        engine.connect(node, to: engine.mainMixerNode, format: pcmFormat)
        return 0
    }
    public func audioDeviceModule(_ module: LKRTCAudioDeviceModule, engine: AVAudioEngine, configureOutputFromSource source: AVAudioNode, toDestination destination: AVAudioNode?, format: AVAudioFormat, context: [AnyHashable: Any]) -> Int { 0 }
    public func audioDeviceModule(_ module: LKRTCAudioDeviceModule, didReceiveSpeechActivityEvent event: LKRTCSpeechActivityEvent) {}
    public func audioDeviceModuleDidUpdateDevices(_ module: LKRTCAudioDeviceModule) {}
}
#endif
