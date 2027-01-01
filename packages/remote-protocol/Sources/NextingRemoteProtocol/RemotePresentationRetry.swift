/// Submission is not display evidence. Retry an unconfirmed picture on the
/// display clock without waiting for another decoded frame. The renderer owns
/// generation fencing and resets this value whenever its target changes.
public struct RemotePresentationRetry: Sendable {
    private var version: UInt64?
    private var submittedAt: Double = 0
    private var submissions = 0
    private var presentedVersion: UInt64?

    public init() {}

    public func needsSubmission(version: UInt64, at time: Double) -> Bool {
        guard time.isFinite, time >= 0 else { return false }
        if self.version != version { return true }
        return presentedVersion != version && submissions < 3 && time - submittedAt >= 0.1
    }

    public mutating func submitted(version: UInt64, at time: Double) {
        guard time.isFinite, time >= 0 else { return }
        if self.version != version {
            self.version = version
            submissions = 0
        }
        submissions += 1
        submittedAt = time
    }

    public mutating func presented(version: UInt64) {
        if presentedVersion.map({ version > $0 }) ?? true { presentedVersion = version }
    }
}
