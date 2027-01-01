import AppKit
import Darwin
import Foundation
import NextingRemoteProtocol

/// Bounds unanswered Apple Events across the app, remote host and short-lived
/// helpers. Killing a sender does NOT cancel work already queued in the receiver.
public final class GhosttyAutomationAdmission {
    public struct Target: Hashable, Sendable {
        public let pid: Int32
        public let seconds: UInt64
        public let microseconds: UInt64

        public init(pid: Int32, seconds: UInt64, microseconds: UInt64) {
            self.pid = pid
            self.seconds = seconds
            self.microseconds = microseconds
        }
        fileprivate var key: String { "\(pid)-\(seconds)-\(microseconds)" }
    }

    public enum Outcome { case responsive, uncertain, notSent }
    private struct State: Codable {
        var attempts: Int = 0
        var retryAt: Double = 0
        /// Failed probes after the budget is exhausted. Optional so journals
        /// written by older helpers still decode.
        var probes: Int? = nil
        /// Liveness checks spent while cooling down, and when the last began.
        var liveFailures: Int? = nil
        var liveAt: Double? = nil
    }

    /// A cooldown is evidence that one reply was slow, not that Ghostty is
    /// wedged. A person's operation may first send one tiny read: an answer
    /// proves the target is serving and restores the budget, so a busy moment
    /// never blocks a message. Unanswered checks are capped per launch, so a
    /// truly wedged Ghostty receives at most this many extra queued events.
    public static let livenessInterval: Double = 5
    public static let livenessFailureCap = 10

    /// An exhausted launch is never retried freely, but it is not abandoned
    /// either: one probe after 30 min, doubling to a 24 h ceiling. A wedged
    /// Ghostty accumulates at most a handful of queued events per day.
    static func exhaustedProbeDelay(failedProbes: Int) -> Double {
        min(1800 * pow(2, Double(min(failedProbes, 6))), 86_400)
    }
    private struct Claim {
        let fd: Int32
        let prior: State
    }
    private var claims: [Claim]
    private init(claims: [Claim]) { self.claims = claims }

