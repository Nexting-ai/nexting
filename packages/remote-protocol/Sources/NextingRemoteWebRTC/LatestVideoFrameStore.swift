import CoreVideo
import Foundation
import NextingRemoteProtocol

/// Bounds push-driven rendering to one outstanding main-queue invalidation.
/// The renderer snapshots the newest frame when that callback begins, so
/// intermediate stores do not need their own UI work item.
public final class RenderInvalidationGate: @unchecked Sendable {
    private let lock = NSLock()
    private var isScheduled = false

    public init() {}

    public func requestInvalidation() -> Bool {
        lock.withLock {
            guard !isScheduled else { return false }
            isScheduled = true
            return true
        }
    }

    public func beginInvalidation() {
        lock.withLock { isScheduled = false }
    }

    public func reset() {
        beginInvalidation()
    }
}

public struct LatestVideoFrameSnapshot: @unchecked Sendable {
    public let pixelBuffer: CVPixelBuffer
    public let acceptedAt: Double
    public let width: Int
    public let height: Int
    public let version: UInt64
    public let markerToken: UInt32?
    public let rtpTimestamp: UInt32?
    public let trace: RemotePathTrace?
}

public final class LatestVideoFrameStore: @unchecked Sendable {
    /// A pause belongs to one visible overlay. Releasing an abandoned overlay
    /// must resume video even if SwiftUI never calls the sheet's onDismiss.
    public final class UpdatePause: Sendable {
        private let id: UUID
        private let store: LatestVideoFrameStore

        fileprivate init(id: UUID, store: LatestVideoFrameStore) {
            self.id = id
            self.store = store
        }

        public func cancel() { store.resumeUpdates(id: id) }
        deinit { cancel() }
    }

    public struct ObserverToken: Equatable, Sendable {
        fileprivate let id = UUID()
    }

    private struct ObserverRegistration: Sendable {
        let token: ObserverToken
        let handler: @Sendable () -> Void
    }

    private let lock = NSLock()
    private var latest: LatestVideoFrameSnapshot?
    // At 60 Hz this absorbs a short delivery burst without building a playback
    // backlog. There is no startup wait; old intermediate frames expire after
    // one 30 fps source interval, while the newest picture remains available.
    private var presentationPending: [LatestVideoFrameSnapshot] = []
    private var presentationDroppedTotal = 0
    private static let maximumPending = 3
    private static let maximumWait = 1.0 / 30.0
    private var version: UInt64 = 0
    private var acceptedTotal = 0
    private var rejectedTotal = 0
    private var lastAcceptedAt: Double?
    private var minimumReadableDimension = 0
    private var updatePauses: Set<UUID> = []
    private var onStoreObserver: ObserverRegistration?

    private let clock: @Sendable () -> Double

    public init() { clock = { ProcessInfo.processInfo.systemUptime } }

    init(clock: @escaping @Sendable () -> Double) { self.clock = clock }

    /// Peek only: a missing drawable must retry this frame on the next tick.
    public func presentationSnapshot() -> LatestVideoFrameSnapshot? {
        lock.withLock {
            let now = clock()
            while presentationPending.count > 1,
                let first = presentationPending.first,
                now - first.acceptedAt > Self.maximumWait
            {
                presentationPending.removeFirst()
                presentationDroppedTotal += 1
            }
            return presentationPending.first ?? latest
        }
    }

    /// Called after Metal commit, never after a speculative snapshot. A late
    /// acknowledgement cannot remove frames accepted after that submission.
    public func markSubmitted(version: UInt64) {
        lock.withLock {
            presentationPending.removeAll { $0.version <= version }
        }
    }

    /// Replaces the current push-driven invalidation observer and returns its
    /// opaque ownership token. Only that token can later remove the observer.
    @discardableResult
    public func registerOnStore(
        _ handler: @escaping @Sendable () -> Void
    ) -> ObserverToken {
        let token = ObserverToken()
        lock.withLock {
            onStoreObserver = ObserverRegistration(
                token: token,
                handler: handler
            )
        }
        return token
    }

