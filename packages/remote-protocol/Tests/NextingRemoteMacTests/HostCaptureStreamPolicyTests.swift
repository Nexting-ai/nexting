#if os(macOS)
    import CoreVideo
    import Foundation
    import Testing

    @testable import NextingRemoteMac

    private func displayCaptureSource() throws -> String {
        let tests = URL(fileURLWithPath: #filePath)
        let source = tests
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent(
                "Sources/NextingRemoteMac/HostDisplayCapture.swift"
            )
        return try String(contentsOf: source, encoding: .utf8)
    }

    @Test
    func displayCaptureUsesTheFullDisplayFilterNotApplicationExclusion() throws {
        let source = try displayCaptureSource()
        // The full display, minus only the registered privacy-cover windows.
        #expect(source.contains("excludingWindows: excludedWindows(in: content)"))
        #expect(source.contains("HostCaptureExclusionRegistry.shared.windowIDs"))
        #expect(!source.contains("excludingApplications:"))
    }

    @Test
    func displayCaptureUsesOpaqueBGRAFrames() throws {
        let source = try displayCaptureSource()
        #expect(source.contains("HostCaptureStreamPolicy.pixelFormat"))
        #expect(source.contains("HostCaptureStreamPolicy.opaqueBackground"))
        #expect(
            !source.contains(
                "kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange"
            )
        )
    }

    @Test
    func captureStreamPolicyKeepsEvenPixelDimensions() {
        #expect(
            HostCaptureStreamPolicy.alignedPixelSize(
                width: 3_024,
                height: 1_964
            ) == (3_024, 1_964)
        )
        #expect(
            HostCaptureStreamPolicy.alignedPixelSize(
                width: 100,
                height: 99
            ) == (100, 98)
        )
        #expect(
            HostCaptureStreamPolicy.pixelFormat
                == kCVPixelFormatType_32BGRA
        )
        #expect(HostCaptureStreamPolicy.queueDepth == 8)
    }

    @Test
    func sessionOutputSizeStaysLockedAcrossDisplaySwitches() {
        let first = HostCaptureStreamPolicy.sessionOutputSize(
            locked: nil,
            nativeWidth: 1_512,
            nativeHeight: 982
        )
        #expect(first == (1_512, 982))
        let second = HostCaptureStreamPolicy.sessionOutputSize(
            locked: first,
            nativeWidth: 1_920,
            nativeHeight: 1_080
        )
        #expect(second == (1_512, 982))
    }

    @Test
    func maxAlignedSizeLocksToTheLargestDisplay() {
        #expect(
            HostCaptureStreamPolicy.maxAlignedSize(
                [
                    (width: 1_512, height: 982),
                    (width: 1_920, height: 1_080),
                    (width: 1_920, height: 1_080),
                ]
            ) == (1_920, 1_080)
        )
    }

    @Test
    func displayCaptureUsesTheSharedQueueDepth() throws {
        let source = try displayCaptureSource()
        #expect(source.contains("HostCaptureStreamPolicy.queueDepth"))
        #expect(!source.contains("configuration.queueDepth = 2"))
    }

    @Test
    func explicitPixelScrollNeverBecomesLegacyWheelNotches() {
        for dy in [20.0, -40.0, 60.0] {
            let resolved = HostScrollInjectionPolicy.resolved(dx: 0, dy: dy, unit: "pixel")
            #expect(resolved.units == .pixel)
            #expect(resolved.wheel1 == dy)
        }
    }

    @Test
    func discreteWheelNotchesUseLineUnits() {
        let up = HostScrollInjectionPolicy.resolved(dx: 0, dy: 20)
        #expect(up.units == .line)
        #expect(up.wheel1 == 1)
        #expect(up.wheel2 == 0)

        let down = HostScrollInjectionPolicy.resolved(dx: 0, dy: -40)
        #expect(down.units == .line)
        #expect(down.wheel1 == -2)
        #expect(down.wheel2 == 0)
    }

    @Test
    func twoFingerPixelScrollStaysInPixelUnits() {
        let swipe = HostScrollInjectionPolicy.resolved(dx: 3, dy: 72)
        #expect(swipe.units == .pixel)
        #expect(swipe.wheel1 == 72)
        #expect(swipe.wheel2 == 3)
    }

    @Test
    func liveStreamSwitchRetargetsInsteadOfStartingAnotherCapture() {
        #expect(
            HostDisplaySwitchPolicy.action(
                hasLiveStream: true,
                hasHotSlot: false
            ) == .retargetLiveStream
        )
        // A muted slot for the target must not win: starting/resuming a
        // second SCStream is the one-frame-then-freeze path.
        #expect(
            HostDisplaySwitchPolicy.action(
                hasLiveStream: true,
                hasHotSlot: true
            ) == .retargetLiveStream
        )
        #expect(
            HostDisplaySwitchPolicy.action(
                hasLiveStream: false,
                hasHotSlot: true
            ) == .resumeHotSlot
        )
        #expect(
            HostDisplaySwitchPolicy.action(
                hasLiveStream: false,
                hasHotSlot: false
            ) == .startNewStream
        )
    }

    @Test
    func retargetingTheLiveStreamDoesNotParkThePreviousDisplay() {
        #expect(
            HostDisplaySwitchPolicy.shouldParkPrevious(
                action: .retargetLiveStream
            ) == false
        )
        #expect(
            HostDisplaySwitchPolicy.shouldParkPrevious(
                action: .startNewStream
            ) == true
        )
        #expect(
            HostDisplaySwitchPolicy.shouldParkPrevious(
                action: .resumeHotSlot
            ) == true
        )
    }

    @Test
    func displaySwitchRetargetsTheLiveSCStream() throws {
        let source = try displayCaptureSource()
        #expect(source.contains("HostDisplaySwitchPolicy.action"))
        #expect(source.contains("updateContentFilter"))
        #expect(source.contains("capture switch retarget"))
        #expect(!source.contains("logPrefix: \"capture switch start\""))
    }

    @Test
    func unexpectedStopStopsTheFailedStreamBeforeRestart() throws {
        let source = try displayCaptureSource()
        #expect(source.contains("try? await failedStream.stopCapture()"))
    }

    @Test
    func missingFramesAfterASwitchMustRebuildCapture() {
        #expect(
            HostCaptureFrameLivenessPolicy.shouldRebuildAfterSwitch(
                receivedFrameSinceSwitch: false,
                waitedNanoseconds: 2_000_000_000
            )
        )
        #expect(
            !HostCaptureFrameLivenessPolicy.shouldRebuildAfterSwitch(
                receivedFrameSinceSwitch: true,
                waitedNanoseconds: 2_000_000_000
            )
        )
        #expect(
            !HostCaptureFrameLivenessPolicy.shouldRebuildAfterSwitch(
                receivedFrameSinceSwitch: false,
                waitedNanoseconds: 500_000_000
            )
        )
    }

    @Test
    func silentCaptureStallMustRebuildOnceFramesHaveStarted() {
        #expect(
            HostCaptureFrameLivenessPolicy.shouldRebuildForSilentStall(
                hasReceivedAnyFrame: true,
                nanosecondsSinceLastFrame: 2_000_000_000,
                streamingActive: true
            )
        )
        #expect(
            !HostCaptureFrameLivenessPolicy.shouldRebuildForSilentStall(
                hasReceivedAnyFrame: true,
                nanosecondsSinceLastFrame: 2_000_000_000,
                streamingActive: false
            ),
            "Pre-ICE warmup must keep the same SCStream; rebuilding it leaves the phone on 等待画面"
        )
        #expect(
            !HostCaptureFrameLivenessPolicy.shouldRebuildForSilentStall(
                hasReceivedAnyFrame: true,
                nanosecondsSinceLastFrame: 500_000_000,
                streamingActive: true
            )
        )
        #expect(
            !HostCaptureFrameLivenessPolicy.shouldRebuildForSilentStall(
                hasReceivedAnyFrame: false,
                nanosecondsSinceLastFrame: 2_000_000_000,
                streamingActive: true
            )
        )
    }

    @Test
    func displaySwitchWaitsForALiveFrameAndRebuildsOnStall() throws {
        let source = try displayCaptureSource()
        #expect(source.contains("HostCaptureFrameLivenessPolicy"))
        #expect(source.contains("waitForLiveFrame"))
        #expect(source.contains("capture stall after retarget"))
        #expect(source.contains("logPrefix: \"capture switch rebuild\""))
        #expect(
            source.contains("streamingActive: streamingActive"),
            "Silent-stall rebuilds must stay off until startStreaming"
        )
    }

    @Test
    func prewarmMustNotArmTheSilentStallWatchdog() throws {
        let capture = try displayCaptureSource()
        let coordinator = try coordinatorSource()
        #expect(capture.contains("func armStallWatchdog()"))
        #expect(
            !capture.contains("startLivenessWatchdog()\n                return geometry"),
            "Prewarm startCapture must not arm the 2s stall rebuild"
        )
        #expect(coordinator.contains("armStallWatchdog()"))
    }

    @Test
    func lockScreenStartsOnWindowListWithoutWaitingForScreenCaptureKit() throws {
        let source = try displayCaptureSource()
        #expect(source.contains("HostScreenLockMonitor.isLocked"))
        #expect(source.contains("HostLockScreenCapturePolicy.source"))
        #expect(source.contains("startDirectDisplayFallback"))
        #expect(
            source.contains("capture lock-screen window-list"),
            "Locked start must skip SCK; lock-screen frames never arrive on SCStream"
        )
    }

    @Test
    func silentScreenCaptureKitStartSwitchesToWindowList() throws {
        let source = try displayCaptureSource()
        #expect(
            source.contains("HostLockScreenCapturePolicy.silentStartNanoseconds")
        )
        #expect(source.contains("shouldStickToWindowList"))
        #expect(source.contains("capture silent start fallback"))
    }

    @Test
    func lockScreenNotificationsRetargetCapture() throws {
        let source = try displayCaptureSource()
        #expect(source.contains("HostScreenLockMonitor"))
        #expect(source.contains("handleScreenLockChange"))
        #expect(source.contains("useWindowListCapture"))
        #expect(source.contains("useScreenCaptureKitCapture"))
    }

    @Test
    func streamingStartMustNotArmTheTwoSecondRebuildWatchdog() {
        #expect(
            !HostCaptureFrameLivenessPolicy
                .shouldArmSilentStallWatchdogOnStreamingStart
        )
    }

    @Test
    func streamingStartMustReplayTheWarmFrameForFirstPaint() {
        #expect(
            HostCaptureStartPolicy.shouldReplayLastFrameWhenStreamingBegins
        )
        #expect(HostFrameCadencePolicy.framesPerSecond(profile: .balanced) == 30)
        #expect(HostFrameCadencePolicy.framesPerSecond(profile: .responsive) == 60)
    }

    @Test
    func replayCopyMustNotShareTheCapturePoolBuffer() {
        var original: CVPixelBuffer?
        let status = CVPixelBufferCreate(
            kCFAllocatorDefault,
            2,
            1,
            kCVPixelFormatType_32BGRA,
            [
                kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary
            ] as CFDictionary,
            &original
        )
        #expect(status == kCVReturnSuccess)
        guard let original else { return }
        CVPixelBufferLockBaseAddress(original, [])
        let src = CVPixelBufferGetBaseAddress(original)
        src?.storeBytes(of: UInt32(0x1122_3344), as: UInt32.self)
        CVPixelBufferUnlockBaseAddress(original, [])

        let copy = HostReplayBufferPool().copy(original)
        #expect(copy != nil)
        guard let copy else { return }
        #expect(copy !== original)

        CVPixelBufferLockBaseAddress(original, [])
        CVPixelBufferGetBaseAddress(original)?
            .storeBytes(of: UInt32(0), as: UInt32.self)
        CVPixelBufferUnlockBaseAddress(original, [])

        CVPixelBufferLockBaseAddress(copy, .readOnly)
        let copiedValue = CVPixelBufferGetBaseAddress(copy)?
            .load(as: UInt32.self)
        CVPixelBufferUnlockBaseAddress(copy, .readOnly)
        #expect(copiedValue == 0x1122_3344)
    }

    @Test
    func armStallWatchdogMustReplayInsteadOfRebuildingAQuietDesktop() throws {
        let capture = try displayCaptureSource()
        #expect(
            capture.contains(
                "shouldArmSilentStallWatchdogOnStreamingStart"
            )
        )
        #expect(capture.contains("cadence.activate("))
        #expect(capture.contains("cadence.offer(frame, handler: handler)"))
    }

    private func coordinatorSource() throws -> String {
        let tests = URL(fileURLWithPath: #filePath)
        return try String(
            contentsOf: tests
                .deletingLastPathComponent()
                .deletingLastPathComponent()
                .deletingLastPathComponent()
                .appendingPathComponent(
                    "Sources/NextingRemoteMac/HostSessionCoordinator.swift"
                ),
            encoding: .utf8
        )
    }
#endif
