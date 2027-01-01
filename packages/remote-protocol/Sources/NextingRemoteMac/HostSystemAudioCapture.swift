#if os(macOS)
import AVFoundation
import CoreGraphics
import NextingRemoteWebRTC
@preconcurrency import ScreenCaptureKit

/// One audio stream per authorized remote session, independent of display slots.
public actor HostSystemAudioCapture {
    private let source: WebRTCSystemAudioSource
    private var stream: SCStream?
    private var streamID: UUID?
    private var output: SystemAudioOutput?
    private var work: Task<Void, Never>?
    private var stopped = false
    private var failures = 0
    private let queue = DispatchQueue(label: "ai.nexting.remote.system-audio")

    public init(source: WebRTCSystemAudioSource) { self.source = source }

    public func start() {
        guard !stopped, work == nil, stream == nil else { return }
        work = Task { await self.startWithRetry() }
    }

    private func startWithRetry() async {
        defer { work = nil }
        while !stopped && !Task.isCancelled && failures < 3 {
            do {
                // Never ask for permissions from automatic remote connection.
                guard CGPreflightScreenCaptureAccess() else {
                    HostDiag.log("system audio unavailable: screen capture permission")
                    return
                }
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                guard !stopped, !Task.isCancelled, let display = content.displays.first else { return }
                let config = SCStreamConfiguration()
                config.width = 2
                config.height = 2
                config.minimumFrameInterval = CMTime(seconds: 1, preferredTimescale: 1)
                config.capturesAudio = true
                config.sampleRate = 48_000
                config.channelCount = 1
                config.excludesCurrentProcessAudio = true
                let id = UUID()
                streamID = id
                let output = SystemAudioOutput(source: source) { [weak self] in
                    Task { await self?.captureStopped(id: id) }
                }
                let stream = SCStream(filter: SCContentFilter(display: display, excludingWindows: []), configuration: config, delegate: output)
                try stream.addStreamOutput(output, type: .audio, sampleHandlerQueue: queue)
                self.output = output
                self.stream = stream
                try await stream.startCapture()
                guard !stopped, !Task.isCancelled else {
                    output.deactivate()
                    try? await stream.stopCapture()
                    return
                }
                HostDiag.log("system audio capture started")
                return
            } catch {
                output?.deactivate()
                if let stream { try? await stream.stopCapture() }
                stream = nil
                output = nil
                failures += 1
                HostDiag.log("system audio unavailable code=\((error as NSError).code) attempt=\(failures)")
                if failures < 3 { try? await Task.sleep(for: .seconds(failures)) }
            }
        }
    }

    private func captureStopped(id: UUID) async {
        guard !stopped, streamID == id else { return }
        streamID = nil
        output?.deactivate()
        stream = nil
        output = nil
        failures += 1
        // Join an in-flight start before retrying; it can be suspended at startCapture.
        if let work { await work.value }
        guard !stopped else { return }
        start()
    }

    public func stop() async {
        stopped = true
        streamID = nil
        output?.deactivate()
        source.stop()
        work?.cancel()
        let previous = stream
        stream = nil
        output = nil
        // Disable delivery synchronously; an unresponsive ScreenCaptureKit stop
        // must not hold up the session's video/input/signaling teardown.
        // A suspended start also sees `stopped` and tears its local stream down.
        if let previous { Task { try? await previous.stopCapture() } }
    }
}

private final class SystemAudioOutput: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var active = true
    private let source: WebRTCSystemAudioSource
    private let onStop: @Sendable () -> Void
    init(source: WebRTCSystemAudioSource, onStop: @escaping @Sendable () -> Void) {
        self.source = source
        self.onStop = onStop
    }
    func deactivate() { lock.withLock { active = false } }
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let notify = lock.withLock { let wasActive = active; active = false; return wasActive }
        if notify { onStop() }
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, let pcm = HostSystemAudioPCM.decode(sample) else { return }
        lock.withLock { if active { source.push(pcm) } }
    }
}

// Kept separately so actual CoreMedia copy/format handling has a fixture test.
enum HostSystemAudioPCM {
    static func decode(_ sample: CMSampleBuffer) -> AVAudioPCMBuffer? {
        guard sample.isValid, sample.dataReadiness == .ready,
              let description = sample.formatDescription,
              sample.numSamples > 0, sample.numSamples <= 48_000 else { return nil }
        let format = AVAudioFormat(cmAudioFormatDescription: description)
        guard format.sampleRate == 48_000, format.channelCount == 1,
              format.commonFormat == .pcmFormatFloat32,
              let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(sample.numSamples)) else { return nil }
        pcm.frameLength = pcm.frameCapacity
        guard CMSampleBufferCopyPCMDataIntoAudioBufferList(sample, at: 0, frameCount: Int32(sample.numSamples), into: pcm.mutableAudioBufferList) == noErr else { return nil }
        return pcm
    }
}
#endif