    public func unregisterOnStore(_ token: ObserverToken) {
        lock.withLock {
            guard onStoreObserver?.token == token else { return }
            onStoreObserver = nil
        }
    }

    public func setMinimumReadableDimension(_ dimension: Int) {
        lock.withLock { minimumReadableDimension = max(0, dimension) }
    }

    public func accepts(width: Int, height: Int) -> Bool {
        lock.withLock { max(width, height) >= minimumReadableDimension }
    }

    /// Overlay chrome keeps the last readable picture and stops notifying
    /// the renderer so a SwiftUI sheet cannot compete with Metal invalidation.
    public func pauseUpdates() -> UpdatePause {
        let id = UUID()
        lock.withLock {
            updatePauses.insert(id)
            presentationPending.removeAll(keepingCapacity: true)
        }
        return UpdatePause(id: id, store: self)
    }

    private func resumeUpdates(id: UUID) {
        _ = lock.withLock { updatePauses.remove(id) }
    }

    public func store(
        _ pixelBuffer: CVPixelBuffer,
        markerToken: UInt32? = nil,
        metadata: RemoteDecodedFrame? = nil,
        trace: RemotePathTrace? = nil
    ) {
        let handler = lock.withLock { () -> (@Sendable () -> Void)? in
            guard updatePauses.isEmpty else {
                rejectedTotal += 1
                trace?.record("storeRejected", values: ["rtp": Double(metadata?.rtpTimestamp ?? 0), "result": 1])
                return nil
            }
            guard max(CVPixelBufferGetWidth(pixelBuffer), CVPixelBufferGetHeight(pixelBuffer))
                    >= minimumReadableDimension else {
                rejectedTotal += 1
                trace?.record("storeRejected", values: ["rtp": Double(metadata?.rtpTimestamp ?? 0), "result": 2])
                return nil
            }
            version &+= 1
            acceptedTotal += 1
            let acceptedAt = clock()
            lastAcceptedAt = acceptedAt
            let frame = LatestVideoFrameSnapshot(
                pixelBuffer: pixelBuffer,
                acceptedAt: acceptedAt,
                width: CVPixelBufferGetWidth(pixelBuffer),
                height: CVPixelBufferGetHeight(pixelBuffer),
                version: version,
                markerToken: markerToken,
                rtpTimestamp: metadata?.rtpTimestamp,
                trace: trace
            )
            if latest?.width != frame.width || latest?.height != frame.height {
                presentationPending.removeAll(keepingCapacity: true)
            }
            latest = frame
            presentationPending.append(frame)
            if presentationPending.count > Self.maximumPending {
                presentationPending.removeFirst()
                presentationDroppedTotal += 1
            }
            trace?.record("storeAccepted", at: acceptedAt, values: ["rtp": Double(metadata?.rtpTimestamp ?? 0), "version": Double(version)])
            return onStoreObserver?.handler
        }
        handler?()
    }

    public func snapshot() -> LatestVideoFrameSnapshot? {
        lock.withLock { latest }
    }

    public func currentVersion() -> UInt64 {
        lock.withLock { version }
    }

    public func diagnosticFields() -> [String: String] {
        lock.withLock {
            var fields = ["acceptedVersion": String(version), "acceptedTotal": String(acceptedTotal),
                          "rejectedTotal": String(rejectedTotal),
                          "presentationPending": String(presentationPending.count),
                          "presentationDroppedTotal": String(presentationDroppedTotal)]
            if let lastAcceptedAt {
                fields["acceptedAgeMs"] = String(max(0, ProcessInfo.processInfo.systemUptime - lastAcceptedAt) * 1000)
            }
            return fields
        }
    }

    public func clear() {
        let handler = lock.withLock { () -> (@Sendable () -> Void)? in
            updatePauses.removeAll()
            latest = nil
            presentationPending.removeAll(keepingCapacity: true)
            version &+= 1
            return onStoreObserver?.handler
        }
        // A clear is also invalidation — without this the renderer would
        // freeze the last desktop frame behind the ended/failed overlay.
        handler?()
    }
}
