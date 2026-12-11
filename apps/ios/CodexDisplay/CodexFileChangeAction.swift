import Foundation

enum CodexFilePatchAction: String, Codable, Equatable {
    case undo
    case reapply

    var opposite: CodexFilePatchAction {
        self == .undo ? .reapply : .undo
    }
}

enum CodexFileChangeActionState: Equatable {
    case unavailable(String?)
    case available(CodexFilePatchAction)
    case applying(CodexFilePatchAction, requestId: String)
    case failed(CodexFilePatchAction, reason: String)

    static func bridge(action: String?, reason: String?) -> Self {
        guard let raw = action else { return .unavailable(reason) }
        if raw == "unavailable" { return .unavailable(reason) }
        guard let action = CodexFilePatchAction(rawValue: raw) else {
            return .unavailable(reason)
        }
        return .available(action)
    }

    var actionable: CodexFilePatchAction? {
        switch self {
        case .available(let action), .failed(let action, _): return action
        case .unavailable, .applying: return nil
        }
    }

    var applyingAction: CodexFilePatchAction? {
        guard case .applying(let action, _) = self else { return nil }
        return action
    }

    func begin(_ action: CodexFilePatchAction, requestId: String) -> Self {
        guard actionable == action else { return self }
        return .applying(action, requestId: requestId)
    }

    func complete(next: CodexFilePatchAction) -> Self {
        guard case .applying = self else { return self }
        return .available(next)
    }
}

enum CodexFileChangeCardAction: Equatable {
    case review(blockId: String)
    case mutate(blockId: String, action: CodexFilePatchAction)
}

enum CodexFileChangeReviewPolicy {
    static let maximumFiles = 200
    static let maximumCharacters = 120_000
    static let maximumLines = 4_000

    static func boundedDiff(_ value: String) -> (text: String, truncated: Bool) {
        let probe = value.prefix(maximumCharacters + 1)
        var truncated = probe.count > maximumCharacters
        let characterBounded = String(probe.prefix(maximumCharacters))
        var lineCount = 0
        var end = characterBounded.endIndex
        for index in characterBounded.indices where characterBounded[index] == "\n" {
            lineCount += 1
            if lineCount >= maximumLines {
                end = characterBounded.index(after: index)
                truncated = end < characterBounded.endIndex || truncated
                break
            }
        }
        let text = String(characterBounded[..<end])
            .replacingOccurrences(of: "\r\n", with: "\n")
        return (text, truncated)
    }
}
