#if os(macOS)
    import Foundation
    import NextingRemoteProtocol

    /// `eventSourceUserData` stamped on every Agent-injected event ("NXAG"),
    /// so the human-priority tap can tell the Agent's input from a person's.
    public let HostAgentInputMark: Int64 = 0x4E58_4147

    public enum HostAgentActionError: String, Error, Sendable {
        case outsideDisplay = "outside_display"
        case blockedByIndicator = "blocked_by_indicator"
        case invalidAction = "invalid_action"
    }

    public enum HostAgentKeyCodes {
        private static let named: [String: UInt16] = [
            "return": 36, "tab": 48, "escape": 53, "space": 49, "delete": 51, "forwardDelete": 117,
            "up": 126, "down": 125, "left": 123, "right": 124, "home": 115, "end": 119,
            "pageUp": 116, "pageDown": 121,
            "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
            "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
        ]
        /// US-layout punctuation for shortcuts such as command+, (letters and
        /// digits come from `RemoteComputerKeyboard`).
        private static let punctuation: [Character: UInt16] = [
            "-": 27, "=": 24, "[": 33, "]": 30, ";": 41, "'": 39, ",": 43, ".": 47, "/": 44, "\\": 42, "`": 50,
        ]

        public static func code(for key: String) -> UInt16? {
            named[key]
        }

        static func shortcutCode(for character: Character) -> UInt16? {
            if let code = punctuation[character] { return code }
            guard character.isASCII, character.isLetter || character.isNumber else { return nil }
            return RemoteComputerKeyboard.key(for: character)?.keyCode
        }
    }

    /// Picture pixels of one frame → display points → `RemoteInputEvent`s for
    /// `HostInputInjector`. Sequence numbers are monotonic per mapper.
    public struct HostAgentActionMapper: Sendable {
        static let dragSegments = 8
        /// Well under the 4 096-byte `keyboard.text` wire limit.
        static let textChunkBytes = 1_024

        private var sequence: UInt64 = 0

        public init() {}

        public mutating func events(
            for action: AgentControlAction,
            frame: HostAgentFrame,
            display: HostDisplayGeometry
        ) throws -> [RemoteInputEvent] {
            switch action {
            case let .click(x, y, button, count, _):
                let point = try target(x, y, frame: frame, display: display)
                var events = [absolute(point, display: display)]
                let mapped = Self.button(button)
                events += press(mapped, at: point, display: display, clickCount: nil)
                if count >= 2 { events += press(mapped, at: point, display: display, clickCount: 2) }
                return events
            case let .drag(from, to, _):
                let points = try (0...Self.dragSegments).map { step -> HostPoint in
                    let t = Double(step) / Double(Self.dragSegments)
                    return try target(
                        from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, frame: frame, display: display)
                }
                var events = [absolute(points[0], display: display)]
                events.append(button(.left, down: true, at: points[0], display: display, clickCount: nil))
                events += points.dropFirst().map { absolute($0, display: display, pressed: [.left]) }
                events.append(button(.left, down: false, at: points[points.count - 1], display: display, clickCount: nil))
                return events
            case let .scroll(x, y, dx, dy):
                let point = try target(x, y, frame: frame, display: display)
                return [absolute(point, display: display), .scroll(sequence: next(), dx: dx, dy: dy, unit: "pixel")]
            case let .type(text, _):
                return Self.chunks(text).map { .text(sequence: next(), text: $0) }
            case let .key(key, modifiers, _):
                return try keyEvents(key: key, modifiers: modifiers)
            case let .move(x, y):
                return [absolute(try target(x, y, frame: frame, display: display), display: display)]
            case .wait:
                return []
            }
        }

        private mutating func next() -> UInt64 {
            sequence += 1
            return sequence
        }

        private func target(_ x: Double, _ y: Double, frame: HostAgentFrame, display: HostDisplayGeometry) throws -> HostPoint {
            guard x.isFinite, y.isFinite, x >= 0, y >= 0, x < Double(frame.width), y < Double(frame.height) else {
                throw HostAgentActionError.outsideDisplay
            }
            if frame.blockedRects.contains(where: { $0.contains(x: x, y: y) }) {
                throw HostAgentActionError.blockedByIndicator
            }
            let point = HostPoint(
                x: display.framePoints.x + x * frame.pointsPerPixel,
                y: display.framePoints.y + y * frame.pointsPerPixel)
            guard display.contains(point) else { throw HostAgentActionError.outsideDisplay }
            return point
        }

        private func normalized(_ point: HostPoint, display: HostDisplayGeometry) -> (Double, Double) {
            let frame = display.framePoints
            return (
                min(max((point.x - frame.x) / frame.width, 0), 1),
                min(max((point.y - frame.y) / frame.height, 0), 1)
            )
        }

        private mutating func absolute(
            _ point: HostPoint, display: HostDisplayGeometry, pressed: [RemotePointerButton] = []
        ) -> RemoteInputEvent {
            let (nx, ny) = normalized(point, display: display)
            return .pointerAbsolute(
                sequence: next(), x: point.x, y: point.y, normalizedX: nx, normalizedY: ny, pressedButtons: pressed)
        }

        private mutating func button(
            _ button: RemotePointerButton, down: Bool, at point: HostPoint, display: HostDisplayGeometry,
            clickCount: UInt8?
        ) -> RemoteInputEvent {
            let (nx, ny) = normalized(point, display: display)
            return .button(
                sequence: next(), button: button, isDown: down, positionX: point.x, positionY: point.y,
                normalizedX: nx, normalizedY: ny, clickCount: clickCount)
        }

        private mutating func press(
            _ mapped: RemotePointerButton, at point: HostPoint, display: HostDisplayGeometry, clickCount: UInt8?
        ) -> [RemoteInputEvent] {
            [
                button(mapped, down: true, at: point, display: display, clickCount: clickCount),
                button(mapped, down: false, at: point, display: display, clickCount: clickCount),
            ]
        }

        private mutating func keyEvents(key: String, modifiers: [AgentControlModifier]) throws -> [RemoteInputEvent] {
            var flags = Self.flags(modifiers)
            let code: UInt16
            if let named = HostAgentKeyCodes.code(for: key) {
                code = named
            } else if key.count == 1, let character = key.first {
                let shortcut = flags.contains(.command) || flags.contains(.control) || flags.contains(.option)
                guard shortcut else { return [.text(sequence: next(), text: key)] }
                guard let mapped = HostAgentKeyCodes.shortcutCode(for: Character(character.lowercased())) else {
                    throw HostAgentActionError.invalidAction
                }
                if character.isUppercase { flags.insert(.shift) }
                code = mapped
            } else {
                throw HostAgentActionError.invalidAction
            }
            return [
                .keyboard(sequence: next(), keyCode: code, modifiers: flags, isDown: true),
                .keyboard(sequence: next(), keyCode: code, modifiers: [], isDown: false),
            ]
        }

        private static func button(_ button: AgentControlButton) -> RemotePointerButton {
            switch button {
            case .left: .left
            case .right: .right
            case .middle: .middle
            }
        }

        private static func flags(_ modifiers: [AgentControlModifier]) -> RemoteKeyModifiers {
            modifiers.reduce(into: RemoteKeyModifiers()) { flags, modifier in
                switch modifier {
                case .command: flags.insert(.command)
                case .shift: flags.insert(.shift)
                case .option: flags.insert(.option)
                case .control: flags.insert(.control)
                }
            }
        }

        static func chunks(_ text: String) -> [String] {
            var result: [String] = []
            var current = ""
            var bytes = 0
            for character in text {
                let size = String(character).utf8.count
                if bytes + size > textChunkBytes, !current.isEmpty {
                    result.append(current)
                    current = ""
                    bytes = 0
                }
                current.append(character)
                bytes += size
            }
            if !current.isEmpty { result.append(current) }
            return result
        }
    }
#endif
