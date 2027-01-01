import Foundation

public enum RemoteKeyboardSurface: String, Equatable, Sendable {
    case ime
    case computer
}

public enum RemoteKeyboardHeaderCopy {
    /// English names the Mac only for a Mac target. "Computer Keyboard" is not
    /// used: on a 375pt phone with paste shown it overlaps the IME tab.
    public static func title(
        for surface: RemoteKeyboardSurface,
        chinese: Bool,
        platform: RemoteTargetPlatform
    ) -> String {
        switch (surface, chinese) {
        case (.ime, true):
            return "输入法"
        case (.ime, false):
            return "IME"
        case (.computer, true):
            return "电脑键盘"
        case (.computer, false):
            switch platform {
            case .macOS: return "Mac Keyboard"
            case .windows, .linux: return "PC Keyboard"
            case .unknown: return "Keyboard"
            }
        }
    }
}

public enum RemoteKeyboardHeaderLayout {
    public static let titleFontSize: Double = 17
    /// 17pt SF Pro Medium (CoreText): "Mac Keyboard" 111.7pt, "PC Keyboard"
    /// 101.1pt, "Keyboard" 74.4pt, "电脑键盘" 67.4pt; "Computer Keyboard" is
    /// 156.8pt and collides with "IME" on a 375pt phone when paste is shown.
    public static let wrappingCellWidth: Double = 108
    public static let minimumHitWidth: Double = 44
    public static let tabSpacing: Double = 24

    public static func estimatedTitleWidth(_ title: String) -> Double {
        title.reduce(0.0) { sum, ch in
            sum + glyphEm(ch) * titleFontSize
        }
    }

    public static func wouldWrap(_ title: String, in width: Double) -> Bool {
        estimatedTitleWidth(title) > width
    }

    private static func glyphEm(_ ch: Character) -> Double {
        if ch == " " { return 0.26 }
        if ch.isASCII { return 0.62 }
        return 0.99
    }
}

public enum RemoteComputerKeyboardPage: String, Equatable, Sendable, CaseIterable {
    case letters
    case functions
}

public struct RemoteComputerKeyboardKey: Equatable, Sendable, Identifiable {
    public var id: String
    public var label: String
    public var shiftLabel: String?
    public var keyCode: UInt16
    public var stickyModifier: RemoteKeyModifiers?
    public var sendsFunctionBit: Bool

    public init(
        id: String,
        label: String,
        shiftLabel: String? = nil,
        keyCode: UInt16,
        stickyModifier: RemoteKeyModifiers? = nil,
        sendsFunctionBit: Bool = false
    ) {
        self.id = id
        self.label = label
        self.shiftLabel = shiftLabel
        self.keyCode = keyCode
        self.stickyModifier = stickyModifier
        self.sendsFunctionBit = sendsFunctionBit
    }

    public var isStickyModifier: Bool { stickyModifier != nil }
}

public struct RemoteComputerKeyboardChordState: Equatable, Sendable {
    public var comboMode = false
    public var modifiers: RemoteKeyModifiers = []

    public init() {}

    public mutating func toggleComboMode() {
        comboMode.toggle()
        if !comboMode {
            modifiers = []
        }
    }

    public mutating func toggleModifier(_ flag: RemoteKeyModifiers) {
        if modifiers.contains(flag) {
            modifiers.remove(flag)
        } else {
            modifiers.insert(flag)
        }
    }

    /// Combo mode keeps Control/Shift/Option/⌘ locked. One-shot mode
    /// applies them to the next character only.
    public mutating func consumeAfterCharacter() {
        if !comboMode {
            modifiers = []
        }
    }
}

public enum RemoteComputerKeyboard {
    public static let modifierKeys: [RemoteComputerKeyboardKey] = [
        .init(id: "ctrl", label: "Control", keyCode: RemoteMacKeyCode.control, stickyModifier: .control),
        .init(id: "shift", label: "Shift", keyCode: RemoteMacKeyCode.shift, stickyModifier: .shift),
        .init(id: "opt", label: "Option", keyCode: RemoteMacKeyCode.option, stickyModifier: .option),
        .init(id: "cmd", label: "⌘", keyCode: RemoteMacKeyCode.command, stickyModifier: .command),
    ]

    /// Keep the shared physical-key protocol; name modifiers for the target.
    public static func modifierKeys(for platform: RemoteTargetPlatform) -> [RemoteComputerKeyboardKey] {
        modifierKeys.map { key in
            var key = key
            if platform != .macOS {
                switch key.id {
                case "ctrl": key.label = "Ctrl"
                case "opt": key.label = "Alt"
                case "cmd": key.label = platform == .windows ? "Win" : "Meta"
                default: break
                }
            }
            return key
        }
    }

