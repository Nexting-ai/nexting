#if os(macOS)
import AVFoundation
import Testing
@testable import NextingRemoteMac

@Test func systemAudioCopiesCapturePCMAndRejectsUnexpectedFormat() throws {
    for channels: AVAudioChannelCount in [1, 2] {
        let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: channels))
        let pcm = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 480))
        pcm.frameLength = 480
        let values = try #require(pcm.floatChannelData)
        for channel in 0..<Int(channels) {
            for i in 0..<480 { values[channel][i] = Float(i) / 480 }
        }
        var sample: CMSampleBuffer?
        var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: 48_000), presentationTimeStamp: .zero, decodeTimeStamp: .invalid)
        #expect(CMSampleBufferCreate(allocator: kCFAllocatorDefault, dataBuffer: nil, dataReady: false,
            makeDataReadyCallback: nil, refcon: nil, formatDescription: format.formatDescription,
            sampleCount: 480, sampleTimingEntryCount: 1, sampleTimingArray: &timing,
            sampleSizeEntryCount: 0, sampleSizeArray: nil, sampleBufferOut: &sample) == noErr)
        let buffer = try #require(sample)
        #expect(CMSampleBufferSetDataBufferFromAudioBufferList(buffer, blockBufferAllocator: kCFAllocatorDefault,
            blockBufferMemoryAllocator: kCFAllocatorDefault, flags: 0, bufferList: pcm.audioBufferList) == noErr)
        #expect(CMSampleBufferSetDataReady(buffer) == noErr)
        if channels == 1 {
            let decoded = try #require(HostSystemAudioPCM.decode(buffer))
            #expect(decoded.frameLength == 480)
            #expect(decoded.floatChannelData?[0][240] == 0.5)
            values[0][240] = 0
            #expect(decoded.floatChannelData?[0][240] == 0.5)
        } else {
            #expect(HostSystemAudioPCM.decode(buffer) == nil)
        }
    }
}
#endif
