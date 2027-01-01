import Foundation

public struct RemoteHostHotkey: Equatable, Sendable {
    public var keyCode: UInt16
    public var modifiers: RemoteKeyModifiers

    public init(keyCode: UInt16, modifiers: RemoteKeyModifiers) {
        self.keyCode = keyCode
        self.modifiers = modifiers
    }

    /// F3 with the Fn bit — the Mission Control key. ⌃↑ is often remapped
    /// or swallowed; the hardware F3 key is what the Dock listens for.
    public static let missionControl = Self(
        keyCode: RemoteMacKeyCode.f3,
        modifiers: [.function]
    )

    /// F11 with the Fn bit set. Bare F11 is ignored by Mission Control's
    /// Show Desktop hotkey on Macs that treat F-keys as hardware keys.
    public static let showDesktop = Self(
        keyCode: RemoteMacKeyCode.f11,
        modifiers: [.function]
    )

    /// Platform-resolved Mission Control / Task View chord.
    /// macOS uses a single ⌃↑ sequence (sent with explicit Control press/release
    /// instead of stacking F3+Fn and ⌃↑ back-to-back, which double-toggles
    /// Mission Control open and immediately closed). Windows uses Win+Tab.
    public static func missionControl(for platform: RemoteTargetPlatform) -> Self {
        switch platform {
        case .macOS, .unknown:
            return Self(keyCode: RemoteMacKeyCode.upArrow, modifiers: [.control, .function])
        case .linux:
            return Self(keyCode: RemoteMacKeyCode.command, modifiers: [])
        case .windows:
            return Self(keyCode: RemoteMacKeyCode.tab, modifiers: [.command])
        }
    }

    /// Platform-resolved Show Desktop chord (Fn+F11 on macOS, Win+D on Windows).
    public static func showDesktop(for platform: RemoteTargetPlatform) -> Self {
        switch platform {
        case .macOS, .unknown:
            return showDesktop
        case .windows, .linux:
            return Self(keyCode: RemoteMacKeyCode.d, modifiers: [.command])
        }
    }
}
