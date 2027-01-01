#if os(macOS)
    import CryptoKit
    import Foundation
    import NextingRemoteProtocol

    public actor HostCoverPublisher {
        private struct Upload {
            let hostID: String
            let credentialVersion: Int
            let fingerprint: String
            let sha256: String
            let confirmedAt: Date
        }

        private let inspect: @Sendable () -> String?
        private let capture: @Sendable () -> HostCoverSnapshot?
        private let upload: @Sendable (Data, HostPresenceReceipt) async throws -> Void
        private let now: @Sendable () -> Date
        // Deliberately process-local: the old global UserDefaults fingerprint
        // could suppress uploads forever after account switches or lost DB rows.
        private var lastUpload: Upload?
        private var publishing = false

        public init(
            inspect: @escaping @Sendable () -> String? = {
                HostCoverCapture.wallpaperURL().map(HostCoverCapture.fingerprint(for:))
            },
            capture: @escaping @Sendable () -> HostCoverSnapshot?,
            upload: @escaping @Sendable (Data, HostPresenceReceipt) async throws -> Void,
            now: @escaping @Sendable () -> Date = { Date() }
        ) {
            self.inspect = inspect
            self.capture = capture
            self.upload = upload
            self.now = now
        }

        public func publish(event: RemoteHostCoverEvent, presence: HostPresenceReceipt) async {
            guard event != .sessionEnded, !publishing, !Task.isCancelled,
                let fingerprint = inspect(), !fingerprint.isEmpty
            else { return }
            if let saved = lastUpload,
                saved.hostID == presence.hostId,
                saved.credentialVersion == presence.credentialVersion,
                saved.fingerprint == fingerprint
            {
                if let cloud = presence.cover {
                    if cloud.sha256 == saved.sha256 { return }
                } else if now().timeIntervalSince(saved.confirmedAt) < 86_400 {
                    // Mixed-version Cloud: repair at startup and at least daily.
                    return
                }
            }
            guard let snapshot = capture(),
                RemoteHostCoverPolicy.isAcceptableJpeg(snapshot.jpeg)
            else { return }
            publishing = true
            defer { publishing = false }
            do {
                try await upload(snapshot.jpeg, presence)
                try Task.checkCancellation()
                lastUpload = Upload(
                    hostID: presence.hostId,
                    credentialVersion: presence.credentialVersion,
                    fingerprint: snapshot.fingerprint,
                    sha256: SHA256.hash(data: snapshot.jpeg)
                        .map { String(format: "%02x", $0) }.joined(),
                    confirmedAt: now()
                )
            } catch {
                // No receipt is saved on failure; the next presence tick retries.
                return
            }
        }
    }
#endif
