#if os(macOS)
    import CoreGraphics
    import CoreVideo
    import Darwin
    import Foundation
    import NextingRemoteProtocol

    enum HostCaptureStreamPolicy {
        static let pixelFormat: OSType = kCVPixelFormatType_32BGRA
        /// Two slots starve ScreenCaptureKit when the encoder reconfigures
        /// for a 1920×1080 display after 1512×982. Probe uses 6; 8 leaves
        /// room for one in-flight encode plus adapt.
        static let queueDepth = 8
        /// SCStreamConfiguration.backgroundColor is assign, not retained.
        static let opaqueBackground = CGColor(
            srgbRed: 0,
            green: 0,
            blue: 0,
            alpha: 1
        )

        static func alignedPixelSize(
            width: Int,
            height: Int
        ) -> (width: Int, height: Int) {
            (
                width: max(2, width & ~1),
                height: max(2, height & ~1)
            )
        }

        /// Live traces: 1512×982 → 1920×1080 mid-session kills the encoder
        /// after one frame. Keep the first output size for the whole session
        /// so ScreenCaptureKit scales the new display into a stable bitstream.
        static func sessionOutputSize(
            locked: (width: Int, height: Int)?,
            nativeWidth: Int,
            nativeHeight: Int
        ) -> (width: Int, height: Int) {
            locked
                ?? alignedPixelSize(width: nativeWidth, height: nativeHeight)
        }

        /// Encode at the largest display so 1512×982 → 1920×1080 is an
        /// upscale at start, not a mid-session encoder resize (that dies
        /// after one frame even with replaceTrack).
        static func maxAlignedSize(
            _ sizes: [(width: Int, height: Int)]
        ) -> (width: Int, height: Int) {
            var width = 0
            var height = 0
            for size in sizes {
                let aligned = alignedPixelSize(
                    width: size.width,
                    height: size.height
                )
                width = max(width, aligned.width)
                height = max(height, aligned.height)
            }
            return alignedPixelSize(width: max(width, 2), height: max(height, 2))
        }
    }

    /// One live SCStream per session. Starting a second capture while the
    /// first is still running (even muted) is the "one frame then freeze,
    /// mouse still works" failure on display 3.
    enum HostDisplaySwitchPolicy {
        enum Action: Equatable, Sendable {
            case retargetLiveStream
            case resumeHotSlot
            case startNewStream
        }

        static func action(
            hasLiveStream: Bool,
            hasHotSlot: Bool
        ) -> Action {
            if hasLiveStream {
                return .retargetLiveStream
            }
            if hasHotSlot {
                return .resumeHotSlot
            }
            return .startNewStream
        }

        static func shouldParkPrevious(action: Action) -> Bool {
            action != .retargetLiveStream
        }
    }

    /// After a display switch, ScreenCaptureKit can keep the stream
    /// object alive while stopping sample buffers. Wait 2s for a new
    /// frame; rebuild rather than report success on a frozen picture.
    enum HostCaptureFrameLivenessPolicy {
        static let stallNanoseconds: Int64 = 2_000_000_000
        static var stallTimeout: Duration {
            .nanoseconds(stallNanoseconds)
        }

        static func shouldRebuildAfterSwitch(
            receivedFrameSinceSwitch: Bool,
            waitedNanoseconds: Int64
        ) -> Bool {
            !receivedFrameSinceSwitch
                && waitedNanoseconds >= stallNanoseconds
        }

        static func shouldRebuildForSilentStall(
            hasReceivedAnyFrame: Bool,
            nanosecondsSinceLastFrame: Int64,
            streamingActive: Bool
        ) -> Bool {
            streamingActive
                && hasReceivedAnyFrame
                && nanosecondsSinceLastFrame >= stallNanoseconds
        }

        /// ICE-connected startStreaming must not arm the 2s rebuild
        /// watchdog. A quiet desktop only emits one SCStream frame, so
        /// that rebuild tears down the warm capture and leaves the phone
        /// on 等待画面. Display-switch zero-frame recovery stays on
        /// waitForLiveFrame.
        static let shouldArmSilentStallWatchdogOnStreamingStart = false
    }

    /// ScreenCaptureKit does not emit the loginwindow lock shield. UU
    /// Remote composites with CGWindowListCreateImage instead. Use that
    /// path while locked, or when SCK starts and stays silent.
    enum HostLockScreenCaptureSource: Equatable, Sendable {
        case screenCaptureKit
        case windowList
    }

    /// Notifications and polling observe the same lock. Serialize their
    /// changes across async stream restarts and keep only the latest request.
    /// An unlock says nothing about whether the new stream has timed out.
    struct HostCaptureLockTransitions {
        private var locked: Bool
        private var requested: Bool
        private var switching = false

        init(locked: Bool) {
            self.locked = locked
            requested = locked
        }

        mutating func request(locked next: Bool) -> HostLockScreenCaptureSource? {
            requested = next
            guard !switching, next != locked else { return nil }
            switching = true
            locked = next
            return next ? .windowList : .screenCaptureKit
        }

        mutating func completed() -> HostLockScreenCaptureSource? {
            switching = false
            return request(locked: requested)
        }
    }

    /// The window-list feed owns the session until the new stream actually
    /// delivers a complete image. Buffer only the newest one during handoff.
    final class HostUnlockFrameGate: @unchecked Sendable {
        private let lock = NSLock()
        private var pending: HostCapturedFrame?
        private var live: HostCapturedFrameHandler?

        /// True only for the sample that asks the capture actor to commit.
        func offer(_ frame: HostCapturedFrame) -> Bool {
            lock.withLock {
                if let live {
                    live(frame)
                    return false
                }
                guard frame.hasNewContent, !frame.isReplay else { return false }
                let first = pending == nil
                pending = frame
                return first
            }
        }

        func activate(_ handler: @escaping HostCapturedFrameHandler) {
            lock.withLock {
                guard let pending else { return }
                self.pending = nil
                live = handler
                handler(pending)
            }
        }
    }

    enum HostLockScreenCapturePolicy {
        static func unlockRetryDelay(attempt: Int) -> Duration {
            .seconds(min(30, 1 << min(5, max(0, attempt))))
        }

        static let silentStartNanoseconds: Int64 =
            HostCaptureFrameLivenessPolicy.stallNanoseconds

        static func source(
            screenLocked: Bool,
            hasReceivedAnyFrame: Bool,
            nanosecondsSinceCaptureStart: Int64,
            stickyWindowList: Bool
        ) -> HostLockScreenCaptureSource {
            if screenLocked || stickyWindowList {
                return .windowList
            }
            if !hasReceivedAnyFrame,
                nanosecondsSinceCaptureStart >= silentStartNanoseconds
            {
                return .windowList
            }
            return .screenCaptureKit
        }

        static func shouldStickToWindowList(
            screenLocked: Bool,
            hasReceivedAnyFrame: Bool,
            nanosecondsSinceCaptureStart: Int64
        ) -> Bool {
            !screenLocked
                && !hasReceivedAnyFrame
                && nanosecondsSinceCaptureStart >= silentStartNanoseconds
        }
    }

    /// First-paint helpers for the ICE-connected transition.
    enum HostCaptureStartPolicy {
        /// ScreenCaptureKit skips unchanged frames. Replay the last buffer
        /// so the encoder can emit a keyframe once DTLS is writable; the
        /// cadence pacer then fills every empty slot at the profile rate.
        /// Replays never satisfy switch waitForLiveFrame or the stall watchdog.
        static let shouldReplayLastFrameWhenStreamingBegins = true
    }

    enum HostScrollInjectionPolicy {
        enum Units: Equatable, Sendable {
            case pixel
            case line
        }

        struct Resolved: Equatable, Sendable {
            let units: Units
            let wheel1: Double
            let wheel2: Double
        }

        static func resolved(dx: Double, dy: Double, unit: String? = nil) -> Resolved {
            guard dx.isFinite, dy.isFinite else {
                return Resolved(units: .pixel, wheel1: 0, wheel2: 0)
            }
            let step = RemoteScrollWheelPolicy.stepPoints
            if unit == nil, dx == 0,
                dy != 0,
                step != 0,
                dy.truncatingRemainder(dividingBy: step) == 0
            {
                return Resolved(units: .line, wheel1: dy / step, wheel2: 0)
            }
            return Resolved(units: .pixel, wheel1: dy, wheel2: dx)
        }
    }
#endif
