#if os(macOS)
    import CoreVideo
    import Foundation
    import Testing

    @testable import NextingRemoteMac

    @Test
    func lockScreenUsesWindowListImmediately() {
        #expect(
            HostLockScreenCapturePolicy.source(
                screenLocked: true,
                hasReceivedAnyFrame: false,
                nanosecondsSinceCaptureStart: 0,
                stickyWindowList: false
            ) == .windowList
        )
        #expect(
            HostLockScreenCapturePolicy.source(
                screenLocked: true,
                hasReceivedAnyFrame: true,
                nanosecondsSinceCaptureStart: 5_000_000_000,
                stickyWindowList: false
            ) == .windowList
        )
    }

    @Test
    func unlockedScreenCaptureKitWaitsForTheFirstFrame() {
        #expect(
            HostLockScreenCapturePolicy.source(
                screenLocked: false,
                hasReceivedAnyFrame: false,
                nanosecondsSinceCaptureStart: 500_000_000,
                stickyWindowList: false
            ) == .screenCaptureKit
        )
        #expect(
            HostLockScreenCapturePolicy.source(
                screenLocked: false,
                hasReceivedAnyFrame: true,
                nanosecondsSinceCaptureStart: 5_000_000_000,
                stickyWindowList: false
            ) == .screenCaptureKit
        )
    }

    @Test
    func silentScreenCaptureKitStartFallsBackToWindowList() {
        #expect(
            HostLockScreenCapturePolicy.source(
                screenLocked: false,
                hasReceivedAnyFrame: false,
                nanosecondsSinceCaptureStart:
                    HostLockScreenCapturePolicy.silentStartNanoseconds,
                stickyWindowList: false
            ) == .windowList
        )
        #expect(
            !HostLockScreenCapturePolicy.shouldStickToWindowList(
                screenLocked: false,
                hasReceivedAnyFrame: true,
                nanosecondsSinceCaptureStart:
                    HostLockScreenCapturePolicy.silentStartNanoseconds
            )
        )
        #expect(
            HostLockScreenCapturePolicy.shouldStickToWindowList(
                screenLocked: false,
                hasReceivedAnyFrame: false,
                nanosecondsSinceCaptureStart:
                    HostLockScreenCapturePolicy.silentStartNanoseconds
            )
        )
    }

    @Test
    func stickyWindowListSurvivesTheFirstFallbackFrame() {
        #expect(
            HostLockScreenCapturePolicy.source(
                screenLocked: false,
                hasReceivedAnyFrame: true,
                nanosecondsSinceCaptureStart: 5_000_000_000,
                stickyWindowList: true
            ) == .windowList
        )
    }

    @Test
    func unlockingAfterALockReturnsToScreenCaptureKit() {
        #expect(
            HostLockScreenCapturePolicy.source(
                screenLocked: false,
                hasReceivedAnyFrame: true,
                nanosecondsSinceCaptureStart: 5_000_000_000,
                stickyWindowList: false
            ) == .screenCaptureKit
        )
    }

    @Test
    func duplicateUnlockCannotDemoteAStartingStreamAfterALongLock() {
        var changes = HostCaptureLockTransitions(locked: true)
        #expect(changes.request(locked: false) == .screenCaptureKit)
        // The poll can arrive between resetting the frame count and the first sample.
        #expect(changes.request(locked: false) == nil)
        #expect(changes.completed() == nil)
        #expect(changes.request(locked: false) == nil)
        #expect(changes.request(locked: true) == .windowList)
        #expect(changes.completed() == nil)
        #expect(changes.request(locked: false) == .screenCaptureKit)
    }

    @Test
    func relockWhileRestartingWaitsForTheCurrentSwitchAndUsesLatestState() {
        var changes = HostCaptureLockTransitions(locked: true)
        #expect(changes.request(locked: false) == .screenCaptureKit)
        #expect(changes.request(locked: true) == nil)
        #expect(changes.completed() == .windowList)
        #expect(changes.request(locked: false) == nil)
        #expect(changes.request(locked: true) == nil)
        #expect(changes.completed() == nil)
        #expect(changes.request(locked: false) == .screenCaptureKit)
        #expect(changes.completed() == nil)
    }

    private final class DeliveredFrames: @unchecked Sendable {
        private let lock = NSLock()
        private var times: [Int64] = []
        func receive(_ frame: HostCapturedFrame) {
            lock.withLock { times.append(frame.timestampNs) }
        }
        var timestamps: [Int64] { lock.withLock { times } }
    }

    @Test
    func unlockRequiresFreshVideoAndHandsOffTheNewestSampleExactlyOnce() throws {
        var pixelBuffer: CVPixelBuffer?
        let result = CVPixelBufferCreate(kCFAllocatorDefault, 4, 4, kCVPixelFormatType_32BGRA, nil, &pixelBuffer)
        #expect(result == kCVReturnSuccess)
        let buffer = try #require(pixelBuffer)
        let display = HostDisplayGeometry(id: "1", framePoints: .init(x: 0, y: 0, width: 4, height: 4),
            pixelWidth: 4, pixelHeight: 4)
        func frame(_ time: Int64, fresh: Bool = true, replay: Bool = false) -> HostCapturedFrame {
            .init(pixelBuffer: buffer, timestampNs: time, display: display, hasNewContent: fresh, isReplay: replay)
        }
        let delivered = DeliveredFrames()
        let gate = HostUnlockFrameGate()
        #expect(!gate.offer(frame(1, fresh: false)))
        #expect(!gate.offer(frame(2, replay: true)))
        #expect(gate.offer(frame(3)))
        #expect(!gate.offer(frame(4)))
        #expect(!gate.offer(frame(5, fresh: false)))
        #expect(delivered.timestamps.isEmpty)
        gate.activate { delivered.receive($0) }
        #expect(delivered.timestamps == [4])
        #expect(!gate.offer(frame(6)))
        #expect(delivered.timestamps == [4, 6])
    }

    @Test
    func aSilentUnlockRetriesWithBackoffEvenAfterRepeatedTimeouts() {
        let delays = (0...6).map { HostLockScreenCapturePolicy.unlockRetryDelay(attempt: $0) }
        #expect(delays == [1, 2, 4, 8, 16, 30, 30].map { Duration.seconds($0) })
        #expect(HostLockScreenCapturePolicy.unlockRetryDelay(attempt: 100) == .seconds(30))
    }

    @Test
    func lockScreenNotificationNamesMatchTheSystem() {
        #expect(
            HostScreenLockMonitor.lockedNotification.rawValue
                == "com.apple.screenIsLocked"
        )
        #expect(
            HostScreenLockMonitor.unlockedNotification.rawValue
                == "com.apple.screenIsUnlocked"
        )
    }
#endif
