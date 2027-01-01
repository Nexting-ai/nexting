import Foundation

public struct RemoteInputKind: RawRepresentable, Codable, Equatable, Hashable, Sendable {
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let pointerMove = Self(rawValue: "pointer.move")
    public static let pointerAbsolute = Self(rawValue: "pointer.absolute")
    public static let button = Self(rawValue: "pointer.button")
    public static let keyboard = Self(rawValue: "keyboard.key")
    public static let text = Self(rawValue: "keyboard.text")
    public static let scroll = Self(rawValue: "pointer.scroll")
    public static let agentBind = Self(rawValue: "agent.bind")
    public static let agentResolve = Self(rawValue: "agent.resolve")
    public static let agentObserve = Self(rawValue: "agent.observe")
    public static let selectDisplay = Self(rawValue: "display.select")
    public static let displayPresented = Self(rawValue: "display.presented")
    public static let clipboardMetadata = Self(rawValue: "clipboard.metadata")
    public static let releasedState = Self(rawValue: "input.releasedState")
    public static let unlockRequest = Self(rawValue: "security.unlock.request")
    public static let unlockCredential = Self(rawValue: "security.unlock.credential")
    public static let privacySet = Self(rawValue: "security.privacy.set")

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        rawValue = try container.decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct RemotePointerButton: RawRepresentable, Codable, Equatable, Hashable, Sendable {
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let left = Self(rawValue: "left")
    public static let right = Self(rawValue: "right")
    public static let middle = Self(rawValue: "middle")

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        rawValue = try container.decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct RemoteKeyModifiers:
    OptionSet, Codable, Equatable, Hashable, Sendable
{
    public let rawValue: UInt16

    public init(rawValue: UInt16) {
        self.rawValue = rawValue
    }

    public static let shift = Self(rawValue: 1 << 0)
    public static let control = Self(rawValue: 1 << 1)
    public static let option = Self(rawValue: 1 << 2)
    public static let command = Self(rawValue: 1 << 3)
    public static let capsLock = Self(rawValue: 1 << 4)
    public static let function = Self(rawValue: 1 << 5)
}

/// macOS virtual key codes (Carbon kVK_*) shared by the iOS keyboard bridge
/// and the capsule system actions — single source of truth so a remapping
/// fix can't drift between call sites.
public enum RemoteMacKeyCode {
    public static let d: UInt16 = 2
    public static let returnKey: UInt16 = 36
    public static let tab: UInt16 = 48
    public static let space: UInt16 = 49
    public static let delete: UInt16 = 51
    public static let escape: UInt16 = 53
    public static let command: UInt16 = 55
    public static let shift: UInt16 = 56
    public static let option: UInt16 = 58
    public static let control: UInt16 = 59
    public static let f1: UInt16 = 122
    public static let f2: UInt16 = 120
    public static let f3: UInt16 = 99
    public static let f4: UInt16 = 118
    public static let f5: UInt16 = 96
    public static let f6: UInt16 = 97
    public static let f7: UInt16 = 98
    public static let f8: UInt16 = 100
    public static let f9: UInt16 = 101
    public static let f10: UInt16 = 109
    public static let f11: UInt16 = 103
    public static let f12: UInt16 = 111
    public static let f13: UInt16 = 105
    public static let f14: UInt16 = 107
    public static let f15: UInt16 = 113
    public static let capsLock: UInt16 = 57
    public static let help: UInt16 = 114
    public static let home: UInt16 = 115
    public static let pageUp: UInt16 = 116
    public static let forwardDelete: UInt16 = 117
    public static let end: UInt16 = 119
    public static let pageDown: UInt16 = 121
    public static let leftArrow: UInt16 = 123
    public static let rightArrow: UInt16 = 124
    public static let downArrow: UInt16 = 125
    public static let upArrow: UInt16 = 126

    public static func functionKey(_ index: Int) -> UInt16 {
        switch index {
        case 1: f1
        case 2: f2
        case 3: f3
        case 4: f4
        case 5: f5
        case 6: f6
        case 7: f7
        case 8: f8
        case 9: f9
        case 10: f10
        case 11: f11
        case 12: f12
        default: f1
        }
    }
}

public struct RemoteClipboardMetadata: Codable, Equatable, Sendable {
    public let changeId: String
    public let uniformType: String
    public let byteCount: Int
    public let sha256: String

    public init(
        changeId: String,
        uniformType: String,
        byteCount: Int,
        sha256: String
    ) {
        self.changeId = changeId
        self.uniformType = uniformType
        self.byteCount = byteCount
        self.sha256 = sha256
    }
}

public enum RemoteInputEpoch {
    /// JSON numbers must remain exactly representable in every relay/runtime.
    public static let maximumSafeInteger: UInt64 = 9_007_199_254_740_991
}

public struct RemoteInputEvent: Codable, Equatable, Sendable {
    public let kind: RemoteInputKind
    public let sequence: UInt64
    public let generation: String?
    public let inputEpoch: UInt64?
    public let deltaX: Double?
    public let deltaY: Double?
    /// Explicit pixels bypass the legacy on-screen wheel step convention.
    public let scrollUnit: String?
    public let positionX: Double?
    public let positionY: Double?
    public let motionX: Double?
    public let motionY: Double?
    public let normalizedX: Double?
    public let normalizedY: Double?
    public let button: RemotePointerButton?
    public let isDown: Bool?
    public let pressedKeys: [String]
    public let pressedButtons: [RemotePointerButton]
    public let keyCode: UInt16?
    public let text: String?
    public let modifiers: RemoteKeyModifiers
    public let displayId: String?
    public let frameMarkerToken: UInt32?
    public let clipboard: RemoteClipboardMetadata?
    public let clickCount: UInt8?
    /// Dense per-epoch order of control-channel input. Present only after the
    /// host announced `input.redundant.v1`; duplicates share the same value.
    public let orderSequence: UInt64?

    public init(
        kind: RemoteInputKind,
        sequence: UInt64,
        generation: String?,
        deltaX: Double?,
        deltaY: Double?,
        positionX: Double?,
        positionY: Double?,
        button: RemotePointerButton?,
        isDown: Bool?,
        pressedKeys: [String],
        pressedButtons: [RemotePointerButton],
        keyCode: UInt16? = nil,
        text: String? = nil,
        modifiers: RemoteKeyModifiers = [],
        displayId: String? = nil,
        frameMarkerToken: UInt32? = nil,
        clipboard: RemoteClipboardMetadata? = nil,
        inputEpoch: UInt64? = nil,
        motionX: Double? = nil,
        motionY: Double? = nil,
        normalizedX: Double? = nil,
        normalizedY: Double? = nil,
        scrollUnit: String? = nil,
        clickCount: UInt8? = nil,
        orderSequence: UInt64? = nil
    ) {
        self.kind = kind
        self.orderSequence = orderSequence
        self.sequence = sequence
        self.generation = generation
        self.inputEpoch = inputEpoch
        self.deltaX = deltaX
        self.deltaY = deltaY
        self.scrollUnit = scrollUnit
        self.positionX = positionX
        self.positionY = positionY
        self.motionX = motionX
        self.motionY = motionY
        self.normalizedX = normalizedX
        self.normalizedY = normalizedY
        self.clickCount = clickCount
        self.button = button
        self.isDown = isDown
        self.pressedKeys = pressedKeys
        self.pressedButtons = pressedButtons
        self.keyCode = keyCode
        self.text = text
        self.modifiers = modifiers
        self.displayId = displayId
        self.frameMarkerToken = frameMarkerToken
        self.clipboard = clipboard
    }

    public func stamped(inputEpoch: UInt64) -> Self {
        copy(inputEpoch: inputEpoch, orderSequence: orderSequence)
    }

    public func withOrderSequence(_ orderSequence: UInt64?) -> Self {
        copy(inputEpoch: inputEpoch, orderSequence: orderSequence)
    }

    private func copy(inputEpoch: UInt64?, orderSequence: UInt64?) -> Self {
        Self(
            kind: kind,
            sequence: sequence,
            generation: generation,
            deltaX: deltaX,
            deltaY: deltaY,
            positionX: positionX,
            positionY: positionY,
            button: button,
            isDown: isDown,
            pressedKeys: pressedKeys,
            pressedButtons: pressedButtons,
            keyCode: keyCode,
            text: text,
            modifiers: modifiers,
            displayId: displayId,
            frameMarkerToken: frameMarkerToken,
            clipboard: clipboard,
            inputEpoch: inputEpoch,
            motionX: motionX,
            motionY: motionY,
            normalizedX: normalizedX,
            normalizedY: normalizedY,
            scrollUnit: scrollUnit,
            clickCount: clickCount,
            orderSequence: orderSequence
        )
    }

    public var isReliable: Bool {
        kind != .pointerMove && kind != .pointerAbsolute && kind != .scroll
    }

    public static func pointerMove(
        sequence: UInt64,
        dx: Double,
        dy: Double,
        motionX: Double? = nil,
        motionY: Double? = nil,
        pressedButtons: [RemotePointerButton] = [],
        clickCount: UInt8? = nil
    ) -> Self {
        Self(
            kind: .pointerMove,
            sequence: sequence,
            generation: nil,
            deltaX: dx,
            deltaY: dy,
            positionX: nil,
            positionY: nil,
            button: nil,
            isDown: nil,
            pressedKeys: [],
            pressedButtons: pressedButtons,
            motionX: motionX,
            motionY: motionY,
            clickCount: clickCount
        )
    }

    public static func pointerAbsolute(
        sequence: UInt64,
        x: Double,
        y: Double,
        normalizedX: Double? = nil,
        normalizedY: Double? = nil,
        pressedButtons: [RemotePointerButton] = [],
        clickCount: UInt8? = nil
    ) -> Self {
        Self(
            kind: .pointerAbsolute,
            sequence: sequence,
            generation: nil,
            deltaX: nil,
            deltaY: nil,
            positionX: x,
            positionY: y,
            button: nil,
            isDown: nil,
            pressedKeys: [],
            pressedButtons: pressedButtons,
            normalizedX: normalizedX,
            normalizedY: normalizedY,
            clickCount: clickCount
        )
    }

    public static func button(
        sequence: UInt64,
        button: RemotePointerButton,
        isDown: Bool,
        positionX: Double? = nil,
        positionY: Double? = nil,
        normalizedX: Double? = nil,
        normalizedY: Double? = nil,
        clickCount: UInt8? = nil
    ) -> Self {
        Self(
            kind: .button,
            sequence: sequence,
            generation: nil,
            deltaX: nil,
            deltaY: nil,
            positionX: positionX,
            positionY: positionY,
            button: button,
            isDown: isDown,
            pressedKeys: [],
            pressedButtons: [],
            normalizedX: normalizedX,
            normalizedY: normalizedY,
            clickCount: clickCount
        )
    }

    public static func releasedStateSnapshot(
        sequence: UInt64,
        generation: String
    ) -> Self {
        Self(
            kind: .releasedState,
            sequence: sequence,
            generation: generation,
            deltaX: nil,
            deltaY: nil,
            positionX: nil,
            positionY: nil,
            button: nil,
            isDown: nil,
            pressedKeys: [],
            pressedButtons: []
        )
    }

    public static func keyboard(
        sequence: UInt64,
        keyCode: UInt16,
        modifiers: RemoteKeyModifiers = [],
        isDown: Bool
    ) -> Self {
        Self(
            kind: .keyboard,
            sequence: sequence,
            generation: nil,
            deltaX: nil,
            deltaY: nil,
            positionX: nil,
            positionY: nil,
            button: nil,
            isDown: isDown,
            pressedKeys: [],
            pressedButtons: [],
            keyCode: keyCode,
            modifiers: modifiers
        )
    }

    public static func text(
        sequence: UInt64,
        text: String
    ) -> Self {
        Self(
            kind: .text,
            sequence: sequence,
            generation: nil,
            deltaX: nil,
            deltaY: nil,
            positionX: nil,
            positionY: nil,
            button: nil,
            isDown: nil,
            pressedKeys: [],
            pressedButtons: [],
            text: text
        )
    }

    public static func scroll(
        sequence: UInt64,
        dx: Double,
        dy: Double,
        unit: String? = nil
    ) -> Self {
        Self(
            kind: .scroll,
            sequence: sequence,
            generation: nil,
            deltaX: dx,
            deltaY: dy,
            positionX: nil,
            positionY: nil,
            button: nil,
            isDown: nil,
            pressedKeys: [],
            pressedButtons: [],
            scrollUnit: unit
        )
    }

    public static func selectDisplay(
        sequence: UInt64,
        displayId: String
    ) -> Self {
        Self(
            kind: .selectDisplay,
            sequence: sequence,
            generation: nil,
            deltaX: nil,
            deltaY: nil,
            positionX: nil,
            positionY: nil,
            button: nil,
            isDown: nil,
            pressedKeys: [],
            pressedButtons: [],
            displayId: displayId
        )
    }

    public static func displayPresented(
        sequence: UInt64,
        frameMarkerToken: UInt32
    ) -> Self {
        Self(
            kind: .displayPresented,
            sequence: sequence,
            generation: nil,
            deltaX: nil,
            deltaY: nil,
            positionX: nil,
            positionY: nil,
            button: nil,
            isDown: nil,
            pressedKeys: [],
            pressedButtons: [],
            frameMarkerToken: frameMarkerToken
        )
    }

    public static func clipboardMetadata(
        sequence: UInt64,
        metadata: RemoteClipboardMetadata
    ) -> Self {
        Self(
            kind: .clipboardMetadata,
            sequence: sequence,
            generation: nil,
            deltaX: nil,
            deltaY: nil,
            positionX: nil,
            positionY: nil,
            button: nil,
            isDown: nil,
            pressedKeys: [],
            pressedButtons: [],
            clipboard: metadata
        )
    }

    public static func unlockRequest(
        sequence: UInt64,
        generation: String
    ) -> Self {
        Self(
            kind: .unlockRequest,
            sequence: sequence,
            generation: generation,
            deltaX: nil,
            deltaY: nil,
            positionX: nil,
            positionY: nil,
            button: nil,
            isDown: true,
            pressedKeys: [],
            pressedButtons: []
        )
    }

    public static func unlockCredential(
        sequence: UInt64,
        generation: String,
        credential: String
    ) -> Self {
        Self(
            kind: .unlockCredential,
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
            text: credential
        )
    }

    public func validate() throws {
        let coordinates = [
            deltaX,
            deltaY,
            positionX,
            positionY,
            motionX,
            motionY,
            normalizedX,
            normalizedY,
        ].compactMap { $0 }
        guard (scrollUnit == nil || (kind == .scroll && scrollUnit == "pixel")),
            coordinates.allSatisfy(\.isFinite),
            (motionX == nil) == (motionY == nil),
            (normalizedX == nil) == (normalizedY == nil),
            normalizedX.map({ (0...1).contains($0) }) ?? true,
            normalizedY.map({ (0...1).contains($0) }) ?? true,
            generation?.utf8.count ?? 0 <= 64,
            inputEpoch.map({ $0 <= RemoteInputEpoch.maximumSafeInteger })
                ?? true,
            pressedKeys.count <= 32,
            pressedButtons.count <= 8,
            clickCount.map({ (1...3).contains(Int($0)) }) ?? true,
            orderSequence.map({
                (1...RemoteInputEpoch.maximumSafeInteger).contains($0)
            }) ?? true,
            orderSequence == nil || inputEpoch != nil
        else {
            throw RemoteWireError.invalidValue
        }
        guard clickCount == nil || kind == .button else {
            throw RemoteWireError.invalidValue
        }

        switch kind.rawValue {
        case RemoteInputKind.agentResolve.rawValue:
            guard RemoteAgentResolveRequest.requestId(in: text) != nil,
                  let displayId, !displayId.isEmpty, displayId.utf8.count <= 256
            else { throw RemoteWireError.invalidValue }
        case RemoteInputKind.agentBind.rawValue:
            guard RemoteAgentBindingRequest.decode(text) != nil, isDown == true,
                  let displayId, !displayId.isEmpty, displayId.utf8.count <= 256
            else { throw RemoteWireError.invalidValue }
        case RemoteInputKind.agentObserve.rawValue:
            guard isDown != nil else { throw RemoteWireError.invalidValue }
        case RemoteInputKind.pointerMove.rawValue:
            guard deltaX != nil,
                deltaY != nil,
                normalizedX == nil,
                normalizedY == nil
            else {
                throw RemoteWireError.invalidValue
            }
        case RemoteInputKind.pointerAbsolute.rawValue:
            guard positionX != nil,
                positionY != nil,
                motionX == nil,
                motionY == nil
            else {
                throw RemoteWireError.invalidValue
            }
        case RemoteInputKind.button.rawValue:
            guard
                button != nil,
                isDown != nil,
                (positionX == nil) == (positionY == nil),
                (positionX != nil) || normalizedX == nil
            else {
                throw RemoteWireError.invalidValue
            }
        case RemoteInputKind.keyboard.rawValue:
            guard keyCode != nil, isDown != nil else {
                throw RemoteWireError.invalidValue
            }
        case RemoteInputKind.text.rawValue:
            guard let text, !text.isEmpty else {
                throw RemoteWireError.invalidValue
            }
            if text.utf8.count > 4_096 {
                throw RemoteWireError.messageTooLarge
            }
        case RemoteInputKind.scroll.rawValue:
            guard deltaX != nil, deltaY != nil else {
                throw RemoteWireError.invalidValue
            }
        case RemoteInputKind.selectDisplay.rawValue:
            if displayId?.utf8.count ?? 0 > RemoteInputCodec.maximumBytes {
                throw RemoteWireError.messageTooLarge
            }
            guard let displayId,
                !displayId.isEmpty,
                displayId.utf8.count <= 256
            else {
                throw RemoteWireError.invalidValue
            }
        case RemoteInputKind.displayPresented.rawValue:
            guard frameMarkerToken != nil else {
                throw RemoteWireError.invalidValue
            }
        case RemoteInputKind.clipboardMetadata.rawValue:
            guard let clipboard,
                !clipboard.changeId.isEmpty,
                clipboard.changeId.utf8.count <= 128,
                !clipboard.uniformType.isEmpty,
                clipboard.uniformType.utf8.count <= 256,
                (0...16_777_216).contains(clipboard.byteCount),
                clipboard.sha256.count == 64,
                clipboard.sha256.allSatisfy({ $0.isHexDigit })
            else {
                throw RemoteWireError.invalidValue
            }
        case RemoteInputKind.releasedState.rawValue:
            guard let generation, !generation.isEmpty else {
                throw RemoteWireError.invalidValue
            }
        case RemoteInputKind.unlockRequest.rawValue:
            guard let generation, !generation.isEmpty, isDown == true,
                deltaX == nil, deltaY == nil,
                positionX == nil, positionY == nil,
                motionX == nil, motionY == nil,
                normalizedX == nil, normalizedY == nil,
                button == nil, keyCode == nil, text == nil,
                modifiers.isEmpty, displayId == nil,
                frameMarkerToken == nil, clipboard == nil,
                pressedKeys.isEmpty, pressedButtons.isEmpty
            else {
                throw RemoteWireError.invalidValue
            }
        case RemoteInputKind.unlockCredential.rawValue:
            guard let generation, !generation.isEmpty, isDown == true,
                let text, !text.isEmpty, !text.utf8.contains(0),
                deltaX == nil, deltaY == nil,
                positionX == nil, positionY == nil,
                motionX == nil, motionY == nil,
                normalizedX == nil, normalizedY == nil,
                button == nil, keyCode == nil,
                modifiers.isEmpty, displayId == nil,
                frameMarkerToken == nil, clipboard == nil,
                pressedKeys.isEmpty, pressedButtons.isEmpty
            else {
                throw RemoteWireError.invalidValue
            }
            if text.utf8.count > 4_096 {
                throw RemoteWireError.messageTooLarge
            }
        case RemoteInputKind.privacySet.rawValue:
            guard let generation, !generation.isEmpty, isDown == true,
                RemotePrivacySettings.decode(text) != nil,
                deltaX == nil, deltaY == nil,
                positionX == nil, positionY == nil,
                motionX == nil, motionY == nil,
                normalizedX == nil, normalizedY == nil,
                button == nil, keyCode == nil,
                modifiers.isEmpty, displayId == nil,
                frameMarkerToken == nil, clipboard == nil,
                pressedKeys.isEmpty, pressedButtons.isEmpty
            else {
                throw RemoteWireError.invalidValue
            }
        default:
            throw RemoteWireError.invalidValue
        }
    }
}

public struct RemoteControllerInputEpochState: Sendable {
    public private(set) var expectedInputEpoch: UInt64 = 0
    public private(set) var activeInputEpoch: UInt64?
    public private(set) var highestHostReadyEpoch: UInt64?
    public private(set) var highestUnavailableEpoch: UInt64?
    private var outageActive = false
    private var hostAdvanceAwaitingDisconnect = false
    private var epochExhausted = false

    public init() {}

    /// The host message and controlReady can cross on separate transports.
    /// A delayed revocation cannot undo a newer readiness; repeated loss cannot
    /// advance the fence repeatedly. No transport callback can reopen this epoch.
    @discardableResult
    public mutating func acceptControlUnavailable(inputEpoch: UInt64) -> Bool {
        guard inputEpoch <= RemoteInputEpoch.maximumSafeInteger,
            inputEpoch >= (highestHostReadyEpoch ?? 0),
            highestUnavailableEpoch.map({ inputEpoch > $0 }) ?? true
        else {
            return false
        }
        highestUnavailableEpoch = inputEpoch
        activeInputEpoch = nil
        // Permission loss itself advances the host once. Any larger jump
        // already includes an outage whose native callback may still trail
        // this reliable message. Consume that advance once on disconnect;
        // preserve an advance already observed through controlReady, too.
        if !outageActive, inputEpoch > expectedInputEpoch + 1 {
            hostAdvanceAwaitingDisconnect = true
        }
        guard inputEpoch < RemoteInputEpoch.maximumSafeInteger else {
            epochExhausted = true
            return true
        }
        expectedInputEpoch = max(expectedInputEpoch, inputEpoch + 1)
        return true
    }

    @discardableResult
    public mutating func markConnectionLost() -> UInt64 {
        activeInputEpoch = nil
        guard !outageActive else { return expectedInputEpoch }
        outageActive = true

        // Host input.begin is authoritative and its controlReady can outrun the
        // controller engine's disconnected callback. Consume that forward epoch
        // instead of incrementing again and permanently waiting one epoch ahead.
        if hostAdvanceAwaitingDisconnect {
            hostAdvanceAwaitingDisconnect = false
            return expectedInputEpoch
        }

        guard expectedInputEpoch < RemoteInputEpoch.maximumSafeInteger else {
            epochExhausted = true
            return expectedInputEpoch
        }
        expectedInputEpoch += 1
        return expectedInputEpoch
    }

    public mutating func markTransportRecovered() {
        outageActive = false
        hostAdvanceAwaitingDisconnect = false
        guard
            !epochExhausted,
            activeInputEpoch == nil,
            highestHostReadyEpoch == expectedInputEpoch
        else {
            return
        }
        activeInputEpoch = highestHostReadyEpoch
    }

    @discardableResult
    public mutating func acceptControlReady(inputEpoch: UInt64) -> Bool {
        guard
            !epochExhausted,
            inputEpoch <= RemoteInputEpoch.maximumSafeInteger,
            highestUnavailableEpoch.map({ inputEpoch > $0 }) ?? true,
            inputEpoch >= expectedInputEpoch,
            inputEpoch >= (highestHostReadyEpoch ?? 0)
        else {
            return false
        }

        if inputEpoch > expectedInputEpoch {
            expectedInputEpoch = inputEpoch
            if !outageActive {
                hostAdvanceAwaitingDisconnect = true
            }
        }
        highestHostReadyEpoch = inputEpoch
        activeInputEpoch = inputEpoch
        return true
    }

    public func stamp(_ event: RemoteInputEvent) -> RemoteInputEvent? {
        guard let activeInputEpoch else { return nil }
        return event.stamped(inputEpoch: activeInputEpoch)
    }
}

public enum RemoteInputCodec {
    public static let maximumBytes = 65_536

    public static func encode(_ event: RemoteInputEvent) throws -> Data {
        try event.validate()
        let data = try JSONEncoder().encode(event)
        guard data.count <= maximumBytes else {
            throw RemoteWireError.messageTooLarge
        }
        return data
    }

    public static func decode(_ data: Data) throws -> RemoteInputEvent {
        guard data.count <= maximumBytes else {
            throw RemoteWireError.messageTooLarge
        }
        let event = try JSONDecoder().decode(RemoteInputEvent.self, from: data)
        try event.validate()
        return event
    }
}

/// Send failure that reports how many leading events were accepted before the
/// throw, so the caller can requeue exactly the unsent suffix instead of
/// dropping the whole drained batch on transient backpressure.
public struct RemoteInputSendBatchFailure: Error, Sendable {
    public let sentCount: Int
    public let underlying: any Error

    public init(sentCount: Int, underlying: any Error) {
        self.sentCount = sentCount
        self.underlying = underlying
    }
}

public enum RemoteInputSendBatchOperation {
    public static func run(
        events: [RemoteInputEvent],
        canSend: @escaping @Sendable (RemoteInputEvent) async -> Bool,
        send: @escaping @Sendable (RemoteInputEvent) async throws -> Void
    ) async throws {
        var sentCount = 0
        for event in events {
            guard await canSend(event) else { return }
            do {
                try await send(event)
            } catch {
                throw RemoteInputSendBatchFailure(
                    sentCount: sentCount,
                    underlying: error
                )
            }
            sentCount += 1
        }
    }
}

public struct RemoteInputBuffer: Sendable {
    private struct Entry: Sendable {
        let event: RemoteInputEvent
        let queuedAt: ContinuousClock.Instant
    }
    private struct MotionBasis: Equatable, Sendable {
        let inputEpoch: UInt64?
    }
    private let maxReliableEvents: Int
    private let maximumMotionAge: Duration
    private var events: [Entry] = []
    private var motionBasis: MotionBasis?
    private var expiredDX = 0.0
    private var expiredDY = 0.0
    public private(set) var expiredMotionCount = 0

    public init(maxReliableEvents: Int, maximumMotionAge: Duration = .milliseconds(250)) {
        self.maxReliableEvents = max(1, maxReliableEvents)
        self.maximumMotionAge = max(.zero, maximumMotionAge)
    }

    public var isOverReliableCapacity: Bool {
        events.lazy.filter { $0.event.isReliable }.count > maxReliableEvents
    }
    public var isEmpty: Bool { events.isEmpty }
    public var first: RemoteInputEvent? { events.first?.event }

    public mutating func append(_ event: RemoteInputEvent, at now: ContinuousClock.Instant = .now) {
        let basis = MotionBasis(inputEpoch: event.inputEpoch)
        if basis != motionBasis {
            clear(resetMotionBasis: true)
            motionBasis = basis
        }
        // A reliable transition commits preceding motion to its FIFO batch.
        // Expiring that position could move a later click to the wrong spot.
        guard !event.isReliable else {
            events.append(.init(event: event, queuedAt: now))
            return
        }
        expireUncommittedMotion(at: now)
        let boundary = events.lastIndex { $0.event.isReliable }.map { $0 + 1 } ?? 0
        let lastSameKind = (boundary..<events.endIndex).last { events[$0].event.kind == event.kind }
        // Different scroll units are an ordering boundary, never additive.
        let previousIndex = lastSameKind.flatMap { index -> Int? in
            event.kind != .scroll || events[index].event.scrollUnit == event.scrollUnit ? index : nil
        }
        let previous = previousIndex.map { events.remove(at: $0) }
        var merged = event
        // Adjust every future cumulative sample, not a one-shot reset packet
        // that could itself be lost on the disposable channel.
        if event.kind == .pointerMove, expiredDX != 0 || expiredDY != 0 {
            merged = event.summingDelta(
                after: .pointerMove(sequence: 0, dx: 0, dy: 0),
                motionOffsetX: expiredDX, motionOffsetY: expiredDY
            )
        }
        if let previous, event.kind == .pointerMove || event.kind == .scroll {
            merged = merged.summingDelta(after: previous.event)
        }
        events.append(.init(event: merged, queuedAt: previous?.queuedAt ?? now))
    }

    private mutating func discardMotion(_ event: RemoteInputEvent) {
        guard event.kind == .pointerMove else { return }
        expiredDX += event.deltaX ?? 0
        expiredDY += event.deltaY ?? 0
    }

    private mutating func expireUncommittedMotion(at now: ContinuousClock.Instant) {
        let boundary = events.lastIndex { $0.event.isReliable }.map { $0 + 1 } ?? 0
        for index in (boundary..<events.count).reversed() {
            guard now - events[index].queuedAt > maximumMotionAge else { continue }
            discardMotion(events[index].event)
            events.remove(at: index)
            expiredMotionCount += 1
        }
    }

    /// Requeue previously drained events ahead of anything appended since.
    /// The prefix keeps its original order so sequence ordering is preserved.
    /// Requeued entries count as freshly queued for motion expiry — they are
    /// about to be retried, not parked.
    public mutating func prepend(
        contentsOf prefix: [RemoteInputEvent],
        at now: ContinuousClock.Instant = .now
    ) {
        guard !prefix.isEmpty else { return }
        events.insert(
            contentsOf: prefix.map { .init(event: $0, queuedAt: now) },
            at: 0
        )
    }

    /// Keep cumulative offsets through an input pause in the same epoch.
    /// Reset explicitly when creating a new gesture mapper/session.
    public mutating func clear(resetMotionBasis: Bool = false) {
        if resetMotionBasis {
            motionBasis = nil
            expiredDX = 0
            expiredDY = 0
        } else {
            for entry in events { discardMotion(entry.event) }
        }
        events.removeAll(keepingCapacity: true)
    }

    public mutating func drain(at now: ContinuousClock.Instant = .now) -> [RemoteInputEvent] {
        expireUncommittedMotion(at: now)
        defer { events.removeAll(keepingCapacity: true) }
        return events.map(\.event)
    }
}

extension RemoteInputEvent {
    fileprivate func summingDelta(after previous: Self, motionOffsetX: Double = 0, motionOffsetY: Double = 0) -> Self {
        Self(
            kind: kind,
            sequence: sequence,
            generation: generation,
            deltaX: (previous.deltaX ?? 0) + (deltaX ?? 0),
            deltaY: (previous.deltaY ?? 0) + (deltaY ?? 0),
            positionX: positionX,
            positionY: positionY,
            button: button,
            isDown: isDown,
            pressedKeys: pressedKeys,
            pressedButtons: pressedButtons,
            keyCode: keyCode,
            text: text,
            modifiers: modifiers,
            displayId: displayId,
            frameMarkerToken: frameMarkerToken,
            clipboard: clipboard,
            inputEpoch: inputEpoch,
            motionX: motionX.map { $0 - motionOffsetX },
            motionY: motionY.map { $0 - motionOffsetY },
            normalizedX: normalizedX,
            normalizedY: normalizedY,
            scrollUnit: scrollUnit
        )
    }
}
