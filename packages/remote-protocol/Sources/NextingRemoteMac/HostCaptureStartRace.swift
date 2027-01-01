#if os(macOS)
    import Foundation

    /// Settles one SCStream start exactly once: on `startCapture()`'s
    /// completion or on the first delivered frame of that stream, whichever
    /// lands first. A start completion can return long after frames already
    /// flow (observed: 60 s on a two-display Mac mini); readiness must not
    /// wait for it.
    final class HostCaptureStartRace: @unchecked Sendable {
        enum Outcome: Equatable, Sendable {
            case startReturned
            case firstSample
        }

        private let lock = NSLock()
        private var outcome: Result<Outcome, any Error>?
        private var continuation: CheckedContinuation<Outcome, any Error>?
        private var sampleSeen = false
        private var startSettled = false

        /// Returns true when this sample released the start.
        func recordFirstSample() -> Bool {
            let (released, waiter): (Bool, CheckedContinuation<Outcome, any Error>?) =
                lock.withLock {
                    guard !sampleSeen, outcome == nil else {
                        sampleSeen = true
                        return (false, nil)
                    }
                    sampleSeen = true
                    outcome = .success(.firstSample)
                    defer { continuation = nil }
                    return (true, continuation)
                }
            waiter?.resume(returning: .firstSample)
            return released
        }

        enum StartCompletion: Sendable {
            /// Settled the start (success or failure goes to `wait()`).
            case settled
            /// startCapture succeeded after a frame released the start.
            case confirmedLate
            /// startCapture failed after a frame released the start; the
            /// caller handles it as a failure of a never-confirmed stream.
            case failedLate(any Error)
            case ignored
        }

        func recordStartCompletion(_ error: (any Error)?) -> StartCompletion {
            let (waiter, result, completion): (
                CheckedContinuation<Outcome, any Error>?,
                Result<Outcome, any Error>?,
                StartCompletion
            ) = lock.withLock {
                guard !startSettled else { return (nil, nil, .ignored) }
                startSettled = true
                guard outcome == nil else {
                    return (nil, nil, error.map { .failedLate($0) } ?? .confirmedLate)
                }
                let result: Result<Outcome, any Error> =
                    error.map { .failure($0) } ?? .success(.startReturned)
                outcome = result
                defer { continuation = nil }
                return (continuation, result, .settled)
            }
            if let waiter, let result {
                waiter.resume(with: result)
            }
            return completion
        }

        func wait() async throws -> Outcome {
            try await withCheckedThrowingContinuation { continuation in
                let settled: Result<Outcome, any Error>? = lock.withLock {
                    if let outcome { return outcome }
                    self.continuation = continuation
                    return nil
                }
                if let settled {
                    continuation.resume(with: settled)
                }
            }
        }
    }

    /// Recovery attempts reset only once ScreenCaptureKit confirms a start.
    /// A restart released by frames alone keeps counting, so a stream that
    /// keeps failing its pending start cannot loop interrupted/recovered.
    struct HostCaptureRecoveryLedger {
        private(set) var failedAttempts = 0
        private var unconfirmedStreamID: UUID?

        mutating func recordFailure() -> Int {
            unconfirmedStreamID = nil
            failedAttempts += 1
            return failedAttempts
        }

        mutating func recordRecovered(
            streamID: UUID,
            outcome: HostCaptureStartRace.Outcome
        ) {
            if outcome == .startReturned {
                reset()
            } else {
                unconfirmedStreamID = streamID
            }
        }

        mutating func recordStartConfirmed(streamID: UUID) {
            guard unconfirmedStreamID == streamID else { return }
            reset()
        }

        mutating func reset() {
            failedAttempts = 0
            unconfirmedStreamID = nil
        }
    }

    /// A start that fails after its first frame was never confirmed. Same
    /// split as a start failure: permission/user stops and retryable
    /// interruptions use the runtime stop path; anything else falls back to
    /// direct display capture instead of ending the session.
    enum HostLateStartFailurePolicy {
        enum Action: Equatable {
            case runtimeStop
            case directFallback
        }

        static func action(isScreenCaptureDomain: Bool, code: Int) -> Action {
            guard isScreenCaptureDomain else { return .directFallback }
            switch HostCaptureRecoveryPolicy.decision(
                errorCode: code,
                failedAttempt: 1
            ) {
            case .retry:
                return .runtimeStop
            case .stop(let closeCode):
                return HostEarlyCaptureFailurePolicy.shouldFinishSession(
                    code: closeCode
                ) ? .runtimeStop : .directFallback
            }
        }
    }
#endif
