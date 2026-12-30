/// How a desktop controller forwards one key press.
///
/// A physical key keeps today's behavior: the host's own input source turns
/// it into characters, and shortcuts reach host apps unchanged. When the
/// controller's own input method (Doubao, Pinyin, Japanese…) is active, the
/// press goes through the controller's IME first and only the committed
/// string is sent as `keyboard.text`; otherwise IME text never leaves the
/// controller.
public enum RemoteControllerKeyRoute: Equatable, Sendable {
    case physical
    case inputMethod
}

public enum RemoteControllerKeyRouting {
    public static func route(
        modifiers: RemoteKeyModifiers,
        inputSourceIsInputMethod: @autoclosure () -> Bool,
        hasMarkedText: Bool
    ) -> RemoteControllerKeyRoute {
        // An open composition owns every key (Return commits, Delete edits,
        // Esc cancels) until the IME finishes it.
        if hasMarkedText { return .inputMethod }
        if !modifiers.isDisjoint(with: [.command, .control]) { return .physical }
        return inputSourceIsInputMethod() ? .inputMethod : .physical
    }
}
