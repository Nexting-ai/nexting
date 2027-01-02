extension L10n.Codex {
    /// The session already words the computer’s refusal.
    static func sendFailureReason(_ reason: String?) -> String? {
        reason.flatMap { $0.isEmpty ? nil : $0 }
    }
}
