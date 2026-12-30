import Foundation

/// The link is produced by Codex, not resolved through Launch Services. Only a
/// local thread UUID is eligible; web shares, queries and arbitrary clipboard
/// text must never become a navigation request.
public enum RemoteCodexCopyPolicy {
    /// The installed Codex desktop's own command catalog, not a Nexting version table.
    /// Eligible when `copyDeeplink` still defaults to Command+Option+L.
    public static func supportsDefaultCopyDeeplink(in catalog: Data) -> Bool {
        guard !catalog.isEmpty, catalog.count <= 512_000_000 else { return false }
        let markers = [
            Data("id:`copyDeeplink`".utf8),
            Data("id:\"copyDeeplink\"".utf8),
            Data("id:'copyDeeplink'".utf8),
        ]
        let chord = Data("CmdOrCtrl+Alt+L".utf8)
        let bindings = Data("defaultKeybindings".utf8)
        var found = false
        for marker in markers {
            var from = catalog.startIndex
            while from < catalog.endIndex,
                  let range = catalog.range(of: marker, in: from..<catalog.endIndex) {
                let start = range.lowerBound
                let end = catalog.index(start, offsetBy: 480, limitedBy: catalog.endIndex) ?? catalog.endIndex
                if catalog.range(of: bindings, in: start..<end) != nil,
                   catalog.range(of: chord, in: start..<end) != nil {
                    found = true
                }
                from = range.upperBound
            }
        }
        return found
    }

    public static func sessionId(in text: String) -> String? {
        let prefix = "codex://threads/"
        guard text.utf8.count == prefix.utf8.count + 36, text.hasPrefix(prefix) else { return nil }
        let id = String(text.dropFirst(prefix.count))
        guard let uuid = UUID(uuidString: id), uuid.uuidString.lowercased() == id.lowercased() else { return nil }
        return id.lowercased()
    }

    /// We intentionally don't translate arbitrary configurable commands into
    /// synthetic keys. Any override of this chord/command disables the adapter.
    public static func allowsDefaultShortcut(keymap: Data?) -> Bool {
        guard let keymap else { return true } // a verified ENOENT, not a read error
        guard keymap.count <= 65_536,
              let text = String(data: keymap, encoding: .utf8) else { return false }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        struct Binding: Decodable { let command: String; let key: String? }
        guard let bindings = try? JSONDecoder().decode([Binding].self, from: keymap), bindings.count <= 512 else { return false }
        for binding in bindings {
            if binding.command == "copyDeeplink" { return false }
            // Reject all L overrides, including unknown modifier aliases and
            // multi-stroke bindings. This avoids guessing upstream precedence.
            if let key = binding.key,
               key.lowercased().split(whereSeparator: { $0 == "+" || $0.isWhitespace }).contains("l") {
                return false
            }
        }
        return true
    }
}

/// One observation window. A second clipboard revision after the first reply
/// is ambiguous, even if both contain valid Codex links.
public struct RemoteCodexClipboardReceipt: Sendable {
    public enum Observation: Equatable, Sendable {
        case waiting
        case resolved(String)
        case rejected
    }
    private let initialRevision: Int
    private var candidate: (revision: Int, text: String, since: TimeInterval)?
    /// Fixed diagnostic codes only; never clipboard text or a session ID.
    public private(set) var rejectionReason: String?
    /// A cold burst cannot identify a thread. It can only authorize the host to
    /// start a separate, strictly checked attempt after the board becomes quiet.
    public private(set) var permitsFreshAttempt = false

    public init(initialRevision: Int) { self.initialRevision = initialRevision }

    public mutating func observe(revision: Int, text: String?, elapsed: TimeInterval) -> Observation {
        guard rejectionReason == nil else { return .rejected }
        guard revision != initialRevision else {
            if candidate != nil { return reject("revision_reverted") }
            return .waiting
        }
        // Even if several writes happen before our first sample (e.g. two
        // mounted conversation headers handle the shortcut), don't accept the
        // last one as proof of the foreground conversation.
        guard initialRevision < Int.max, revision == initialRevision + 1 else {
            permitsFreshAttempt = candidate == nil && revision > initialRevision
                && text.flatMap(RemoteCodexCopyPolicy.sessionId(in:)) != nil
            return reject("revision_jump")
        }
        guard let text else { return reject("missing_text") }
        guard let id = RemoteCodexCopyPolicy.sessionId(in: text) else {
            return reject("invalid_link")
        }
        if let candidate {
            guard candidate.revision == revision, candidate.text == text else {
                return reject("reply_changed")
            }
            return elapsed - candidate.since >= 0.1 ? .resolved(id) : .waiting
        }
        candidate = (revision, text, elapsed)
        return .waiting
    }

    private mutating func reject(_ reason: String) -> Observation {
        rejectionReason = reason
        return .rejected
    }
}
