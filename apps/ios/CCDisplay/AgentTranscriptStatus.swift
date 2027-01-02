import Foundation

struct AgentTranscriptStatus: Equatable {
    enum Style: Equatable {
        case loading
        case info
        case error
    }

    let style: Style
    let text: String

    /// Engine-owned copy for the older-history fill strip.
    enum HistoryFillCopy {
        case codex
        case cc
    }

    /// A page request ending does not end the reader's history operation.
    func duringHistoryFill(
        _ state: ChatHistoryFillPolicy.Presentation,
        engine: HistoryFillCopy = .codex
    ) -> Self {
        switch state {
        case .idle: return self
        case .loading:
            return Self(style: .loading, text: engine == .cc
                ? L10n.CC.transcriptLoadingOlder : L10n.Codex.transcriptLoadingOlder)
        case .failed:
            return Self(style: .error, text: engine == .cc
                ? L10n.CC.transcriptOlderFailed : L10n.Codex.transcriptOlderFailed)
        }
    }
}
