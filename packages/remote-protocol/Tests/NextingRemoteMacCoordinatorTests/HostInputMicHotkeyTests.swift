#if os(macOS)
    import CoreGraphics
    import Foundation
    import NextingRemoteProtocol
    import Testing
    @testable import NextingRemoteMac

    private actor MicHotkeyRecordingPoster: HostEventPosting {
        private(set) var events: [HostPostedEvent] = []
        func pointerLocation() async -> HostPoint { .init(x: 150, y: 150) }
        func post(_ event: HostPostedEvent) async throws {
            events.append(event)
        }
    }

    private final class CapturedCGEventBox: @unchecked Sendable {
        struct Snapshot: Equatable {
            let type: CGEventType
            let keyCode: Int64
            let flags: CGEventFlags
        }

        private let lock = NSLock()
        private var items: [Snapshot] = []

        func append(_ event: CGEvent) {
            lock.withLock {
                items.append(
                    Snapshot(
                        type: event.type,
                        keyCode: event.getIntegerValueField(.keyboardEventKeycode),
                        flags: event.flags
                    )
                )
            }
        }

        var snapshots: [Snapshot] { lock.withLock { items } }
    }

    struct HostInputMicHotkeyTests {
        @Test
        func cgEventPosterEmitsFlagsChangedForRightOptionAndFnModifierKeys() async throws {
            let captured = CapturedCGEventBox()
            let poster = CGEventPoster(
                delivery: { .hidTap },
                deliver: { event, _ in captured.append(event) }
            )

            // Right Option (61) press & release (even when modifiers arg is empty on press)
            try await poster.post(.key(61, true, []))
            try await poster.post(.key(61, false, [.option]))

            // Fn / Globe (63) press & release
            try await poster.post(.key(63, true, [.function]))
            try await poster.post(.key(63, false, []))

            // Regular non-modifier key (Space = 49) still posts keyDown / keyUp
            try await poster.post(.key(49, true, [.option]))
            try await poster.post(.key(49, false, []))

            let snapshots = captured.snapshots
            #expect(snapshots.count == 6)

            // Right Option down -> flagsChanged + keyCode 61 + maskAlternate set
            #expect(snapshots[0].type == .flagsChanged)
            #expect(snapshots[0].keyCode == 61)
            #expect(snapshots[0].flags.contains(.maskAlternate))

            // Right Option up -> flagsChanged + keyCode 61 + maskAlternate cleared
            #expect(snapshots[1].type == .flagsChanged)
            #expect(snapshots[1].keyCode == 61)
            #expect(!snapshots[1].flags.contains(.maskAlternate))

            // Fn down -> flagsChanged + keyCode 63 + maskSecondaryFn set
            #expect(snapshots[2].type == .flagsChanged)
            #expect(snapshots[2].keyCode == 63)
            #expect(snapshots[2].flags.contains(.maskSecondaryFn))

            // Fn up -> flagsChanged + keyCode 63 + maskSecondaryFn cleared
            #expect(snapshots[3].type == .flagsChanged)
            #expect(snapshots[3].keyCode == 63)
            #expect(!snapshots[3].flags.contains(.maskSecondaryFn))

            // Space -> keyDown / keyUp
            #expect(snapshots[4].type == .keyDown)
            #expect(snapshots[4].keyCode == 49)
            #expect(snapshots[4].flags.contains(.maskAlternate))
            #expect(snapshots[5].type == .keyUp)
            #expect(snapshots[5].keyCode == 49)
        }

        @Test
        func cgEventPosterCoversEveryModifierKeyCode54Through63() async throws {
            let expectedFlags: [(UInt16, CGEventFlags)] = [
                (54, .maskCommand),
                (55, .maskCommand),
                (56, .maskShift),
                (57, .maskAlphaShift),
                (58, .maskAlternate),
                (59, .maskControl),
                (60, .maskShift),
                (61, .maskAlternate),
                (62, .maskControl),
                (63, .maskSecondaryFn),
            ]
            let captured = CapturedCGEventBox()
            let poster = CGEventPoster(
                delivery: { .hidTap },
                deliver: { event, _ in captured.append(event) }
            )

            for (keyCode, _) in expectedFlags {
                try await poster.post(.key(keyCode, true, []))
                try await poster.post(.key(keyCode, false, []))
            }

            let snapshots = captured.snapshots
            #expect(snapshots.count == expectedFlags.count * 2)
            for (index, (keyCode, flag)) in expectedFlags.enumerated() {
                let down = snapshots[index * 2]
                let up = snapshots[index * 2 + 1]
                #expect(down.type == .flagsChanged)
                #expect(down.keyCode == Int64(keyCode))
                #expect(down.flags.contains(flag))
                #expect(up.type == .flagsChanged)
                #expect(up.keyCode == Int64(keyCode))
                #expect(!up.flags.contains(flag))
            }
        }

        @Test
        func heldMicKeysAreReleasedOnStopAndReleasedState() async throws {
            let poster = MicHotkeyRecordingPoster()
            let injector = HostInputInjector(poster: poster)
            let generation = RemoteConnectionGeneration(rawValue: "gen-mic")
            let display = HostDisplayGeometry(
                id: "d1",
                framePoints: .init(x: 0, y: 0, width: 800, height: 600),
                pixelWidth: 800,
                pixelHeight: 600
            )
            await injector.begin(generation: generation, display: display)

            // Press Right Option (61) as mic hotkey
            #expect(
                try await injector.applyMicHotkey(
                    keyCode: 61,
                    modifiers: .option,
                    isDown: true,
                    generation: generation
                )
            )
            // Duplicate down is deduplicated
            #expect(
                try await injector.applyMicHotkey(
                    keyCode: 61,
                    modifiers: .option,
                    isDown: true,
                    generation: generation
                )
            )
            // Stale generation is ignored
            #expect(
                try await !injector.applyMicHotkey(
                    keyCode: 63,
                    modifiers: .function,
                    isDown: true,
                    generation: .init(rawValue: "stale")
                )
            )
            // Dangerous Cmd+Q rejected even at injector layer
            await #expect(throws: HostInputError.invalidEvent) {
                _ = try await injector.applyMicHotkey(
                    keyCode: 12,
                    modifiers: [.command],
                    isDown: true,
                    generation: generation
                )
            }

            // stop() unconditionally releases heldMicKeys
            await injector.stop()
            #expect(
                await poster.events == [
                    .key(61, true, [.option]),
                    .key(61, false, []),
                ]
            )
        }

        @Test
        func authorizeForMicOnlyEnablesHotkeysWhileRejectingGeneralInput() async throws {
            let poster = MicHotkeyRecordingPoster()
            let injector = HostInputInjector(poster: poster)
            let generation = RemoteConnectionGeneration(rawValue: "gen-mic-only")

            await injector.authorizeForMicOnly(generation: generation)

            // Mic hotkey works without display geometry or ScreenCaptureKit.
            #expect(
                try await injector.applyMicHotkey(
                    keyCode: 61,
                    modifiers: .option,
                    isDown: true,
                    generation: generation
                )
            )

            // General pointer/keyboard/text events stay fail-closed (display is nil).
            let pointer = RemoteInputEvent(
                kind: .pointerMove,
                sequence: 1,
                generation: generation.rawValue,
                deltaX: 12,
                deltaY: -4,
                positionX: nil,
                positionY: nil,
                button: nil,
                isDown: nil,
                pressedKeys: [],
                pressedButtons: []
            )
            let key = RemoteInputEvent(
                kind: .keyboard,
                sequence: 2,
                generation: generation.rawValue,
                deltaX: nil,
                deltaY: nil,
                positionX: nil,
                positionY: nil,
                button: nil,
                isDown: true,
                pressedKeys: [],
                pressedButtons: [],
                keyCode: 0
            )
            let text = RemoteInputEvent(
                kind: .text,
                sequence: 3,
                generation: generation.rawValue,
                deltaX: nil,
                deltaY: nil,
                positionX: nil,
                positionY: nil,
                button: nil,
                isDown: nil,
                pressedKeys: [],
                pressedButtons: [],
                text: "hello"
            )
            #expect(try await !injector.apply(pointer, generation: generation))
            #expect(try await !injector.apply(key, generation: generation))
            #expect(try await !injector.apply(text, generation: generation))

            // stop() releases held mic hotkey and revokes generation.
            await injector.stop()
            #expect(
                try await !injector.applyMicHotkey(
                    keyCode: 61,
                    modifiers: .option,
                    isDown: true,
                    generation: generation
                )
            )
            #expect(
                await poster.events == [
                    .key(61, true, [.option]),
                    .key(61, false, []),
                ]
            )
        }
    }
#endif
