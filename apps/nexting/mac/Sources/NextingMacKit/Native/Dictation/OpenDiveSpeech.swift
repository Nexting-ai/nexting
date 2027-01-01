import AVFoundation
import Foundation
import Speech

/// One isolated stream per utterance. A new take never inherits audio or model results.
@MainActor
protocol OpenDiveRecognition: AnyObject {
    func feed(_ pcm: Data) throws
    func finish()
    func cancel()
}

@MainActor
final class OpenDiveSpeech {
    typealias Publish = @MainActor (_ state: String, _ revision: Int, _ text: String) -> Void
    /// The recognizer reports `(text, finished)`. A `nil` text is a failure.
    /// `finished` before `finish()` was requested is the recognizer's own endpoint.
    typealias Factory = @MainActor (@escaping @MainActor (String?, Bool) -> Void) -> any OpenDiveRecognition
    /// An utterance ends this long after the last voiced frame...
    static let endpointSilenceMs = 150
    /// ...provided the transcript has not changed for this long.
    static let transcriptStableMs = 150
    static let maxText = 1000
    private let create: Factory
    private let publish: Publish
    private var stream: (any OpenDiveRecognition)?
    private var timeout: Task<Void, Never>?
    private var revision = 0, generation = 0
    private var pending = Data(), lead = Data(), phrase = Data()
    private var loud = 0, quiet = 0, stable = 0
    private var floor = 55.0
    private var sealed = false, closed = false, draining = false
    /// The decoder's latest partial, and the last one sent on for this utterance.
    private var draft = "", published = ""
    private static let frameMs = 10
    private static let frame = 320 // 10 ms, mono Int16 at 16 kHz
    private static let lookback = 60 * frame
    private static let drainPause = 42

    init(create: @escaping Factory, publish: @escaping Publish) {
        self.create = create
        self.publish = publish
    }
    static func installed(_ language: String) async -> Locale? {
        #if compiler(>=6.2)
        if #available(macOS 26.0, *), SpeechTranscriber.isAvailable,
           let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: language)),
           await SpeechTranscriber.installedLocales.contains(where: { $0.identifier == locale.identifier }) {
            return locale
        }
        #endif
        return nil
    }
    static func makePreview(_ language: String, output: @escaping @MainActor (String?, Bool) -> Void) async -> (any OpenDiveRecognition)? {
        #if compiler(>=6.2)
        if #available(macOS 26.0, *), let locale = await installed(language), !Task.isCancelled {
            return LocalUtterance(locale: locale, output: output)
        }
        #endif
        return nil
    }
    static func make(_ language: String, publish: @escaping Publish) async throws -> OpenDiveSpeech {
        #if compiler(>=6.2)
        if #available(macOS 26.0, *), let locale = await installed(language) {
            return OpenDiveSpeech(create: { LocalUtterance(locale: locale, output: $0) }, publish: publish)
        }
        #endif
        throw NativeFailure("dictation_offline_unavailable")
    }

    func feed(_ data: Data) {
        guard !closed else { return }
        guard !data.isEmpty, data.count.isMultiple(of: 2) else { return fail() }
        pending.append(data)
        while pending.count >= Self.frame && !closed {
            let frame = Data(pending.prefix(Self.frame))
            pending.removeFirst(Self.frame)
            do { try accept(frame) } catch { fail() }
        }
    }
    private func accept(_ data: Data) throws {
        let level = data.withUnsafeBytes { raw in
            (raw.bindMemory(to: Int16.self).reduce(0.0) { $0 + Double($1) * Double($1) } / 160).squareRoot()
        }
        if draining {
            // Never start a command in the middle of a rejected utterance.
            quiet = level > max(135, floor * 1.9) ? 0 : quiet + 1
            if quiet >= Self.drainPause { draining = false; quiet = 0 }
            return
        }
        if stream == nil {
            let active = level > max(205, floor * 3)
            if !active { floor = min(800, floor * 0.96 + level * 0.04) }
            lead.append(data)
            if lead.count > Self.lookback { lead.removeFirst(Self.frame) }
            loud = active ? loud + 1 : 0
            guard loud >= 3 else { return }
            revision += 1
            draft = ""
            published = ""
            publish("onset", revision, "")
            // Match the decoder's acoustic context after a rapid turn or a pause.
            // Only pad before onset; never trim speech or manufacture a trailing pause.
            phrase = Data(count: Self.lookback - lead.count)
            phrase.append(lead)
            lead = Data()
            try begin()
            return
        }

        // Bound memory without terminating the five-minute microphone grant.
        // Include pre-roll and allow the last second for endpoint detection.
        if phrase.count >= Self.lookback + 61 * 32_000 {
            resetDecoder()
            phrase = Data()
            loud = 0
            draining = true
            publish("tooLong", revision, "")
            return
        }
        let active = level > max(135, floor * 1.9)
        quiet = active ? 0 : quiet + 1
        stable += 1
        phrase.append(data)
        if sealed {
            // Speech that resumes before the decoder finished belongs to the same
            // utterance. Re-decode all of it; results of the old decoder are fenced.
            if active { try begin() }
            return
        }
        try stream?.feed(data)
        if quiet * Self.frameMs >= Self.endpointSilenceMs, stable * Self.frameMs >= Self.transcriptStableMs {
            seal()
            stream?.finish()
            let mine = generation
            timeout = Task { [weak self] in
                try? await Task.sleep(for: .seconds(8))
                guard !Task.isCancelled, let self, mine == self.generation else { return }
                self.fail()
            }
        }
    }
    private func seal() {
        sealed = true
        publish("seal", revision, "")
    }
    private func begin() throws {
        resetDecoder()
        let mine = generation
        stream = create { [weak self] text, finished in
            guard let self, !self.closed, mine == self.generation else { return }
            guard let text, text.count <= Self.maxText else { return self.fail() }
            guard finished else {
                // Work starts from partial transcripts: forward every change at once.
                guard text != self.draft else { return }
                self.draft = text
                self.stable = 0
                // A decoder restarted on the whole phrase says its opening words again.
                // Downstream reads a shorter text as the person taking words back, so
                // an utterance never steps back to a prefix of what it already sent.
                // A different wording is a real revision and is sent.
                let now = text.trimmingCharacters(in: .whitespacesAndNewlines)
                let sent = self.published.trimmingCharacters(in: .whitespacesAndNewlines)
                guard text != self.published, !(sent.count > now.count && sent.hasPrefix(now)) else { return }
                self.published = text
                self.publish("draft", self.revision, text)
                return
            }
            // A final that was not requested is the recognizer's own endpoint.
            if !self.sealed { self.seal() }
            let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
            self.publish("decoded", self.revision, "")
            self.resetDecoder()
            self.phrase = Data()
            self.loud = 0
            self.publish(value.isEmpty ? "empty" : "final", self.revision, value)
        }
        try stream?.feed(phrase)
    }
    private func resetDecoder() {
        generation += 1
        timeout?.cancel()
        timeout = nil
        stream?.cancel()
        stream = nil
        sealed = false
        quiet = 0
        stable = 0
    }
    func cancel() {
        closed = true
        resetDecoder()
        pending = Data()
        lead = Data()
        phrase = Data()
    }
    private func fail() {
        cancel()
        publish("error", revision, "")
    }
}

