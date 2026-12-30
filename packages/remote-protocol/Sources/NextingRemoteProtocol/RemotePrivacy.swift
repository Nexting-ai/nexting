import Foundation

/// Controlled-host privacy (UU-style 被控端防窥 / 静音 / 结束锁屏).
/// Both sides must advertise it: the controller in requested features, the
/// host in claim features. A host never covers its screen for a controller
/// that cannot see or turn the cover off.
public enum RemotePrivacyCapability {
    public static let v1 = "security.privacy.v1"
}

/// What the controller asks for. The host remembers the last controller
/// choice per machine and restores it at the next session; first use is off.
public struct RemotePrivacySettings: Codable, Equatable, Hashable, Sendable {
    /// Cover every physical display; the controller's picture is unaffected.
    public var screen: Bool
    /// Mute the host's output while the session lasts; restored at the end.
    public var mute: Bool
    /// Lock the host when the session ends for any reason.
    public var lockOnEnd: Bool

    public init(screen: Bool, mute: Bool, lockOnEnd: Bool) {
        self.screen = screen
        self.mute = mute
        self.lockOnEnd = lockOnEnd
    }

    public static let off = Self(screen: false, mute: false, lockOnEnd: false)

    public static let maximumEncodedBytes = 256

    public func encodedText() -> String {
        let data = (try? JSONEncoder.sortedKeys.encode(self)) ?? Data()
        return String(decoding: data, as: UTF8.self)
    }

    public static func decode(_ text: String?) -> Self? {
        guard let text, !text.isEmpty,
            text.utf8.count <= maximumEncodedBytes
        else { return nil }
        return try? JSONDecoder().decode(Self.self, from: Data(text.utf8))
    }
}

public struct RemotePrivacyScreenStatus:
    RawRepresentable, Codable, Equatable, Hashable, Sendable
{
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let off = Self(rawValue: "off")
    /// Cover requested; the host has not yet proven capture excludes it.
    public static let applying = Self(rawValue: "applying")
    /// Every physical display is covered and excluded from capture.
    public static let on = Self(rawValue: "on")
    /// Requested but not in force; `reason` says why.
    public static let failed = Self(rawValue: "failed")

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        rawValue = try container.decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public enum RemotePrivacyReason {
    /// Someone at the host pressed the local release hotkey.
    public static let releasedLocally = "released_locally"
    /// Capture could not exclude the cover; covering would black the picture.
    public static let captureExclusionUnavailable = "capture_exclusion_unavailable"
    /// The system lock screen owns the display; the cover returns on unlock.
    public static let screenLocked = "screen_locked"
    /// A display appeared that the cover could not reach.
    public static let displayUncovered = "display_uncovered"
    /// Output mute could not be applied.
    public static let muteUnavailable = "mute_unavailable"
    /// Session ended with lockOnEnd requested, but screen lock could not be confirmed.
    public static let lockOnEndUnconfirmed = "lock_on_end_unconfirmed"
}

/// The host's authoritative privacy state. Controllers render only this.
public struct RemotePrivacyState: Codable, Equatable, Sendable {
    /// Settings the host is enforcing (the remembered or latest choice).
    public let settings: RemotePrivacySettings
    public let screen: RemotePrivacyScreenStatus
    public let coveredDisplays: Int
    /// Actual output mute, not the request.
    public let muted: Bool
    public let reason: String?
    /// The controller `privacySet` sequence this answers; nil when the host
    /// changed state on its own (restore, local release, display change).
    public let requestId: UInt64?

    public init(
        settings: RemotePrivacySettings,
        screen: RemotePrivacyScreenStatus,
        coveredDisplays: Int,
        muted: Bool,
        reason: String? = nil,
        requestId: UInt64? = nil
    ) {
        self.settings = settings
        self.screen = screen
        self.coveredDisplays = coveredDisplays
        self.muted = muted
        self.reason = reason
        self.requestId = requestId
    }

    public func validate() throws {
        guard (0...RemoteHostMessageCodec.maximumDisplays).contains(coveredDisplays),
            reason.map({ !$0.isEmpty && $0.utf8.count <= 64 }) ?? true,
            requestId.map({ $0 <= RemoteInputEpoch.maximumSafeInteger }) ?? true,
            screen.rawValue.utf8.count <= 32
        else {
            throw RemoteWireError.invalidValue
        }
    }
}

extension RemoteInputEvent {
    public static func privacySet(
        sequence: UInt64,
        generation: String,
        settings: RemotePrivacySettings
    ) -> Self {
        Self(
            kind: .privacySet,
            sequence: sequence,
            generation: generation,
            deltaX: nil,
            deltaY: nil,
            positionX: nil,
            positionY: nil,
            button: nil,
            isDown: true,
            pressedKeys: [],
            pressedButtons: [],
            text: settings.encodedText()
        )
    }

    /// Decoded settings of a `privacySet` event.
    public var privacySettings: RemotePrivacySettings? {
        guard kind == .privacySet else { return nil }
        return RemotePrivacySettings.decode(text)
    }
}

private extension JSONEncoder {
    static let sortedKeys: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }()
}
