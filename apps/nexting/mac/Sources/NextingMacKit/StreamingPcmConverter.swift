import AVFoundation
import Foundation

/// Downsamples one live tap buffer to the 16 kHz Int16 PCM the cloud
/// streaming STT provider expects.
///
/// The same `AVAudioConverter` is reused for the whole hold. The one-buffer
/// convert API signals `.endOfStream` after that packet, so the converter
/// must be reset before the next tap or every later buffer becomes empty.
enum StreamingPcmConverter {
    static func convert(
        _ buffer: AVAudioPCMBuffer,
        using converter: AVAudioConverter
    ) -> Data? {
        let targetFormat = converter.outputFormat
        let ratio = targetFormat.sampleRate / max(buffer.format.sampleRate, 1)
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 1024
        guard let output = AVAudioPCMBuffer(
            pcmFormat: targetFormat,
            frameCapacity: capacity
        ) else { return nil }

        var conversionError: NSError?
        var consumed = false
        converter.convert(to: output, error: &conversionError) { _, status in
            if consumed {
                status.pointee = .endOfStream
                return nil
            }
            consumed = true
            status.pointee = .haveData
            return buffer
        }
        // The input block must end the packet, but that also finishes the
        // converter. Reset so the next tap buffer is not silently dropped.
        converter.reset()
        if conversionError != nil { return nil }
        guard let int16Data = output.int16ChannelData, output.frameLength > 0 else {
            return nil
        }
        return Data(
            bytes: int16Data[0],
            count: Int(output.frameLength) * MemoryLayout<Int16>.size
        )
    }
}
