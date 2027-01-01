import Foundation

/// Short, display-only head start while the normal dictation stream connects.
/// Uses the same PCM as the cloud path and never waits for an asset download or a final.
@MainActor
final class DictationPreview {
    typealias Factory = @MainActor (String, @escaping @MainActor (String?, Bool) -> Void) async -> (any OpenDiveRecognition)?
    private var start: Task<Void, Never>?
    private var decoder: (any OpenDiveRecognition)?
    private var pending = Data()
    private var remaining = 3 * 32_000 // Three seconds of mono 16 kHz Int16.

    init(language: String, make: @escaping Factory = OpenDiveSpeech.makePreview,
         publish: @escaping @MainActor (String) -> Void) {
        start = Task { [weak self] in
            guard !Task.isCancelled else { return }
            let stream = await make(language) { [weak self] text, finished in
                guard let self, self.decoder != nil else { return }
                guard !finished, let text else { return self.cancel() }
                if !text.isEmpty { publish(String(text.prefix(90))) }
            }
            guard let self, !Task.isCancelled else { stream?.cancel(); return }
            guard let stream else { return self.cancel() }
            self.decoder = stream
            // Match the decoder's 600 ms acoustic lookback. Never pad the recorded/uploaded PCM.
            self.send(Data(count: 19_200) + self.pending)
            self.pending = Data()
        }
    }

    func feed(_ pcm: Data) {
        guard remaining > 0 else { return }
        guard pcm.count <= remaining else { return cancel() }
        remaining -= pcm.count
        if decoder == nil { pending.append(pcm) } else { send(pcm) }
        if remaining == 0 { cancel() }
    }

    private func send(_ pcm: Data) {
        do { try decoder?.feed(pcm) }
        catch { cancel() } // Losing the optional preview must not interrupt recording.
    }

    func cancel() {
        remaining = 0
        start?.cancel()
        start = nil
        pending = Data()
        let old = decoder
        decoder = nil
        old?.cancel()
    }
}
