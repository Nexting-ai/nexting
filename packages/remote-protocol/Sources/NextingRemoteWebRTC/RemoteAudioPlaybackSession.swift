#if os(iOS)
    import AVFoundation
    import Foundation
    import NextingRemoteProtocol

    /// Reason why the iOS audio session interrupted an active Remote Virtual Microphone capture.
    public enum RemoteAudioInterruptionReason: String, Equatable, Hashable, Sendable {
        case interrupted = "audio_interrupted"
        case mediaServicesReset = "media_services_reset"
        case headsetDisconnected = "headset_disconnected"
    }

    /// Session ownership shared between remote computer audio playback, Remote Virtual
    /// Microphone capture, and the phone's press-to-talk speech-to-text recorder.
    ///
    /// Invariants:
    /// - Listening never requests microphone access or switches out of `.playback` + `[.mixWithOthers]`.
    /// - Remote Mic upgrades to `.playAndRecord` + `.voiceChat` + Bluetooth HFP + speaker only while
    ///   actively transmitting, and immediately downgrades (or deactivates) when muted.
    /// - System interruptions (calls, Siri, alarms), media-service resets, and headset unplug events
    ///   fail-closed all Remote Mic owners immediately and NEVER auto-resume Remote Mic.
    public final class RemoteAudioPlaybackSession: @unchecked Sendable {
        private static let shared = RemoteAudioPlaybackSession()
        private let lock = NSRecursiveLock()
        private var playbackOwners: Set<UUID> = []
        private var micOwners: [UUID: @Sendable (RemoteAudioInterruptionReason) -> Void] = [:]
        /// Tracks an external recorder (e.g. STTManager) holding `.playAndRecord`
        /// so asynchronous Remote Mic or playback release never downgrades or
        /// deactivates the session mid-recording.
        private var externalRecorderCount = 0
        private var interruptionObserver: NSObjectProtocol?
        private var mediaResetObserver: NSObjectProtocol?
        private var routeChangeObserver: NSObjectProtocol?

        /// Bit `0x4` is `AVAudioSessionCategoryOptionAllowBluetooth` (iOS 1.0+), renamed to
        /// `AVAudioSessionCategoryOptionAllowBluetoothHFP` in the iOS 26 SDK.
        private static let bluetoothHFPOption = AVAudioSession.CategoryOptions(rawValue: 0x4)

        public static var isActive: Bool {
            shared.lock.withLock { !shared.playbackOwners.isEmpty || !shared.micOwners.isEmpty }
        }

        public static var isRemoteMicActive: Bool {
            shared.lock.withLock { !shared.micOwners.isEmpty }
        }

        static func acquire() throws -> UUID {
            try shared.lock.withLock { try shared.acquirePlaybackLocked() }
        }

        static func release(_ token: UUID) {
            shared.lock.withLock { shared.releasePlaybackLocked(token) }
        }

        static func acquireRemoteMic(
            onInterrupted: @escaping @Sendable (RemoteAudioInterruptionReason) -> Void
        ) throws -> UUID {
            try shared.lock.withLock { try shared.acquireRemoteMicLocked(onInterrupted: onInterrupted) }
        }

        static func releaseRemoteMic(_ token: UUID) {
            shared.lock.withLock { shared.releaseRemoteMicLocked(token) }
        }

        public static func beginExternalRecording() {
            shared.lock.withLock { shared.externalRecorderCount += 1 }
        }

        public static func resumeAfterRecording() -> Bool {
            shared.lock.withLock {
                if shared.externalRecorderCount > 0 {
                    shared.externalRecorderCount -= 1
                }
                return shared.resumeLocked()
            }
        }

        private func acquirePlaybackLocked() throws -> UUID {
            let token = UUID()
            let wasEmpty = playbackOwners.isEmpty && micOwners.isEmpty
            if micOwners.isEmpty && playbackOwners.isEmpty && externalRecorderCount == 0 {
                try activatePlayback()
            }
            playbackOwners.insert(token)
            if wasEmpty {
                installObserversLocked()
            }
            return token
        }

        private func releasePlaybackLocked(_ token: UUID) {
            playbackOwners.remove(token)
            guard playbackOwners.isEmpty && micOwners.isEmpty else { return }
            removeObserversLocked()
            guard externalRecorderCount == 0 else { return }
            // A separate recorder (e.g. STTManager) may still own playAndRecord while teardown runs.
            if AVAudioSession.sharedInstance().category == .playback {
                deactivateSessionQuietly()
            }
        }

        private func acquireRemoteMicLocked(
            onInterrupted: @escaping @Sendable (RemoteAudioInterruptionReason) -> Void
        ) throws -> UUID {
            let token = UUID()
            let hadMicOwners = !micOwners.isEmpty
            let wasEmpty = playbackOwners.isEmpty && micOwners.isEmpty
            if !hadMicOwners {
                try activateRemoteMic()
            }
            micOwners[token] = onInterrupted
            if wasEmpty {
                installObserversLocked()
            }
            return token
        }

        private func releaseRemoteMicLocked(_ token: UUID) {
            let removed = micOwners.removeValue(forKey: token) != nil
            guard removed, micOwners.isEmpty else { return }
            if externalRecorderCount > 0 {
                if playbackOwners.isEmpty { removeObserversLocked() }
                return
            }
            if !playbackOwners.isEmpty {
                do { try activatePlayback() } catch { WebRTCDiag.log("remote audio playback restore after mic failed") }
                return
            }
            removeObserversLocked()
            deactivateSessionQuietly()
        }

        /// Returns true while remote playback or mic owns the session, even if interrupted.
        private func resumeLocked() -> Bool {
            guard externalRecorderCount == 0 else { return true }
            guard !playbackOwners.isEmpty || !micOwners.isEmpty else { return false }
            // Never auto-resume Remote Mic after another recorder or interruption; only playback.
            guard micOwners.isEmpty else { return true }
            do { try activatePlayback() } catch { WebRTCDiag.log("remote audio playback temporarily unavailable") }
            return true
        }

        private func installObserversLocked() {
            guard interruptionObserver == nil else { return }
            let center = NotificationCenter.default
            interruptionObserver = center.addObserver(
                forName: AVAudioSession.interruptionNotification,
                object: nil,
                queue: nil
            ) { [weak self] notification in
                self?.handleInterruption(notification)
            }
            mediaResetObserver = center.addObserver(
                forName: AVAudioSession.mediaServicesWereResetNotification,
                object: nil,
                queue: nil
            ) { [weak self] _ in
                self?.notifyMicOwners(.mediaServicesReset)
            }
            routeChangeObserver = center.addObserver(
                forName: AVAudioSession.routeChangeNotification,
                object: nil,
                queue: nil
            ) { [weak self] notification in
                self?.handleRouteChange(notification)
            }
        }

        private func removeObserversLocked() {
            let center = NotificationCenter.default
            if let interruptionObserver { center.removeObserver(interruptionObserver) }
            if let mediaResetObserver { center.removeObserver(mediaResetObserver) }
            if let routeChangeObserver { center.removeObserver(routeChangeObserver) }
            interruptionObserver = nil
            mediaResetObserver = nil
            routeChangeObserver = nil
        }

        private func handleInterruption(_ notification: Notification) {
            guard let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                let type = AVAudioSession.InterruptionType(rawValue: rawType)
            else { return }
            switch type {
            case .began:
                notifyMicOwners(.interrupted)
            case .ended:
                guard let rawOptions = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt,
                    AVAudioSession.InterruptionOptions(rawValue: rawOptions).contains(.shouldResume)
                else { return }
                // Playback may resume on `.shouldResume`; Remote Mic NEVER auto-reopens.
                _ = lock.withLock { resumeLocked() }
            @unknown default:
                notifyMicOwners(.interrupted)
            }
        }

        private func handleRouteChange(_ notification: Notification) {
            guard let rawReason = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                let reason = AVAudioSession.RouteChangeReason(rawValue: rawReason)
            else { return }
            if reason == .oldDeviceUnavailable {
                notifyMicOwners(.headsetDisconnected)
            }
        }

        private func notifyMicOwners(_ reason: RemoteAudioInterruptionReason) {
            let callbacks = lock.withLock { Array(micOwners.values) }
            for callback in callbacks {
                callback(reason)
            }
        }

        private func activatePlayback() throws {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            try session.setActive(true)
        }

        private func activateRemoteMic() throws {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [Self.bluetoothHFPOption, .defaultToSpeaker]
            )
            try? session.setPreferredSampleRate(Double(RemoteMicCapability.sampleRate))
            try? session.setPreferredIOBufferDuration(0.01)
            try session.setActive(true)
        }

        private func deactivateSessionQuietly() {
            do { try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) } catch {
                WebRTCDiag.log("remote audio session release failed")
            }
        }
    }
#endif
