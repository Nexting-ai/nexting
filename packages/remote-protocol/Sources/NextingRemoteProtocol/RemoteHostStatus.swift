import Foundation

/// Shared device-list meaning. Local permissions/intent cannot prove Cloud reachability.
/// Observation loss never changes an existing media session.
public enum RemoteHostStatus: Equatable, Sendable {
    case ready, preparing, needsPermission, restartRequired, offline, unknown

    public var canConnect: Bool { self == .ready }

    public static func resolve(online: Bool, reachable: Bool, availability: String?, current: Bool) -> Self {
        guard current else { return .unknown }
        guard online || reachable else { return .offline }
        switch availability {
        case "needs_permission": return .needsPermission
        case "restart_required": return .restartRequired
        case "ready", nil: return online ? .ready : .preparing
        default: return .unknown
        }
    }

    /// A successful fetch does not renew the host lease. Even offline rows expire.
    public static func freshnessDeadline(receivedAt: Date, presenceExpiresAt: Double?) -> Date {
        let maximum = receivedAt.addingTimeInterval(30)
        guard let presenceExpiresAt else { return maximum }
        guard presenceExpiresAt.isFinite else { return receivedAt }
        return min(maximum, Date(timeIntervalSince1970: presenceExpiresAt / 1_000))
    }

    /// `computerOnline` is Cloud's separate evidence (App socket, bridges,
    /// Agent). Remote presence alone cannot say the computer is off, so it
    /// only sharpens `.offline`; nil keeps the neutral remote-only copy.
    public func title(locale: String, computerOnline: Bool? = nil) -> String {
        let key: RemoteL10n.Key
        if self == .offline, let computerOnline {
            key = computerOnline ? .statusOnlineTitle : .statusOfflineTitle
        } else {
            key = switch self {
            case .ready: .ready
            case .preparing: .remoteStatusPreparing
            case .needsPermission: .remoteStatusPermission
            case .restartRequired: .remoteStatusRestart
            case .offline: .remoteStatusOffline
            case .unknown: .remoteStatusUnknown
            }
        }
        return RemoteL10n.text(key, locale: locale)
    }

    public func title(chinese: Bool, computerOnline: Bool? = nil) -> String {
        title(locale: NextingLocale.legacyLanguage(chinese: chinese), computerOnline: computerOnline)
    }

    /// Discovery surfaces use current Cloud evidence separately from local permissions.
    public func discoveryTitle(locale: String, computerOnline: Bool? = nil) -> String {
        switch self {
        case .needsPermission: RemoteL10n.text(.discoveryNeedsPermission, locale: locale)
        case .restartRequired: RemoteL10n.text(.discoveryRestartRequired, locale: locale)
        case .preparing: RemoteL10n.text(.discoveryPreparing, locale: locale)
        case .ready, .offline, .unknown: title(locale: locale, computerOnline: computerOnline)
        }
    }

    public func discoveryTitle(chinese: Bool, computerOnline: Bool? = nil) -> String {
        discoveryTitle(locale: NextingLocale.legacyLanguage(chinese: chinese), computerOnline: computerOnline)
    }

    public func setupGuidance(
        locale: String, missingPermissions: [String]?, computerOnline: Bool? = nil, platform: String? = nil
    ) -> String {
        guard (self == .needsPermission || self == .restartRequired), RemoteTargetPlatform(platform) == .macOS else {
            return detail(locale: locale, computerOnline: computerOnline, platform: platform)
        }
        let missing = Set(missingPermissions ?? [])
        var keys: [RemoteL10n.Key] = [.setupOpenMac]
        if missing.contains("screenRecording") { keys.append(.setupScreenRecording) }
        if missing.contains("accessibility") { keys.append(.setupAccessibility) }
        keys.append(contentsOf: [.setupOutstanding, .setupUpdatesAutomatically])
        return keys.map { RemoteL10n.text($0, locale: locale) }.joined(separator: "\n\n")
    }

    public func setupGuidance(
        chinese: Bool, missingPermissions: [String]?, computerOnline: Bool? = nil, platform: String? = nil
    ) -> String {
        setupGuidance(locale: NextingLocale.legacyLanguage(chinese: chinese),
                      missingPermissions: missingPermissions, computerOnline: computerOnline, platform: platform)
    }

    public func detail(locale: String, computerOnline: Bool? = nil, platform: String? = nil) -> String {
        if self == .offline, let computerOnline {
            return RemoteL10n.text(computerOnline ? .statusOnlineDetail : .statusUnreachableDetail, locale: locale)
        }
        return switch self {
        case .ready: RemoteL10n.text(.statusReadyDetail, locale: locale)
        case .preparing: RemoteL10n.text(.remoteStatusPreparingDetail, locale: locale)
        case .needsPermission: RemoteTargetPlatform(platform).setupGuidance(locale: locale)
        case .restartRequired: RemoteL10n.text(.remoteStatusRestartDetail, locale: locale)
        case .offline: RemoteL10n.text(.statusOfflineDetail, locale: locale)
        case .unknown: RemoteL10n.text(.remoteStatusUnknownDetail, locale: locale)
        }
    }

    public func detail(chinese: Bool, computerOnline: Bool? = nil, platform: String? = nil) -> String {
        detail(locale: NextingLocale.legacyLanguage(chinese: chinese), computerOnline: computerOnline, platform: platform)
    }
}

/// Presentation only: never infer the controlled platform from a name or controller OS.
public enum RemoteTargetPlatform: Equatable, Sendable {
    case macOS, windows, linux, unknown

    public init(_ value: String?) {
        switch value?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "macos": self = .macOS
        case "windows": self = .windows
        case "linux": self = .linux
        default: self = .unknown
        }
    }

    public func setupGuidance(locale: String) -> String {
        let key: RemoteL10n.Key = switch self {
        case .macOS: .remoteStatusPermissionDetail
        case .windows: .setupWindows
        case .linux, .unknown: .setupUnknown
        }
        return RemoteL10n.text(key, locale: locale)
    }

    public func setupGuidance(chinese: Bool) -> String {
        setupGuidance(locale: NextingLocale.legacyLanguage(chinese: chinese))
    }

    public func inputUnavailable(_ reason: String?, locale: String) -> String {
        let key: RemoteL10n.Key = switch reason {
        case "accessibility_revoked" where self == .macOS: .inputAccessibilityRevoked
        case "input_desktop_unavailable" where self == .windows: .inputWindowsDesktopUnavailable
        case "capture_unavailable": .inputCaptureUnavailable
        case "input_gate", "channel_closed", "peer_lost": .inputConnectionNotReady
        case "injection_failed": .inputInjectionFailed
        default: .inputUnavailable
        }
        return RemoteL10n.text(key, locale: locale)
    }

    public func inputUnavailable(_ reason: String?, chinese: Bool) -> String {
        inputUnavailable(reason, locale: NextingLocale.legacyLanguage(chinese: chinese))
    }
}
