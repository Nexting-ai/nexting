import Foundation

public enum RemoteVoiceInputPhase: Equatable, Sendable {
    case idle
    case listening
    case finishing
    case failed
}

public enum RemoteVoiceInputAction: Equatable, Sendable {
    case none
    case inject(String)
    case noSpeech
    case connectionLost(String)
}

public enum RemoteVoiceAppendPolicy {
    /// Hold-to-talk does not type into the computer until the final
    /// sentence is ready. If a leftover prefix exists, only a longer
    /// string that still starts with it may produce a delta.
    public static func appendDelta(
        injected: String,
        recognized: String
    ) -> String? {
        if injected.isEmpty {
            return recognized.isEmpty ? nil : recognized
        }
        guard recognized.hasPrefix(injected) else { return nil }
        let remainder = String(recognized.dropFirst(injected.count))
        return remainder.isEmpty ? nil : remainder
    }
}

public struct RemoteVoiceInputStateMachine: Equatable, Sendable {
    public private(set) var phase: RemoteVoiceInputPhase = .idle
    public private(set) var generation: String?
    public private(set) var finalInjected = false
    public private(set) var injectedText = ""

    public init() {}

    public mutating func begin(generation: String) -> Bool {
        guard phase == .idle || phase == .failed else { return false }
        let normalizedGeneration = generation.trimmingCharacters(
            in: .whitespacesAndNewlines
        )
        guard !normalizedGeneration.isEmpty else { return false }
        self.generation = normalizedGeneration
        phase = .listening
        finalInjected = false
        injectedText = ""
        return true
    }

    public mutating func release() {
        guard phase == .listening else { return }
        phase = .finishing
    }

    public mutating func cancel() {
        phase = .idle
        generation = nil
        finalInjected = false
        injectedText = ""
    }

    public mutating func resolvePartial(
        _ text: String,
        currentGeneration: String?,
        canInject: Bool
    ) -> RemoteVoiceInputAction {
        guard phase == .listening || phase == .finishing else {
            return .none
        }
        guard currentGeneration == generation, canInject else {
            return .none
        }
        _ = text
        return .none
    }

    public mutating func resolveFinal(
        _ text: String,
        currentGeneration: String?,
        canInject: Bool
    ) -> RemoteVoiceInputAction {
        guard phase == .listening || phase == .finishing else {
            return .none
        }
        let normalized = Self.normalize(text)
        guard !normalized.isEmpty else {
            if injectedText.isEmpty {
                phase = .failed
                generation = nil
                return .noSpeech
            }
            finishSuccessfully()
            return .none
        }
        guard currentGeneration == generation, canInject else {
            phase = .failed
            generation = nil
            return .connectionLost(normalized)
        }
        guard !finalInjected else { return .none }
        let action = consumeAppend(normalized)
        finishSuccessfully()
        return action
    }

    private mutating func consumeAppend(_ text: String) -> RemoteVoiceInputAction {
        let normalized = Self.normalize(text)
        guard
            let delta = RemoteVoiceAppendPolicy.appendDelta(
                injected: injectedText,
                recognized: normalized
            )
        else {
            return .none
        }
        injectedText += delta
        return .inject(delta)
    }

    private mutating func finishSuccessfully() {
        finalInjected = true
        phase = .idle
        generation = nil
    }

    private static func normalize(_ text: String) -> String {
        text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }
}
