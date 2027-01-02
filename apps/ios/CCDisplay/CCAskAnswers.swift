import Foundation

enum CCAskAnswers {
    /// The `questions[].question` texts of an AskUserQuestion tool_use input —
    /// the canonical answer keys, verbatim (contract grounded in
    /// the bridge's AskUserQuestion answer encoding).
    static func askQuestionTexts(_ inputJson: String) -> [String] {
        guard let data = inputJson.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let qs = obj["questions"] as? [[String: Any]]
        else { return [] }
        return qs.compactMap { q in
            guard let t = q["question"] as? String, !t.isEmpty else { return nil }
            return t
        }
    }

    /// Parse the CLI's AskUserQuestion answer tool_result:
    ///   `Your questions have been answered: "Q"="A", "Q2"="A2". You can now
    ///    continue with these answers in mind.`
    /// Answers may CONTAIN quotes and commas (multiSelect joins labels with
    /// ", "), an unanswered question is `"Q"=(no option selected)` (unquoted),
    /// and `selected preview:` / `notes:` segments can trail a pair — a blind
    /// regex mis-splits all of these, so parsing is anchored on the ask block's
    /// own question texts, strictly in order. Any anchor miss → nil.
    static func parseAskAnswers(_ text: String, questions: [String]) -> [String: String]? {
        let prefix = "Your questions have been answered: "
        let suffix = ". You can now continue with these answers in mind."
        guard !questions.isEmpty, text.hasPrefix(prefix), text.hasSuffix(suffix) else { return nil }
        let body = String(text.dropFirst(prefix.count).dropLast(suffix.count))
        var markers: [(start: String.Index, valueStart: String.Index)] = []
        var searchFrom = body.startIndex
        for q in questions {
            guard let r = body.range(of: "\"\(q)\"=", range: searchFrom..<body.endIndex) else { return nil }
            markers.append((r.lowerBound, r.upperBound))
            searchFrom = r.upperBound
        }
        var answers: [String: String] = [:]
        for (i, q) in questions.enumerated() {
            let end = i + 1 < markers.count ? markers[i + 1].start : body.endIndex
            var value = String(body[markers[i].valueStart..<end])
            // Drop the `, ` that joins the NEXT pair.
            if i + 1 < markers.count, value.hasSuffix(", ") { value = String(value.dropLast(2)) }
            // Quoted answer: cut at the closing quote, shedding trailing
            // `selected preview:` / `notes:` riders. Unquoted stays verbatim
            // (`(no option selected)`).
            if value.hasPrefix("\"") {
                value = String(value.dropFirst())
                if let cut = value.range(of: "\" selected preview:") ?? value.range(of: "\" notes:") {
                    value = String(value[..<cut.lowerBound])
                } else if value.hasSuffix("\"") {
                    value = String(value.dropLast())
                }
            }
            answers[q] = value
        }
        return answers
    }

    /// Compact answered summary for the tool_result row — mirrors the CLI's own
    /// rendering ("User answered Claude's questions: · Q → A") instead of the
    /// raw injected blob. Copy follows the compact form too, by design.
    static func askAnsweredSummary(questions: [String], answers: [String: String]) -> String {
        var lines = [L10n.CC.askAnsweredHeader]
        for q in questions {
            guard let a = answers[q] else { continue }
            let display = a == "(no option selected)" ? L10n.CC.askNoOptionSelected : a
            lines.append("· \(q) → \(display)")
        }
        return lines.joined(separator: "\n")
    }
}
