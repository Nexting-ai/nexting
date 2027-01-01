import Foundation

/// Session-scoped 「发送」chip above the remote microphone.
///
/// First mic press in this remote session reveals it. Display switch,
/// keyboard, mode, and later voice turns do not hide it. Leaving the
/// remote session clears it. Tap submits Return; the chip stays visible
/// during a display switch but Return waits until input is accepted.
public struct RemoteVoiceSendChromeState: Equatable, Sendable {
    public private(set) var revealed = false

    public init() {}

    public mutating func noteMicPressBegan() {
        revealed = true
    }

    public mutating func noteTextDelivered() {
        revealed = true
    }

    public mutating func noteVoiceReleased() {}

    public mutating func noteDisplaySwitchBegan() {}

    public mutating func noteDisplaySwitchEnded() {}

    public mutating func noteKeyboardPresented() {}

    public mutating func noteInteractionModeChanged() {}

    public mutating func resetForSessionEnd() {
        revealed = false
    }

    public var isVisible: Bool { revealed }
}

public enum RemoteVoiceSendChromePolicy {
    public static let shouldHideOnDisplaySwitch = false
    public static let shouldHideOnSessionEnd = true

    public static func canSubmit(
        visible: Bool,
        canAcceptInput: Bool
    ) -> Bool {
        visible && canAcceptInput
    }
}