    public static func identity(pid: Int32) -> Target? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard pid > 0, proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
        return Target(pid: pid, seconds: info.pbi_start_tvsec, microseconds: info.pbi_start_tvusec)
    }

    /// Bundle-addressed scripts may be routed to any running instance. Guard all
    /// of them; opening a second Ghostty cannot replenish a wedged first one's budget.
    public static func runningTargets() -> [Target]? {
        let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.mitchellh.ghostty")
        guard !apps.isEmpty else { return nil }
        let targets = apps.compactMap { identity(pid: $0.processIdentifier) }
        return targets.count == apps.count ? targets : nil
    }

    /// Phone sends and explicit scripts. Background observation never spends it.
    public static let interactiveDirectory = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent(RemoteProductIdentity.stateDirectoryName + "/ghostty-automation-admission")
    /// Background reads (remote identity probes, title observation) keep their own
    /// budget: their short timeouts on a busy Ghostty must not lock out a user's send.
    public static let observationDirectory = interactiveDirectory.appendingPathComponent("observation")

    public enum Decision {
        case admitted(GhosttyAutomationAdmission)
        /// Another admitted operation still holds the target; nothing was spent.
        case busy
        /// Budget cooling down/exhausted, or state unusable.
        case refused
        /// Cooling down, but the caller may send one liveness read first. A
        /// `.responsive` finish restores the budget; decide again afterwards.
        case liveness(GhosttyAutomationAdmission)
    }

    public static func acquire(
        targets: [Target],
        directory: URL = interactiveDirectory,
        now: Double = Date().timeIntervalSince1970
    ) -> GhosttyAutomationAdmission? {
        if case .admitted(let admission) = decide(targets: targets, directory: directory, now: now) {
            return admission
        }
        return nil
    }

    /// `lockWait` lets a person's send queue briefly behind an in-flight
    /// operation (e.g. the status screen poll) instead of failing on contention.
    /// Locks are taken in key order, so waiting cannot deadlock.
    public static func decide(
        targets: [Target],
        directory: URL = interactiveDirectory,
        now: Double = Date().timeIntervalSince1970,
        lockWait: Double = 0,
        allowLiveness: Bool = false
    ) -> Decision {
        guard !targets.isEmpty, now.isFinite,
              targets.allSatisfy({ $0.pid > 0 && $0.seconds > 0 && $0.microseconds < 1_000_000 }) else { return .refused }
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
        } catch { return .refused }
        let lockDeadline = Date().addingTimeInterval(max(lockWait, 0))
        var claims: [Claim] = []
        var transferred = false
        defer {
            if !transferred { for claim in claims { close(claim.fd) } }
        }
        for target in Set(targets).sorted(by: { $0.key < $1.key }) {
            let fd = open(directory.appendingPathComponent(target.key).path,
                          O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0o600)
            guard fd >= 0 else { return .refused }
            var info = stat()
            guard fstat(fd, &info) == 0, info.st_uid == geteuid(),
                  (info.st_mode & S_IFMT) == S_IFREG, info.st_nlink == 1 else { close(fd); return .refused }
            while flock(fd, LOCK_EX | LOCK_NB) != 0 {
                guard errno == EWOULDBLOCK, Date() < lockDeadline else { close(fd); return .busy }
                usleep(50_000)
            }
            guard let state = readState(fd) else {
                close(fd)
                return .refused
            }
            claims.append(Claim(fd: fd, prior: state))
        }
        let cooling = claims.filter { now < $0.prior.retryAt }
        if !cooling.isEmpty {
            guard allowLiveness, claims.allSatisfy({ Self.livenessAllowed($0.prior, now: now) }) else {
                return .refused
            }
            // Journal the check before sending it, exactly like an attempt.
            for claim in claims {
                var next = claim.prior
                next.liveFailures = (claim.prior.liveFailures ?? 0) + 1
                next.liveAt = now
                guard writeState(next, claim.fd) else { return .refused }
            }
            transferred = true
            return .liveness(GhosttyAutomationAdmission(claims: claims))
        }
        // Journal before preflight/send, not only after errors: a killed helper
        // leaves an uncertain attempt, rather than resetting protection.
        for claim in claims {
            guard writeState(Self.journal(after: claim.prior, now: now), claim.fd) else { return .refused }
        }
        transferred = true
        return .admitted(GhosttyAutomationAdmission(claims: claims))
    }

    private static func livenessAllowed(_ state: State, now: Double) -> Bool {
        (state.liveFailures ?? 0) < livenessFailureCap
            && now - (state.liveAt ?? -Double.infinity) >= livenessInterval
    }

    private static func journal(after prior: State, now: Double) -> State {
        var next: State
        switch prior.attempts {
        case 0: next = State(attempts: 1, retryAt: now + 60)
        case 1: next = State(attempts: 2, retryAt: now + 300)
        case 2: next = State(attempts: 3, retryAt: now + exhaustedProbeDelay(failedProbes: 0), probes: 0)
        default:
            let probes = (prior.probes ?? 0) + 1
            next = State(attempts: 3, retryAt: now + exhaustedProbeDelay(failedProbes: probes), probes: probes)
        }
        next.liveFailures = prior.liveFailures
        next.liveAt = prior.liveAt
        return next
    }

    public func finish(_ outcome: Outcome) {
        for claim in claims {
            switch outcome {
            case .responsive: _ = Self.writeState(State(), claim.fd)
            case .notSent: _ = Self.writeState(claim.prior, claim.fd)
            case .uncertain: break // Retain the durable attempt and recovery deadline.
            }
            close(claim.fd)
        }
        claims.removeAll()
    }

    deinit { for claim in claims { close(claim.fd) } }

    private static func readState(_ fd: Int32) -> State? {
        var bytes = [UInt8](repeating: 0, count: 1025)
        let count = pread(fd, &bytes, bytes.count, 0)
        guard count >= 0 else { return nil }
        if count == 0 { return State() }
        if count <= 1024,
           let state = try? JSONDecoder().decode(State.self, from: Data(bytes.prefix(count))),
           (0...3).contains(state.attempts), state.retryAt.isFinite, (state.probes ?? 0) >= 0 {
            return state
        }
        // An unreadable journal still proves an attempt of unknown outcome at its
        // last write. Refusing it forever silently disabled every Ghostty read
        // until that terminal restarted; resume the normal backoff/probe schedule.
        var info = stat()
        guard fstat(fd, &info) == 0 else { return nil }
        let written = Double(info.st_mtimespec.tv_sec) + Double(info.st_mtimespec.tv_nsec) / 1e9
        return State(attempts: 2, retryAt: written + 300)
    }

    /// Every record has this length, so each write replaces the whole file. A
    /// writer killed between pwrite and ftruncate can no longer leave an earlier,
    /// longer journal's tail behind a shorter one.
    static let recordLength = 128

    private static func writeState(_ state: State, _ fd: Int32) -> Bool {
        guard var data = try? JSONEncoder().encode(state), data.count <= recordLength else { return false }
        data.append(contentsOf: repeatElement(UInt8(ascii: " "), count: recordLength - data.count))
        let written = data.withUnsafeBytes { pwrite(fd, $0.baseAddress, $0.count, 0) }
        return written == data.count && ftruncate(fd, off_t(data.count)) == 0 && fsync(fd) == 0
    }
}
