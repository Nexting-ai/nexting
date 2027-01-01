import Foundation

/// Phone remote keyboard state. The system keyboard opens only from an explicit
/// user request (the keyboard control, or choosing the IME tab in the keyboard
/// header); every system or user dismissal closes the state, and nothing ever
/// re-opens it on its own. Android mirrors these rules in
/// `RemoteKeyboardPresentation.kt`.
public struct RemoteKeyboardPresentation: Equatable, Sendable {
    public private(set) var isOpen = false
    public private(set) var surface: RemoteKeyboardSurface = .ime
    /// Advances only on a user request for the system keyboard. The capture
    /// bridge raises the keyboard when it sees a request it has not handled.
    public private(set) var imeRequest: UInt64 = 0
    private var imeShown = false

    public init() {}

    /// The capture view should own text input right now.
    public var wantsIme: Bool { isOpen && surface == .ime }

    /// The control bar, Agent entry and scroll wheel show only outside typing.
    public var showsFloatingControls: Bool { !isOpen }

    /// The keyboard control in the capsule bar.
    public mutating func toggleFromUser() {
        if isOpen { close() } else { open() }
    }

    public mutating func open() {
        isOpen = true
        surface = .ime
        imeShown = false
        imeRequest &+= 1
    }

    /// The IME / computer-keyboard tabs in the keyboard header.
    public mutating func select(_ value: RemoteKeyboardSurface) {
        guard isOpen, value != surface else { return }
        surface = value
        imeShown = false
        if value == .ime { imeRequest &+= 1 }
    }

    public mutating func close() {
        isOpen = false
        surface = .ime
        imeShown = false
    }

    /// The system keyboard became visible or went away. Hiding after it was
    /// shown (swipe down, back gesture, rotation, another window) closes.
    public mutating func systemKeyboard(visible: Bool) {
        guard wantsIme else { return }
        if visible {
            imeShown = true
        } else if imeShown {
            close()
        }
    }

    /// The capture view lost input focus without the bridge asking for it
    /// (another responder or sheet, removal from the window). `request` is the
    /// activation the focus belonged to; a newer user request is not closed.
    public mutating func captureFocusLost(request: UInt64) {
        guard wantsIme, request == imeRequest else { return }
        close()
    }

    /// The app left the foreground; returning shows the keyboard closed.
    public mutating func leftForeground() {
        close()
    }

    public enum CaptureCommand: Equatable, Sendable {
        case none
        /// Take focus and raise the system keyboard for `request`.
        case focus(request: UInt64)
        case release
    }

    /// Edge-triggered bridge decision: focus only for an unhandled user
    /// request, never because a re-render finds the capture view unfocused.
    public static func captureCommand(
        wantsIme: Bool,
        request: UInt64,
        handledRequest: UInt64,
        captureFocused: Bool
    ) -> CaptureCommand {
        if wantsIme {
            return request != handledRequest ? .focus(request: request) : .none
        }
        return captureFocused ? .release : .none
    }
}
