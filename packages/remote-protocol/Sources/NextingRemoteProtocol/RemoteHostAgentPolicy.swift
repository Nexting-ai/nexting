import Foundation

/// Aqua-session remote host: same signed Nexting binary as the dashboard,
/// independent launchd data plane. Screen Recording TCC stays on this
/// bundle; uniqueness must ignore this process or opening the window
/// would adopt it and exit.
public enum RemoteHostAgentPolicy {
    public static let argument = "--remote-host"
    public static let label = "ai.nexting.remote-host"
    public static let plistName = "ai.nexting.remote-host.plist"
    public static let statusFileName = "host-status.json"

    public static func isHostProcess(arguments: [String]) -> Bool {
        arguments.contains(argument)
    }

    public static func isHelperProcess(arguments: [String]) -> Bool {
        isHostProcess(arguments: arguments)
            || RemoteLockAgentPolicy.isAgentProcess(arguments: arguments)
    }

    /// Dashboard uniqueness treats lock + host helpers as not another GUI.
    public static func shouldIgnoreInGuiUniqueness(otherIsHelper: Bool) -> Bool {
        otherIsHelper
    }

    /// Capture, claim, and presence belong to the Aqua host or the
    /// LoginWindow agent. The dashboard never owns them.
    public static func shouldRunHostLoops(
        isHostProcess: Bool,
        isLockAgent: Bool
    ) -> Bool {
        isHostProcess || isLockAgent
    }

    /// Only exhausted local capture recovery can recycle a helper. Network,
    /// authorization, peer-supplied close reasons, and unknown errors must
    /// preserve the host process, claim loop, and encoder warmup resource.
    public static func shouldRecycleAfterSession(
        isHostProcess: Bool,
        isLockAgent: Bool,
        closeCode: String = "",
        observedLocalCaptureFailure: Bool = false
    ) -> Bool {
        guard isHostProcess || isLockAgent else { return false }
        return RemoteHostSessionRecyclePolicy.requiresProcessRestart(
            closeCode: closeCode,
            observedLocalCaptureFailure: observedLocalCaptureFailure
        )
    }
}

public enum RemoteHostSessionRecyclePolicy {
    /// Close codes also arrive over signaling, so a string alone is never
    /// evidence that local native resources require process recovery.
    public static func requiresProcessRestart(
        closeCode: String,
        observedLocalCaptureFailure: Bool = false
    ) -> Bool {
        observedLocalCaptureFailure
            && closeCode == "remote_host_capture_recovery_exhausted"
    }
}

public enum RemoteHostPublishedPhase: String, Codable, Sendable {
    case idle
    case incoming
    case connecting
    case reconnecting
    case controlled
    /// File-only session: never presented as being controlled.
    case transferringFiles
    /// Standalone mic-only session: audio uplink only, never shares screen.
    case remoteMic
}

public struct RemoteHostPublishedStatus: Equatable, Codable, Sendable {
    public var lastPresenceSuccessAt: Date?
    public var runtimeVersion: String?
    public var phase: RemoteHostPublishedPhase
    public var controllerId: String?
    public var controllerName: String?
    public var controlReady: Bool
    public var hostId: String?
    /// Sleep assertion actually held by the host process (nil: older host).
    public var keepAwake: RemoteHostKeepAwakeLevel?
    /// Cloud rejected this host id at this credential version. The host
    /// process has no user token; the dashboard re-registers on its behalf.
    public var rejectedCredentialVersion: Int?
    /// True while a remote virtual microphone gate is actively streaming audio.
    public var remoteMicActive: Bool?

    public init(
        lastPresenceSuccessAt: Date? = nil,
        runtimeVersion: String? = nil,
        phase: RemoteHostPublishedPhase = .idle,
        controllerId: String? = nil,
        controllerName: String? = nil,
        controlReady: Bool = false,
        hostId: String? = nil,
        keepAwake: RemoteHostKeepAwakeLevel? = nil,
        rejectedCredentialVersion: Int? = nil,
        remoteMicActive: Bool? = nil
    ) {
        self.keepAwake = keepAwake
        self.rejectedCredentialVersion = rejectedCredentialVersion
        self.remoteMicActive = remoteMicActive
        self.lastPresenceSuccessAt = lastPresenceSuccessAt
        self.runtimeVersion = runtimeVersion
        self.phase = phase
        self.controllerId = controllerId
        self.controllerName = controllerName
        self.controlReady = controlReady
        self.hostId = hostId
    }

    public static let idle = RemoteHostPublishedStatus()
}

public enum RemoteHostStatusFilePolicy {
    public static func encode(
        _ status: RemoteHostPublishedStatus
    ) throws -> Data {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.sortedKeys]
        return try encoder.encode(status)
    }

    public static func decode(_ data: Data) throws -> RemoteHostPublishedStatus {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try decoder.decode(RemoteHostPublishedStatus.self, from: data)
    }
}
