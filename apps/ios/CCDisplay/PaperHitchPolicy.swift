import Foundation

/// Agent-readable paper hitch lines. Warn-band only (>100ms): that is the
/// ~200ms load hitch people feel, just under OS hang reports. Never a
/// message body — session is an 8-char prefix, patch is a short token.
enum PaperHitchPolicy {
    static let ringCap = 200

    enum Cause: String, Equatable {
        case layoutPrepare = "layout_prepare"
        case reload
        case measure
        case width
    }

    struct Event: Equatable {
        var mode: String
        var ms: Int
        var cause: Cause
        var session: String
        var items: Int
        var exact: Int
        var passes: Int
        var patch: String
        var firstPaint: Bool
        var widthChanged: Bool
        var streaming: Bool
        /// Which paper inputs queued this reload (e.g. `blocks-subagent`).
        /// Empty for modes that do not attribute their reloads.
        var trigger: String = ""
    }

    static func shouldRecord(ms: Int) -> Bool {
        AgentTranscriptPaintPolicy.hitchBand(ms: ms) == .warn
    }


    static func line(_ event: Event) -> String? {
        guard shouldRecord(ms: event.ms) else { return nil }
        let mode = token(event.mode, max: 16)
        let session = sessionPrefix(event.session)
        let patch = token(event.patch, max: 24)
        return [
            "\(mode) \(event.ms)ms cause=\(event.cause.rawValue)",
            "session=\(session)",
            "items=\(event.items)",
            "exact=\(event.exact)",
            "passes=\(event.passes)",
            "patch=\(patch)",
            "firstPaint=\(event.firstPaint ? 1 : 0)",
            "widthChanged=\(event.widthChanged ? 1 : 0)",
            "streaming=\(event.streaming ? 1 : 0)",
        ].joined(separator: " ") + (event.trigger.isEmpty ? "" : " trigger=\(token(event.trigger, max: 48))")
    }

    static func sessionPrefix(_ raw: String) -> String {
        let compact = raw.unicodeScalars.filter {
            CharacterSet.alphanumerics.contains($0) || $0 == "-" || $0 == "_"
        }
        let text = String(String.UnicodeScalarView(compact))
        if text.isEmpty { return "-" }
        return String(text.prefix(8))
    }

    static func token(_ raw: String, max: Int) -> String {
        let first = raw.split { $0.isWhitespace }.first.map(String.init) ?? ""
        let compact = first.unicodeScalars.filter {
            CharacterSet.alphanumerics.contains($0) || $0 == "-" || $0 == "_"
        }
        let text = String(String.UnicodeScalarView(compact))
        if text.isEmpty { return "-" }
        return String(text.prefix(max))
    }

    static func push(_ line: String, onto entries: inout [String], cap: Int = ringCap) {
        entries.append(line)
        if entries.count > cap {
            entries.removeFirst(entries.count - cap)
        }
    }

    static func export(lines: [String]) -> String {
        lines.isEmpty ? "(no paper hitch recorded)" : lines.joined(separator: "\n")
    }
}