    public static let letterPageRows: [[RemoteComputerKeyboardKey]] = [
        [
            symbol("-", "_", 27),
            symbol("=", "+", 24),
            symbol("[", "{", 33),
            symbol("]", "}", 30),
            symbol("\\", "|", 42),
            symbol(";", ":", 41),
            symbol("'", "\"", 39),
            symbol(",", "<", 43),
            symbol(".", ">", 47),
            symbol("/", "?", 44),
        ],
        "1234567890".map(letter),
        "QWERTYUIOP".map(letter),
        "ASDFGHJKL".map(letter) + [
            .init(id: "delete", label: "⌫", keyCode: RemoteMacKeyCode.delete),
        ],
        "ZXCVBNM".map(letter) + [
            .init(id: "space", label: "Space", keyCode: RemoteMacKeyCode.space),
            .init(id: "return", label: "Enter", keyCode: RemoteMacKeyCode.returnKey),
        ],
    ]

    public static let functionPageRows: [[RemoteComputerKeyboardKey]] = [
        [
            .init(id: "esc", label: "Esc", keyCode: RemoteMacKeyCode.escape),
            .init(id: "tab", label: "Tab", keyCode: RemoteMacKeyCode.tab),
            symbol("`", "~", 50),
            .init(id: "f13", label: "F13", keyCode: RemoteMacKeyCode.f13, sendsFunctionBit: true),
            .init(id: "f14", label: "F14", keyCode: RemoteMacKeyCode.f14, sendsFunctionBit: true),
            .init(id: "f15", label: "F15", keyCode: RemoteMacKeyCode.f15, sendsFunctionBit: true),
        ],
        [
            f(1), f(2), f(3),
            .init(id: "ins", label: "Ins", keyCode: RemoteMacKeyCode.help),
            .init(id: "home", label: "Home", keyCode: RemoteMacKeyCode.home),
            .init(id: "pgup", label: "PgUp", keyCode: RemoteMacKeyCode.pageUp),
        ],
        [
            f(4), f(5), f(6),
            // The computer-keyboard Del is the normal Delete action users
            // expect from a text cursor. Forward-delete is not useful at the
            // end of a line and appears to do nothing there.
            .init(id: "fwd-del", label: "Del", keyCode: RemoteMacKeyCode.delete),
            .init(id: "end", label: "End", keyCode: RemoteMacKeyCode.end),
            .init(id: "pgdn", label: "PgDn", keyCode: RemoteMacKeyCode.pageDown),
        ],
        [
            f(7), f(8), f(9),
            .init(id: "caps", label: "Caps", keyCode: RemoteMacKeyCode.capsLock),
            .init(id: "up", label: "▲", keyCode: RemoteMacKeyCode.upArrow),
            .init(id: "blank-up", label: "", keyCode: 0),
        ],
        [
            f(10), f(11), f(12),
            .init(id: "left", label: "◀", keyCode: RemoteMacKeyCode.leftArrow),
            .init(id: "down", label: "▼", keyCode: RemoteMacKeyCode.downArrow),
            .init(id: "right", label: "▶", keyCode: RemoteMacKeyCode.rightArrow),
        ],
    ]

    public static func functionPageRows(for platform: RemoteTargetPlatform) -> [[RemoteComputerKeyboardKey]] {
        functionPageRows.map { row in
            row.map { key in
                var key = key
                if key.id == "ins", platform == .macOS { key.label = "Help" }
                if key.id == "fwd-del", platform == .windows || platform == .linux { key.keyCode = RemoteMacKeyCode.forwardDelete }
                // F13–F15 are real function keys on both hosts. They are not
                // Print Screen / Scroll Lock / Pause in the existing protocol.
                return key
            }
        }
    }

    public static func key(for character: Character) -> RemoteComputerKeyboardKey? {
        if character == "\n" {
            return .init(id: "return", label: "Enter", keyCode: RemoteMacKeyCode.returnKey)
        }
        let lower = String(character).lowercased()
        guard let scalar = lower.first, let keyCode = letterCodes[scalar] else {
            return nil
        }
        return .init(id: lower, label: String(character).uppercased(), keyCode: keyCode)
    }

    private static func letter(_ character: Character) -> RemoteComputerKeyboardKey {
        key(for: character) ?? .init(id: "?", label: "?", keyCode: 0)
    }

    private static func symbol(
        _ label: String,
        _ shift: String,
        _ keyCode: UInt16
    ) -> RemoteComputerKeyboardKey {
        .init(
            id: label,
            label: label,
            shiftLabel: shift,
            keyCode: keyCode
        )
    }

    private static func f(_ index: Int) -> RemoteComputerKeyboardKey {
        .init(
            id: "f\(index)",
            label: "F\(index)",
            keyCode: RemoteMacKeyCode.functionKey(index),
            sendsFunctionBit: true
        )
    }

    private static let letterCodes: [Character: UInt16] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5,
        "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12,
        "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22,
        "5": 23, "9": 25, "7": 26, "8": 28, "0": 29,
        "o": 31, "u": 32, "i": 34, "p": 35, "l": 37,
        "j": 38, "k": 40, "n": 45, "m": 46,
    ]
}
