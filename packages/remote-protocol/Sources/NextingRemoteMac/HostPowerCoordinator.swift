#if os(macOS)
    import Foundation
    import IOKit.ps
    import IOKit.pwr_mgt
    import NextingRemoteProtocol

    public enum HostPowerAssertionType: Sendable, Equatable {
        case preventIdleSystemSleep
        case preventIdleDisplaySleep
    }

    /// IOKit seam. Assertions die with the process, so a crash or `exit` never
    /// leaves the Mac pinned awake.
    public protocol HostPowerAssertionBackend: AnyObject {
        func create(_ type: HostPowerAssertionType, name: String) -> UInt32?
        func release(_ id: UInt32)
        /// Wakes a sleeping display so capture has frames for a new session.
        func declareUserActivity(name: String)
        /// nil when unreadable; desktops without a battery report true.
        func externalPowerConnected() -> Bool?
    }

    public protocol HostPowerSettingsReading: AnyObject {
        var keepAwakeMode: RemoteHostKeepAwakeMode { get }
        var lockOnSessionEnd: Bool { get }
    }

    /// Owns the host's sleep assertion and the optional session-end lock.
    /// Session level is held from claim to terminal end, through every
    /// in-place ICE restart and signaling recovery of that session.
    @MainActor
    public final class HostPowerCoordinator {
        public static let settingsChangedNotification = Notification.Name(
            RemoteProductIdentity.notificationPrefix + ".remote-host.power-settings-changed"
        )

        public private(set) var level: RemoteHostKeepAwakeLevel = .off
        public private(set) var pendingLockDeadline: ContinuousClock.Instant?
        public var onLevelChange: ((RemoteHostKeepAwakeLevel) -> Void)?

        private let backend: HostPowerAssertionBackend
        private let locker: HostScreenLocking
        private let settings: HostPowerSettingsReading
        private let isLockAgent: Bool
        private let sleep: @Sendable (Duration) async throws -> Void
        private var assertionID: UInt32?
        private var hosting = false
        private var sessionActive = false
        private var activeSessionID: String?
        private var lockOwed = false
        private var pendingLock: Task<Void, Never>?
        private var lockGeneration = 0
        private var monitorTask: Task<Void, Never>?
        private var settingsObserver: NSObjectProtocol?
        /// File-only session: holds only a system-sleep assertion. It never
        /// wakes the display, pauses/arms the session-end lock or changes
        /// the published keep-awake level.
        private var fileTransferSessionID: String?
        private var fileTransferAssertionID: UInt32?
        public var isHoldingFileTransferAssertion: Bool { fileTransferAssertionID != nil }

        public init(
            backend: HostPowerAssertionBackend,
            locker: HostScreenLocking,
            settings: HostPowerSettingsReading,
            isLockAgent: Bool,
            sleep: @escaping @Sendable (Duration) async throws -> Void = {
                try await Task.sleep(for: $0)
            }
        ) {
            self.backend = backend
            self.locker = locker
            self.settings = settings
            self.isLockAgent = isLockAgent
            self.sleep = sleep
        }

        /// Remote access on/off for this host process. Turning it off is a
        /// local action, so it also drops any owed session-end lock.
        public func setHosting(_ enabled: Bool) {
            hosting = enabled
            if !enabled {
                cancelLockTimer()
                lockOwed = false
                endFileTransfer()
            }
            reevaluate()
        }

        /// A new claim pauses (does not forget) an owed lock: it is a possible
        /// controller rebuild, and only a session that streams and then ends
        /// decides again.
        public func sessionClaimed(
            id: String,
            fileOnly: Bool = false,
            micOnly: Bool = false
        ) {
            if fileOnly || micOnly {
                // Nothing on screen is shared: no user activity (would wake
                // the display) and no lock bookkeeping, only sleep prevention.
                fileTransferSessionID = id
                if fileTransferAssertionID == nil {
                    fileTransferAssertionID = backend.create(
                        .preventIdleSystemSleep,
                        name: micOnly ? "Nexting remote microphone" : "Nexting file transfer"
                    )
                }
                return
            }
            cancelLockTimer()
            activeSessionID = id
            sessionActive = true
            backend.declareUserActivity(name: "Nexting remote session")
            reevaluate()
        }

        @discardableResult
        public func sessionEnded(
            id: String,
            closeCode: String,
            wasControlled: Bool,
            fileOnly: Bool = false,
            micOnly: Bool = false
        ) -> RemoteHostSessionEndLockDecision {
            if fileOnly || micOnly {
                // Never locks; an earlier controlled session's owed lock
                // keeps its own timer untouched.
                if fileTransferSessionID == id { endFileTransfer() }
                return .skip
            }
            // A late end from an older claim must not drop a newer session's
            // assertion or schedule a lock for it.
            if let activeSessionID, activeSessionID != id { return .skip }
            activeSessionID = nil
            sessionActive = false
            reevaluate()
            guard hosting else {
                lockOwed = false
                return .skip
            }
            var decision = RemoteHostSessionEndLockPolicy.decision(
                enabled: settings.lockOnSessionEnd,
                isLockAgent: isLockAgent,
                wasControlled: wasControlled,
                closeCode: closeCode
            )
            if decision == .skip {
                if !wasControlled, lockOwed, settings.lockOnSessionEnd,
                    !RemoteHostSessionEndLockPolicy.localEndCodes.contains(closeCode)
                {
                    // A rebuild that never streamed leaves the earlier
                    // exposure unlocked; keep owing that lock.
                    decision = .lockAfterGrace(RemoteHostSessionEndLockPolicy.recoveryGrace)
                } else if wasControlled || RemoteHostSessionEndLockPolicy.localEndCodes.contains(closeCode) {
                    lockOwed = false
                }
            }
            if case .lockAfterGrace(let grace) = decision {
                lockOwed = true
                scheduleLock(after: grace, reason: closeCode)
            }
            return decision
        }

        /// Re-reads preference and power source; idempotent.
        public func reevaluate() {
            let next = RemoteHostKeepAwakePolicy.level(
                mode: settings.keepAwakeMode,
                hosting: hosting,
                sessionActive: sessionActive,
                onExternalPower: sessionActive ? nil : backend.externalPowerConnected(),
                isLockAgent: isLockAgent
            )
            guard next != level || (next != .off && assertionID == nil) else { return }
            if let id = assertionID {
                backend.release(id)
                assertionID = nil
            }
            var held = RemoteHostKeepAwakeLevel.off
            switch next {
            case .off:
                break
            case .standby:
                assertionID = backend.create(
                    .preventIdleSystemSleep,
                    name: "Nexting keeps this Mac reachable for remote control"
                )
                if assertionID != nil { held = .standby }
            case .session:
                assertionID = backend.create(
                    .preventIdleDisplaySleep,
                    name: "Nexting remote control session"
                )
                if assertionID != nil { held = .session }
            }
            if held != next {
                HostDiag.log("keep-awake assertion unavailable level=\(next.rawValue)")
            }
            guard held != level else { return }
            level = held
            HostDiag.log("keep-awake level=\(held.rawValue)")
            onLevelChange?(held)
        }

        /// Power source changes and cross-process preference changes.
        public func startMonitoring(interval: Duration = .seconds(30)) {
            guard monitorTask == nil else { return }
            settingsObserver = DistributedNotificationCenter.default().addObserver(
                forName: Self.settingsChangedNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.reevaluate() }
            }
            let sleep = self.sleep
            monitorTask = Task { [weak self] in
                while !Task.isCancelled {
                    do { try await sleep(interval) } catch { return }
                    self?.reevaluate()
                }
            }
        }

        public func shutdown() {
            monitorTask?.cancel()
            monitorTask = nil
            if let observer = settingsObserver {
                DistributedNotificationCenter.default().removeObserver(observer)
                settingsObserver = nil
            }
            cancelLockTimer()
            lockOwed = false
            endFileTransfer()
            hosting = false
            sessionActive = false
            activeSessionID = nil
            reevaluate()
        }

        private func scheduleLock(after grace: Duration, reason: String) {
            cancelLockTimer()
            lockGeneration += 1
            let generation = lockGeneration
            pendingLockDeadline = ContinuousClock.now.advanced(by: grace)
            HostDiag.log("session-end lock pending reason=\(reason)")
            let sleep = self.sleep
            pendingLock = Task { [weak self] in
                do { try await sleep(grace) } catch { return }
                guard let self, self.lockGeneration == generation else { return }
                self.pendingLock = nil
                self.pendingLockDeadline = nil
                self.lockIfIdle(reason: reason)
            }
        }

        private func endFileTransfer() {
            fileTransferSessionID = nil
            if let id = fileTransferAssertionID {
                backend.release(id)
                fileTransferAssertionID = nil
            }
        }

        private func cancelLockTimer() {
            lockGeneration += 1
            pendingLock?.cancel()
            pendingLock = nil
            pendingLockDeadline = nil
        }

        private func lockIfIdle(reason: String) {
            guard !sessionActive, hosting, lockOwed else { return }
            lockOwed = false
            guard settings.lockOnSessionEnd else { return }
            // Same public ⌃⌘Q locker as the controller-chosen privacy
            // 结束锁屏; it reports already_locked instead of locking twice.
            let locker = self.locker
            Task {
                let outcome = await locker.lockScreen()
                HostDiag.log("session-end lock outcome=\(outcome.rawValue) reason=\(reason)")
            }
        }
    }

    public final class SystemHostPowerAssertionBackend: HostPowerAssertionBackend {
        private var activityID: IOPMAssertionID = 0

        public init() {}

        public func create(_ type: HostPowerAssertionType, name: String) -> UInt32? {
            let assertionType: String
            switch type {
            case .preventIdleSystemSleep:
                assertionType = kIOPMAssertPreventUserIdleSystemSleep
            case .preventIdleDisplaySleep:
                assertionType = kIOPMAssertPreventUserIdleDisplaySleep
            }
            var id: IOPMAssertionID = 0
            let result = IOPMAssertionCreateWithName(
                assertionType as CFString,
                IOPMAssertionLevel(kIOPMAssertionLevelOn),
                name as CFString,
                &id
            )
            return result == kIOReturnSuccess ? id : nil
        }

        public func release(_ id: UInt32) {
            IOPMAssertionRelease(id)
        }

        public func declareUserActivity(name: String) {
            // Reusing the ID updates one activity assertion instead of leaking
            // a new one per session.
            _ = IOPMAssertionDeclareUserActivity(
                name as CFString,
                kIOPMUserActiveLocal,
                &activityID
            )
        }

        public func externalPowerConnected() -> Bool? {
            guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
                let source = IOPSGetProvidingPowerSourceType(info)?
                    .takeUnretainedValue() as String?
            else { return nil }
            return source == kIOPMACPowerKey
        }
    }

    public final class HostPowerUserDefaultsSettings: HostPowerSettingsReading {
        private let defaults: UserDefaults

        public init(defaults: UserDefaults = .standard) {
            self.defaults = defaults
        }

        public var keepAwakeMode: RemoteHostKeepAwakeMode {
            RemoteHostKeepAwakeMode.resolve(
                defaults.string(forKey: RemoteHostKeepAwakeMode.defaultsKey)
            )
        }

        public var lockOnSessionEnd: Bool {
            defaults.object(forKey: RemoteHostSessionEndLockPolicy.defaultsKey) as? Bool
                ?? RemoteHostSessionEndLockPolicy.defaultEnabled
        }
    }
#endif
