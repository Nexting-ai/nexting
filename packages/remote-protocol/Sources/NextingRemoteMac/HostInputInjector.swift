#if os(macOS)
    import AppKit
    import CoreGraphics
    import Darwin
    import Foundation
    import NextingRemoteProtocol

    public struct HostPoint: Equatable, Sendable {
        public let x: Double
        public let y: Double

        public init(x: Double, y: Double) {
            self.x = x
            self.y = y
        }
    }

    public struct HostRect: Equatable, Sendable {
        public let x: Double
        public let y: Double
        public let width: Double
        public let height: Double

        public init(
            x: Double,
            y: Double,
            width: Double,
            height: Double
        ) {
            self.x = x
            self.y = y
            self.width = width
            self.height = height
        }
    }

    public struct HostDisplayGeometry: Equatable, Sendable {
        public let id: String
        public let framePoints: HostRect
        public let pixelWidth: Int
        public let pixelHeight: Int

        public init(
            id: String,
            framePoints: HostRect,
            pixelWidth: Int,
            pixelHeight: Int
        ) {
            self.id = id
            self.framePoints = framePoints
            self.pixelWidth = pixelWidth
            self.pixelHeight = pixelHeight
        }

        func absolutePoint(pixelX: Double, pixelY: Double) -> HostPoint? {
            guard
                pixelX.isFinite,
                pixelY.isFinite,
                pixelWidth > 0,
                pixelHeight > 0,
                framePoints.width > 0,
                framePoints.height > 0
            else {
                return nil
            }
            let normalizedX = min(max(pixelX / Double(pixelWidth), 0), 1)
            let normalizedY = min(max(pixelY / Double(pixelHeight), 0), 1)
            return .init(
                x: framePoints.x + normalizedX * framePoints.width,
                y: framePoints.y + normalizedY * framePoints.height
            )
        }

        func absolutePoint(normalizedX: Double, normalizedY: Double) -> HostPoint? {
            guard
                normalizedX.isFinite,
                normalizedY.isFinite,
                (0...1).contains(normalizedX),
                (0...1).contains(normalizedY),
                framePoints.width > 0,
                framePoints.height > 0
            else {
                return nil
            }
            return .init(
                x: framePoints.x + normalizedX * framePoints.width,
                y: framePoints.y + normalizedY * framePoints.height
            )
        }

        func clamped(_ point: HostPoint) -> HostPoint {
            .init(
                x: min(
                    max(point.x, framePoints.x),
                    framePoints.x + framePoints.width
                ),
                y: min(
                    max(point.y, framePoints.y),
                    framePoints.y + framePoints.height
                )
            )
        }

        var center: HostPoint {
            .init(
                x: framePoints.x + framePoints.width / 2,
                y: framePoints.y + framePoints.height / 2
            )
        }

        /// Encoded video pixel delta → this display's point delta.
        func pointDelta(pixelDx: Double, pixelDy: Double) -> HostPoint {
            let width = Double(max(pixelWidth, 1))
            let height = Double(max(pixelHeight, 1))
            return .init(
                x: pixelDx * framePoints.width / width,
                y: pixelDy * framePoints.height / height
            )
        }

        func contains(_ point: HostPoint) -> Bool {
            point.x >= framePoints.x
                && point.x < framePoints.x + framePoints.width
                && point.y >= framePoints.y
                && point.y < framePoints.y + framePoints.height
        }

        func cursorState(
            at point: HostPoint,
            sequence: UInt64
        ) -> RemoteCursorState? {
            guard sequence > 0,
                framePoints.width > 0,
                framePoints.height > 0
            else {
                return nil
            }
            let normalizedX = min(
                max((point.x - framePoints.x) / framePoints.width, 0),
                1
            )
            let normalizedY = min(
                max((point.y - framePoints.y) / framePoints.height, 0),
                1
            )
            return .init(
                sequence: sequence,
                displayId: id,
                normalizedX: normalizedX,
                normalizedY: normalizedY,
                logicalWidth: Double(pixelWidth),
                logicalHeight: Double(pixelHeight),
                isVisible: contains(point),
                kind: RemoteCursorKind.arrow.rawValue
            )
        }
    }

    public enum HostPostedEvent: Equatable, Sendable {
        case move(HostPoint)
        /// Motion while a button is held. Quartz must see *MouseDragged, or
        /// windows, selections and lists treat it as plain hover.
        case drag(RemotePointerButton, HostPoint)
        case button(
            RemotePointerButton,
            Bool,
            HostPoint
        )
        case buttonClick(
            RemotePointerButton,
            Bool,
            HostPoint,
            UInt8
        )
        case scroll(dx: Double, dy: Double, unit: String? = nil)
        case key(UInt16, Bool, RemoteKeyModifiers, isRepeat: Bool = false)
        case text(String)
    }

    public protocol HostEventPosting: Sendable {
        func pointerLocation() async -> HostPoint
        func post(_ event: HostPostedEvent) async throws
    }

    public protocol HostInputSession: Sendable {
        func begin(
            generation: RemoteConnectionGeneration,
            display: HostDisplayGeometry
        ) async
        func authorizeForMicOnly(
            generation: RemoteConnectionGeneration
        ) async
        func apply(
            _ event: RemoteInputEvent,
            generation: RemoteConnectionGeneration
        ) async throws -> Bool
        func currentCursorState() async -> RemoteCursorState?
        func stop() async
    }

    extension HostInputSession {
        public func authorizeForMicOnly(generation: RemoteConnectionGeneration) async {}
        public func currentCursorState() async -> RemoteCursorState? { nil }
    }

    public struct HostInputError: Error, Equatable, Sendable {
        public let code: String

        public static let invalidEvent = Self(
            code: "remote_host_input_invalid_event"
        )
    }

    public actor HostInputInjector: HostInputSession {
        private let poster: any HostEventPosting
        private var generation: RemoteConnectionGeneration?
        private var display: HostDisplayGeometry?
        private var lastMotionSequence: UInt64?
        private var lastMotionTotals: RemotePointerDelta?
        private var scrollTotals = RemoteScrollTotals()
        private var lastReliableSequence: UInt64?
        private var cursorSequence: UInt64 = 0
        private var heldButtons: Set<RemotePointerButton> = []
        private var lastPositionedButtonSequence: UInt64?
        private var lastAbsoluteDrag: [RemotePointerButton: HostPoint] = [:]
        private var heldKeys: Set<UInt16> = []
        private var heldMicKeys: Set<UInt16> = []
        /// Motion uses an unordered channel for responsiveness. A drag's
        /// first sample can therefore arrive before its reliable mouseDown.
        /// Keep the newest cumulative sample until the button is held.
        private var pendingPressedMotion: RemoteInputEvent?

        public init(poster: any HostEventPosting = CGEventPoster()) {
            self.poster = poster
        }

        public func begin(
            generation: RemoteConnectionGeneration,
            display: HostDisplayGeometry
        ) async {
            await releaseHeldInputs()
            self.generation = generation
            self.display = display
            lastMotionSequence = nil
            lastMotionTotals = nil
            scrollTotals.reset()
            lastReliableSequence = nil
            pendingPressedMotion = nil
            _ = await pointerOnDisplay(display)
        }

        /// Authorizes `applyMicHotkey` for a standalone mic-only session without
        /// attaching display geometry or moving the cursor. Leaving `display` as
        /// `nil` keeps general pointer/keyboard `apply(_:generation:)` fail-closed.
        public func authorizeForMicOnly(
            generation: RemoteConnectionGeneration
        ) async {
            await releaseHeldInputs()
            self.generation = generation
            self.display = nil
            lastMotionSequence = nil
            lastMotionTotals = nil
            scrollTotals.reset()
            lastReliableSequence = nil
            pendingPressedMotion = nil
        }

        public func apply(
            _ event: RemoteInputEvent,
            generation: RemoteConnectionGeneration
        ) async throws -> Bool {
            guard
                self.generation == generation,
                let display
            else {
                return false
            }
            do {
                try event.validate()
            } catch {
                throw HostInputError.invalidEvent
            }
            guard isInjectable(event.kind) else {
                throw HostInputError.invalidEvent
            }
            if event.kind == .releasedState,
                event.generation != generation.rawValue
            {
                return false
            }

            let motion =
                event.kind == .pointerMove
                || event.kind == .pointerAbsolute
                || event.kind == .scroll
            if motion {
                // Only absolute positions share the positioned button timeline.
                // Legacy relative motion and scrolling can have their own counter.
                if event.kind == .pointerAbsolute,
                    !isNew(event.sequence, after: lastPositionedButtonSequence)
                {
                    return false
                }
                guard isNew(event.sequence, after: lastMotionSequence) else {
                    return false
                }
                lastMotionSequence = event.sequence
            } else {
                guard isNew(event.sequence, after: lastReliableSequence) else {
                    return false
                }
                lastReliableSequence = event.sequence
            }

            switch event.kind {
            case .pointerMove:
                guard event.deltaX != nil, event.deltaY != nil else {
                    throw HostInputError.invalidEvent
                }
                if shouldBufferPressedMotion(event) {
                    pendingPressedMotion = event
                    return true
                }
                try await applyPointerMove(event, display: display)
            case .pointerAbsolute:
                guard event.positionX != nil, event.positionY != nil else {
                    throw HostInputError.invalidEvent
                }
                if shouldBufferPressedMotion(event) {
                    pendingPressedMotion = event
                    return true
                }
                try await applyPointerAbsolute(event, display: display)
            case .button:
                guard
                    let button = event.button,
                    isKnown(button),
                    let isDown = event.isDown
                else {
                    throw HostInputError.invalidEvent
                }
                let explicitLocation: HostPoint?
                if let x = event.positionX, let y = event.positionY {
                    let absolute: HostPoint?
                    if let normalizedX = event.normalizedX,
                        let normalizedY = event.normalizedY
                    {
                        absolute = display.absolutePoint(
                            normalizedX: normalizedX,
                            normalizedY: normalizedY
                        )
                    } else {
                        absolute = display.absolutePoint(
                            pixelX: x,
                            pixelY: y
                        )
                    }
                    guard let absolute else {
                        throw HostInputError.invalidEvent
                    }
                    explicitLocation = absolute
                } else {
                    explicitLocation = nil
                }
                if !isDown, heldButtons.contains(button),
                    let previous = lastAbsoluteDrag[button],
                    let endpoint = explicitLocation, previous != endpoint
                {
                    // The last disposable sample may be late or lost. Deliver
                    // the reliable endpoint before releasing the held button.
                    try await poster.post(.drag(button, endpoint))
                }
                let shouldPost =
                    isDown
                    ? heldButtons.insert(button).inserted
                    : heldButtons.remove(button) != nil
                if shouldPost {
                    lastAbsoluteDrag[button] = nil
                    if explicitLocation != nil { lastPositionedButtonSequence = event.sequence }
                    let location: HostPoint
                    if let explicitLocation {
                        location = explicitLocation
                    } else {
                        location = await pointerOnDisplay(display)
                    }
                    // Quartz mouseDown on another display is ignored unless
                    // the real cursor is already there. Warp only on press —
                    // a mouseMoved between down and up turns a click into a
                    // drag.
                    if isDown {
                        try await poster.post(.move(location))
                    }
                    let postedButton: HostPostedEvent
                    if let clickCount = event.clickCount, clickCount > 1 {
                        postedButton = .buttonClick(
                            button,
                            isDown,
                            location,
                            clickCount
                        )
                    } else {
                        postedButton = .button(
                            button,
                            isDown,
                            location
                        )
                    }
                    try await poster.post(postedButton)
                    if let pending = pendingPressedMotion,
                        pending.pressedButtons.contains(button)
                    {
                        pendingPressedMotion = nil
                        guard isDown else { return true }
                        if pending.kind == .pointerAbsolute, pending.sequence <= event.sequence { return true }
                        switch pending.kind {
                        case .pointerMove:
                            try await applyPointerMove(
                                pending,
                                display: display,
                                useCumulativeBaseline: true
                            )
                        case .pointerAbsolute:
                            try await applyPointerAbsolute(pending, display: display)
                        default:
                            break
                        }
                    }
                }
            case .keyboard:
                guard
                    let keyCode = event.keyCode,
                    let isDown = event.isDown
                else {
                    throw HostInputError.invalidEvent
                }
                if isDown {
                    // The controller's OS supplies the repeat cadence. Retransmissions
                    // already failed the sequence check above. Keep shortcut edges
                    // single-shot, especially Command-Delete.
                    let repeated = !heldKeys.insert(keyCode).inserted
                    if !repeated || (keyCode == RemoteMacKeyCode.delete && event.modifiers.isEmpty) {
                        try await poster.post(.key(keyCode, true, event.modifiers, isRepeat: repeated))
                    }
                } else if heldKeys.remove(keyCode) != nil {
                    try await poster.post(.key(keyCode, false, heldKeys.isEmpty ? [] : event.modifiers))
                }
            case .text:
                guard let text = event.text else {
                    throw HostInputError.invalidEvent
                }
                try await poster.post(.text(text))
            case .scroll:
                guard event.deltaX != nil, event.deltaY != nil else {
                    throw HostInputError.invalidEvent
                }
                guard let travel = scrollTotals.resolve(event) else { return true }
                try await poster.post(.scroll(dx: travel.dx, dy: travel.dy, unit: event.scrollUnit))
            case .releasedState:
                await releaseHeldInputs()
                lastPositionedButtonSequence = event.sequence
            default:
                throw HostInputError.invalidEvent
            }
            return true
        }

        public func applyMicHotkey(
            keyCode: UInt16,
            modifiers: RemoteKeyModifiers,
            isDown: Bool,
            generation: RemoteConnectionGeneration
        ) async throws -> Bool {
            guard self.generation == generation else {
                return false
            }
            guard keyCode <= RemoteMicCapability.maxKeyCode,
                !RemoteMicHotkeySpec.isDangerousHotkey(
                    keyCode: keyCode,
                    modifiers: modifiers
                )
            else {
                throw HostInputError.invalidEvent
            }
            let shouldPost =
                isDown
                ? heldMicKeys.insert(keyCode).inserted
                : heldMicKeys.remove(keyCode) != nil
            if shouldPost {
                try await poster.post(
                    .key(
                        keyCode,
                        isDown,
                        isDown ? modifiers : []
                    )
                )
            }
            return true
        }

        public func stop() async {
            await releaseHeldInputs()
            generation = nil
            display = nil
            lastMotionSequence = nil
            lastMotionTotals = nil
            scrollTotals.reset()
            lastReliableSequence = nil
            pendingPressedMotion = nil
        }

        public func currentCursorState() async -> RemoteCursorState? {
            guard let display, cursorSequence < .max else { return nil }
            let location = await poster.pointerLocation()
            cursorSequence += 1
            return display.cursorState(
                at: location,
                sequence: cursorSequence
            )
        }

        /// Trackpad clicks and deltas must land on the display the phone is
        /// looking at. A 3-monitor Mac often has the real cursor on another
        /// screen; clamping a far-away point pins it to an edge and the click
        /// never hits the window under the overlay.
        private func pointerOnDisplay(
            _ display: HostDisplayGeometry
        ) async -> HostPoint {
            let current = await poster.pointerLocation()
            guard !display.contains(current) else { return current }
            let origin = display.center
            try? await poster.post(.move(origin))
            return origin
        }

        private func isNew(_ sequence: UInt64, after previous: UInt64?) -> Bool {
            previous.map { sequence > $0 } ?? true
        }

        private func isKnown(_ button: RemotePointerButton) -> Bool {
            button == .left || button == .right || button == .middle
        }

        private func shouldBufferPressedMotion(_ event: RemoteInputEvent) -> Bool {
            event.pressedButtons.contains(where: isKnown)
                && !event.pressedButtons.contains(where: heldButtons.contains)
                && isNew(event.sequence, after: lastReliableSequence)
        }

        private func isInjectable(_ kind: RemoteInputKind) -> Bool {
            kind == .pointerMove
                || kind == .pointerAbsolute
                || kind == .button
                || kind == .keyboard
                || kind == .text
                || kind == .scroll
                || kind == .releasedState
        }

        private func applyPointerMove(
            _ event: RemoteInputEvent,
            display: HostDisplayGeometry,
            useCumulativeBaseline: Bool = false
        ) async throws {
            guard let dx = event.deltaX, let dy = event.deltaY else {
                throw HostInputError.invalidEvent
            }
            let currentTotals: RemotePointerDelta?
            if let motionX = event.motionX, let motionY = event.motionY {
                currentTotals = .init(dx: motionX, dy: motionY)
            } else {
                currentTotals = nil
            }
            let applied: RemotePointerDelta
            if let previous = lastMotionTotals, let currentTotals {
                applied = .init(
                    dx: currentTotals.dx - previous.dx,
                    dy: currentTotals.dy - previous.dy
                )
            } else if useCumulativeBaseline, let currentTotals {
                // The first unordered drag sample may contain all motion
                // accumulated before the reliable mouseDown. Replaying its
                // delta must use the cumulative total, not only its packet
                // delta, or the leading part of the drag disappears.
                applied = currentTotals
            } else {
                applied = .init(dx: dx, dy: dy)
            }
            let current = await pointerOnDisplay(display)
            let mapped = display.pointDelta(
                pixelDx: applied.dx,
                pixelDy: applied.dy
            )
            try await poster.post(
                motion(
                    to: display.clamped(
                        .init(
                            x: current.x + mapped.x,
                            y: current.y + mapped.y
                        )
                    ),
                    pressed: event.pressedButtons
                )
            )
            lastMotionTotals = currentTotals
        }

        private func applyPointerAbsolute(
            _ event: RemoteInputEvent,
            display: HostDisplayGeometry
        ) async throws {
            guard
                let x = event.positionX,
                let y = event.positionY
            else {
                throw HostInputError.invalidEvent
            }
            let point: HostPoint?
            if let normalizedX = event.normalizedX,
                let normalizedY = event.normalizedY
            {
                point = display.absolutePoint(
                    normalizedX: normalizedX,
                    normalizedY: normalizedY
                )
            } else {
                point = display.absolutePoint(pixelX: x, pixelY: y)
            }
            guard let point else { throw HostInputError.invalidEvent }
            let posted = motion(to: point, pressed: event.pressedButtons)
            if case .drag(let button, _) = posted {
                lastAbsoluteDrag[button] = point
            }
            try await poster.post(posted)
        }

        /// Drag only for a button this session actually holds down; a stale
        /// pressed flag after release stays hover.
        private func motion(
            to point: HostPoint,
            pressed: [RemotePointerButton]
        ) -> HostPostedEvent {
            guard !heldButtons.isEmpty,
                let button = pressed.first(where: heldButtons.contains)
            else { return .move(point) }
            return .drag(button, point)
        }

        private func releaseHeldInputs() async {
            pendingPressedMotion = nil
            let location = await poster.pointerLocation()
            for button in heldButtons.sorted(by: {
                $0.rawValue < $1.rawValue
            }) {
                try? await poster.post(.button(button, false, location))
            }
            for key in heldKeys.sorted() {
                try? await poster.post(.key(key, false, []))
            }
            for key in heldMicKeys.sorted() {
                try? await poster.post(.key(key, false, []))
            }
            heldButtons.removeAll()
            lastAbsoluteDrag.removeAll()
            lastPositionedButtonSequence = nil
            heldKeys.removeAll()
            heldMicKeys.removeAll()
        }
    }

    public actor CGEventPoster: HostEventPosting {
        private var cachedDelivery: RemoteLockScreenInputDelivery = .hidTap
        private var cachedDeliveryAt: CFTimeInterval = 0

        private let deliveryOverride: (@Sendable () -> RemoteLockScreenInputDelivery)?
        private let deliver: @Sendable (CGEvent, RemoteLockScreenInputDelivery) -> Void
        /// Stamped into `eventSourceUserData` of every posted event (Agent
        /// control uses `HostAgentInputMark`); nil leaves events untouched.
        private let userDataMark: Int64?

        public init(userDataMark: Int64? = nil) {
            deliveryOverride = nil
            deliver = Self.deliverToSystem
            self.userDataMark = userDataMark
        }

        init(
            userDataMark: Int64? = nil,
            delivery: @escaping @Sendable () -> RemoteLockScreenInputDelivery,
            deliver: @escaping @Sendable (CGEvent, RemoteLockScreenInputDelivery) -> Void
        ) {
            deliveryOverride = delivery
            self.deliver = deliver
            self.userDataMark = userDataMark
        }

        private static func deliverToSystem(
            _ event: CGEvent,
            destination: RemoteLockScreenInputDelivery
        ) {
            switch destination {
            case .loginwindow(let pid): event.postToPid(pid)
            case .hidTap: event.post(tap: .cghidEventTap)
            }
        }

        public func pointerLocation() async -> HostPoint {
            let point = CGEvent(source: nil)?.location ?? .zero
            return .init(x: point.x, y: point.y)
        }

        public func post(_ event: HostPostedEvent) async throws {
            let source = CGEventSource(stateID: .hidSystemState)
            let native: CGEvent?
            switch event {
            case .move(let point):
                warpCursor(to: point)
                native = CGEvent(
                    mouseEventSource: source,
                    mouseType: .mouseMoved,
                    mouseCursorPosition: point.cgPoint,
                    mouseButton: .left
                )
            case .drag(let button, let point):
                // Posting the drag moves the cursor itself. A warp here would
                // reset the HID delta stream mid-drag.
                guard let mapping = mouseMapping(button, phase: .dragged) else {
                    throw HostInputError.invalidEvent
                }
                native = CGEvent(
                    mouseEventSource: source,
                    mouseType: mapping.0,
                    mouseCursorPosition: point.cgPoint,
                    mouseButton: mapping.1
                )
                native?.setIntegerValueField(.mouseEventClickState, value: 1)
            case .button(let button, let isDown, let point):
                guard let mapping = mouseMapping(button, phase: isDown ? .down : .up) else {
                    throw HostInputError.invalidEvent
                }
                warpCursor(to: point)
                native = CGEvent(
                    mouseEventSource: source,
                    mouseType: mapping.0,
                    mouseCursorPosition: point.cgPoint,
                    mouseButton: mapping.1
                )
                native?.setIntegerValueField(.mouseEventClickState, value: 1)
            case .buttonClick(let button, let isDown, let point, let clickCount):
                guard let mapping = mouseMapping(button, phase: isDown ? .down : .up) else {
                    throw HostInputError.invalidEvent
                }
                warpCursor(to: point)
                native = CGEvent(
                    mouseEventSource: source,
                    mouseType: mapping.0,
                    mouseCursorPosition: point.cgPoint,
                    mouseButton: mapping.1
                )
                native?.setIntegerValueField(
                    .mouseEventClickState,
                    value: Int64(clickCount)
                )
            case .scroll(let dx, let dy, let unit):
                let resolved = HostScrollInjectionPolicy.resolved(
                    dx: dx,
                    dy: dy,
                    unit: unit
                )
                native = CGEvent(
                    scrollWheelEvent2Source: source,
                    units: resolved.units == .line ? .line : .pixel,
                    wheelCount: 2,
                    wheel1: clampedInt32(resolved.wheel1),
                    wheel2: clampedInt32(resolved.wheel2),
                    wheel3: 0
                )
            case .key(let keyCode, let isDown, let modifiers, let isRepeat):
                if isDown { HostInjectedKeyLedger.recordKeyDown(keyCode) }
                native = CGEvent(
                    keyboardEventSource: source,
                    virtualKey: CGKeyCode(keyCode),
                    keyDown: isDown
                )
                if isRepeat && isDown {
                    native?.setIntegerValueField(.keyboardEventAutorepeat, value: 1)
                }
                var flags = modifiers.cgFlags
                if let modifierFlag = Self.modifierFlag(for: keyCode) {
                    // Single modifier keys (54...63, e.g. Right Option 61 / Fn 63)
                    // must post `.flagsChanged` with matching CGEventFlags so global
                    // hotkey listeners (Skydive, macOS Dictation, etc.) fire reliably.
                    native?.type = .flagsChanged
                    native?.setIntegerValueField(.keyboardEventKeycode, value: Int64(keyCode))
                    if isDown {
                        flags.insert(modifierFlag)
                    } else {
                        flags.remove(modifierFlag)
                    }
                } else if (RemoteMacKeyCode.leftArrow...RemoteMacKeyCode.upArrow).contains(keyCode) {
                    // Physical Apple arrow keys always carry numeric-pad + secondary-Fn
                    // bits; preserving them lets Dock shortcuts like ⌃↑ (Mission Control)
                    // and ⌃←/→ (Spaces) trigger reliably.
                    flags.insert([.maskNumericPad, .maskSecondaryFn])
                }
                native?.flags = flags
            case .text(let text):
                try postUnicodeText(text, source: source)
                return
            }
            guard let native else {
                throw HostInputError.invalidEvent
            }
            post(native)
        }

        /// CGEvent mouseMoved keeps the cursor on the display it already
        /// occupies. A 3-monitor Mac then delivers later clicks to the old
        /// screen even when the event coordinates are on the viewed one.
        private func warpCursor(to point: HostPoint) {
            let current = CGEvent(source: nil)?.location ?? .zero
            guard abs(current.x - point.x) >= 0.5
                || abs(current.y - point.y) >= 0.5
            else {
                return
            }
            CGWarpMouseCursorPosition(point.cgPoint)
            _ = CGAssociateMouseAndMouseCursorPosition(boolean_t(1))
        }

        private func post(_ event: CGEvent) {
            // A locked loginwindow can receive HID events too. Posting to both
            // routes can duplicate keys, committed text and clicks. Cursor position
            // is already synchronized by warpCursor; deliver each event once.
            if let userDataMark {
                event.setIntegerValueField(.eventSourceUserData, value: userDataMark)
            }
            deliver(event, currentDelivery())
        }

        private func currentDelivery() -> RemoteLockScreenInputDelivery {
            if let deliveryOverride { return deliveryOverride() }
            let now = CFAbsoluteTimeGetCurrent()
            if now - cachedDeliveryAt < 0.4 {
                return cachedDelivery
            }
            let session = CGSessionCopyCurrentDictionary() as? [String: Any]
            let locked = RemoteLockScreenInputPolicy.isScreenLocked(session)
            let pid = RemoteLockScreenInputPolicy.loginwindowProcessIdentifier(
                running: NSRunningApplication
                    .runningApplications(
                        withBundleIdentifier: "com.apple.loginwindow"
                    )
                    .map {
                        (
                            bundleIdentifier: "com.apple.loginwindow",
                            processIdentifier: $0.processIdentifier
                        )
                    }
            )
            let delivery = RemoteLockScreenInputPolicy.delivery(
                locked: locked,
                loginwindowPid: pid
            )
            cachedDelivery = delivery
            cachedDeliveryAt = now
            return delivery
        }

        private func postUnicodeText(
            _ text: String,
            source: CGEventSource?
        ) throws {
            try HostUnicodeKeyboardEvents.post(text, source: source) { post($0) }
        }

        private enum MousePhase { case down, up, dragged }

        private func mouseMapping(
            _ button: RemotePointerButton,
            phase: MousePhase
        ) -> (CGEventType, CGMouseButton)? {
            let types: (CGEventType, CGEventType, CGEventType)
            let native: CGMouseButton
            switch button {
            case .left:
                types = (.leftMouseDown, .leftMouseUp, .leftMouseDragged)
                native = .left
            case .right:
                types = (.rightMouseDown, .rightMouseUp, .rightMouseDragged)
                native = .right
            case .middle:
                types = (.otherMouseDown, .otherMouseUp, .otherMouseDragged)
                native = .center
            default:
                return nil
            }
            switch phase {
            case .down: return (types.0, native)
            case .up: return (types.1, native)
            case .dragged: return (types.2, native)
            }
        }
        private func clampedInt32(_ value: Double) -> Int32 {
            Int32(
                min(
                    max(value.rounded(), Double(Int32.min)),
                    Double(Int32.max)
                )
            )
        }

        static func modifierFlag(for keyCode: UInt16) -> CGEventFlags? {
            switch keyCode {
            case 54, 55: return .maskCommand
            case 56, 60: return .maskShift
            case 57: return .maskAlphaShift
            case 58, 61: return .maskAlternate
            case 59, 62: return .maskControl
            case 63: return .maskSecondaryFn
            default: return nil
            }
        }
    }

    extension HostPoint {
        fileprivate var cgPoint: CGPoint {
            .init(x: x, y: y)
        }
    }

    extension RemoteKeyModifiers {
        fileprivate var cgFlags: CGEventFlags {
            var flags: CGEventFlags = []
            if contains(.shift) { flags.insert(.maskShift) }
            if contains(.control) { flags.insert(.maskControl) }
            if contains(.option) { flags.insert(.maskAlternate) }
            if contains(.command) { flags.insert(.maskCommand) }
            if contains(.capsLock) { flags.insert(.maskAlphaShift) }
            if contains(.function) { flags.insert(.maskSecondaryFn) }
            return flags
        }
    }
#endif
