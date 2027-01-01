#if os(macOS)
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
