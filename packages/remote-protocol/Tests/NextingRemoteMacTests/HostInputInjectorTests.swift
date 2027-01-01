#if os(macOS)
    import Foundation
    import NextingRemoteProtocol
    import Testing
    @testable import NextingRemoteMac

    private actor RecordingEventPoster: HostEventPosting {
        private(set) var events: [HostPostedEvent] = []
        private var location = HostPoint(x: 150, y: 150)

        func pointerLocation() async -> HostPoint {
            location
        }

        func setLocation(_ point: HostPoint) {
            location = point
        }

        func post(_ event: HostPostedEvent) async throws {
            events.append(event)
            switch event {
            case .move(let point), .button(_, _, let point), .drag(_, let point):
                location = point
            default:
                break
            }
        }
    }

    private let display = HostDisplayGeometry(
        id: "display-a",
        framePoints: .init(x: 100, y: 50, width: 800, height: 450),
        pixelWidth: 1_600,
        pixelHeight: 900
    )

    @Test
    func rightClickTargetsTheOverlayEvenWhenMotionHasNotArrived() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "current")
        await injector.begin(generation: generation, display: display)
        var mapper = RemoteControllerGestureMapper()
        _ = mapper.movePointer(dx: 500, dy: 400) // Dropped disposable packet.
        let click = mapper.tapSecondary(x: 1200, y: 450, normalizedX: 0.75, normalizedY: 0.5)
        for event in click {
            #expect(try await injector.apply(event, generation: generation))
        }
        let point = HostPoint(x: 700, y: 275)
        #expect(await poster.events == [.move(point), .button(.right, true, point), .button(.right, false, point)])
    }

    @Test
    func inputRequiresActiveMatchingGenerationAndIncreasingSequences() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "current")
        await injector.begin(generation: generation, display: display)

        #expect(
            try await !injector.apply(
                .pointerMove(sequence: 1, dx: 4, dy: 2),
                generation: .init(rawValue: "stale")
            )
        )
        #expect(
            try await injector.apply(
                .pointerMove(sequence: 2, dx: 4, dy: 2),
                generation: generation
            )
        )
        #expect(
            try await !injector.apply(
                .pointerMove(sequence: 1, dx: 99, dy: 99),
                generation: generation
            )
        )
        #expect(await poster.events == [.move(.init(x: 152, y: 151))])
    }

    @Test
    func cumulativeMotionRecoversTravelAfterAnIntermediatePacketIsLost() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        _ = try await injector.apply(
            .pointerMove(
                sequence: 1,
                dx: 5,
                dy: 4,
                motionX: 5,
                motionY: 4
            ),
            generation: generation
        )
        _ = try await injector.apply(
            .pointerMove(
                sequence: 3,
                dx: 2,
                dy: 1,
                motionX: 12,
                motionY: 9
            ),
            generation: generation
        )

        #expect(
            await poster.events == [
                .move(.init(x: 152.5, y: 152)),
                .move(.init(x: 156, y: 154.5)),
            ]
        )
    }

    @Test
    func dragMotionArrivingBeforeMouseDownIsReplayedAfterPress() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        _ = try await injector.apply(
            .pointerMove(
                sequence: 2,
                dx: 30,
                dy: 12,
                motionX: 30,
                motionY: 12,
                pressedButtons: [.left]
            ),
            generation: generation
        )
        #expect(await poster.events.isEmpty)

        _ = try await injector.apply(
            .button(sequence: 1, button: .left, isDown: true),
            generation: generation
        )

        #expect(
            await poster.events == [
                .move(.init(x: 150, y: 150)),
                .button(.left, true, .init(x: 150, y: 150)),
                .drag(.left, .init(x: 165, y: 156)),
            ]
        )
    }

    @Test
    func bufferedDragMotionKeepsTheWholeCumulativePrefix() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        _ = try await injector.apply(
            .pointerMove(
                sequence: 2,
                dx: 5,
                dy: 4,
                motionX: 5,
                motionY: 4,
                pressedButtons: [.left]
            ),
            generation: generation
        )
        _ = try await injector.apply(
            .pointerMove(
                sequence: 3,
                dx: 7,
                dy: 3,
                motionX: 12,
                motionY: 7,
                pressedButtons: [.left]
            ),
            generation: generation
        )
        _ = try await injector.apply(
            .button(sequence: 1, button: .left, isDown: true),
            generation: generation
        )

        #expect(
            await poster.events == [
                .move(.init(x: 150, y: 150)),
                .button(.left, true, .init(x: 150, y: 150)),
                .drag(.left, .init(x: 156, y: 153.5)),
            ]
        )
    }

    @Test
    func directTouchMotionArrivingBeforeMouseDownIsReplayedAfterPress() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        _ = try await injector.apply(
            .pointerAbsolute(
                sequence: 2,
                x: 1_200,
                y: 450,
                pressedButtons: [.left]
            ),
            generation: generation
        )
        #expect(await poster.events.isEmpty)

        _ = try await injector.apply(
            .button(sequence: 1, button: .left, isDown: true),
            generation: generation
        )

        #expect(
            await poster.events == [
                .move(.init(x: 150, y: 150)),
                .button(.left, true, .init(x: 150, y: 150)),
                .drag(.left, .init(x: 700, y: 275)),
            ]
        )
    }

    /// macOS only treats motion as a drag when it arrives as *MouseDragged.
    /// A plain mouseMoved while the button is held cannot move a window,
    /// select text or reorder a list. Hover after release is plain motion.
    @Test
    func heldPrimaryMotionPostsDragEventsUntilRelease() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        for event: RemoteInputEvent in [
            .button(sequence: 1, button: .left, isDown: true),
            .pointerAbsolute(sequence: 2, x: 800, y: 450, pressedButtons: [.left]),
            .button(sequence: 3, button: .left, isDown: false),
            .pointerAbsolute(sequence: 4, x: 1_200, y: 450),
        ] {
            #expect(try await injector.apply(event, generation: generation))
        }

        let start = HostPoint(x: 150, y: 150)
        let end = HostPoint(x: 500, y: 275)
        #expect(
            await poster.events == [
                .move(start),
                .button(.left, true, start),
                .drag(.left, end),
                .button(.left, false, end),
                .move(.init(x: 700, y: 275)),
            ]
        )
    }

    @Test
    func absoluteDragEndsAtReliableReleaseAndIgnoresLateMotion() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "drag")
        await injector.begin(generation: generation, display: display)
        for event: RemoteInputEvent in [
            .button(sequence: 2, button: .left, isDown: true, positionX: 100, positionY: 200),
            .pointerAbsolute(sequence: 1, x: 10, y: 10), // old hover overtaken by the press
            .pointerAbsolute(sequence: 3, x: 400, y: 200, pressedButtons: [.left]),
            .button(sequence: 5, button: .left, isDown: false, positionX: 1200, positionY: 450,
                    normalizedX: 0.75, normalizedY: 0.5),
            .pointerAbsolute(sequence: 4, x: 600, y: 300, pressedButtons: [.left]),
            .pointerAbsolute(sequence: 6, x: 1400, y: 500),
        ] {
            _ = try await injector.apply(event, generation: generation)
        }
        let start = HostPoint(x: 150, y: 150)
        let drop = HostPoint(x: 700, y: 275)
        #expect(await poster.events == [
            .move(start), .button(.left, true, start),
            .drag(.left, .init(x: 300, y: 150)), .drag(.left, drop),
            .button(.left, false, drop), .move(.init(x: 800, y: 300)),
        ])
    }

    @Test
    func positionedButtonDoesNotAdvanceLegacyRelativeMotionCounter() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "relative")
        await injector.begin(generation: generation, display: display)
        _ = try await injector.apply(
            .button(sequence: 90, button: .left, isDown: true, positionX: 100, positionY: 200),
            generation: generation)
        #expect(try await injector.apply(
            .pointerMove(sequence: 1, dx: 20, dy: 10, pressedButtons: [.left]), generation: generation))
        #expect(await poster.events.last == .drag(.left, .init(x: 160, y: 155)))
    }

    @Test
    func heldRelativeTrackpadMotionAlsoPostsDragEvents() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        _ = try await injector.apply(.button(sequence: 1, button: .left, isDown: true), generation: generation)
        _ = try await injector.apply(
            .pointerMove(sequence: 2, dx: 20, dy: 10, pressedButtons: [.left]),
            generation: generation
        )

        #expect(await poster.events.last == .drag(.left, .init(x: 160, y: 155)))
    }

    @Test
    func doubleClickPreservesTheSecondClickCountForQuartz() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)
        var mapper = RemoteControllerGestureMapper()

        for event in mapper.doubleTapPrimary(
            x: 800,
            y: 450,
            normalizedX: 0.5,
            normalizedY: 0.5
        ) {
            _ = try await injector.apply(event, generation: generation)
        }

        #expect(
            await poster.events == [
                .move(.init(x: 500, y: 275)),
                .button(.left, true, .init(x: 500, y: 275)),
                .button(.left, false, .init(x: 500, y: 275)),
                .move(.init(x: 500, y: 275)),
                .buttonClick(.left, true, .init(x: 500, y: 275), 2),
                .buttonClick(.left, false, .init(x: 500, y: 275), 2),
            ]
        )
    }

    @Test
    func thirdClickPreservesCountAcrossBothTransitions() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)
        var mapper = RemoteControllerGestureMapper()
        let point = HostPoint(x: 150, y: 150)
        for count: UInt8 in 1...3 {
            for event in mapper.tapPrimary(clickCount: count) {
                #expect(try await injector.apply(event, generation: generation))
            }
        }
        #expect(await poster.events == [
            .move(point), .button(.left, true, point), .button(.left, false, point),
            .move(point), .buttonClick(.left, true, point, 2), .buttonClick(.left, false, point, 2),
            .move(point), .buttonClick(.left, true, point, 3), .buttonClick(.left, false, point, 3),
        ])
    }

    @Test(arguments: [RemotePointerButton.right, .middle])
    func rightAndMiddleDragBufferMotionUntilTheirPressAndReleaseCleanly(button: RemotePointerButton) async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)
        try await injector.apply(.pointerAbsolute(sequence: 2, x: 400, y: 300, pressedButtons: [button]),
            generation: generation)
        #expect(await poster.events.isEmpty)
        try await injector.apply(.button(sequence: 1, button: button, isDown: true), generation: generation)
        try await injector.apply(.pointerMove(sequence: 3, dx: 20, dy: 0, pressedButtons: [button]),
            generation: generation)
        try await injector.apply(.button(sequence: 4, button: button, isDown: false), generation: generation)
        #expect(await poster.events == [
            .move(.init(x: 150, y: 150)),
            .button(button, true, .init(x: 150, y: 150)),
            .drag(button, .init(x: 300, y: 200)),
            .drag(button, .init(x: 310, y: 200)),
            .button(button, false, .init(x: 310, y: 200)),
        ])
    }

    @Test
    func invalidClickCountNeverReachesThePoster() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        await #expect(
            throws: HostInputError.invalidEvent
        ) {
            _ = try await injector.apply(
                .button(
                    sequence: 1,
                    button: .left,
                    isDown: true,
                    clickCount: 4
                ),
                generation: generation
            )
        }
        #expect(await poster.events.isEmpty)
    }

    @Test
    func beginningInputAgainUsesLegacyDeltaAsTheNewMotionBaseline() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)
        _ = try await injector.apply(
            .pointerMove(
                sequence: 1,
                dx: 2,
                dy: 1,
                motionX: 2,
                motionY: 1
            ),
            generation: generation
        )

        await injector.begin(generation: generation, display: display)
        _ = try await injector.apply(
            .pointerMove(
                sequence: 1,
                dx: 3,
                dy: 4,
                motionX: 1_003,
                motionY: 2_004
            ),
            generation: generation
        )

        #expect(
            await poster.events.suffix(1) == [
                .move(.init(x: 152.5, y: 152.5))
            ]
        )
    }

    @Test
    func absolutePixelsMapIntoTheSelectedDisplayFrame() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        _ = try await injector.apply(
            .pointerAbsolute(sequence: 1, x: 800, y: 450),
            generation: generation
        )

        #expect(await poster.events == [.move(.init(x: 500, y: 275))])
    }

    @Test
    func normalizedPositionWinsOverEncodedPixelDimensions() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        _ = try await injector.apply(
            .pointerAbsolute(
                sequence: 1,
                x: 1,
                y: 1,
                normalizedX: 0.5,
                normalizedY: 0.5
            ),
            generation: generation
        )

        #expect(await poster.events == [.move(.init(x: 500, y: 275))])
    }

    @Test
    func cursorStateReportsTheActualPostInjectionPosition() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)
        _ = try await injector.apply(
            .pointerMove(sequence: 1, dx: 350, dy: 125),
            generation: generation
        )

        let first = await injector.currentCursorState()
        let second = await injector.currentCursorState()

        #expect(first?.sequence == 1)
        #expect(first?.displayId == "display-a")
        #expect(first?.normalizedX == 0.28125)
        #expect(abs((first?.normalizedY ?? 0) - 0.3611111111111111) < 0.0001)
        #expect(first?.logicalWidth == 1_600)
        #expect(first?.logicalHeight == 900)
        #expect(first?.isVisible == true)
        #expect(second?.sequence == 2)
    }

    @Test
    func locatedButtonMovesAndTransitionsAtomicallyAtTheRemotePoint() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        _ = try await injector.apply(
            .button(
                sequence: 1,
                button: .left,
                isDown: true,
                positionX: 800,
                positionY: 450
            ),
            generation: generation
        )

        #expect(
            await poster.events == [
                .move(.init(x: 500, y: 275)),
                .button(.left, true, .init(x: 500, y: 275)),
            ]
        )
    }

    @Test
    func locatedClickWarpsOntoASecondaryDisplayBeforeTheButton() async throws {
        let poster = RecordingEventPoster()
        await poster.setLocation(.init(x: 150, y: 150))
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        let secondary = HostDisplayGeometry(
            id: "display-b",
            framePoints: .init(x: -1_920, y: -150, width: 1_920, height: 1_080),
            pixelWidth: 1_920,
            pixelHeight: 1_080
        )
        await injector.begin(generation: generation, display: secondary)

        _ = try await injector.apply(
            .button(
                sequence: 1,
                button: .left,
                isDown: true,
                positionX: 960,
                positionY: 540,
                normalizedX: 0.5,
                normalizedY: 0.5
            ),
            generation: generation
        )

        #expect(
            await poster.events.suffix(2) == [
                .move(.init(x: -960, y: 390)),
                .button(.left, true, .init(x: -960, y: 390)),
            ]
        )
        #expect(await poster.pointerLocation() == .init(x: -960, y: 390))
    }

    @Test
    func reliableTransitionsReconcileAndReleaseOnStop() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        _ = try await injector.apply(
            .button(sequence: 1, button: .left, isDown: true),
            generation: generation
        )
        _ = try await injector.apply(
            .keyboard(
                sequence: 2,
                keyCode: 0,
                modifiers: [.command],
                isDown: true
            ),
            generation: generation
        )
        _ = try await injector.apply(
            .button(sequence: 3, button: .left, isDown: true),
            generation: generation
        )
        await injector.stop()

        #expect(
            await poster.events == [
                .move(.init(x: 150, y: 150)),
                .button(.left, true, .init(x: 150, y: 150)),
                .key(0, true, [.command]),
                .button(.left, false, .init(x: 150, y: 150)),
                .key(0, false, []),
            ]
        )
    }

    @Test
    func releasedSnapshotReleasesEveryHeldInput() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)
        _ = try await injector.apply(
            .button(sequence: 1, button: .right, isDown: true),
            generation: generation
        )
        _ = try await injector.apply(
            .keyboard(sequence: 2, keyCode: 12, isDown: true),
            generation: generation
        )

        _ = try await injector.apply(
            .releasedStateSnapshot(
                sequence: 3,
                generation: generation.rawValue
            ),
            generation: generation
        )

        #expect(
            await poster.events.suffix(2) == [
                .button(.right, false, .init(x: 150, y: 150)),
                .key(12, false, []),
            ]
        )
    }

    @Test
    func explicitPixelScrollReachesTheSystemPosterWithItsUnit() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)
        let input = RemoteInputEvent.scroll(sequence: 1, dx: 0, dy: 20, unit: "pixel")
        _ = try await injector.apply(try RemoteInputCodec.decode(RemoteInputCodec.encode(input)), generation: generation)
        #expect(await poster.events == [.scroll(dx: 0, dy: 20, unit: "pixel")])
    }

    @Test
    func lostScrollPacketIsMadeUpByTheNextTotalAndRepeatsAddNothing() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)
        func scroll(_ sequence: Int, _ dy: Int, _ total: Int) throws -> RemoteInputEvent {
            try RemoteInputCodec.decode(Data("""
            {"kind":"pointer.scroll","sequence":\(sequence),"deltaX":0,"deltaY":\(dy),"scrollUnit":"pixel",\
            "motionX":0,"motionY":\(total),"pressedKeys":[],"pressedButtons":[],"modifiers":0}
            """.utf8))
        }
        _ = try await injector.apply(try scroll(1, -10, -110), generation: generation)
        // Sequence 2 (-20) was lost; 3 carries its distance.
        _ = try await injector.apply(try scroll(3, -5, -135), generation: generation)
        _ = try await injector.apply(try scroll(4, 0, -135), generation: generation)
        #expect(await poster.events == [
            .scroll(dx: 0, dy: -10, unit: "pixel"),
            .scroll(dx: 0, dy: -25, unit: "pixel"),
        ])
    }

    @Test
    func scrollUsesMotionSequenceWhileKeyboardUsesReliableSequence() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        _ = try await injector.apply(
            .pointerMove(sequence: 100, dx: 1, dy: 1),
            generation: generation
        )
        _ = try await injector.apply(
            .scroll(sequence: 101, dx: 2, dy: -4),
            generation: generation
        )
        _ = try await injector.apply(
            .keyboard(sequence: 2, keyCode: 36, isDown: true),
            generation: generation
        )

        #expect(
            await poster.events.suffix(2) == [
                .scroll(dx: 2, dy: -4),
                .key(36, true, []),
            ]
        )
    }

    @Test
    func committedUnicodeTextUsesTheReliableSequenceLane() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        #expect(
            try await injector.apply(
                .text(sequence: 1, text: "你好 👋"),
                generation: generation
            )
        )
        #expect(
            try await !injector.apply(
                .text(sequence: 1, text: "duplicate"),
                generation: generation
            )
        )

        #expect(await poster.events == [.text("你好 👋")])
    }

    @Test
    func oversizedCommittedTextIsRejectedBeforeInjection() async {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        await #expect(throws: HostInputError.invalidEvent) {
            _ = try await injector.apply(
                .text(
                    sequence: 1,
                    text: String(repeating: "a", count: 4_097)
                ),
                generation: generation
            )
        }
        #expect(await poster.events.isEmpty)
    }

    @Test
    func unsupportedControlEventsCannotPoisonTheReliableSequenceLane() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        do {
            _ = try await injector.apply(
                .selectDisplay(sequence: .max, displayId: "other"),
                generation: generation
            )
            Issue.record("Display selection must be handled by the coordinator")
        } catch {
            #expect(error as? HostInputError == .invalidEvent)
        }
        #expect(
            try await injector.apply(
                .keyboard(sequence: 1, keyCode: 36, isDown: true),
                generation: generation
            )
        )
    }

    @Test
    func beginningOnADisplayWarpsAForeignCursorOntoThatDisplay() async throws {
        let poster = RecordingEventPoster()
        await poster.setLocation(.init(x: 2_000, y: 2_000))
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        #expect(await poster.events == [.move(.init(x: 500, y: 275))])
        #expect(await poster.pointerLocation() == .init(x: 500, y: 275))
    }

    @Test
    func unlocatedClickLandsOnTheActiveDisplayNotAnotherScreen() async throws {
        let poster = RecordingEventPoster()
        await poster.setLocation(.init(x: 2_000, y: 2_000))
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        _ = try await injector.apply(
            .button(sequence: 1, button: .left, isDown: true),
            generation: generation
        )

        #expect(
            await poster.events.suffix(1) == [
                .button(.left, true, .init(x: 500, y: 275))
            ]
        )
    }

    @Test
    func pointerMoveFromAnotherDisplayStartsOnTheActiveDisplay() async throws {
        let poster = RecordingEventPoster()
        await poster.setLocation(.init(x: 2_000, y: 2_000))
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        _ = try await injector.apply(
            .pointerMove(sequence: 1, dx: 10, dy: 0),
            generation: generation
        )

        #expect(
            await poster.events.suffix(1) == [
                .move(.init(x: 505, y: 275))
            ]
        )
    }

    @Test
    func cursorStateHidesThePointerWhileItIsOnAnotherDisplay() async throws {
        let poster = RecordingEventPoster()
        await poster.setLocation(.init(x: 2_000, y: 2_000))
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)
        await poster.setLocation(.init(x: 2_000, y: 2_000))

        let state = await injector.currentCursorState()
        #expect(state?.isVisible == false)
        #expect(state?.displayId == "display-a")
    }

    @Test
    func sequencedMissionControlPreservesControlOnArrowKeyUpWhileHeld() async throws {
        let poster = RecordingEventPoster()
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "generation")
        await injector.begin(generation: generation, display: display)

        for (index, event) in [
            RemoteInputEvent.keyboard(sequence: 1, keyCode: RemoteMacKeyCode.control, modifiers: [.control], isDown: true),
            RemoteInputEvent.keyboard(sequence: 2, keyCode: RemoteMacKeyCode.upArrow, modifiers: [.control, .function], isDown: true),
            RemoteInputEvent.keyboard(sequence: 3, keyCode: RemoteMacKeyCode.upArrow, modifiers: [.control, .function], isDown: false),
            RemoteInputEvent.keyboard(sequence: 4, keyCode: RemoteMacKeyCode.control, modifiers: [], isDown: false),
        ].enumerated() {
            #expect(try await injector.apply(event, generation: generation), "step \(index)")
        }

        #expect(
            await poster.events == [
                .key(RemoteMacKeyCode.control, true, [.control]),
                .key(RemoteMacKeyCode.upArrow, true, [.control, .function]),
                .key(RemoteMacKeyCode.upArrow, false, [.control, .function]),
                .key(RemoteMacKeyCode.control, false, []),
            ]
        )
    }
#endif
