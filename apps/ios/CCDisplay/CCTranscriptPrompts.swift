import Foundation

/// Thin read-accessor over a raw JSON value (the `input` of a control request).
/// Lets the AskUserQuestion view pull `questions[]` out without bespoke Codable.
struct CCJSON {
    let raw: Any
    init(_ raw: Any) { self.raw = raw }

    var dict: [String: Any]? { raw as? [String: Any] }
    var array: [Any]? { raw as? [Any] }
    var string: String? { raw as? String }
    var bool: Bool? { raw as? Bool }

    subscript(_ key: String) -> CCJSON? {
        guard let v = dict?[key] else { return nil }
        return CCJSON(v)
    }
    subscript(_ index: Int) -> CCJSON? {
        guard let arr = array, index >= 0, index < arr.count else { return nil }
        return CCJSON(arr[index])
    }
    var arrayValue: [CCJSON] { (array ?? []).map { CCJSON($0) } }
}

enum CCPromptKind {
    case permission
    case question
}

enum CCPromptRoute {
    case runner(controlRequestId: String)
    case term(termId: String, promptId: String)
}

struct CCPromptOption: Identifiable {
    let id: Int
    let label: String
    let selected: Bool
}

struct CCPrompt: Identifiable {
    let id: String
    let route: CCPromptRoute
    let kind: CCPromptKind
    let title: String
    let detail: String?
    let options: [CCPromptOption]
    let multiSelect: Bool
    let input: CCJSON?
    let questionText: String?
}

/// One option of an answerable `ask_user` question.
struct CCAskOption: Equatable {
    let label: String
    let description: String?
}

/// One question inside an answerable `ask_user` request.
struct CCAskQuestion: Equatable {
    let question: String       // exact text — used as the answer-map key
    let header: String?
    let multiSelect: Bool
    let options: [CCAskOption]
}

/// Where an answerable ask came from — determines the submit endpoint.
enum CCAskRoute: Equatable {
    case runner(controlRequestId: String)
    /// headless `ask_user` MCP tool (label answers).
    case askUser(requestId: String)
    /// terminal-session AskUserQuestion detected from the live TUI menu →
    /// terminal prompt answer (index answers; the bridge drives keystrokes).
    case term(termId: String, promptId: String)
}

/// An answerable AskUserQuestion. Either pushed by the bridge `ask_user` MCP tool
/// (headless sessions) OR built from a terminal session's live TUI menu (term
/// sessions). Unlike the read-only `AskUserQuestion` tool_use block, this is
/// answerable; the `route` selects how the answer is submitted. One active request
/// per open session (replaced by a newer one, cleared when resolved/gone).
@MainActor
final class CCAskAnswerState {
    var selected: Set<Int> = [] { didSet { onChange?() } }
    var otherText = "" { didSet { onChange?() } }
    var onChange: (() -> Void)?
}

struct CCAskRequest: Identifiable {
    let id: String             // requestId ("au_...") or term promptId
    let questions: [CCAskQuestion]
    let route: CCAskRoute
    let answerStates: [CCAskAnswerState]
    var submitting = false
    var submissionRevision = 0
    var attemptId: String?
    var sentAnswers: [String: Any]?
    var awaitingConfirmation = false

    @MainActor
    init(id: String, questions: [CCAskQuestion], route: CCAskRoute) {
        self.id = id
        self.questions = questions
        self.route = route
        self.answerStates = questions.map { _ in CCAskAnswerState() }
    }

    /// Parse the raw `payload.questions` JSON objects (MCP ask_user path).
    @MainActor static func parse(requestId: String, raw: [[String: Any]]) -> CCAskRequest? {
        let questions: [CCAskQuestion] = raw.compactMap { q in
            guard let text = q["question"] as? String, !text.isEmpty else { return nil }
            let options = (q["options"] as? [[String: Any]] ?? []).compactMap { o -> CCAskOption? in
                guard let label = o["label"] as? String else { return nil }
                return CCAskOption(label: label, description: o["description"] as? String)
            }
            return CCAskQuestion(
                question: text,
                header: q["header"] as? String,
                multiSelect: q["multiSelect"] as? Bool ?? false,
                options: options
            )
        }
        guard !questions.isEmpty else { return nil }
        return CCAskRequest(id: requestId, questions: questions, route: .askUser(requestId: requestId))
    }

}

