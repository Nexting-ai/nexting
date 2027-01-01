import Foundation

/// The wording Antigravity's own terminal uses for a tool step:
/// "Explored 1 file (Paging.swift)", "Edited 1 file (Paging.swift)",
/// "Ran (swift test)". Its protocol titles a read and an edit identically
/// ("File Paging.swift"), so the title alone cannot say which one happened.
/// Checked against Antigravity CLI 1.6.6. Presentation only: it never decides
/// whether a step ran.
enum AntigravityToolPresentation {
    struct Line: Equatable {
        var verb: String
        /// Plain words after the verb, e.g. "1 file".
        var count = ""
        /// Shown dim in parentheses.
        var argument = ""

        var text: String {
            [verb, count, argument.isEmpty ? "" : "(\(argument))"].filter { !$0.isEmpty }.joined(separator: " ")
        }
    }

    private enum Tense { case done, running, notDone }

    /// Only a completed step reads as done. A step that is waiting, was
    /// refused or failed uses the plain verb and leaves the outcome to its note.
    static func line(title: String, kind: String?, input: [String: Any]?, status: String) -> Line {
        let tense: Tense = status == "completed" ? .done : ["in_progress", "running"].contains(status) ? .running : .notDone
        func verb(_ done: String, _ running: String, _ plain: String) -> String {
            switch tense { case .done: return done; case .running: return running; case .notDone: return plain }
        }
        func value(_ keys: [String]) -> String? {
            keys.lazy.compactMap { input?[$0] as? String }.first { !$0.isEmpty }
        }
        let path = value(["Path", "path"])
        switch kind {
        case "read":
            guard let path else { return Line(verb: verb("Explored", "Exploring", "Explore"), argument: title) }
            return Line(verb: verb("Explored", "Exploring", "Explore"), count: "1 file", argument: name(path))
        case "edit":
            guard let path else { return Line(verb: verb("Edited", "Editing", "Edit"), argument: title) }
            return Line(verb: verb("Edited", "Editing", "Edit"), count: "1 file", argument: name(path))
        case "execute":
            return Line(verb: verb("Ran", "Running", "Run"), argument: value(["CommandLine", "command"]) ?? title)
        default:
            // Unverified kinds keep the name Antigravity gave them.
            return Line(verb: title)
        }
    }

    private static func name(_ path: String) -> String {
        path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? path
    }

    /// The changed lines of an edit as a small diff, instead of raw JSON. `limit`
    /// is where the sender cuts each side without saying so. Two cut sides end at
    /// different places, so then use the texts the edit itself names.
    static func diff(path: String?, old: String?, new: String?, cutAt limit: Int = .max, input: [String: Any]? = nil) -> String {
        if let old, max(old.utf16.count, (new ?? "").utf16.count) >= limit {
            guard let target = input?["Target"] as? String, let replacement = input?["Replacement"] as? String else {
                return "@@ \(path.map(name) ?? "")\n" + (L10n.isZh ? "文件太大，无法在这里逐行比较" : "Too large to compare here")
            }
            return diff(path: path, old: target, new: replacement)
        }
        func lines(_ text: String?) -> [String] {
            guard let text, !text.isEmpty else { return [] }
            var parts = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
            if parts.last == "" { parts.removeLast() }
            return parts
        }
        let before = lines(old), after = lines(new)
        var head = 0
        while head < min(before.count, after.count), before[head] == after[head] { head += 1 }
        var tail = 0
        while tail < min(before.count, after.count) - head,
              before[before.count - 1 - tail] == after[after.count - 1 - tail] { tail += 1 }
        let removed = before[head..<(before.count - tail)], added = after[head..<(after.count - tail)]
        let title = "@@ \(path.map(name) ?? "") +\(added.count) -\(removed.count)"
        let context = 2
        let above = before[max(0, head - context)..<head].map { "  " + $0 }
        let below = before[(before.count - tail)..<min(before.count, before.count - tail + context)].map { "  " + $0 }
        return ([title] + above + removed.map { "- " + $0 } + added.map { "+ " + $0 } + below).joined(separator: "\n")
    }
}
