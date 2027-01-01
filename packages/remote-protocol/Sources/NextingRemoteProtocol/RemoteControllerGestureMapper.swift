import Foundation

public enum RemoteDirectTouchPhase: Sendable {
    case began
    case moved
    case ended
    case cancelled
}

public struct RemoteControllerGestureMapper: Sendable {
    private var sequence: UInt64
    private var primaryPressed = false
    private var motionX: Double = 0
    private var motionY: Double = 0

    public init(initialSequence: UInt64 = 0) {
        sequence = initialSequence
    }

    public mutating func movePointer(dx: Double, dy: Double) -> [RemoteInputEvent] {
        let nextMotionX = motionX + dx
        let nextMotionY = motionY + dy
        guard dx.isFinite,
            dy.isFinite,
            nextMotionX.isFinite,
            nextMotionY.isFinite,
            let sequence = nextSequence()
        else {
            return []
        }
        motionX = nextMotionX
        motionY = nextMotionY
        return [
            .pointerMove(
                sequence: sequence,
                dx: dx,
                dy: dy,
                motionX: motionX,
                motionY: motionY,
                pressedButtons: primaryPressed ? [.left] : []
            )
        ]
    }

    public mutating func tapPrimary(
        x: Double? = nil,
        y: Double? = nil,
        normalizedX: Double? = nil,
        normalizedY: Double? = nil,
        clickCount: UInt8? = nil
    ) -> [RemoteInputEvent] {
        guard !primaryPressed, clickCount.map({ (1...3).contains($0) }) ?? true else { return [] }
        return buttonTap(
            .left,
            x: x,
            y: y,
            normalizedX: normalizedX,
            normalizedY: normalizedY,
            clickCount: clickCount
        )
    }

    public mutating func doubleTapPrimary(
        x: Double? = nil,
        y: Double? = nil,
        normalizedX: Double? = nil,
        normalizedY: Double? = nil
    ) -> [RemoteInputEvent] {
        guard !primaryPressed else { return [] }
        return buttonTap(
            .left,
            x: x,
            y: y,
            normalizedX: normalizedX,
            normalizedY: normalizedY,
            clickCount: 1
        ) + buttonTap(
            .left,
            x: x,
            y: y,
            normalizedX: normalizedX,
            normalizedY: normalizedY,
            clickCount: 2
        )
    }

    public mutating func beginPrimaryDrag(
        x: Double? = nil,
        y: Double? = nil,
        normalizedX: Double? = nil,
        normalizedY: Double? = nil
    ) -> [RemoteInputEvent] {
        guard !primaryPressed, let sequence = nextSequence() else {
            return []
        }
        primaryPressed = true
        return [
            .button(
                sequence: sequence,
                button: .left,
                isDown: true,
                positionX: x,
                positionY: y,
                normalizedX: normalizedX,
                normalizedY: normalizedY
            )
        ]
    }

    public mutating func endPrimaryDrag() -> [RemoteInputEvent] {
        guard primaryPressed, let sequence = nextSequence() else {
            return []
        }
        primaryPressed = false
        return [.button(sequence: sequence, button: .left, isDown: false)]
    }

    public mutating func hoverAbsolute(
        x: Double,
        y: Double,
        normalizedX: Double? = nil,
        normalizedY: Double? = nil
    ) -> [RemoteInputEvent] {
        guard x.isFinite,
            y.isFinite,
            (normalizedX == nil) == (normalizedY == nil),
            normalizedX?.isFinite ?? true,
            normalizedY?.isFinite ?? true,
            let sequence = nextSequence()
        else {
            return []
        }
        return [
            .pointerAbsolute(
                sequence: sequence,
                x: max(0, x),
                y: max(0, y),
                normalizedX: normalizedX.map { min(max($0, 0), 1) },
                normalizedY: normalizedY.map { min(max($0, 0), 1) }
            )
        ]
    }

    public mutating func scroll(dx: Double, dy: Double, unit: String? = nil) -> [RemoteInputEvent] {
        guard dx.isFinite, dy.isFinite, let sequence = nextSequence() else {
            return []
        }
        return [.scroll(sequence: sequence, dx: dx, dy: dy, unit: unit)]
    }

    public mutating func tapSecondary(
        x: Double? = nil,
        y: Double? = nil,
        normalizedX: Double? = nil,
        normalizedY: Double? = nil
    ) -> [RemoteInputEvent] {
        buttonTap(.right, x: x, y: y, normalizedX: normalizedX, normalizedY: normalizedY)
    }

