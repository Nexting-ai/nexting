import Foundation

#if os(macOS)
/// The host stays alive between connections. Ask for precise timers and I/O
/// only while sending screen video. Sleep policy remains with the host.
final class ScreenStreamingActivity {
    private let token = ProcessInfo.processInfo.beginActivity(
        options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
        reason: "Streaming the active remote desktop"
    )
    deinit { ProcessInfo.processInfo.endActivity(token) }
}
#endif

/// Apply backpressure *before* WebRTC takes ownership. Discarding an encoded
/// delta would invalidate subsequent pictures that reference it. Keep just the
/// newest two input identities, never pixels. RTP values wrap and are compared
/// only for equality. All operations run under the marker tracker's lock.
struct ScreenFrameAdmission {
    private var outstanding: [UInt32] = []
    private var latestInput = -Double.infinity
    private(set) var dropped = 0

    mutating func reset() {
        outstanding.removeAll(keepingCapacity: true)
        latestInput = -.infinity
    }

    mutating func input(_ stamp: UInt32, now: Double) {
        if outstanding.count == 2 { outstanding.removeFirst() }
        outstanding.append(stamp)
        latestInput = now
    }

    mutating func output(_ stamp: UInt32) {
        // Screen video is encoded in order. An earlier frame can have been
        // silently dropped by an SDK that has no drop callback.
        if let index = outstanding.firstIndex(of: stamp) {
            outstanding.removeFirst(index + 1)
        }
    }

    mutating func admit(enqueuedAt: Double, now: Double, marked: Bool) -> Bool {
        // A display/overlay marker must reach the existing identity handshake.
        if marked { return true }
        // When callbacks disappear, let a fresh picture probe the encoder at
        // least every 100 ms. The codec watchdog also needs actual inputs.
        if now - enqueuedAt > 0.080 || (outstanding.count == 2 && now - latestInput < 0.100) {
            dropped += 1
            return false
        }
        return true
    }
}
