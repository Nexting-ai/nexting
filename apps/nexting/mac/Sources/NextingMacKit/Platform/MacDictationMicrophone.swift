import AVFoundation
import Foundation

final class MacDictationMicrophone: @unchecked Sendable {
    typealias PCMHandler = @Sendable (Data, Float) -> Void

    private var engine: AVAudioEngine?
    private let lock = NSLock()

    static func authorization() -> AVAuthorizationStatus {
        AVCaptureDevice.authorizationStatus(for: .audio)
    }

    static func requestAccess() async -> Bool {
        await AVCaptureDevice.requestAccess(for: .audio)
    }

    /// `onPCM` runs on the tap thread with the converted frame and its level.
    func prepare(onPCM: @escaping PCMHandler) throws {
        stop()
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0,
            let target = AVAudioFormat(
                commonFormat: .pcmFormatInt16,
                sampleRate: Double(MacDictationWAV.sampleRate),
                channels: 1,
                interleaved: true
            ),
            let converter = AVAudioConverter(from: format, to: target)
        else { throw MacDictationFailure.microphoneUnavailable }
        // ~100 ms per tap buffer at the input rate.
        let box = ConverterBox(converter)
        let frames = AVAudioFrameCount(max(1024, format.sampleRate / 10))
        input.installTap(onBus: 0, bufferSize: frames, format: format) { buffer, _ in
            // The shared converter is reset inside convert() after each
            // buffer; otherwise every later buffer converts to nothing.
            guard let pcm = StreamingPcmConverter.convert(buffer, using: box.converter) else { return }
            onPCM(pcm, Self.level(pcm))
        }
        engine.prepare()
        lock.withLock { self.engine = engine }
    }

    /// Start only after the opening cue ends, so it cannot enter the transcript.
    func start() throws {
        guard let engine = lock.withLock({ self.engine }) else {
            throw MacDictationFailure.microphoneUnavailable
        }
        do {
            try engine.start()
        } catch {
            stop()
            throw MacDictationFailure.microphoneUnavailable
        }
    }

    func stop() {
        let engine = lock.withLock { () -> AVAudioEngine? in
            let current = self.engine
            self.engine = nil
            return current
        }
        guard let engine else { return }
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }

    /// Used only from the tap thread.
    private final class ConverterBox: @unchecked Sendable {
        let converter: AVAudioConverter
        init(_ converter: AVAudioConverter) { self.converter = converter }
    }

    /// RMS of Int16 PCM mapped to 0…1 for the capsule meter.
    static func level(_ pcm: Data) -> Float {
        let count = pcm.count / 2
        guard count > 0 else { return 0 }
        var sum: Double = 0
        pcm.withUnsafeBytes { raw in
            for sample in raw.bindMemory(to: Int16.self) {
                let value = Double(sample) / Double(Int16.max)
                sum += value * value
            }
        }
        let rms = (sum / Double(count)).squareRoot()
        return Float(min(1, rms * 6))
    }
}