    public mutating func directTouch(
        x: Double,
        y: Double,
        normalizedX: Double? = nil,
        normalizedY: Double? = nil,
        phase: RemoteDirectTouchPhase
    ) -> [RemoteInputEvent] {
        guard x.isFinite,
            y.isFinite,
            (normalizedX == nil) == (normalizedY == nil),
            normalizedX?.isFinite ?? true,
            normalizedY?.isFinite ?? true
        else {
            return []
        }

        let clampedX = max(0, x)
        let clampedY = max(0, y)
        let unitX = normalizedX.map { min(max($0, 0), 1) }
        let unitY = normalizedY.map { min(max($0, 0), 1) }

        switch phase {
        case .began:
            guard !primaryPressed, let sequence = nextSequence() else {
                return []
            }
            primaryPressed = true
            return [
                .button(
                    sequence: sequence,
                    button: .left,
                    isDown: true,
                    positionX: clampedX,
                    positionY: clampedY,
                    normalizedX: unitX,
                    normalizedY: unitY
                )
            ]
        case .moved:
            guard primaryPressed, let sequence = nextSequence() else {
                return []
            }
            return [
                .pointerAbsolute(
                    sequence: sequence,
                    x: clampedX,
                    y: clampedY,
                    normalizedX: unitX,
                    normalizedY: unitY,
                    pressedButtons: [.left]
                )
            ]
        case .ended, .cancelled:
            guard primaryPressed, let sequence = nextSequence() else {
                return []
            }
            primaryPressed = false
            return [
                .button(
                    sequence: sequence,
                    button: .left,
                    isDown: false,
                    positionX: clampedX,
                    positionY: clampedY,
                    normalizedX: unitX,
                    normalizedY: unitY
                )
            ]
        }
    }

    /// Long commits (IME voice dictation) become several `keyboard.text`
    /// events of at most 4 KiB each, split on grapheme boundaries.
    public mutating func committedText(_ text: String) -> [RemoteInputEvent] {
        var events: [RemoteInputEvent] = []
        var piece = ""
        var pieceBytes = 0
        for character in text {
            let bytes = character.utf8.count
            guard bytes <= Self.maxTextBytes else { return [] }
            if pieceBytes + bytes > Self.maxTextBytes {
                guard let sequence = nextSequence() else { return [] }
                events.append(.text(sequence: sequence, text: piece))
                piece = ""
                pieceBytes = 0
            }
            piece.append(character)
            pieceBytes += bytes
        }
        guard !piece.isEmpty, let sequence = nextSequence() else { return events }
        events.append(.text(sequence: sequence, text: piece))
        return events
    }

    private static let maxTextBytes = 4_096

    public mutating func selectDisplay(
        displayId: String
    ) -> [RemoteInputEvent] {
        guard !displayId.isEmpty,
            displayId.utf8.count <= 256,
            let sequence = nextSequence()
        else {
            return []
        }
        return [.selectDisplay(sequence: sequence, displayId: displayId)]
    }

    public mutating func displayPresented(
        frameMarkerToken: UInt32
    ) -> [RemoteInputEvent] {
        guard let sequence = nextSequence() else { return [] }
        return [
            .displayPresented(
                sequence: sequence,
                frameMarkerToken: frameMarkerToken
            )
        ]
    }

    public mutating func physicalKey(
        keyCode: UInt16,
        modifiers: RemoteKeyModifiers = [],
        isDown: Bool
    ) -> [RemoteInputEvent] {
        guard let sequence = nextSequence() else { return [] }
        return [
            .keyboard(
                sequence: sequence,
                keyCode: keyCode,
                modifiers: modifiers,
                isDown: isDown
            )
        ]
    }

    public mutating func cancel(generation: String) -> [RemoteInputEvent] {
        var events = endPrimaryDrag()
        guard !generation.isEmpty, let sequence = nextSequence() else {
            return events
        }
        events.append(
            .releasedStateSnapshot(
                sequence: sequence,
                generation: generation
            )
        )
        return events
    }

    private mutating func buttonTap(
        _ button: RemotePointerButton,
        x: Double? = nil,
        y: Double? = nil,
        normalizedX: Double? = nil,
        normalizedY: Double? = nil,
        clickCount: UInt8? = nil
    ) -> [RemoteInputEvent] {
        guard let downSequence = nextSequence(),
            let upSequence = nextSequence()
        else {
            return []
        }
        return [
            .button(
                sequence: downSequence,
                button: button,
                isDown: true,
                positionX: x,
                positionY: y,
                normalizedX: normalizedX,
                normalizedY: normalizedY,
                clickCount: clickCount
            ),
            .button(
                sequence: upSequence,
                button: button,
                isDown: false,
                positionX: x,
                positionY: y,
                normalizedX: normalizedX,
                normalizedY: normalizedY,
                clickCount: clickCount
            ),
        ]
    }

    private mutating func nextSequence() -> UInt64? {
        guard sequence < .max else { return nil }
        sequence += 1
        return sequence
    }
}
