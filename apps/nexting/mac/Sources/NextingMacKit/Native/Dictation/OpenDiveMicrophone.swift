import AVFoundation
import Foundation
#if compiler(>=6.2)
import Synchronization
#endif

/// The default audio queue can deliver multiple short packets at once. Drain hardware
/// input independently of dictation and convert it off the realtime thread.
@MainActor
final class OpenDiveMicrophone {
    private var engine: AVAudioEngine?
    private var pump: Task<Void, Never>?

    func prepare(_ deliver: @escaping MacDictationMicrophone.PCMHandler) throws {
        stop()
        #if compiler(>=6.2)
        if #available(macOS 26.0, *) {
            let engine = AVAudioEngine()
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.commonFormat == .pcmFormatFloat32, !format.isInterleaved,
                  format.channelCount > 0, (8_000...192_000).contains(format.sampleRate),
                  let mono = AVAudioFormat(standardFormatWithSampleRate: format.sampleRate, channels: 1),
                  let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: false),
                  let converter = AVAudioConverter(from: mono, to: target)
            else { throw MacDictationFailure.microphoneUnavailable }

            let fifo = OpenDiveInputBuffer(capacity: Int(format.sampleRate))
            let sink = fifo.makeSink()
            engine.attach(sink)
            engine.connect(input, to: sink, format: format)
            engine.prepare()
            self.engine = engine
            pump = Task {
                while !Task.isCancelled {
                    do {
                        if let pcm = try fifo.drain(converter), !pcm.isEmpty {
                            deliver(pcm, MacDictationMicrophone.level(pcm))
                        }
                    } catch {
                        deliver(Data(), 0)
                        return
                    }
                    try? await Task.sleep(for: .milliseconds(5), tolerance: .milliseconds(1))
                }
            }
            return
        }
        #endif
        throw MacDictationFailure.microphoneUnavailable
    }
    func start() throws {
        guard let engine else { throw MacDictationFailure.microphoneUnavailable }
        try engine.start()
    }
    func stop() {
        pump?.cancel()
        pump = nil
        engine?.stop()
        engine = nil
    }
}

#if compiler(>=6.2)
/// Single producer (hardware callback) and single consumer (conversion task).
/// Publish an index only after copying. Never wait, allocate or call Swift actors
/// on the render thread. Any dropped samples invalidate the entire utterance.
@available(macOS 26.0, *)
final class OpenDiveInputBuffer: @unchecked Sendable {
    private let floats: UnsafeMutablePointer<Float>
    private let capacity: Int
    private let written = Atomic<Int>(0)
    private let consumed = Atomic<Int>(0)
    private let failed = Atomic<Bool>(false)

    init(capacity: Int) {
        self.capacity = capacity
        floats = .allocate(capacity: capacity)
    }
    deinit { floats.deallocate() }

    func makeSink() -> AVAudioSinkNode {
        AVAudioSinkNode { [self] _, count, input in
            let channel = input.pointee.mBuffers
            guard channel.mNumberChannels == 1, let data = channel.mData,
                  Int(channel.mDataByteSize) >= Int(count) * MemoryLayout<Float>.size else {
                failed.store(true, ordering: .releasing)
                return noErr
            }
            push(data.assumingMemoryBound(to: Float.self), count: Int(count))
            return noErr
        }
    }

    func push(_ source: UnsafePointer<Float>, count: Int) {
        let end = written.load(ordering: .relaxed)
        guard count <= capacity - (end - consumed.load(ordering: .acquiring)) else {
            failed.store(true, ordering: .releasing)
            return
        }
        let index = end % capacity, first = min(count, capacity - index)
        floats.advanced(by: index).update(from: source, count: first)
        if count > first { floats.update(from: source.advanced(by: first), count: count - first) }
        written.store(end + count, ordering: .releasing)
    }

    // AVAudioConverter pulls synchronously. Keep resampling history across reads.
    private final class Input: @unchecked Sendable {
        var next: AVAudioPCMBuffer?
        init(_ audio: AVAudioPCMBuffer) { next = audio }
    }
    func drain(_ converter: AVAudioConverter) throws -> Data? {
        let start = consumed.load(ordering: .relaxed)
        let count = written.load(ordering: .acquiring) - start
        guard !failed.load(ordering: .acquiring) else { throw MacDictationFailure.microphoneUnavailable }
        guard count > 0 else { return nil }
        let frames = AVAudioFrameCount(count)
        guard let block = AVAudioPCMBuffer(pcmFormat: converter.inputFormat, frameCapacity: frames),
              let destination = block.floatChannelData?[0],
              let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: frames * 2 + 256),
              let samples = output.int16ChannelData?[0] else { throw MacDictationFailure.microphoneUnavailable }
        let index = start % capacity, first = min(count, capacity - index)
        destination.update(from: floats.advanced(by: index), count: first)
        if count > first { destination.advanced(by: first).update(from: floats, count: count - first) }
        block.frameLength = frames
        consumed.store(start + count, ordering: .releasing)
        let cursor = Input(block)
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, flag in
            guard let buffer = cursor.next else { flag.pointee = .noDataNow; return nil }
            cursor.next = nil
            flag.pointee = .haveData
            return buffer
        }
        guard status != .error, error == nil, cursor.next == nil else { throw MacDictationFailure.microphoneUnavailable }
        return Data(bytes: samples, count: Int(output.frameLength) * 2)
    }
}
#endif
