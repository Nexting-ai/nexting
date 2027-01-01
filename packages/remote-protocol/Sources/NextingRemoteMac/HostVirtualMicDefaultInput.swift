#if os(macOS)
    import AppKit
    import CoreAudio
    import Darwin
    import Foundation
    import NextingRemoteProtocol

    /// Static macOS System Settings -> Sound -> Input deep link.
    public enum HostVirtualMicSoundSettings {
        public static let inputPaneURL = URL(
            string: "x-apple.systempreferences:com.apple.Sound-Settings.extension?input"
        )!

        @discardableResult
        public static func open() -> Bool {
            NSWorkspace.shared.open(inputPaneURL)
        }
    }

    /// Snapshot of a CoreAudio input device UID and display name.
    public struct HostAudioInputDevice: Equatable, Sendable {
        public let uid: String
        public let name: String?

        public init(uid: String, name: String?) {
            self.uid = uid
            self.name = name
        }
    }

    /// CoreAudio default-input abstraction so switching, busy checks, and crash
    /// recovery can be unit-tested headlessly without touching host audio state.
    public protocol HostDefaultInputDeviceSystem: Sendable {
        func defaultInputDevice() -> HostAudioInputDevice?
        func deviceName(forUID uid: String) -> String?
        func isDevicePresent(uid: String) -> Bool
        func isDeviceRunningSomewhere(uid: String) -> Bool
        @discardableResult
        func setDefaultInputDevice(uid: String) -> Bool
        /// Observes changes to `kAudioHardwarePropertyDefaultInputDevice`.
        /// Returns an idempotent cancellation closure.
        func observeDefaultInputChanged(_ handler: @escaping @Sendable () -> Void) -> @Sendable () -> Void
    }

    /// Live CoreAudio HAL implementation for inspecting, observing, and
    /// switching the macOS system default input device.
    public final class HostCoreAudioDefaultInputSystem: HostDefaultInputDeviceSystem, @unchecked Sendable {
        private let listenerQueue = DispatchQueue(label: "ai.nexting.virtual-mic.default-input")

        public init() {}

        public static func deviceID(forUID uid: String) -> AudioDeviceID? {
            var cfUID: CFString = uid as CFString
            var deviceID: AudioDeviceID = kAudioObjectUnknown
            var address = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyTranslateUIDToDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            var dataSize = UInt32(MemoryLayout<AudioDeviceID>.size)
            let status: OSStatus = withUnsafePointer(to: &cfUID) { qualifierPtr in
                AudioObjectGetPropertyData(
                    AudioObjectID(kAudioObjectSystemObject),
                    &address,
                    UInt32(MemoryLayout<CFString>.size),
                    qualifierPtr,
                    &dataSize,
                    &deviceID
                )
            }
            guard status == noErr, deviceID != kAudioObjectUnknown else { return nil }
            return deviceID
        }

        public static func deviceUID(for deviceID: AudioDeviceID) -> String? {
            guard deviceID != kAudioObjectUnknown else { return nil }
            var address = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyDeviceUID,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            var cfUID: Unmanaged<CFString>?
            var dataSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
            let status = AudioObjectGetPropertyData(
                deviceID,
                &address,
                0,
                nil,
                &dataSize,
                &cfUID
            )
            guard status == noErr, let value = cfUID?.takeRetainedValue() else { return nil }
            return value as String
        }

        public static func deviceName(for deviceID: AudioDeviceID) -> String? {
            guard deviceID != kAudioObjectUnknown else { return nil }
            var address = AudioObjectPropertyAddress(
                mSelector: kAudioObjectPropertyName,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            var cfName: Unmanaged<CFString>?
            var dataSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
            let status = AudioObjectGetPropertyData(
                deviceID,
                &address,
                0,
                nil,
                &dataSize,
                &cfName
            )
            guard status == noErr, let value = cfName?.takeRetainedValue() else { return nil }
            let name = (value as String).trimmingCharacters(in: .whitespacesAndNewlines)
            return name.isEmpty ? nil : name
        }

        public static func defaultInputDeviceID() -> AudioDeviceID? {
            var address = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultInputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            var deviceID: AudioDeviceID = kAudioObjectUnknown
            var dataSize = UInt32(MemoryLayout<AudioDeviceID>.size)
            let status = AudioObjectGetPropertyData(
                AudioObjectID(kAudioObjectSystemObject),
                &address,
                0,
                nil,
                &dataSize,
                &deviceID
            )
            guard status == noErr, deviceID != kAudioObjectUnknown else { return nil }
            return deviceID
        }

        public static func isDeviceRunningSomewhere(_ deviceID: AudioDeviceID) -> Bool {
            guard deviceID != kAudioObjectUnknown else { return false }
            var address = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            var running: UInt32 = 0
            var dataSize = UInt32(MemoryLayout<UInt32>.size)
            let status = AudioObjectGetPropertyData(
                deviceID,
                &address,
                0,
                nil,
                &dataSize,
                &running
            )
            return status == noErr && running != 0
        }

        public func defaultInputDevice() -> HostAudioInputDevice? {
            guard let id = Self.defaultInputDeviceID(),
                let uid = Self.deviceUID(for: id),
                !uid.isEmpty
            else {
                return nil
            }
            return HostAudioInputDevice(uid: uid, name: Self.deviceName(for: id))
        }

        public func deviceName(forUID uid: String) -> String? {
            guard let id = Self.deviceID(forUID: uid) else { return nil }
            return Self.deviceName(for: id)
        }

        public func isDevicePresent(uid: String) -> Bool {
            Self.deviceID(forUID: uid) != nil
        }

        public func isDeviceRunningSomewhere(uid: String) -> Bool {
            guard let id = Self.deviceID(forUID: uid) else { return false }
            return Self.isDeviceRunningSomewhere(id)
        }

        @discardableResult
        public func setDefaultInputDevice(uid: String) -> Bool {
            guard var deviceID = Self.deviceID(forUID: uid) else { return false }
            var address = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultInputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            let status = AudioObjectSetPropertyData(
                AudioObjectID(kAudioObjectSystemObject),
                &address,
                0,
                nil,
                UInt32(MemoryLayout<AudioDeviceID>.size),
                &deviceID
            )
            return status == noErr
        }

        public func observeDefaultInputChanged(
            _ handler: @escaping @Sendable () -> Void
        ) -> @Sendable () -> Void {
            var address = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultInputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            let block: AudioObjectPropertyListenerBlock = { _, _ in
                handler()
            }
            let status = AudioObjectAddPropertyListenerBlock(
                AudioObjectID(kAudioObjectSystemObject),
                &address,
                listenerQueue,
                block
            )
            guard status == noErr else { return {} }

            let state = ListenerRegistration(queue: listenerQueue, block: block)
            return {
                state.cancel()
            }
        }

        private final class ListenerRegistration: @unchecked Sendable {
            private let lock = NSLock()
            private let queue: DispatchQueue
            private var block: AudioObjectPropertyListenerBlock?

            init(queue: DispatchQueue, block: @escaping AudioObjectPropertyListenerBlock) {
                self.queue = queue
                self.block = block
            }

            func cancel() {
                let toRemove: AudioObjectPropertyListenerBlock? = lock.withLock {
                    let current = block
                    block = nil
                    return current
                }
                guard let toRemove else { return }
                var address = AudioObjectPropertyAddress(
                    mSelector: kAudioHardwarePropertyDefaultInputDevice,
                    mScope: kAudioObjectPropertyScopeGlobal,
                    mElement: kAudioObjectPropertyElementMain
                )
                AudioObjectRemovePropertyListenerBlock(
                    AudioObjectID(kAudioObjectSystemObject),
                    &address,
                    queue,
                    toRemove
                )
            }
        }
    }

    public enum HostVirtualMicStateStoreError: Error, Sendable {
        case invalidBackup
        case directorySetupFailed(Int32)
        case tempFileCreateFailed(Int32)
        case writeFailed(Int32)
        case renameFailed(Int32)
    }

    /// Crash-safe, `0o700` dir / `0o600` file atomic JSON store under
    /// `~/.nexting/remote-host/` for:
    /// - `virtual-mic-config.json` (shared between `--serve` and `--remote-host`)
    /// - `default-input-backup.json` (written atomically BEFORE switching default input)
    public struct HostVirtualMicStateStore: Sendable {
        public static let configFilename = "virtual-mic-config.json"
        public static let backupFilename = "default-input-backup.json"
        private static let maxFileBytes = 16 * 1_024

        public let directoryURL: URL

        public var configURL: URL {
            directoryURL.appendingPathComponent(Self.configFilename, isDirectory: false)
        }

        public var backupURL: URL {
            directoryURL.appendingPathComponent(Self.backupFilename, isDirectory: false)
        }

        public init(home: URL = FileManager.default.homeDirectoryForCurrentUser) {
            self.directoryURL =
                home
                .appendingPathComponent(RemoteProductIdentity.stateDirectoryName, isDirectory: true)
                .appendingPathComponent("remote-host", isDirectory: true)
        }

        public init(directoryURL: URL) {
            self.directoryURL = directoryURL
        }

        public func loadConfig() -> RemoteMicVirtualMicConfig {
            guard let data = readRegularFile(at: configURL),
                let decoded = try? JSONDecoder().decode(RemoteMicVirtualMicConfig.self, from: data),
                decoded.version == RemoteMicVirtualMicConfig.currentVersion
            else {
                return .defaultConfig
            }
            return decoded
        }

        public func saveConfig(_ config: RemoteMicVirtualMicConfig) throws {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            let data = try encoder.encode(config)
            try writeAtomically(data, to: configURL)
        }

        public func loadBackup() -> RemoteMicDefaultInputBackup? {
            guard let data = readRegularFile(at: backupURL),
                let decoded = try? JSONDecoder().decode(RemoteMicDefaultInputBackup.self, from: data),
                decoded.isValid
            else {
                return nil
            }
            return decoded
        }

        public func saveBackup(_ backup: RemoteMicDefaultInputBackup) throws {
            guard backup.isValid else {
                throw HostVirtualMicStateStoreError.invalidBackup
            }
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            let data = try encoder.encode(backup)
            try writeAtomically(data, to: backupURL)
        }

        public func deleteBackup() {
            do {
                try FileManager.default.removeItem(at: backupURL)
            } catch let error as NSError
                where error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError
            {
                return
            } catch {
                HostDiag.log("virtual mic backup delete failed: \(error.localizedDescription)")
            }
        }

        private func readRegularFile(at url: URL) -> Data? {
            let fd = open(url.path, O_RDONLY | O_NOFOLLOW)
            guard fd >= 0 else { return nil }
            defer { close(fd) }

            var info = stat()
            guard fstat(fd, &info) == 0,
                (info.st_mode & S_IFMT) == S_IFREG,
                info.st_size > 0,
                info.st_size <= Self.maxFileBytes
            else {
                return nil
            }

            let expected = Int(info.st_size)
            var buffer = Data(count: expected)
            var totalRead = 0
            let ok = buffer.withUnsafeMutableBytes { raw -> Bool in
                guard let base = raw.baseAddress else { return false }
                while totalRead < expected {
                    let count = read(fd, base.advanced(by: totalRead), expected - totalRead)
                    if count < 0 {
                        if errno == EINTR { continue }
                        return false
                    }
                    if count == 0 { break }
                    totalRead += count
                }
                return true
            }
            guard ok else { return nil }
            if totalRead < expected {
                buffer.removeSubrange(totalRead..<expected)
            }
            return buffer
        }

        private func writeAtomically(_ data: Data, to destination: URL) throws {
            let fm = FileManager.default
            do {
                try fm.createDirectory(at: directoryURL, withIntermediateDirectories: true)
            } catch {
                throw HostVirtualMicStateStoreError.directorySetupFailed(errno)
            }
            if chmod(directoryURL.path, 0o700) != 0 {
                throw HostVirtualMicStateStoreError.directorySetupFailed(errno)
            }

            let tempURL = directoryURL.appendingPathComponent(
                ".\(destination.lastPathComponent).tmp-\(UUID().uuidString)",
                isDirectory: false
            )
            let fd = open(tempURL.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
            guard fd >= 0 else {
                throw HostVirtualMicStateStoreError.tempFileCreateFailed(errno)
            }
            var closed = false
            defer {
                if !closed { close(fd) }
            }

            // Ensure exact 0o600 regardless of process umask.
            _ = fchmod(fd, 0o600)

            let writeErr: Int32 = data.withUnsafeBytes { raw in
                guard let base = raw.baseAddress else { return 0 }
                var written = 0
                while written < data.count {
                    let count = write(fd, base.advanced(by: written), data.count - written)
                    if count < 0 {
                        if errno == EINTR { continue }
                        return errno
                    }
                    written += count
                }
                return 0
            }
            if writeErr != 0 {
                close(fd)
                closed = true
                unlink(tempURL.path)
                throw HostVirtualMicStateStoreError.writeFailed(writeErr)
            }

            if fsync(fd) != 0 {
                let err = errno
                close(fd)
                closed = true
                unlink(tempURL.path)
                throw HostVirtualMicStateStoreError.writeFailed(err)
            }

            close(fd)
            closed = true

            if rename(tempURL.path, destination.path) != 0 {
                let err = errno
                unlink(tempURL.path)
                throw HostVirtualMicStateStoreError.renameFailed(err)
            }
        }
    }

    /// Startup crash recovery and exit safety helpers for `default-input-backup.json`.
    public enum HostVirtualMicDefaultInputRecovery {
        public enum Outcome: Equatable, Sendable {
            case noBackup
            case ownerStillAlive
            case restored(uid: String)
            case restoreFailed(uid: String)
            case skippedDifferentDefault
            case previousDeviceMissing
        }

        /// Called at `--remote-host` and `--serve` startup. Restores the
        /// previous default input ONLY when the recorded `hostPid` is no longer
        /// alive, the current default input is still `Nexting Mic`, and the
        /// previous device is still present; always deletes stale backup files.
        @discardableResult
        public static func recoverStaleBackupIfNeeded(
            store: HostVirtualMicStateStore = HostVirtualMicStateStore(),
            audio: any HostDefaultInputDeviceSystem = HostCoreAudioDefaultInputSystem(),
            isOwnerProcessAlive: (Int32) -> Bool
        ) -> Outcome {
            let backup = store.loadBackup()
            let ownerAlive = backup.map { isOwnerProcessAlive($0.hostPid) } ?? false
            let currentUID = audio.defaultInputDevice()?.uid
            let previousPresent = backup.map { audio.isDevicePresent(uid: $0.previousDefaultInputUID) } ?? false

            let decision = RemoteMicDefaultInputPolicy.evaluateStartupRecovery(
                backup: backup,
                ownerProcessAlive: ownerAlive,
                currentDefaultInputUID: currentUID,
                previousDevicePresent: previousPresent
            )
            switch decision {
            case .noBackup:
                return .noBackup
            case .ownerStillAlive:
                return .ownerStillAlive
            case .apply(let restoreDecision):
                let outcome = applyRestoreDecision(restoreDecision, store: store, audio: audio)
                HostDiag.log("virtual mic startup recovery outcome=\(outcome)")
                return outcome
            }
        }

        /// Graceful-exit belt-and-suspenders restore for any backup owned by
        /// this process PID.
        @discardableResult
        public static func restoreOwnedBackupOnExit(
            hostPid: Int32 = ProcessInfo.processInfo.processIdentifier,
            store: HostVirtualMicStateStore = HostVirtualMicStateStore(),
            audio: any HostDefaultInputDeviceSystem = HostCoreAudioDefaultInputSystem()
        ) -> Outcome {
            guard let backup = store.loadBackup(), backup.hostPid == hostPid else {
                return .noBackup
            }
            let currentUID = audio.defaultInputDevice()?.uid
            let previousPresent = audio.isDevicePresent(uid: backup.previousDefaultInputUID)
            let decision = RemoteMicDefaultInputPolicy.evaluateRestore(
                backup: backup,
                currentDefaultInputUID: currentUID,
                previousDevicePresent: previousPresent
            )
            return applyRestoreDecision(decision, store: store, audio: audio)
        }

        fileprivate static func applyRestoreDecision(
            _ decision: RemoteMicDefaultInputPolicy.RestoreDecision,
            store: HostVirtualMicStateStore,
            audio: any HostDefaultInputDeviceSystem
        ) -> Outcome {
            switch decision {
            case .restore(let previousUID):
                let ok = audio.setDefaultInputDevice(uid: previousUID)
                store.deleteBackup()
                return ok ? .restored(uid: previousUID) : .restoreFailed(uid: previousUID)
            case .skipDifferentDefault:
                store.deleteBackup()
                return .skippedDifferentDefault
            case .previousDeviceMissing:
                store.deleteBackup()
                return .previousDeviceMissing
            }
        }
    }

    /// Session-scoped controller managing per-take automatic temporary
    /// default-input switching, manual HUD pin/restore, live external change
    /// tracking, and guaranteed restore on take end / fail-closed / disconnect.
    public final class HostVirtualMicDefaultInputController: @unchecked Sendable {
        public struct Snapshot: Equatable, Sendable {
            public let hints: RemoteMicDefaultInputHints
            public let notice: HostRemoteMicIndicatorPolicy.DefaultInputNotice
            public let temporarySwitchActive: Bool

            public init(
                hints: RemoteMicDefaultInputHints,
                notice: HostRemoteMicIndicatorPolicy.DefaultInputNotice,
                temporarySwitchActive: Bool
            ) {
                self.hints = hints
                self.notice = notice
                self.temporarySwitchActive = temporarySwitchActive
            }
        }

        private enum SwitchOwnership: Equatable {
            case none
            case autoSwitch
            case manualPinned
        }

        private let lock = NSLock()
        private let sessionId: String
        private let hostPid: Int32
        private let store: HostVirtualMicStateStore
        private let audio: any HostDefaultInputDeviceSystem
        private let nowISO8601: @Sendable () -> String

        private var activeBackup: RemoteMicDefaultInputBackup?
        private var switchOwnership: SwitchOwnership = .none
        private var observerCancel: (@Sendable () -> Void)?

        public init(
            sessionId: String,
            hostPid: Int32 = ProcessInfo.processInfo.processIdentifier,
            store: HostVirtualMicStateStore = HostVirtualMicStateStore(),
            audio: any HostDefaultInputDeviceSystem = HostCoreAudioDefaultInputSystem(),
            nowISO8601: @escaping @Sendable () -> String = {
                ISO8601DateFormatter().string(from: Date())
            }
        ) {
            self.sessionId = sessionId
            self.hostPid = hostPid
            self.store = store
            self.audio = audio
            self.nowISO8601 = nowISO8601
        }

        deinit {
            stopObserving()
        }

        /// True when the current temporary switch was performed by per-take
        /// auto-switch (not manually pinned by the user) and therefore should
        /// auto-restore after the take ends.
        public var shouldAutoRestoreAfterTake: Bool {
            lock.withLock {
                switchOwnership == .autoSwitch && activeBackup != nil
            }
        }

        /// True when the user explicitly clicked `"Switch Temporarily"` and the
        /// switch remains pinned until `"Restore Mic"` or disconnect/quit.
        public var isManuallyPinned: Bool {
            lock.withLock {
                switchOwnership == .manualPinned
            }
        }

        public func startObserving(_ onChanged: @escaping @Sendable () -> Void) {
            let previousCancel: (@Sendable () -> Void)? = lock.withLock {
                let prev = observerCancel
                observerCancel = audio.observeDefaultInputChanged(onChanged)
                return prev
            }
            previousCancel?()
        }

        public func stopObserving() {
            let cancel: (@Sendable () -> Void)? = lock.withLock {
                let current = observerCancel
                observerCancel = nil
                return current
            }
            cancel?()
        }

        public func inspect(
            driverState: RemoteMicDriverState,
            consumersActive: Bool
        ) -> Snapshot {
            lock.withLock {
                inspectLocked(driverState: driverState, consumersActive: consumersActive)
            }
        }

        /// Called when a remote speak take is accepted (`gate.open = true`).
        /// Unconditionally backs up and switches the system default input to
        /// `Nexting Mic` when `autoSwitchDefaultInput == true && driverState == .ready`
        /// (never blocked by `isDeviceRunningSomewhere`, never permanently latched).
        /// Preserves existing manual pin or still-active auto-switch across rapid
        /// back-to-back PTT takes without flapping CoreAudio.
        public func prepareForSpeakStart(
            driverState: RemoteMicDriverState,
            consumersActive: Bool
        ) -> Snapshot {
            lock.withLock {
                reconcileExternalSwitchLocked()

                let config = store.loadConfig()
                let current = audio.defaultInputDevice()
                let decision = RemoteMicDefaultInputPolicy.evaluateAutoSwitch(
                    .init(
                        driverState: driverState,
                        defaultInputUID: current?.uid,
                        defaultInputName: current?.name,
                        autoSwitchEnabled: config.autoSwitchDefaultInput,
                        alreadyTemporarilySwitched: activeBackup != nil || switchOwnership != .none
                    )
                )

                if case .switchToNextingMic(let previousUID, let previousName) = decision {
                    performBackupAndSwitchLocked(
                        previousUID: previousUID,
                        previousName: previousName,
                        ownership: .autoSwitch
                    )
                }

                return inspectLocked(driverState: driverState, consumersActive: consumersActive)
            }
        }

        /// Restores the previous default input ONLY when owned by per-take
        /// auto-switch (leaves an explicit manual pin untouched).
        public func restoreAutoSwitchIfOwned(
            driverState: RemoteMicDriverState,
            consumersActive: Bool
        ) -> Snapshot {
            lock.withLock {
                reconcileExternalSwitchLocked()
                if switchOwnership == .autoSwitch {
                    _ = restoreLocked()
                }
                return inspectLocked(driverState: driverState, consumersActive: consumersActive)
            }
        }

        /// Unconditionally restores any active temporary switch (auto-switched
        /// or manually pinned) — used on transport loss, driver loss, or quit.
        public func restoreAllAndInspect(
            driverState: RemoteMicDriverState,
            consumersActive: Bool
        ) -> Snapshot {
            lock.withLock {
                switchOwnership = .none
                _ = restoreLocked()
                return inspectLocked(driverState: driverState, consumersActive: consumersActive)
            }
        }

        public func switchManually(
            driverState: RemoteMicDriverState,
            consumersActive: Bool
        ) -> Snapshot {
            lock.withLock {
                reconcileExternalSwitchLocked()
                let current = audio.defaultInputDevice()
                if driverState == .ready,
                    switchOwnership == .autoSwitch,
                    current?.uid == RemoteMicCapability.publicDeviceUID
                {
                    switchOwnership = .manualPinned
                    return inspectLocked(driverState: driverState, consumersActive: consumersActive)
                }

                let decision = RemoteMicDefaultInputPolicy.evaluateManualSwitch(
                    driverState: driverState,
                    defaultInputUID: current?.uid,
                    defaultInputName: current?.name
                )
                if case .switchToNextingMic(let previousUID, let previousName) = decision {
                    if let previousUID {
                        performBackupAndSwitchLocked(
                            previousUID: previousUID,
                            previousName: previousName,
                            ownership: .manualPinned
                        )
                    } else if audio.setDefaultInputDevice(uid: RemoteMicCapability.publicDeviceUID) {
                        switchOwnership = .manualPinned
                    }
                }
                return inspectLocked(driverState: driverState, consumersActive: consumersActive)
            }
        }

        public func restoreManually(
            driverState: RemoteMicDriverState,
            consumersActive: Bool
        ) -> Snapshot {
            lock.withLock {
                switchOwnership = .none
                _ = restoreLocked()
                return inspectLocked(driverState: driverState, consumersActive: consumersActive)
            }
        }

        @discardableResult
        public func restoreIfNeeded() -> HostVirtualMicDefaultInputRecovery.Outcome {
            lock.withLock {
                switchOwnership = .none
                return restoreLocked()
            }
        }

        @discardableResult
        private func performBackupAndSwitchLocked(
            previousUID: String,
            previousName: String?,
            ownership: SwitchOwnership
        ) -> Bool {
            let backup = RemoteMicDefaultInputBackup(
                previousDefaultInputUID: previousUID,
                previousDefaultInputName: previousName,
                switchedAt: nowISO8601(),
                sessionId: sessionId,
                hostPid: hostPid
            )
            // Atomic backup MUST succeed before altering macOS system default input.
            do {
                try store.saveBackup(backup)
            } catch {
                HostDiag.log("virtual mic backup write failed; aborting default input switch: \(error)")
                return false
            }

            guard audio.setDefaultInputDevice(uid: RemoteMicCapability.publicDeviceUID) else {
                store.deleteBackup()
                HostDiag.log("virtual mic failed to switch default input to Nexting Mic")
                return false
            }
            activeBackup = backup
            switchOwnership = ownership
            HostDiag.log("virtual mic temporarily switched default input to Nexting Mic")
            return true
        }

        @discardableResult
        private func restoreLocked() -> HostVirtualMicDefaultInputRecovery.Outcome {
            let backup: RemoteMicDefaultInputBackup?
            if let existing = activeBackup {
                backup = existing
            } else if let persisted = store.loadBackup(),
                persisted.sessionId == sessionId,
                persisted.hostPid == hostPid
            {
                backup = persisted
            } else {
                backup = nil
            }
            activeBackup = nil
            switchOwnership = .none
            guard let backup else { return .noBackup }

            let currentUID = audio.defaultInputDevice()?.uid
            let previousPresent = audio.isDevicePresent(uid: backup.previousDefaultInputUID)
            let decision = RemoteMicDefaultInputPolicy.evaluateRestore(
                backup: backup,
                currentDefaultInputUID: currentUID,
                previousDevicePresent: previousPresent
            )
            let outcome = HostVirtualMicDefaultInputRecovery.applyRestoreDecision(
                decision,
                store: store,
                audio: audio
            )
            HostDiag.log("virtual mic default input restore outcome=\(outcome)")
            return outcome
        }

        private func reconcileExternalSwitchLocked() {
            guard activeBackup != nil || switchOwnership != .none else { return }
            let current = audio.defaultInputDevice()
            // If user (or macOS, e.g. plugging in AirPods) switched away from Nexting Mic
            // to another concrete device, drop our backup and ownership so we never clobber it.
            if let uid = current?.uid, uid != RemoteMicCapability.publicDeviceUID {
                activeBackup = nil
                switchOwnership = .none
                store.deleteBackup()
            }
        }

        private func inspectLocked(
            driverState: RemoteMicDriverState,
            consumersActive: Bool
        ) -> Snapshot {
            reconcileExternalSwitchLocked()
            let current = audio.defaultInputDevice()
            let isNextingMic = current?.uid == RemoteMicCapability.publicDeviceUID
            let temporarySwitchActive = (activeBackup != nil || switchOwnership != .none) && isNextingMic

            let hints = RemoteMicDefaultInputPolicy.makeHints(
                driverState: driverState,
                defaultInputUID: current?.uid,
                temporarySwitchActive: temporarySwitchActive,
                previousDefaultRunningSomewhere: false,
                consumersActive: consumersActive
            )

            let notice: HostRemoteMicIndicatorPolicy.DefaultInputNotice
            if driverState != .ready {
                notice = .none
            } else if temporarySwitchActive {
                notice = .temporarySwitched
            } else if !isNextingMic && !consumersActive {
                notice = .notSystemInput
            } else {
                notice = .none
            }

            return Snapshot(
                hints: hints,
                notice: notice,
                temporarySwitchActive: temporarySwitchActive
            )
        }
    }
#endif