#if compiler(>=6.2)
@available(macOS 26.0, *)
@MainActor
private final class LocalUtterance: OpenDiveRecognition {
    private let input = AsyncStream<AnalyzerInput>.makeStream(bufferingPolicy: .bufferingOldest(512))
    private let worker: Task<Void, Never>
    private let analyzer: SpeechAnalyzer
    private let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: false)!

    init(locale: Locale, output: @escaping @MainActor (String?, Bool) -> Void) {
        let module = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
        let analyzer = SpeechAnalyzer(modules: [module], options: .init(priority: .userInitiated, modelRetention: .lingering))
        self.analyzer = analyzer
        let source = input.stream
        worker = Task(priority: .userInitiated) {
            let reader = Task<String, Error> {
                var confirmed = ""
                for try await result in module.results {
                    try Task.checkCancellation()
                    let value = String(result.text.characters)
                    guard confirmed.count + value.count <= 1000 else { throw NativeFailure("dictation_invalid") }
                    output(confirmed + value, false)
                    if result.isFinal { confirmed += value }
                }
                return confirmed
            }
            do {
                try Task.checkCancellation()
                guard let end = try await analyzer.analyzeSequence(source) else { throw NativeFailure("dictation_invalid") }
                try await analyzer.finalizeAndFinish(through: end)
                let text = try await reader.value
                try Task.checkCancellation()
                output(text, true)
            } catch {
                reader.cancel()
                await analyzer.cancelAndFinishNow()
                if !Task.isCancelled { output(nil, true) }
            }
        }
    }
    func feed(_ pcm: Data) throws {
        let frames = AVAudioFrameCount(pcm.count / 2)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames),
              let samples = buffer.int16ChannelData else { throw NativeFailure("dictation_invalid") }
        buffer.frameLength = frames
        pcm.copyBytes(to: UnsafeMutableRawBufferPointer(start: samples[0], count: pcm.count))
        guard case .enqueued = input.continuation.yield(AnalyzerInput(buffer: buffer)) else {
            throw NativeFailure("dictation_offline_unavailable")
        }
    }
    func finish() { input.continuation.finish() }
    func cancel() {
        worker.cancel()
        input.continuation.finish()
        Task { [analyzer] in await analyzer.cancelAndFinishNow() }
    }
}
#endif
