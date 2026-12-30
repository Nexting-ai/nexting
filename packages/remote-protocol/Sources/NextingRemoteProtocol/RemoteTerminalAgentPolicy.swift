import Foundation

/// Process evidence is local to the host. Only the resolved metadata crosses WebRTC.
public struct RemoteTerminalAgentProcess: Equatable, Sendable {
    public let engine: RemoteAgentEngine
    public let surfaceId: String?
    public let sessionId: String?
    public let belongsToApplication: Bool
    public let isForeground: Bool
    public let isJobLeader: Bool

    public init(engine: RemoteAgentEngine, surfaceId: String?, sessionId: String?,
                belongsToApplication: Bool, isForeground: Bool, isJobLeader: Bool = true) {
        self.engine = engine
        self.surfaceId = surfaceId
        self.sessionId = sessionId
        self.belongsToApplication = belongsToApplication
        self.isForeground = isForeground
        self.isJobLeader = isJobLeader
    }
}

public enum RemoteTerminalAgentPolicy {
    public struct Match: Equatable, Sendable {
        public let engine: RemoteAgentEngine
        public let sessionId: String?
        public let candidateEngines: [RemoteAgentEngine]?
    }

    public static func resolve(surfaceId: String, terminalCount: Int?,
                               processes: [RemoteTerminalAgentProcess]) -> Match? {
        let live = processes.filter { $0.belongsToApplication && $0.isForeground }
        let exact = live.filter {
            guard $0.isJobLeader else { return false }
            if let bound = $0.surfaceId { return bound.lowercased() == surfaceId.lowercased() }
            // A dedicated app process with exactly one terminal has no competing tab/pane.
            return terminalCount == 1
        }
        let exactEngines = Set(exact.map(\.engine))
        if exactEngines.count == 1, let first = exact.first {
            return Match(engine: first.engine,
                         sessionId: Set(exact.map(\.sessionId)).count == 1 ? first.sessionId : nil,
                         candidateEngines: nil)
        }
        let engines = RemoteAgentEngine.allCases.filter { engine in live.contains { $0.engine == engine } }
        guard let first = engines.first else { return nil }
        return Match(engine: first, sessionId: nil, candidateEngines: engines)
    }
}
