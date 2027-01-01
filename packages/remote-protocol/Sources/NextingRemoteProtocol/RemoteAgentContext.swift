import Foundation

public enum RemoteAgentEngine: String, Codable, CaseIterable, Sendable {
    case claude, codex, cursor, grok, computer

    public static func application(bundleId: String) -> Self? {
        switch bundleId {
        case "com.openai.codex": .codex
        case "com.todesktop.230313mzl4w4u92": .cursor
        case RemoteProductIdentity.desktopBundleIdentifier: .computer
        default: nil
        }
    }

    public static func command(executable: String) -> Self? {
        if executable.contains("/claude/versions/"), executable.range(of: #"/claude/versions/[0-9][^/]*$"#, options: .regularExpression) != nil {
            return .claude
        }
        if executable.hasSuffix("/@anthropic-ai/claude-code/cli.js")
            || executable.hasSuffix("/@anthropic-ai/claude-code/bin/claude.js") { return .claude }
        if executable.hasSuffix("/@openai/codex/bin/codex.js") { return .codex }
        let name = (executable as NSString).lastPathComponent
        // Native Grok installs a symlink at bin/grok; proc_name reports the
        // versioned download target. Keep this anchored, not a substring match.
        if name.hasPrefix("grok-"), name.range(
            of: #"^grok-[0-9]+\.[0-9]+\.[0-9]+-macos-(aarch64|x86_64)$"#,
            options: .regularExpression) != nil { return .grok }
        return switch name {
        case "claude": .claude
        case "codex": .codex
        case "cursor-agent": .cursor
        case "grok": .grok
        default: nil
        }
    }

    public static func process(executable: String, arguments: [String]) -> Self? {
        if let engine = command(executable: executable) { return engine }
        guard ["node", "bun"].contains((executable as NSString).lastPathComponent) else { return nil }
        // Only the invoked script identifies an interpreted Agent. Code passed
        // to `node -e`, ordinary arguments and wrapper names are not identities.
        guard arguments.count > 1, !arguments[1].hasPrefix("-") else { return nil }
        return command(executable: arguments[1])
    }
}

/// Recognition metadata only. No screen contents, transcript, credentials or
/// inferred title identity cross the remote channel.
public struct RemoteAgentContext: Codable, Equatable, Sendable, Identifiable {
    public static let capability = "agent.context.v2"
    public static let terminalCandidatesCapability = "agent.terminal-candidates.v1"
    public static let computerCapability = "agent.computer.v1"
    public let engine: RemoteAgentEngine
    public let sourceDeviceId: String
    public let displayId: String
    public let surfaceId: String
    public let sessionId: String?
    public let observationSequence: UInt64?
    public let resolutionFailure: RemoteAgentResolutionFailure?
    public let resolutionId: String?
    /// Candidate engines belong to this terminal app; none is claimed as the focused Agent.
    public let candidateEngines: [RemoteAgentEngine]?
    public let canBindSession: Bool?
    public var isTerminalCandidate: Bool { candidateEngines != nil }
    public var id: String { "\(sourceDeviceId)|\(engine.rawValue)|\(surfaceId)" }

    /// Transport renewals must refresh the lease without redrawing the logo.
    public func hasSamePresentation(as other: Self) -> Bool {
        engine == other.engine && sourceDeviceId == other.sourceDeviceId && displayId == other.displayId
            && surfaceId == other.surfaceId && sessionId == other.sessionId
            && candidateEngines == other.candidateEngines && canBindSession == other.canBindSession
    }

    public init(
        engine: RemoteAgentEngine, sourceDeviceId: String, displayId: String, surfaceId: String,
        sessionId: String? = nil, observationSequence: UInt64? = nil, resolutionId: String? = nil, candidateEngines: [RemoteAgentEngine]? = nil, canBindSession: Bool? = nil, resolutionFailure: RemoteAgentResolutionFailure? = nil
    ) {
        self.engine = engine
        self.sourceDeviceId = sourceDeviceId
        self.displayId = displayId
        self.surfaceId = surfaceId
        self.sessionId = sessionId
        self.observationSequence = observationSequence
        self.resolutionFailure = resolutionFailure
        self.resolutionId = resolutionId
        self.candidateEngines = candidateEngines
        self.canBindSession = canBindSession
    }

    public func forClient(supportsTerminalCandidates: Bool, supportsComputer: Bool = false) -> RemoteAgentContext? {
        if engine == .computer && !supportsComputer { return nil }
        return isTerminalCandidate && !supportsTerminalCandidates ? nil : self
    }

    public func selectingCandidate(_ selected: RemoteAgentEngine) -> RemoteAgentContext? {
        guard candidateEngines?.contains(selected) == true else { return nil }
        return .init(engine: selected, sourceDeviceId: sourceDeviceId, displayId: displayId,
                     surfaceId: surfaceId, observationSequence: observationSequence, canBindSession: canBindSession)
    }

    public func withCandidates(_ engines: [RemoteAgentEngine]) -> RemoteAgentContext? {
        guard let candidates = candidateEngines, let first = engines.first,
              Set(engines).isSubset(of: Set(candidates)) else { return nil }
        return .init(engine: first, sourceDeviceId: sourceDeviceId, displayId: displayId,
                     surfaceId: surfaceId, observationSequence: observationSequence, candidateEngines: engines, canBindSession: canBindSession)
    }

    public func validate() throws {
        if resolutionFailure != nil && (resolutionId == nil || sessionId != nil || candidateEngines != nil) { throw RemoteWireError.invalidValue }
        if let candidateEngines {
            guard !candidateEngines.isEmpty, candidateEngines.count <= RemoteAgentEngine.allCases.count,
                  Set(candidateEngines).count == candidateEngines.count, candidateEngines.contains(engine),
                  sessionId == nil, resolutionId == nil else { throw RemoteWireError.invalidValue }
        }
        if let resolutionId, UUID(uuidString: resolutionId) == nil { throw RemoteWireError.invalidValue }
        for value in [sourceDeviceId, displayId, surfaceId] {
            guard !value.isEmpty, value.utf8.count <= 256,
                !value.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
            else { throw RemoteWireError.invalidValue }
        }
        if let sessionId {
            guard !sessionId.isEmpty, sessionId != "new", sessionId.utf8.count <= 256,
                !sessionId.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
            else { throw RemoteWireError.invalidValue }
        }
    }
}

/// A reused PID may still have a stale registry file. Such a record can identify
/// the engine, but must never recommend its previous conversation.
public enum RemoteAgentSessionEvidence {
    public static func matchesProcess(registeredAt: TimeInterval?, processStartedAt: TimeInterval?) -> Bool {
        guard let registeredAt, let processStartedAt,
            registeredAt.isFinite, processStartedAt.isFinite,
            registeredAt > 0, processStartedAt > 0
        else { return false }
        return processStartedAt <= registeredAt
    }
}

public enum RemoteAgentEntryLayout {
    /// The landscape wheel already occupies the first column left of controls.
    /// Put the optional entry outside it without relocating any existing control.
    public static func horizontalOffset(side: Double, landscape: Bool) -> Double {
        -side - 12 - (landscape ? RemoteScrollWheelPolicy.wheelWidth + RemoteScrollWheelPolicy.dockGap : 0)
    }
}
