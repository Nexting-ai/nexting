import Foundation
import NextingRemoteProtocol

/// Existing 1 Hz receiver statistics drive bounded keyframe recovery, then one
/// in-place transport restart on the legacy direct path. Relay recovery needs
/// complete-frame evidence and never infers transport failure from video.
/// Frame silence and high RTT alone cannot diagnose a frozen desktop.
struct WebRTCVideoDecodeRecoveryPolicy: Sendable {
    enum Action: Equatable, Sendable { case none, requestKeyframe, restartTransport }

    private var relayPath = false
    private var stalledSince: ContinuousClock.Instant?
    private var lastSample: ContinuousClock.Instant?
    private var lastRequest: ContinuousClock.Instant?
    private var requests = 0
    private var restartRequested = false
    private(set) var isStalled = false

    mutating func consume(decodedFrames: Int?, receivedBytes: Int?, interval: Double?,
                          path: RemoteTransportPath? = nil, receivedFrames: Int? = nil,
                          now: ContinuousClock.Instant) -> Action {
        if let path {
            let isRelay = WebRTCVideoStartupPolicy.isRelayPath(path)
            if isRelay != relayPath { self = .init(); relayPath = isRelay }
        }
        guard let decodedFrames, decodedFrames >= 0, let receivedBytes, receivedBytes >= 0,
              let interval, interval.isFinite, interval > 0, interval <= 2.5,
              lastSample.map({ now - $0 <= .seconds(3) }) ?? true else {
            let wasRelay = relayPath
            self = .init(); relayPath = wasRelay
            return .none
        }
        lastSample = now
        if decodedFrames > 0 {
            stalledSince = nil; lastRequest = nil; requests = 0
            restartRequested = false; isStalled = false
            return .none
        }
        // Bytes may be fragments of one large keyframe, not decoder input.
        // Native NACK/PLI owns incomplete frames. Supplement it only when
        // complete frames keep arriving without decoded progress. Unknown
        // assembly statistics do not authorize another recovery owner.
        if relayPath, receivedBytes == 0 {
            stalledSince = nil; isStalled = false
            return .none
        }
        if stalledSince == nil, receivedBytes > 0 { stalledSince = now - .seconds(interval) }
        guard let stalledSince, now - stalledSince >= .seconds(3) else { return .none }
        isStalled = true
        // Keep the existing presentation/input safety notification even while
        // native WebRTC alone recovers incomplete packets.
        if relayPath, (receivedFrames ?? 0) <= 0 { return .none }
        if requests < 3, lastRequest.map({ now - $0 >= .seconds(3) }) ?? true {
            requests += 1; lastRequest = now
            return .requestKeyframe
        }
        // Decoder silence does not prove ICE failed. Native ICE and the
        // existing presentation/session watchdogs own their respective repair.
        if relayPath { return .none }
        guard !restartRequested, requests >= 3 else { return .none }
        restartRequested = true
        return .restartTransport
    }
}
