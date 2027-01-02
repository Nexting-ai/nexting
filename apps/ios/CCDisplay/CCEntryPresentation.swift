import Foundation

/// Operate on display values only. The caller owns wire records and media access.
enum CCEntryPresentation {
    static func kind(_ name: String, text: String?, subtype: String?) -> CCBlock.Kind? {
        switch name {
        case "user_text": return .user
        case "assistant_text": return .assistant
        // Empty thinking records would paint a second activity indicator.
        case "thinking":
            let body = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return body.isEmpty ? nil : .thinking
        case "tool_use": return .toolUse
        case "tool_result": return .toolResult
        case "image": return .image
        // A terminal-side mid-turn interrupt (Esc) is a subtle dim row.
        case "system": return subtype == "turn_aborted" ? .system : nil
        default: return nil
        }
    }

    static func attachmentBlockId(entryId: String, offset: Int) -> String {
        "\(entryId)#att\(offset)"
    }

    static func attachmentOwnerId(_ blockId: String) -> String? {
        guard let range = blockId.range(of: "#att", options: .backwards),
              Int(blockId[range.upperBound...]) != nil else { return nil }
        return String(blockId[..<range.lowerBound])
    }

    /// Show the message followed by the names of its file attachments.
    static func userBubbleText(text: String, files: [String?], placeholder: @autoclosure () -> String) -> String {
        var parts: [String] = []
        let typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !typed.isEmpty { parts.append(typed) }
        if !files.isEmpty {
            parts.append(files.map { "📎 " + ($0 ?? "file") }.joined(separator: "\n"))
        }
        return parts.isEmpty ? placeholder() : parts.joined(separator: "\n\n")
    }
}
