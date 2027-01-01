import Foundation

/// The Agent session in front on this Mac, read once for the phone's
/// "继续电脑上的会话" hint. Identity only: no title, path or transcript.
public struct RemoteComputerFocus: Codable, Equatable, Sendable {
    public let engine: RemoteAgentEngine
    /// The session-catalog key of `engine` for `sourceDeviceId`.
    public let sessionId: String
    public let sourceDeviceId: String
    /// Seconds since the last keyboard/mouse input on this Mac.
    public let idleSeconds: Double?
    /// Unix milliseconds.
    public let observedAt: Int64

    public init(engine: RemoteAgentEngine, sessionId: String, sourceDeviceId: String, idleSeconds: Double?, observedAt: Int64) {
        self.engine = engine
        self.sessionId = sessionId
        self.sourceDeviceId = sourceDeviceId
        self.idleSeconds = idleSeconds
        self.observedAt = observedAt
    }
}

public enum RemoteComputerFocusPolicy {
    /// Engines identified without touching the user's input.
    public static let readOnlyEngines: [RemoteAgentEngine] = [.claude, .grok, .cursor]
    /// Some identities need a side effect: Codex its Copy-deeplink keystroke
    /// and the clipboard, a Ghostty build without a `tty` property the OSC 7
    /// pane handshake. The question comes when the user has just picked up the
    /// phone, seconds after the last input (a 10 s gate never
    /// fired in real use), so only an input in progress right now defers them.
    /// The Codex resolver also refuses while any key or button is held.
    public static let minimumIdleSecondsForSideEffects: Double = 0.5

    /// Engines worth resolving for the observed foreground, in a stable order.
    /// `idleSeconds` is the most recent input of any source (hardware or posted).
    public static func engines(for context: RemoteAgentContext, idleSeconds: Double?) -> [RemoteAgentEngine] {
        let named = context.candidateEngines ?? [context.engine]
        var engines = readOnlyEngines.filter(named.contains)
        if named.contains(.codex), allowsSideEffects(idleSeconds: idleSeconds) { engines.append(.codex) }
        return engines
    }

    public static func allowsSideEffects(idleSeconds: Double?) -> Bool {
        guard let idleSeconds, idleSeconds.isFinite else { return false }
        return idleSeconds >= minimumIdleSecondsForSideEffects
    }

    /// Exactly one identified session of this computer is a focus; zero or
    /// several distinct sessions are no focus, never a guess.
    public static func focus(
        from resolved: [RemoteAgentContext?], sourceDeviceId: String, idleSeconds: Double?, observedAt: Int64
    ) -> RemoteComputerFocus? {
        var found: [String: RemoteAgentContext] = [:]
        for case let context? in resolved {
            guard readOnlyEngines.contains(context.engine) || context.engine == .codex,
                  context.sourceDeviceId == sourceDeviceId,
                  !context.isTerminalCandidate, context.resolutionFailure == nil,
                  let id = context.sessionId, isValidSessionId(id),
                  context.engine != .codex || UUID(uuidString: id) != nil else { continue }
            found["\(context.engine.rawValue)|\(id)"] = context
        }
        guard found.count == 1, let context = found.values.first, let id = context.sessionId else { return nil }
        let idle = idleSeconds.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
        return .init(engine: context.engine, sessionId: id, sourceDeviceId: sourceDeviceId, idleSeconds: idle, observedAt: observedAt)
    }

    /// The same shape Cloud accepts; anything else would be dropped there.
    public static func isValidSessionId(_ id: String) -> Bool {
        id.range(of: #"^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$"#, options: .regularExpression) != nil && id != "new"
    }
}
