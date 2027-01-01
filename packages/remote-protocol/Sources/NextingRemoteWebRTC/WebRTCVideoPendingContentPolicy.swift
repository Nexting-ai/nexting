/// Captured-content evidence, separate from frames replayed to keep a source alive.
struct WebRTCVideoSourceDemandSnapshot: Equatable, Sendable {
    let contentUpdateCount: Int
    let configurationRevision: UInt64
    let configurationBaseline: Int
}

/// Mutated only while WebRTCVideoSource's existing adaptation lock is held.
struct WebRTCVideoSourceDemandCounter: Sendable {
    private var updates = 0
    private var revision: UInt64 = 0
    private var baseline = 0

    var snapshot: WebRTCVideoSourceDemandSnapshot {
        .init(contentUpdateCount: updates, configurationRevision: revision,
              configurationBaseline: baseline)
    }

    mutating func submit(hasNewContent: Bool) {
        if hasNewContent { updates += 1 }
    }

    mutating func resetConfiguration() {
        revision &+= 1
        baseline = updates
    }
}

/// One changed picture is enough to create demand; replay-only intervals keep
/// that demand pending, but cannot create it. Encoder progress acknowledges the
/// observation window, not a particular pixel buffer or delivery to a receiver.
struct WebRTCVideoPendingContentPolicy: Sendable {
    private var previousCount = 0
    private var previousRevision: UInt64 = 0
    private var hasPendingContent = false

    /// ICE/statistics restart discards source backlog from the old window.
    mutating func reset(to source: WebRTCVideoSourceDemandSnapshot) {
        previousCount = source.contentUpdateCount
        previousRevision = source.configurationRevision
        hasPendingContent = false
    }

    mutating func consume(
        source: WebRTCVideoSourceDemandSnapshot,
        encodedFrames: Int?
    ) -> Bool {
        if previousRevision != source.configurationRevision {
            previousRevision = source.configurationRevision
            previousCount = source.configurationBaseline
            hasPendingContent = false
        }
        if source.contentUpdateCount < previousCount {
            reset(to: source)
            return false
        }
        if source.contentUpdateCount > previousCount { hasPendingContent = true }
        previousCount = source.contentUpdateCount
        guard let encodedFrames, encodedFrames >= 0 else {
            // A missing/reset SSRC baseline cannot establish whether the old
            // picture encoded during that interval. Require new demand.
            hasPendingContent = false
            return false
        }
        if encodedFrames > 0 {
            hasPendingContent = false
            return false
        }
        return hasPendingContent
    }
}