// BEGIN CCAskPresentationPolicy
/// Joins live interaction authority to canonical transcript content. Presentation
/// never rewrites the request's answer keys, option indices, route or draft.
enum CCAskPresentationPolicy {
    struct Presentation {
        var hiddenBlockId: String?
        var questions: [CCAskQuestion] = []
        var resolved = false
    }

    static func resolve(blocks: [CCBlock], ask: CCAskRequest?) -> Presentation {
        guard let ask else { return Presentation() }
        let fallback = Presentation(questions: ask.questions)
        guard !ask.questions.isEmpty else { return fallback }
        let toolId: String?
        if case .runner(let id) = ask.route, id.hasPrefix("tui-ask:") {
            toolId = id.split(separator: ":").dropFirst().first.map(String.init)
        } else { toolId = nil }
        if let toolId, blocks.contains(where: { $0.kind == .toolResult && $0.toolUseId == toolId }) {
            return Presentation(questions: ask.questions, resolved: true)
        }
        // A terminal menu has no tool ID. Only the newest ask in this user turn
        // is eligible; never search older matching text across turn boundaries.
        let index: Int?
        if let toolId {
            index = blocks.lastIndex { $0.kind == .toolUse && $0.toolName == "AskUserQuestion" && $0.toolUseId == toolId }
        } else {
            let floor = blocks.lastIndex { $0.kind == .user } ?? -1
            index = blocks.indices.reversed().first { $0 > floor && blocks[$0].kind == .toolUse && blocks[$0].toolName == "AskUserQuestion" }
        }
        guard let index else { return fallback }
        let record = blocks[index]
        guard let data = record.text.data(using: .utf8),
              let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let items = raw["questions"] as? [[String: Any]] else { return fallback }
        let canonical = items.compactMap { item -> CCAskQuestion? in
            guard let question = item["question"] as? String,
                  let options = item["options"] as? [[String: Any]] else { return nil }
            let parsed = options.compactMap { opt -> CCAskOption? in
                guard let label = opt["label"] as? String else { return nil }
                return CCAskOption(label: label, description: opt["description"] as? String)
            }
            guard !parsed.isEmpty, parsed.count == options.count else { return nil }
            return CCAskQuestion(question: question, header: item["header"] as? String,
                                 multiSelect: item["multiSelect"] as? Bool ?? false, options: parsed)
        }
        guard canonical.count == items.count else { return fallback }
        let isTerm: Bool
        if case .term = ask.route { isTerm = true } else { isTerm = false }
        var matched: [CCAskQuestion] = []
        for live in ask.questions {
            let candidates = canonical.filter { q in
                guard q.multiSelect == live.multiSelect,
                      q.options.map({ compact($0.label) }) == live.options.map({ compact($0.label) }) else { return false }
                if toolId != nil { return true }
                let title = compact(live.question), full = compact(q.question)
                if title == full { return true }
                // Terminal clipping/spacing is presentation loss, not a new ask.
                return isTerm && title.count >= 12 && full.hasSuffix(title)
            }
            let exact = candidates.filter { compact($0.question) == compact(live.question) }
            let choices = exact.isEmpty ? candidates : exact
            guard choices.count == 1, !matched.contains(choices[0]) else { return fallback }
            matched.append(choices[0])
        }
        let resolved = record.askAnswers != nil || (record.toolUseId != nil && blocks.dropFirst(index + 1).contains {
            $0.kind == .toolResult && $0.toolUseId == record.toolUseId
        })
        return Presentation(hiddenBlockId: resolved ? nil : record.rowKey, questions: matched, resolved: resolved)
    }

    private static func compact(_ text: String) -> String {
        String(text.filter { !$0.isWhitespace && $0 != "│" && $0 != "┃" })
    }
}
// END CCAskPresentationPolicy
