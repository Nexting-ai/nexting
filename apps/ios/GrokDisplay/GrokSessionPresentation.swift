import Foundation

extension GrokCachePolicy {
    static func isDisplayable(state: String?, thumbURL: String?, url: String?) -> Bool {
        switch state {
        case "pending", "loading", "unavailable": return false
        default: return !((thumbURL ?? url) ?? "").isEmpty
        }
    }
}

extension GrokTuiStatusPolicy {
    static let statusTickSeconds: TimeInterval = 1

    static func elapsedLabel(_ interval: TimeInterval) -> String {
        "\(max(0, Int(interval.rounded(.down))))s"
    }

    static func lineLabel(_ tuiPhase: String?) -> String? {
        switch tuiPhase {
        case "waiting_for_model": return "Waiting for response"
        case "streaming_reasoning": return "Thinking"
        case "streaming_text": return "Responding"
        case "tool_execution": return "Running tool"
        case "permission_prompt": return "Action Required"
        default: return nil
        }
    }
}
