import Foundation

/// One enrolled remote host as the computer roster sees it.
public struct RemoteComputerRosterHost: Equatable, Sendable {
    public var id: String
    public var displayName: String
    public var platform: String
    public var online: Bool
    public var reachable: Bool
    public var availabilityState: String?
    public var activeControllerDeviceId: String?
    public var coverSha256: String?
    public var coverUrl: String?
    /// Reachable apart from remote control; nil when Cloud did not observe it.
    public var computerOnline: Bool?

    public init(
        id: String,
        displayName: String,
        platform: String,
        online: Bool,
        reachable: Bool,
        availabilityState: String?,
        activeControllerDeviceId: String?,
        coverSha256: String? = nil,
        coverUrl: String? = nil,
        computerOnline: Bool? = nil
    ) {
        self.id = id
        self.displayName = displayName
        self.platform = platform
        self.online = online
        self.reachable = reachable
        self.availabilityState = availabilityState
        self.activeControllerDeviceId = activeControllerDeviceId
        self.coverSha256 = coverSha256
        self.coverUrl = coverUrl
        self.computerOnline = computerOnline
    }
}

/// UU-style occupancy for computers on one Nexting account.
public enum RemoteComputerRosterKind: Equatable, Sendable {
    case ready
    case statusUnavailable
    case preparing
    case needsPermission
    case restartRequired
    case offline
    case busy
    case ownedSession
    case pictureUnavailable
    case unknownUntilEnrolled
}

public struct RemoteComputerRosterItem: Equatable, Sendable {
    public var host: RemoteComputerRosterHost
    public var kind: RemoteComputerRosterKind

    public init(host: RemoteComputerRosterHost, kind: RemoteComputerRosterKind) {
        self.host = host
        self.kind = kind
    }
}

public enum RemoteComputerRosterCopy {
    public static func status(
        _ kind: RemoteComputerRosterKind,
        chinese: Bool,
        computerOnline: Bool? = nil
    ) -> String {
        switch kind {
        case .ready:
            RemoteHostStatus.ready.title(chinese: chinese)
        case .statusUnavailable:
            RemoteHostStatus.unknown.title(chinese: chinese)
        case .preparing:
            RemoteHostStatus.preparing.title(chinese: chinese)
        case .needsPermission:
            RemoteHostStatus.needsPermission.title(chinese: chinese)
        case .restartRequired:
            RemoteHostStatus.restartRequired.title(chinese: chinese)
        case .offline:
            RemoteHostStatus.offline.title(chinese: chinese, computerOnline: computerOnline)
        case .busy:
            chinese ? "正在被控制" : "Being controlled"
        case .ownedSession:
            chinese ? "正在控制" : "Controlling"
        case .pictureUnavailable:
            chinese ? "桌面画面还不能打开" : "Desktop viewing isn’t available yet"
        case .unknownUntilEnrolled:
            chinese ? "正在连接这台 Mac" : "Linking this Mac"
        }
    }
}

public enum RemoteComputerRosterPolicy {
    public static func others(
        hosts: [RemoteComputerRosterHost],
        thisHostId: String?,
        thisControllerDeviceId: String
    ) -> [RemoteComputerRosterItem] {
        hosts.compactMap { host in
            if let thisHostId, host.id == thisHostId {
                return nil
            }
            return RemoteComputerRosterItem(
                host: host,
                kind: kind(
                    host: host,
                    thisHostId: thisHostId,
                    thisControllerDeviceId: thisControllerDeviceId
                )
            )
        }
    }

    public static func canOpen(_ item: RemoteComputerRosterItem) -> Bool {
        switch item.kind {
        case .ready, .ownedSession:
            return true
        case .preparing, .needsPermission, .restartRequired, .offline,
            .busy, .pictureUnavailable, .unknownUntilEnrolled, .statusUnavailable:
            return false
        }
    }

    private static func kind(
        host: RemoteComputerRosterHost,
        thisHostId: String?,
        thisControllerDeviceId: String
    ) -> RemoteComputerRosterKind {
        if thisHostId == nil {
            return .unknownUntilEnrolled
        }
        if !host.platform.lowercased().hasPrefix("mac") {
            return .pictureUnavailable
        }
        if let occupant = host.activeControllerDeviceId, !occupant.isEmpty {
            return occupant == thisControllerDeviceId ? .ownedSession : .busy
        }
        switch RemoteHostStatus.resolve(online: host.online, reachable: host.reachable,
                                        availability: host.availabilityState, current: true) {
        case .ready: return .ready
        case .preparing: return .preparing
        case .needsPermission: return .needsPermission
        case .restartRequired: return .restartRequired
        case .offline: return .offline
        case .unknown: return .statusUnavailable
        }
    }
}
