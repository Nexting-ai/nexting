import Foundation
import NextingRemoteProtocol

/// Detects a sender-side relay stall without treating a slow path or an idle
/// desktop as a failure. Native GCC remains the owner of bitrate; this policy
/// only asks the existing frame marker for one fresh recovery frame. Encoder
/// silence and queued media do not prove ICE failed; native ICE/control-channel
/// evidence owns transport recovery, even during prolonged congestion.
struct WebRTCRelayHealthPolicy: Sendable {
    enum Action: Equatable, Sendable {
        case none
        case requestRefresh
    }

    struct Decision: Equatable, Sendable {
        let action: Action
        let degraded: Bool
        let degradedSamples: Int
        let refreshCount: Int
    }

    private static let minimumSendQueueMs = 150.0
    private static let lowBitrateBps = 800_000
    private static let minimumSamplesForRefresh = 2
    private static let maximumSampleGap: Duration = .seconds(3)

    private var path: RemoteTransportPath?
    private var lastSample: ContinuousClock.Instant?
    private var degradedSamples = 0
    private var refreshCount = 0

    mutating func consume(
        path: RemoteTransportPath?, availableBitrateBps: Int?,
        packetLossFraction: Double?, roundTripTimeMs: Double?, sendQueueMs: Double?,
        encodedFrames: Int?, pendingContent: Bool,
        now: ContinuousClock.Instant
    ) -> Decision {
        if let path, path != self.path {
            reset(to: path)
        }
        if let lastSample, now - lastSample > Self.maximumSampleGap {
            let currentPath = self.path
            reset(to: currentPath)
        }
        lastSample = now

        guard WebRTCVideoStartupPolicy.isRelayPath(self.path), pendingContent,
              let encodedFrames, encodedFrames >= 0 else {
            // An idle/unknown window ends the current outage episode. Keep the
            // selected path, but discard refresh evidence so the next
            // real content change gets a fresh, bounded decision window.
            reset(to: self.path)
            return decision(action: .none, degraded: false)
        }

        if encodedFrames > 0 {
            reset(to: self.path)
            return decision(action: .none, degraded: false)
        }

        // A low estimate by itself is normal GCC behavior. Require either an
        // observed pacer queue or a simultaneous low estimate and loss/RTT
        // pressure, plus new content that has produced no encoded frame.
        let queuePressure = sendQueueMs.map { $0.isFinite && $0 >= Self.minimumSendQueueMs } == true
        let lowBitratePressure = availableBitrateBps.map { $0 > 0 && $0 <= Self.lowBitrateBps } == true
        let lossPressure = packetLossFraction.map { $0.isFinite && $0 >= 0.02 } == true
        let rttPressure = roundTripTimeMs.map { $0.isFinite && $0 >= 500 } == true
        guard queuePressure || (lowBitratePressure && (lossPressure || rttPressure)) else {
            degradedSamples = 0
            return decision(action: .none, degraded: false)
        }

        degradedSamples = min(600, degradedSamples + 1)
        if refreshCount == 0, degradedSamples >= Self.minimumSamplesForRefresh {
            refreshCount = 1
            return decision(action: .requestRefresh, degraded: true)
        }
        return decision(action: .none, degraded: true)
    }

    private mutating func reset(to path: RemoteTransportPath?) {
        self.path = path
        lastSample = nil
        degradedSamples = 0
        refreshCount = 0
    }

    private func decision(action: Action, degraded: Bool) -> Decision {
        .init(action: action, degraded: degraded, degradedSamples: degradedSamples,
              refreshCount: refreshCount)
    }
}
