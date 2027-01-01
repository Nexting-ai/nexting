#if os(macOS)
    import CryptoKit
    import Foundation
    import NextingRemoteProtocol
    import NextingRemoteWebRTC

    public struct HostCapabilities: Codable, Equatable, Sendable {
        public let video: [String]
        public let input: Bool

        public init(video: [String], input: Bool) {
            self.video = video
            self.input = input
        }
    }

    public enum HostCapabilityProfile {
        public static let capabilities = HostCapabilities(
            video: ["h264"],
            input: true
        )

        public static func digest() throws -> String {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            let data = try encoder.encode(capabilities)
            return SHA256.hash(data: data)
                .map { String(format: "%02x", $0) }
                .joined()
        }
    }

    enum HostRequestedQualityProfile {
        static func select(
            width: Int,
            height: Int
        ) -> RemoteQualityProfile {
            let maximumDimension = max(width, height)
            if maximumDimension <= RemoteQualityProfile.responsive.maximumDimension {
                return .responsive
            }
            if maximumDimension <= RemoteQualityProfile.balanced.maximumDimension {
                return .balanced
            }
            return .sharp
        }
    }

    public struct HostAuthenticationChallenge: Equatable, Sendable {
        public let id: String
        public let challenge: String
        public let expiresAt: Int64

        public init(id: String, challenge: String, expiresAt: Int64) {
            self.id = id
            self.challenge = challenge
            self.expiresAt = expiresAt
        }
    }

    public struct HostAuthenticationProof: Equatable, Sendable {
        public let challengeId: String
        public let signature: Data

        public init(challengeId: String, signature: Data) {
            self.challengeId = challengeId
            self.signature = signature
        }
    }

    /// nil state = old Cloud; a state with nil sha256 = authoritative missing cover.
    public struct HostCoverState: Codable, Equatable, Sendable {
        public let sha256: String?

        public init(sha256: String?) { self.sha256 = sha256 }
    }

    public struct HostPresenceReceipt: Equatable, Sendable {
        public let hostId: String
        public let credentialVersion: Int
        public let expiresAt: Int64
        public let wallpaperRequest: RemoteWallpaperQuery?
        public let cover: HostCoverState?
        /// The phone's 「解除防窥」, also carried by presence because a running
        /// session holds the claim loop.
        public let privacyReleaseRequestId: String?

        public init(
            hostId: String,
            credentialVersion: Int,
            expiresAt: Int64,
            cover: HostCoverState? = nil,
            wallpaperRequest: RemoteWallpaperQuery? = nil,
            privacyReleaseRequestId: String? = nil
        ) {
            self.wallpaperRequest = wallpaperRequest
            self.cover = cover
            self.privacyReleaseRequestId = privacyReleaseRequestId
            self.hostId = hostId
            self.credentialVersion = credentialVersion
            self.expiresAt = expiresAt
        }
    }

    public struct HostClaimedSession: Equatable, Sendable {
        public let id: String
        public let hostId: String
        public let controllerDeviceId: String
        public let state: String
        public let scopes: [String]
        public let requestedQualityProfile: RemoteQualityProfile
        public let requestedQualityPreset: RemoteVideoQualityPreset?
        public let requestedViewportLongestEdge: Int?
        public let supportsAdaptivePreset: Bool
        public let supportsDisplaySwitch: Bool
        public let supportsLocalCursor: Bool
        public let supportsVideoCursor: Bool
        public let supportsSpriteCursor: Bool
        public let supportsControlAvailability: Bool
        public let supportsAgentContext: Bool
        public let supportsTerminalCandidates: Bool
        public let supportsComputerAgent: Bool
        public let supportsAdaptiveInput: Bool
        public let supportsAutoUnlock: Bool
        public let supportsLockState: Bool
        public let supportsCredentialUnlock: Bool
        public let supportsInputRedundancy: Bool
        /// The controller can show and turn off the privacy cover.
        public let supportsPrivacy: Bool
        /// Controller advertised `video.hevc.v1` (hardware HEVC decode).
        public let supportsHEVC: Bool
        /// Controller rebuilds after `host_restarting` (see RemoteSignalRecoveryPolicy).
        public let supportsHostRestart: Bool
        /// Scopes are exactly `["file"]`: no capture, input, audio, clipboard
        /// or privacy — only the `file` data channel (`session.fileOnly.v1`).
        public var isFileOnly: Bool { Self.isFileOnly(scopes: scopes) }
        /// Standalone mic-only session (`["mic"]` or `["mic", "input"]`):
        /// no capture, video, system audio, clipboard, file, or privacy — only
        /// inbound remote mic audio + `remote-mic` control channel (plus
        /// `mic.hotkey.v1` when `"input"` is present).
        public var isMicOnly: Bool { Self.isMicOnly(scopes: scopes) }
        public let signalToken: String
        public let signalTokenExpiresAt: Int64
        public let iceServers: [RemoteICEServer]

        public init(
            id: String,
            hostId: String,
            controllerDeviceId: String,
            state: String,
            scopes: [String],
            requestedQualityProfile: RemoteQualityProfile,
            requestedQualityPreset: RemoteVideoQualityPreset? = nil,
            requestedViewportLongestEdge: Int? = nil,
            supportsAdaptivePreset: Bool = false,
            supportsDisplaySwitch: Bool = false,
            supportsLocalCursor: Bool = false,
            supportsVideoCursor: Bool = false,
            supportsSpriteCursor: Bool = false,
            supportsControlAvailability: Bool = false,
            supportsAgentContext: Bool = false,
            supportsTerminalCandidates: Bool = false,
            supportsComputerAgent: Bool = false,
            supportsAdaptiveInput: Bool = false,
            supportsAutoUnlock: Bool = false,
            supportsLockState: Bool = false,
            supportsCredentialUnlock: Bool = false,
            supportsInputRedundancy: Bool = false,
            supportsPrivacy: Bool = false,
            supportsHEVC: Bool = false,
            supportsHostRestart: Bool = false,
            signalToken: String,
            signalTokenExpiresAt: Int64,
            iceServers: [RemoteICEServer]
        ) {
            self.id = id
            self.hostId = hostId
            self.controllerDeviceId = controllerDeviceId
            self.state = state
            self.scopes = scopes
            self.requestedQualityProfile = requestedQualityProfile
            self.requestedQualityPreset = requestedQualityPreset
            self.requestedViewportLongestEdge = requestedViewportLongestEdge
            self.supportsAdaptivePreset = supportsAdaptivePreset
            self.supportsDisplaySwitch = supportsDisplaySwitch
            self.supportsLocalCursor = supportsLocalCursor
            self.supportsVideoCursor = supportsVideoCursor
            self.supportsSpriteCursor = supportsSpriteCursor
            self.supportsControlAvailability = supportsControlAvailability
            self.supportsAgentContext = supportsAgentContext
            self.supportsTerminalCandidates = supportsTerminalCandidates
            self.supportsComputerAgent = supportsComputerAgent
            self.supportsAdaptiveInput = supportsAdaptiveInput
            self.supportsAutoUnlock = supportsAutoUnlock
            self.supportsLockState = supportsLockState
            self.supportsCredentialUnlock = supportsCredentialUnlock
            self.supportsInputRedundancy = supportsInputRedundancy
            self.supportsPrivacy = supportsPrivacy
            self.supportsHEVC = supportsHEVC
            self.supportsHostRestart = supportsHostRestart
            self.signalToken = signalToken
            self.signalTokenExpiresAt = signalTokenExpiresAt
            self.iceServers = iceServers
        }

        /// Scopes exactly `["file"]` (`RemoteFileTransferCapability.fileOnlySession`,
        /// advertised in claim features and presence heartbeats).
        public static func isFileOnly(scopes: [String]) -> Bool {
            scopes == [RemoteFileTransferCapability.scope]
        }

        /// Scopes are exactly `["mic"]` or `["mic", "input"]` (order-independent,
        /// no duplicates, no `"view"`, `"file"`, `"audio"`, or `"clipboard"`).
        public static func isMicOnly(scopes: [String]) -> Bool {
            let unique = Set(scopes)
            guard unique.count == scopes.count, unique.contains(RemoteMicCapability.scope) else {
                return false
            }
            return unique == [RemoteMicCapability.scope]
                || unique == [RemoteMicCapability.scope, "input"]
        }

        public var burnsSystemCursor: Bool {
            RemoteCursorCapturePolicy.burnIntoVideo(features: cursorFeatures)
        }

        public var drawsLocalCursorOverlay: Bool {
            RemoteCursorCapturePolicy.drawLocalOverlay(features: cursorFeatures)
        }

        /// This session's video codec. HEVC only when the controller decodes
        /// it, can report decoder failure (adaptive-input feedback), and this
        /// Mac's hardware encoder is usable; otherwise the H.264 baseline.
        public func videoCodec(hostEncodesHEVC: Bool) -> RemoteVideoCodec {
            RemoteVideoCodecNegotiation.select(
                controllerDecodesHEVC: supportsHEVC,
                controllerReportsFeedback: supportsAdaptiveInput,
                hostEncodesHEVC: hostEncodesHEVC
            )
        }

        private var cursorFeatures: [String] {
            [
                supportsLocalCursor ? RemoteCursorCapability.localV1 : nil,
                supportsVideoCursor ? RemoteCursorCapability.videoV1 : nil,
                supportsSpriteCursor ? RemoteCursorCapability.spriteV1 : nil,
            ].compactMap { $0 }
        }
    }

    public enum HostApprovalDecision: String, Codable, Sendable {
        case allowOnce = "allow_once"
        case alwaysAllow = "always_allow"
        case deny
    }

    public struct HostPendingApproval: Equatable, Sendable {
        public let id: String
        public let hostId: String
        public let controllerDeviceId: String
        public let scopes: [String]
        public let expiresAt: String

        public init(
            id: String,
            hostId: String,
            controllerDeviceId: String,
            scopes: [String],
            expiresAt: String
        ) {
            self.id = id
            self.hostId = hostId
            self.controllerDeviceId = controllerDeviceId
            self.scopes = scopes
            self.expiresAt = expiresAt
        }
    }

    public enum HostSessionClaim: Equatable, Sendable {
        case none
        case session(HostClaimedSession)
        case approvals([HostPendingApproval])
        /// The account's phone asked to end this Mac's 本机防窥模式.
        case privacyRelease(requestId: String)
    }

    public struct HostPresenceAvailability: Equatable, Sendable, Encodable {
        public enum State: String, Equatable, Sendable, Encodable {
            case ready
            case needsPermission = "needs_permission"
            case restartRequired = "restart_required"
        }

        public var state: State
        public var missingPermissions: [String]

        public init(
            state: State,
            missingPermissions: [String] = []
        ) {
            self.state = state
            self.missingPermissions = missingPermissions
        }

        private enum CodingKeys: String, CodingKey {
            case state
            case missingPermissions
        }

        public func encode(to encoder: Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(state, forKey: .state)
            if !missingPermissions.isEmpty {
                try container.encode(
                    missingPermissions,
                    forKey: .missingPermissions
                )
            }
        }
    }

    public struct HostRoomSignalCredentials: Equatable, Sendable, Decodable {
        public let signalToken: String
        public let signalTokenExpiresAt: Int64
    }

    public struct HostSessionSignalCredentials: Equatable, Sendable, Decodable {
        public let signalToken: String
        public let signalTokenExpiresAt: Int64
        public let iceServers: [RemoteICEServer]

        public init(signalToken: String, signalTokenExpiresAt: Int64, iceServers: [RemoteICEServer]) {
            self.signalToken = signalToken
            self.signalTokenExpiresAt = signalTokenExpiresAt
            self.iceServers = iceServers
        }
    }

    public protocol HostControlPlaneServing: Sendable {
        func uploadPathArtifact(proof: HostAuthenticationProof, sessionId: String, chunk: RemotePathChunk) async throws -> RemotePathArtifactReceipt
        func uploadDiagnostics(proof: HostAuthenticationProof, sessionId: String,
                               batch: RemoteDiagnosticBatch) async throws -> [String]

        func startAuthentication(
            credential: HostCredential
        ) async throws -> HostAuthenticationChallenge
        func publishPresence(
            proof: HostAuthenticationProof,
            appVersion: String,
            capabilityDigest: String,
            connectionGeneration: String,
            sessionReady: Bool,
            availability: HostPresenceAvailability
        ) async throws -> HostPresenceReceipt
        func leavePresence(proof: HostAuthenticationProof) async throws
        func claimSession(
            proof: HostAuthenticationProof,
            waitMilliseconds: Int,
            features: [String]
        ) async throws -> HostSessionClaim
        func claimSession(
            proof: HostAuthenticationProof, waitMilliseconds: Int, features: [String],
            roomDelivery: RemoteHostClaimDelivery?
        ) async throws -> HostSessionClaim
        func submitApprovalDecision(
            proof: HostAuthenticationProof,
            approvalId: String,
            decision: HostApprovalDecision
        ) async throws
        func reportSessionState(
            proof: HostAuthenticationProof,
            sessionId: String,
            state: String?,
            pathType: String?,
            closeReason: String?
        ) async throws
        func uploadCover(
            proof: HostAuthenticationProof,
            jpeg: Data
        ) async throws
        func refreshSessionSignal(
            proof: HostAuthenticationProof,
            sessionId: String
        ) async throws -> HostSessionSignalCredentials
        func requestRoomSignalCredential(
            proof: HostAuthenticationProof
        ) async throws -> HostRoomSignalCredentials
        /// Claim an Agent screen-control row with the token's SHA-256.
        func claimAgentSession(
            proof: HostAuthenticationProof,
            sessionId: String,
            tokenSha256: String
        ) async throws -> HostAgentClaimedSession
        /// Renew / close an Agent row. Returns the Cloud close reason
        /// when Cloud already ended the row.
        func reportAgentState(
            proof: HostAuthenticationProof,
            sessionId: String,
            agentState: String,
            agentReason: String?,
            closeReason: String?
        ) async throws -> String?
    }

    /// Who Cloud says is controlling (claim reply).
    public struct HostAgentClaimedSession: Equatable, Sendable {
        public let sessionId: String
        public let source: AgentControlParty?
        public let initiator: AgentControlInitiator?

        public init(sessionId: String, source: AgentControlParty?, initiator: AgentControlInitiator?) {
            self.sessionId = sessionId
            self.source = source
            self.initiator = initiator
        }
    }

    public extension HostControlPlaneServing {
        func claimAgentSession(
            proof: HostAuthenticationProof,
            sessionId: String,
            tokenSha256: String
        ) async throws -> HostAgentClaimedSession {
            throw HostControlPlaneError.unavailable
        }

        func reportAgentState(
            proof: HostAuthenticationProof,
            sessionId: String,
            agentState: String,
            agentReason: String?,
            closeReason: String?
        ) async throws -> String? {
            throw HostControlPlaneError.unavailable
        }

        func claimSession(proof: HostAuthenticationProof, waitMilliseconds: Int,
                          features: [String], roomDelivery: RemoteHostClaimDelivery?) async throws -> HostSessionClaim {
            defer { roomDelivery?.cancel() }
            return try await claimSession(proof: proof, waitMilliseconds: waitMilliseconds, features: features)
        }

        func uploadPathArtifact(proof: HostAuthenticationProof, sessionId: String, chunk: RemotePathChunk) async throws -> RemotePathArtifactReceipt {
            throw HostControlPlaneError.unavailable
        }
        func uploadDiagnostics(proof: HostAuthenticationProof, sessionId: String,
                               batch: RemoteDiagnosticBatch) async throws -> [String] {
            throw HostControlPlaneError.unavailable
        }

        func refreshSessionSignal(
            proof: HostAuthenticationProof,
            sessionId: String
        ) async throws -> HostSessionSignalCredentials {
            throw HostControlPlaneError.unavailable
        }

        func requestRoomSignalCredential(
            proof: HostAuthenticationProof
        ) async throws -> HostRoomSignalCredentials {
            throw HostControlPlaneError.unavailable
        }
    }

    public protocol HostControlPlaneMetadataServing: HostControlPlaneServing {
        func publishPresence(
            proof: HostAuthenticationProof,
            appVersion: String,
            capabilityDigest: String,
            connectionGeneration: String,
            sessionReady: Bool,
            availability: HostPresenceAvailability,
            hardwareName: String?,
            hardwareModel: String?,
            osVersion: String?
        ) async throws -> HostPresenceReceipt
        /// Same heartbeat plus host `features` (e.g. `session.fileOnly.v1`).
        /// Old Cloud ignores the unknown field.
        func publishPresence(
            proof: HostAuthenticationProof,
            appVersion: String,
            capabilityDigest: String,
            connectionGeneration: String,
            sessionReady: Bool,
            availability: HostPresenceAvailability,
            hardwareName: String?,
            hardwareModel: String?,
            osVersion: String?,
            features: [String]
        ) async throws -> HostPresenceReceipt
        /// Same heartbeat plus optional build identifier and remote protocol major.
        /// Old Cloud ignores unknown fields.
        func publishPresence(
            proof: HostAuthenticationProof,
            appVersion: String,
            appBuild: String?,
            remoteProtocolMajor: Int,
            capabilityDigest: String,
            connectionGeneration: String,
            sessionReady: Bool,
            availability: HostPresenceAvailability,
            hardwareName: String?,
            hardwareModel: String?,
            osVersion: String?,
            features: [String]
        ) async throws -> HostPresenceReceipt
    }

    public extension HostControlPlaneMetadataServing {
        func publishPresence(
            proof: HostAuthenticationProof,
            appVersion: String,
            capabilityDigest: String,
            connectionGeneration: String,
            sessionReady: Bool,
            availability: HostPresenceAvailability,
            hardwareName: String?,
            hardwareModel: String?,
            osVersion: String?,
            features: [String]
        ) async throws -> HostPresenceReceipt {
            try await publishPresence(
                proof: proof, appVersion: appVersion, capabilityDigest: capabilityDigest,
                connectionGeneration: connectionGeneration, sessionReady: sessionReady,
                availability: availability, hardwareName: hardwareName,
                hardwareModel: hardwareModel, osVersion: osVersion
            )
        }

        func publishPresence(
            proof: HostAuthenticationProof,
            appVersion: String,
            appBuild: String?,
            remoteProtocolMajor: Int,
            capabilityDigest: String,
            connectionGeneration: String,
            sessionReady: Bool,
            availability: HostPresenceAvailability,
            hardwareName: String?,
            hardwareModel: String?,
            osVersion: String?,
            features: [String]
        ) async throws -> HostPresenceReceipt {
            try await publishPresence(
                proof: proof, appVersion: appVersion, capabilityDigest: capabilityDigest,
                connectionGeneration: connectionGeneration, sessionReady: sessionReady,
                availability: availability, hardwareName: hardwareName,
                hardwareModel: hardwareModel, osVersion: osVersion, features: features
            )
        }
    }

    public struct HostControlPlaneError: Error, Equatable, Sendable {
        public let code: String

        public static let invalidInput = Self(
            code: "remote_host_control_invalid_input"
        )
        public static let invalidResponse = Self(
            code: "remote_host_control_invalid_response"
        )
        public static let rejected = Self(
            code: "remote_host_control_rejected"
        )
        public static let unavailable = Self(
            code: "remote_host_control_unavailable"
        )
        /// Cloud no longer has this host id and credential version as the active key.
        public static let credentialRevoked = Self(
            code: "remote_host_revoked"
        )
    }

    /// The server grants 45s. Leave room for two failed 8s attempts and a
    /// successful retry (15 + 8 + 1 + 8 + 2 + 8 = 42s idle, 37s active).
    public enum HostPresenceRenewalPolicy {
        public static let budget: Duration = .seconds(8)
        public static func delay(after elapsed: Duration, active: Bool, idleInterval: Duration) -> Duration {
            let interval = min(idleInterval, .seconds(active ? 10 : 15))
            return max(.zero, interval - elapsed)
        }
        public static func retryDelay(attempt: Int, active: Bool, error: Error? = nil) -> Duration {
            // Keep the existing slower backoff for API errors and rate limiting.
            let transport = (error as NSError?)?.domain == NSURLErrorDomain
            let cap: Double = active ? 2 : (transport ? 4 : 30)
            return .seconds(min(cap, pow(2, Double(min(5, max(0, attempt))))))
        }
    }

    public actor HostControlPlaneCoordinator {
        private let identityStore: HostIdentityStore
        private let service: any HostControlPlaneServing
        private var accountContext: HostIdentityAccountContext?

        public init(
            identityStore: HostIdentityStore,
            service: any HostControlPlaneServing
        ) {
            self.identityStore = identityStore
            self.service = service
        }

        public func activateAccount(_ context: HostIdentityAccountContext) {
            accountContext = context
        }

        /// True only when Cloud rejects this saved host key. Transport failures
        /// and one-time proof errors leave the key in place.
        public func savedCredentialRejected(_ credential: HostCredential) async -> Bool {
            do {
                _ = try await service.startAuthentication(credential: credential)
                return false
            } catch is CancellationError {
                return false
            } catch let error as HostControlPlaneError where error == .credentialRevoked {
                return true
            } catch {
                return false
            }
        }

        public func deactivateAccount(_ context: HostIdentityAccountContext) {
            guard accountContext == context else { return }
            accountContext = nil
        }

        /// Set only after the local Agent control socket is listening.
        private var agentControlAvailable = false

        public func setAgentControlAvailable(_ available: Bool) {
            agentControlAvailable = available
        }

        private var agentFeatures: [String] {
            agentControlAvailable ? [AgentControlFeature.v1] : []
        }

        /// Host features published on every presence heartbeat so a
        /// controller can choose a session shape before claiming.
        public static let presenceFeatures = [
            RemoteFileTransferCapability.v1,
            RemoteFileTransferCapability.v2,
            RemoteFileTransferCapability.fileOnlySession,
            RemoteAdaptiveCapability.adaptivePresetV1,
            RemoteMicCapability.v1,
            RemoteMicCapability.hotkeyV1,
            RemoteMicCapability.micOnlySession,
        ]

        public nonisolated static func idleRetryDelay(
            after elapsed: Duration,
            minimumCycle: Duration = .seconds(1)
        ) -> Duration {
            guard elapsed < minimumCycle else { return .zero }
            return minimumCycle - elapsed
        }

        public func publishPresence(
            appVersion: String,
            appBuild: String? = nil,
            remoteProtocolMajor: Int = 1,
            connectionGeneration: String,
            sessionReady: Bool,
            availability: HostPresenceAvailability,
            hardwareName: String? = nil,
            hardwareModel: String? = nil,
            osVersion: String? = nil,
            features explicitFeatures: [String]? = nil,
            nearbyPrivacyFeature: String? = nil
        ) async throws -> HostPresenceReceipt {
            let features: [String]
            if let explicitFeatures {
                features = explicitFeatures
            } else {
                var defaults = HostControlPlaneCoordinator.presenceFeatures
                defaults.append(contentsOf: agentFeatures)
                defaults.append(HostLocalPrivacyCover.releaseCapability)
                defaults.append(contentsOf: HostLocalPrivacyCover.presenceFeatures())
                if let nearbyPrivacyFeature {
                    defaults.append(nearbyPrivacyFeature)
                }
                features = defaults
            }
            let started = ContinuousClock.now
            let generation = RemoteConnectionGeneration(rawValue: connectionGeneration)
            WebRTCConnectionDiagnostics.recordHostConnection(["renewalStage": "1"], generation: generation)
            do {
                let result = try await RemoteControlPlaneEndpoints.withRenewalBudget(
                    HostPresenceRenewalPolicy.budget
                ) { [self] in
                    try await performPresence(appVersion: appVersion, appBuild: appBuild,
                        remoteProtocolMajor: remoteProtocolMajor, connectionGeneration: connectionGeneration,
                        sessionReady: sessionReady, availability: availability, hardwareName: hardwareName,
                        hardwareModel: hardwareModel, osVersion: osVersion, features: features)
                }
                try Task.checkCancellation()
                recordRenewal(stage: 3, started: started, generation: generation)
                return result
            } catch {
                recordRenewal(stage: 4, started: started, generation: generation, error: error)
                throw error
            }
        }

        private func recordRenewal(stage: Int, started: ContinuousClock.Instant,
                                   generation: RemoteConnectionGeneration, error: Error? = nil) {
            let elapsed = started.duration(to: .now).components
            var fields = ["renewalStage": String(stage),
                "renewalMs": String(Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15)]
            if let error {
                fields["code"] = String((error as NSError).code)
                fields["renewalTimeout"] = (error as? URLError)?.code == .timedOut ? "1" : "0"
            }
            WebRTCConnectionDiagnostics.recordHostConnection(fields, generation: generation)
        }

        private func performPresence(appVersion: String, appBuild: String?,
                                     remoteProtocolMajor: Int, connectionGeneration: String,
                                     sessionReady: Bool, availability: HostPresenceAvailability,
                                     hardwareName: String?, hardwareModel: String?, osVersion: String?,
                                     features: [String]) async throws -> HostPresenceReceipt {
            guard
                (1...32).contains(appVersion.count),
                (1...64).contains(connectionGeneration.count)
            else {
                throw HostControlPlaneError.invalidInput
            }
            let authentication = try await freshProof()
            WebRTCConnectionDiagnostics.recordHostConnection(["renewalStage": "2"],
                generation: .init(rawValue: connectionGeneration))
            try Task.checkCancellation()
            let receipt: HostPresenceReceipt
            if let metadataService = service as? any HostControlPlaneMetadataServing {
                receipt = try await metadataService.publishPresence(
                    proof: authentication.proof,
                    appVersion: appVersion,
                    appBuild: appBuild,
                    remoteProtocolMajor: remoteProtocolMajor,
                    capabilityDigest: HostCapabilityProfile.digest(),
                    connectionGeneration: connectionGeneration,
                    sessionReady: sessionReady,
                    availability: availability,
                    hardwareName: hardwareName,
                    hardwareModel: hardwareModel,
                    osVersion: osVersion,
                    features: features
                )
            } else {
                receipt = try await service.publishPresence(
                    proof: authentication.proof,
                    appVersion: appVersion,
                    capabilityDigest: HostCapabilityProfile.digest(),
                    connectionGeneration: connectionGeneration,
                    sessionReady: sessionReady,
                    availability: availability
                )
            }
            try Task.checkCancellation()
            try requireCurrent(authentication.context)
            guard
                receipt.hostId == authentication.credential.hostId,
                receipt.credentialVersion
                    == authentication.credential.credentialVersion
            else {
                throw HostControlPlaneError.invalidResponse
            }
            return receipt
        }

        public func leavePresence() async throws {
            let authentication = try await freshProof()
            try Task.checkCancellation()
            try await service.leavePresence(proof: authentication.proof)
            try requireCurrent(authentication.context)
        }

        public func claimSession(
            waitMilliseconds: Int = 15_000,
            roomDelivery: RemoteHostClaimDelivery? = nil
        ) async throws -> HostSessionClaim {
            defer { roomDelivery?.cancel() }
            guard (0...25_000).contains(waitMilliseconds) else {
                throw HostControlPlaneError.invalidInput
            }
            let authentication = try await freshProof()
            try Task.checkCancellation()
            let claim = try await service.claimSession(
                proof: authentication.proof,
                waitMilliseconds: waitMilliseconds,
                features: [
                    HostControlPlaneClient.iceRestartRequestFeature,
                    HostControlPlaneClient.controlReadyRequestFeature,
                    RemoteScrollTotalCapability.v1,
                    RemoteAutoUnlockCapability.v1,
                    RemoteAutoUnlockCapability.lockStateV1,
                    RemoteAutoUnlockCapability.credentialV1,
                    RemotePrivacyCapability.v1,
                    HostLocalPrivacyCover.releaseCapability,
                ] + Self.presenceFeatures + agentFeatures,
                roomDelivery: roomDelivery
            )
            try requireCurrent(authentication.context)
            if case .session(let session) = claim {
                guard
                    session.hostId == authentication.credential.hostId
                else {
                    throw HostControlPlaneError.invalidResponse
                }
            }
            if case .approvals(let list) = claim {
                guard
                    list.allSatisfy({
                        $0.hostId == authentication.credential.hostId
                    })
                else {
                    throw HostControlPlaneError.invalidResponse
                }
            }
            return claim
        }

        private static let writableStates: Set<String> = [
            "connected", "streaming", "reconnecting", "closed",
        ]
        // Derived from the protocol's path members so a new transport path
        // fails to compile here instead of silently being rejected at runtime.
        private static let pathTypes: Set<String> = Set(
            [
                RemoteTransportPath.lan, .p2p, .relay, .tcpFallback,
            ].map(\.rawValue)
        )

        public func submitApprovalDecision(
            approvalId: String,
            decision: HostApprovalDecision
        ) async throws {
            guard (1...64).contains(approvalId.count) else {
                throw HostControlPlaneError.invalidInput
            }
            let authentication = try await freshProof()
            try Task.checkCancellation()
            try await service.submitApprovalDecision(
                proof: authentication.proof,
                approvalId: approvalId,
                decision: decision
            )
            try requireCurrent(authentication.context)
        }

        public func reportSessionState(
            sessionId: String,
            state: String?,
            pathType: String?,
            closeReason: String? = nil
        ) async throws {
            guard
                (1...64).contains(sessionId.count),
                state.map({ Self.writableStates.contains($0) }) ?? true,
                pathType.map({ Self.pathTypes.contains($0) }) ?? true,
                (closeReason?.count ?? 0) <= 64,
                state != nil || pathType != nil
            else {
                throw HostControlPlaneError.invalidInput
            }
            let authentication = try await freshProof()
            try Task.checkCancellation()
            try await service.reportSessionState(
                proof: authentication.proof,
                sessionId: sessionId,
                state: state,
                pathType: pathType,
                closeReason: closeReason
            )
            try requireCurrent(authentication.context)
        }

        public static let agentStates: Set<String> = ["active", "paused", "needs_human", "closed"]

        public func claimAgentSession(sessionId: String, tokenSha256: String) async throws -> HostAgentClaimedSession {
            guard (1...64).contains(sessionId.count),
                tokenSha256.count == 64, tokenSha256.allSatisfy({ $0.isHexDigit && !$0.isUppercase })
            else { throw HostControlPlaneError.invalidInput }
            let authentication = try await freshProof()
            try Task.checkCancellation()
            let claimed = try await service.claimAgentSession(
                proof: authentication.proof, sessionId: sessionId, tokenSha256: tokenSha256)
            try requireCurrent(authentication.context)
            guard claimed.sessionId == sessionId else { throw HostControlPlaneError.invalidResponse }
            return claimed
        }

        public func reportAgentState(
            sessionId: String,
            agentState: String,
            agentReason: String?,
            closeReason: String?
        ) async throws -> String? {
            guard (1...64).contains(sessionId.count), Self.agentStates.contains(agentState),
                (agentReason?.count ?? 0) <= 64, (closeReason?.count ?? 0) <= 64
            else { throw HostControlPlaneError.invalidInput }
            let authentication = try await freshProof()
            try Task.checkCancellation()
            let closed = try await service.reportAgentState(
                proof: authentication.proof, sessionId: sessionId, agentState: agentState,
                agentReason: agentReason, closeReason: closeReason)
            try requireCurrent(authentication.context)
            return closed
        }

        public func uploadCover(_ jpeg: Data, for presence: HostPresenceReceipt) async throws {
            guard RemoteHostCoverPolicy.isAcceptableJpeg(jpeg) else {
                throw HostControlPlaneError.invalidInput
            }
            let authentication = try await freshProof()
            guard authentication.credential.hostId == presence.hostId,
                authentication.credential.credentialVersion == presence.credentialVersion
            else { throw HostControlPlaneError.rejected }
            try Task.checkCancellation()
            try await service.uploadCover(
                proof: authentication.proof,
                jpeg: jpeg
            )
            try requireCurrent(authentication.context)
        }

        public func requestRoomSignalCredential() async throws -> HostRoomSignalCredentials {
            let authentication = try await freshProof()
            try Task.checkCancellation()
            let credentials = try await service.requestRoomSignalCredential(
                proof: authentication.proof
            )
            try requireCurrent(authentication.context)
            return credentials
        }

        public func refreshSessionSignal(sessionId: String) async throws -> HostSessionSignalCredentials {
            guard UUID(uuidString: sessionId) != nil else {
                throw HostControlPlaneError.invalidInput
            }
            let authentication = try await freshProof()
            try Task.checkCancellation()
            let credentials = try await service.refreshSessionSignal(
                proof: authentication.proof, sessionId: sessionId
            )
            try Task.checkCancellation()
            try requireCurrent(authentication.context)
            return credentials
        }

        public func diagnosticHostID() async throws -> String {
            guard let context = accountContext,
                  let credential = try await identityStore.credential(context: context) else {
                throw HostControlPlaneError.rejected
            }
            try requireCurrent(context)
            return credential.hostId.lowercased()
        }

        public func uploadPathArtifact(sessionId: String, expectedHostID: String,
                                       chunk: RemotePathChunk) async throws -> RemotePathArtifactReceipt {
            guard UUID(uuidString: sessionId) != nil, chunk.sessionID == sessionId else { throw HostControlPlaneError.invalidInput }
            let authentication = try await freshProof()
            guard authentication.credential.hostId.lowercased() == expectedHostID.lowercased() else { throw HostIdentityError.accountChanged }
            try Task.checkCancellation()
            let receipt = try await service.uploadPathArtifact(proof: authentication.proof, sessionId: sessionId, chunk: chunk)
            try requireCurrent(authentication.context)
            guard receipt.accepts(chunk) else { throw HostControlPlaneError.invalidResponse }
            return receipt
        }

        public func uploadDiagnostics(sessionId: String, expectedHostID: String,
                                      batch: RemoteDiagnosticBatch) async throws -> [String] {
            guard UUID(uuidString: sessionId) != nil else { throw HostControlPlaneError.invalidInput }
            let authentication = try await freshProof()
            guard authentication.credential.hostId.lowercased() == expectedHostID.lowercased() else {
                throw HostIdentityError.accountChanged
            }
            try Task.checkCancellation()
            let accepted = try await service.uploadDiagnostics(
                proof: authentication.proof, sessionId: sessionId, batch: batch)
            try requireCurrent(authentication.context)
            return accepted
        }

        public func answerWallpaper(_ query: RemoteWallpaperQuery, hostID: String, credentialVersion: Int) async throws {
            guard let client = service as? HostControlPlaneClient, query.publicKey.count == 32,
                RemoteWallpaper.isVersion(query.version),
                let envelope = try await HostCoverCapture.wallpaperEnvelope(query, hostID: hostID) else { return }
            let auth = try await freshProof()
            guard auth.credential.hostId == hostID, auth.credential.credentialVersion == credentialVersion else { return }
            try Task.checkCancellation()
            try requireCurrent(auth.context)
            try await client.replyWallpaper(proof: auth.proof, query: query, envelope: envelope)
        }

        private func freshProof() async throws -> (
            proof: HostAuthenticationProof,
            credential: HostCredential,
            context: HostIdentityAccountContext
        ) {
            try Task.checkCancellation()
            guard let context = accountContext else {
                throw HostIdentityError.accountChanged
            }
            guard let credential = try await identityStore.credential(
                context: context
            ) else {
                throw HostControlPlaneError.rejected
            }
            try Task.checkCancellation()
            try requireCurrent(context)
            let challenge = try await service.startAuthentication(
                credential: credential
            )
            try Task.checkCancellation()
            try requireCurrent(context)
            guard
                (16...64).contains(challenge.id.count),
                (1...256).contains(challenge.challenge.count),
                challenge.expiresAt > 0
            else {
                throw HostControlPlaneError.invalidResponse
            }
            let payload = [
                "nexting-remote-host-auth-v1",
                challenge.id,
                challenge.challenge,
                String(challenge.expiresAt),
            ].joined(separator: "\0")
            let signature = try await identityStore.sign(
                Data(payload.utf8),
                context: context
            )
            try Task.checkCancellation()
            try requireCurrent(context)
            return (
                .init(
                    challengeId: challenge.id,
                    signature: signature
                ),
                credential,
                context
            )
        }

        private func requireCurrent(
            _ context: HostIdentityAccountContext
        ) throws {
            guard accountContext == context else {
                throw HostIdentityError.accountChanged
            }
        }
    }

    public final class HostControlPlaneClient:
        HostControlPlaneMetadataServing, @unchecked Sendable
    {
        private struct Rejection: Decodable { let error: String }

        static func rejection(statusCode: Int, data: Data) -> HostControlPlaneError {
            if (400..<500).contains(statusCode),
                let rejection = try? JSONDecoder().decode(Rejection.self, from: data)
            {
                // auth/start rejects a revoked host before a refresh request
                // can be signed. Invalid/expired one-use proofs are different:
                // retry those using a new challenge, preserving healthy media.
                if rejection.error == "invalid_host_credential" {
                    return .credentialRevoked
                }
                if RemoteSignalRecoveryPolicy.isTerminal(code: rejection.error) {
                    return .init(code: rejection.error)
                }
            }
            return statusCode == 401 || statusCode == 403 ? .rejected : .unavailable
        }
        private struct AuthBody: Encodable {
            let hostId: String
            let credentialVersion: Int
            let machineId: String?
        }

        private struct AuthResponse: Decodable {
            let id: String
            let challenge: String
            let expiresAt: Int64
        }

        private struct PresenceBody: Encodable {
            let wallpaperVersion: String?
            let challengeId: String
            let signature: String
            let appVersion: String
            let appBuild: String?
            let remoteProtocolMajor: Int?
            let capabilityDigest: String
            let connectionGeneration: String
            /// SHA-256 of IOPlatformUUID; lets Cloud backfill machine
            /// identity on hosts enrolled before it existed.
            let machineId: String?
            let hardwareName: String?
            let hardwareModel: String?
            let osVersion: String?
            let sessionReady: Bool
            let availability: HostPresenceAvailability
            /// Omitted when empty; old Cloud ignores unknown fields.
            let features: [String]?
        }

        private struct PresenceResponse: Decodable {
            let wallpaperRequest: RemoteWallpaperQuery?
            let cover: HostCoverState?
            let online: Bool
            let hostId: String
            let credentialVersion: Int
            let expiresAt: Int64
            struct PrivacyRelease: Decodable { let requestId: String }
            let privacyRelease: PrivacyRelease?
        }

        private struct PathArtifactBody: Encodable {
            let challengeId: String
            let signature: String
            let chunk: RemotePathChunk
        }
        private struct DiagnosticBody: Encodable {
            let challengeId: String
            let signature: String
            let batch: RemoteDiagnosticBatch
        }
        private struct DiagnosticReceipt: Decodable {
            let ok: Bool
            let accepted: [String]
        }

        private struct LeaveBody: Encodable {
            let challengeId: String
            let signature: String
        }

        private struct LeaveResponse: Decodable {
            let ok: Bool
        }

        private struct ProofBody: Encodable {
            let challengeId: String
            let signature: String
            let waitMs: Int
            let features: [String]
            struct Delivery: Encodable { let roomId: String; let requestId: String }
            let claimDelivery: Delivery?
        }

        private struct ClaimResponse: Decodable {
            struct Session: Decodable {
                struct RequestedCapabilities: Decodable {
                    let width: Int
                    let height: Int
                    let fps: Int
                    let codecs: [String]
                    let features: [String]?
                    let qualityPreset: String?
                    let viewportLongestEdge: Int?
                }

                let id: String
                let hostId: String
                let controllerDeviceId: String
                let state: String
                let scopes: [String]
                let requestedCapabilities: RequestedCapabilities
            }

            struct Approval: Decodable {
                let id: String
                let hostId: String
                let controllerDeviceId: String
                let scopes: [String]
                let expiresAt: String
            }

            let session: Session?
            let signalToken: String?
            let signalTokenExpiresAt: Int64?
            let iceServers: [RemoteICEServer]?
            let pendingApprovals: [Approval]?
            struct PrivacyRelease: Decodable { let requestId: String }
            let privacyRelease: PrivacyRelease?
        }

        private struct DecisionBody: Encodable {
            let challengeId: String
            let signature: String
            let approvalId: String
            let decision: String
        }

        private struct DecisionResponse: Decodable {
            struct Approval: Decodable {
                let id: String
            }

            let approval: Approval
        }

        private struct SessionStateBody: Encodable {
            let challengeId: String
            let signature: String
            let sessionId: String
            let state: String?
            let pathType: String?
            let closeReason: String?
        }

        private struct SessionStateResponse: Decodable {
            struct Session: Decodable {
                let id: String
            }

            let session: Session
        }

        private struct CoverBody: Encodable {
            let challengeId: String
            let signature: String
            let imageBase64: String
        }

        private struct CoverResponse: Decodable {
            let coverSha256: String
            let coverUpdatedAt: String
        }

        private let endpoints: RemoteControlPlaneEndpoints
        private let session: URLSession
        private let machineIdProvider: @Sendable () -> String?

        public init(
            baseURL: URL? = nil,
            endpoints: RemoteControlPlaneEndpoints = .shared,
            session: URLSession = .shared,
            machineIdProvider: @escaping @Sendable () -> String? = {
                HostMachineIdentity.hashedId()
            }
        ) {
            // A fixed base (tests, development) pins one endpoint.
            self.endpoints = baseURL.map { RemoteControlPlaneEndpoints(endpoints: [$0]) } ?? endpoints
            self.session = session
            self.machineIdProvider = machineIdProvider
        }

        public func startAuthentication(
            credential: HostCredential
        ) async throws -> HostAuthenticationChallenge {
            let response: AuthResponse = try await post(
                path: "/api/v1/remote-host/auth/start",
                body: AuthBody(
                    hostId: credential.hostId,
                    credentialVersion: credential.credentialVersion,
                    machineId: machineIdProvider()
                )
            )
            return .init(
                id: response.id,
                challenge: response.challenge,
                expiresAt: response.expiresAt
            )
        }

        public func publishPresence(
            proof: HostAuthenticationProof,
            appVersion: String,
            capabilityDigest: String,
            connectionGeneration: String,
            sessionReady: Bool,
            availability: HostPresenceAvailability
        ) async throws -> HostPresenceReceipt {
            try await sendPresence(
                proof: proof,
                appVersion: appVersion,
                appBuild: nil,
                remoteProtocolMajor: 1,
                capabilityDigest: capabilityDigest,
                connectionGeneration: connectionGeneration,
                sessionReady: sessionReady,
                availability: availability,
                hardwareName: nil,
                hardwareModel: nil,
                osVersion: nil,
                features: []
            )
        }

        public func publishPresence(
            proof: HostAuthenticationProof,
            appVersion: String,
            capabilityDigest: String,
            connectionGeneration: String,
            sessionReady: Bool,
            availability: HostPresenceAvailability,
            hardwareName: String?,
            hardwareModel: String?,
            osVersion: String?
        ) async throws -> HostPresenceReceipt {
            try await sendPresence(
                proof: proof,
                appVersion: appVersion,
                appBuild: nil,
                remoteProtocolMajor: 1,
                capabilityDigest: capabilityDigest,
                connectionGeneration: connectionGeneration,
                sessionReady: sessionReady,
                availability: availability,
                hardwareName: hardwareName,
                hardwareModel: hardwareModel,
                osVersion: osVersion,
                features: []
            )
        }

        public func publishPresence(
            proof: HostAuthenticationProof,
            appVersion: String,
            capabilityDigest: String,
            connectionGeneration: String,
            sessionReady: Bool,
            availability: HostPresenceAvailability,
            hardwareName: String?,
            hardwareModel: String?,
            osVersion: String?,
            features: [String]
        ) async throws -> HostPresenceReceipt {
            try await sendPresence(
                proof: proof,
                appVersion: appVersion,
                appBuild: nil,
                remoteProtocolMajor: 1,
                capabilityDigest: capabilityDigest,
                connectionGeneration: connectionGeneration,
                sessionReady: sessionReady,
                availability: availability,
                hardwareName: hardwareName,
                hardwareModel: hardwareModel,
                osVersion: osVersion,
                features: features
            )
        }

        public func publishPresence(
            proof: HostAuthenticationProof,
            appVersion: String,
            appBuild: String?,
            remoteProtocolMajor: Int,
            capabilityDigest: String,
            connectionGeneration: String,
            sessionReady: Bool,
            availability: HostPresenceAvailability,
            hardwareName: String?,
            hardwareModel: String?,
            osVersion: String?,
            features: [String]
        ) async throws -> HostPresenceReceipt {
            try await sendPresence(
                proof: proof,
                appVersion: appVersion,
                appBuild: appBuild,
                remoteProtocolMajor: remoteProtocolMajor,
                capabilityDigest: capabilityDigest,
                connectionGeneration: connectionGeneration,
                sessionReady: sessionReady,
                availability: availability,
                hardwareName: hardwareName,
                hardwareModel: hardwareModel,
                osVersion: osVersion,
                features: features
            )
        }

        private func sendPresence(
            proof: HostAuthenticationProof,
            appVersion: String,
            appBuild: String?,
            remoteProtocolMajor: Int,
            capabilityDigest: String,
            connectionGeneration: String,
            sessionReady: Bool,
            availability: HostPresenceAvailability,
            hardwareName: String?,
            hardwareModel: String?,
            osVersion: String?,
            features: [String]
        ) async throws -> HostPresenceReceipt {
            let wallpaperVersion = await MainActor.run {
                HostCoverCapture.wallpaperURL(allowDefaultFallback: false).map(HostCoverCapture.fingerprint(for:))
            }
            let normalizedBuild = appBuild?.trimmingCharacters(in: .whitespacesAndNewlines)
            let response: PresenceResponse = try await post(
                path: "/api/v1/remote-host/presence",
                body: PresenceBody(
                    wallpaperVersion: wallpaperVersion,
                    challengeId: proof.challengeId,
                    signature: proof.signature.remoteBase64URL,
                    appVersion: appVersion,
                    appBuild: (normalizedBuild?.isEmpty == false) ? normalizedBuild : nil,
                    remoteProtocolMajor: remoteProtocolMajor > 0 ? remoteProtocolMajor : 1,
                    capabilityDigest: capabilityDigest,
                    connectionGeneration: connectionGeneration,
                    machineId: machineIdProvider(),
                    hardwareName: hardwareName,
                    hardwareModel: hardwareModel,
                    osVersion: osVersion,
                    sessionReady: sessionReady,
                    availability: availability,
                    features: features.isEmpty ? nil : features
                )
            )
            guard response.online else {
                throw HostControlPlaneError.rejected
            }
            return .init(
                hostId: response.hostId,
                credentialVersion: response.credentialVersion,
                expiresAt: response.expiresAt,
                cover: response.cover,
                wallpaperRequest: response.wallpaperRequest,
                privacyReleaseRequestId: response.privacyRelease.map(\.requestId).flatMap {
                    (1...64).contains($0.count) ? $0 : nil
                }
            )
        }

        public func leavePresence(
            proof: HostAuthenticationProof
        ) async throws {
            let response: LeaveResponse = try await post(
                path: "/api/v1/remote-host/presence/leave",
                body: LeaveBody(
                    challengeId: proof.challengeId,
                    signature: proof.signature.remoteBase64URL
                )
            )
            guard response.ok else {
                throw HostControlPlaneError.rejected
            }
        }

        public func claimSession(
            proof: HostAuthenticationProof,
            waitMilliseconds: Int,
            features: [String]
        ) async throws -> HostSessionClaim {
            try await claimSession(proof: proof, waitMilliseconds: waitMilliseconds,
                                   features: features, roomDelivery: nil)
        }

        public func claimSession(
            proof: HostAuthenticationProof, waitMilliseconds: Int, features: [String],
            roomDelivery: RemoteHostClaimDelivery?
        ) async throws -> HostSessionClaim {
            let http: @Sendable () async throws -> HostSessionClaim = { [self] in
                let response: ClaimResponse = try await post(
                    path: "/api/v1/remote-host/sessions/claim",
                    body: ProofBody(
                        challengeId: proof.challengeId,
                        signature: proof.signature.remoteBase64URL,
                        waitMs: waitMilliseconds,
                        features: features,
                        claimDelivery: roomDelivery.map { .init(roomId: $0.roomID, requestId: $0.requestID) }
                    ),
                    timeoutInterval: TimeInterval(waitMilliseconds) / 1_000 + 10
                )
                return try Self.validatedClaim(response)
            }
            if let roomDelivery {
                return try await roomDelivery.race(http: http) { data in
                    guard data.count <= 1_048_576 else { throw HostControlPlaneError.invalidResponse }
                    let claim = try Self.validatedClaim(JSONDecoder().decode(ClaimResponse.self, from: data))
                    // Only completed session claims are duplicated on the room.
                    // An empty/malformed copy must not consume the HTTP claim.
                    guard case .session = claim else { throw HostControlPlaneError.invalidResponse }
                    return claim
                }
            }
            return try await http()
        }

        /// A claim reply body as the host acts on it (tests feed Cloud's shapes).
        static func decodeClaim(_ data: Data) throws -> HostSessionClaim {
            try validatedClaim(JSONDecoder().decode(ClaimResponse.self, from: data))
        }

        private static func validatedClaim(_ response: ClaimResponse) throws -> HostSessionClaim {
            guard let session = response.session else {
                guard
                    response.signalToken == nil,
                    response.signalTokenExpiresAt == nil,
                    response.iceServers == nil
                else {
                    throw HostControlPlaneError.invalidResponse
                }
                if let release = response.privacyRelease {
                    guard (1...64).contains(release.requestId.count) else {
                        throw HostControlPlaneError.invalidResponse
                    }
                    // Approvals stay pending in Cloud and come with the next poll.
                    return .privacyRelease(requestId: release.requestId)
                }
                let pending = try (response.pendingApprovals ?? []).map {
                    approval in
                    guard
                        (1...64).contains(approval.id.count),
                        !approval.hostId.isEmpty,
                        !approval.controllerDeviceId.isEmpty,
                        (1...6).contains(approval.scopes.count),
                        approval.scopes.allSatisfy(Self.isAllowedScope),
                        (1...64).contains(approval.expiresAt.count)
                    else {
                        throw HostControlPlaneError.invalidResponse
                    }
                    return HostPendingApproval(
                        id: approval.id,
                        hostId: approval.hostId,
                        controllerDeviceId: approval.controllerDeviceId,
                        scopes: approval.scopes,
                        expiresAt: approval.expiresAt
                    )
                }
                return pending.isEmpty ? .none : .approvals(pending)
            }
            // A file-only (`["file"]`) or mic-only (`["mic"]` / `["mic", "input"]`)
            // session carries dummy video capabilities from the controller; it never
            // captures, so its width/height/fps/codecs are tolerated rather than enforced.
            let skipsVideo =
                HostClaimedSession.isFileOnly(scopes: session.scopes)
                || HostClaimedSession.isMicOnly(scopes: session.scopes)
            guard
                session.state == "signaling",
                skipsVideo || session.scopes.contains("view"),
                skipsVideo || (1...7_680).contains(session.requestedCapabilities.width),
                skipsVideo || (1...4_320).contains(session.requestedCapabilities.height),
                skipsVideo || (1...120).contains(session.requestedCapabilities.fps),
                skipsVideo || session.requestedCapabilities.codecs == ["h264"],
                let token = response.signalToken,
                Self.isOpaqueToken(token),
                let tokenExpiresAt = response.signalTokenExpiresAt,
                let iceServers = response.iceServers,
                !iceServers.isEmpty,
                iceServers.allSatisfy(Self.isValidIceServer)
            else {
                throw HostControlPlaneError.invalidResponse
            }
            let capabilities = session.requestedCapabilities
            let features = capabilities.features ?? []
            let qualityProfile = Self.qualityProfile(capabilities)
            let qualityPreset = capabilities.qualityPreset.flatMap(RemoteVideoQualityPreset.init(rawValue:))
            let viewportLongestEdge: Int? = capabilities.viewportLongestEdge.flatMap { edge in
                RemoteVideoQualityPreset.validViewportEdgeRange.contains(edge) ? edge : nil
            }
            let supportsAdaptivePreset: Bool = features.contains(RemoteAdaptiveCapability.adaptivePresetV1)
            let supportsDisplaySwitch: Bool = features.contains(Self.displaySwitchFeature)
            let supportsLocalCursor: Bool = features.contains(Self.localCursorFeature)
            let supportsVideoCursor: Bool = features.contains(Self.videoCursorFeature)
            let supportsSpriteCursor: Bool = features.contains(Self.spriteCursorFeature)
            let supportsControlAvailability: Bool = features.contains(RemoteControlCapability.availabilityV1)
            let supportsAgentContext: Bool = features.contains(RemoteAgentContext.capability)
            let supportsTerminalCandidates: Bool = features.contains(RemoteAgentContext.terminalCandidatesCapability)
            let supportsComputerAgent: Bool = features.contains(RemoteAgentContext.computerCapability)
            let supportsAdaptiveInput: Bool = features.contains(RemoteVideoCapability.adaptiveInputV1)
            let supportsAutoUnlock: Bool = features.contains(RemoteAutoUnlockCapability.v1)
            let supportsLockState: Bool = features.contains(RemoteAutoUnlockCapability.lockStateV1)
            let supportsCredentialUnlock: Bool = features.contains(RemoteAutoUnlockCapability.credentialV1)
            let supportsInputRedundancy: Bool = features.contains(RemoteInputRedundancyCapability.v1)
            let supportsPrivacy: Bool = features.contains(RemotePrivacyCapability.v1)
            let supportsHEVC: Bool = features.contains(RemoteVideoCapability.hevcV1)
            let supportsHostRestart: Bool = features.contains(RemoteSignalRecoveryPolicy.hostRestartCapability)
            return .session(
                .init(
                    id: session.id,
                    hostId: session.hostId,
                    controllerDeviceId: session.controllerDeviceId,
                    state: session.state,
                    scopes: session.scopes,
                    requestedQualityProfile: qualityProfile,
                    requestedQualityPreset: qualityPreset,
                    requestedViewportLongestEdge: viewportLongestEdge,
                    supportsAdaptivePreset: supportsAdaptivePreset,
                    supportsDisplaySwitch: supportsDisplaySwitch,
                    supportsLocalCursor: supportsLocalCursor,
                    supportsVideoCursor: supportsVideoCursor,
                    supportsSpriteCursor: supportsSpriteCursor,
                    supportsControlAvailability: supportsControlAvailability,
                    supportsAgentContext: supportsAgentContext,
                    supportsTerminalCandidates: supportsTerminalCandidates,
                    supportsComputerAgent: supportsComputerAgent,
                    supportsAdaptiveInput: supportsAdaptiveInput,
                    supportsAutoUnlock: supportsAutoUnlock,
                    supportsLockState: supportsLockState,
                    supportsCredentialUnlock: supportsCredentialUnlock,
                    supportsInputRedundancy: supportsInputRedundancy,
                    supportsPrivacy: supportsPrivacy,
                    supportsHEVC: supportsHEVC,
                    supportsHostRestart: supportsHostRestart,
                    signalToken: token,
                    signalTokenExpiresAt: tokenExpiresAt,
                    iceServers: iceServers
                )
            )
        }

        public func submitApprovalDecision(
            proof: HostAuthenticationProof,
            approvalId: String,
            decision: HostApprovalDecision
        ) async throws {
            let response: DecisionResponse = try await post(
                path: "/api/v1/remote-host/approvals/decision",
                body: DecisionBody(
                    challengeId: proof.challengeId,
                    signature: proof.signature.remoteBase64URL,
                    approvalId: approvalId,
                    decision: decision.rawValue
                )
            )
            guard response.approval.id == approvalId else {
                throw HostControlPlaneError.invalidResponse
            }
        }

        public func reportSessionState(
            proof: HostAuthenticationProof,
            sessionId: String,
            state: String?,
            pathType: String?,
            closeReason: String?
        ) async throws {
            let response: SessionStateResponse = try await post(
                path: "/api/v1/remote-host/sessions/state",
                body: SessionStateBody(
                    challengeId: proof.challengeId,
                    signature: proof.signature.remoteBase64URL,
                    sessionId: sessionId,
                    state: state,
                    pathType: pathType,
                    closeReason: closeReason
                )
            )
            guard response.session.id == sessionId else {
                throw HostControlPlaneError.invalidResponse
            }
        }

        private struct AgentClaimBody: Encodable {
            let challengeId: String
            let signature: String
            let sessionId: String
            let tokenSha256: String
        }

        private struct AgentClaimResponse: Decodable {
            struct Session: Decodable {
                struct Party: Decodable { let deviceId: String; let name: String? }
                struct Initiator: Decodable { let kind: String; let label: String }
                let sessionId: String
                let initiator: Initiator?
                let source: Party?
            }
            let ok: Bool
            let session: Session
        }

        private struct AgentStateBody: Encodable {
            let challengeId: String
            let signature: String
            let sessionId: String
            let agentState: String
            let agentReason: String?
            let closeReason: String?

            enum CodingKeys: String, CodingKey { case challengeId, signature, sessionId, agentState, agentReason, closeReason }

            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: CodingKeys.self)
                try c.encode(challengeId, forKey: .challengeId)
                try c.encode(signature, forKey: .signature)
                try c.encode(sessionId, forKey: .sessionId)
                try c.encode(agentState, forKey: .agentState)
                // Sends explicit nulls.
                try c.encode(agentReason, forKey: .agentReason)
                try c.encode(closeReason, forKey: .closeReason)
            }
        }

        private struct AgentStateResponse: Decodable {
            let ok: Bool
            let error: String?
            let closeReason: String?
        }

        /// Error codes the Agent claim keeps verbatim.
        static let agentClaimErrors: Set<String> = [
            "agent_session_not_found", "agent_session_not_authorized", "agent_token_mismatch",
        ]

        public func claimAgentSession(
            proof: HostAuthenticationProof,
            sessionId: String,
            tokenSha256: String
        ) async throws -> HostAgentClaimedSession {
            let response: AgentClaimResponse = try await post(
                path: "/api/v1/remote-host/agent-sessions/claim",
                body: AgentClaimBody(
                    challengeId: proof.challengeId, signature: proof.signature.remoteBase64URL,
                    sessionId: sessionId, tokenSha256: tokenSha256),
                keepingErrors: Self.agentClaimErrors)
            guard response.ok else { throw HostControlPlaneError.invalidResponse }
            let session = response.session
            return .init(
                sessionId: session.sessionId,
                source: session.source.map { AgentControlParty(deviceId: $0.deviceId, name: $0.name) },
                initiator: session.initiator.map { AgentControlInitiator(kind: $0.kind, label: $0.label) })
        }

        public func reportAgentState(
            proof: HostAuthenticationProof,
            sessionId: String,
            agentState: String,
            agentReason: String?,
            closeReason: String?
        ) async throws -> String? {
            let response: AgentStateResponse = try await post(
                path: "/api/v1/remote-host/agent-sessions/state",
                body: AgentStateBody(
                    challengeId: proof.challengeId, signature: proof.signature.remoteBase64URL,
                    sessionId: sessionId, agentState: agentState, agentReason: agentReason, closeReason: closeReason),
                keepingErrors: ["agent_session_not_found"])
            if response.ok { return nil }
            guard response.error == "session_closed", let reason = response.closeReason else {
                throw HostControlPlaneError.invalidResponse
            }
            return reason
        }

        public func uploadPathArtifact(proof: HostAuthenticationProof, sessionId: String,
                                       chunk: RemotePathChunk) async throws -> RemotePathArtifactReceipt {
            let receipt: RemotePathArtifactReceipt = try await post(
                path: "/api/v1/remote-host/sessions/\(sessionId)/path-artifacts",
                body: PathArtifactBody(challengeId: proof.challengeId, signature: proof.signature.remoteBase64URL, chunk: chunk), timeoutInterval: 8, preserveDiagnosticStatus: true)
            guard receipt.accepts(chunk) else { throw HostControlPlaneError.invalidResponse }
            return receipt
        }

        public func uploadDiagnostics(proof: HostAuthenticationProof, sessionId: String,
                                      batch: RemoteDiagnosticBatch) async throws -> [String] {
            guard UUID(uuidString: sessionId) != nil else { throw HostControlPlaneError.invalidInput }
            let receipt: DiagnosticReceipt = try await post(
                path: "/api/v1/remote-host/sessions/\(sessionId)/diagnostics",
                body: DiagnosticBody(challengeId: proof.challengeId,
                    signature: proof.signature.remoteBase64URL, batch: batch), timeoutInterval: 8, preserveDiagnosticStatus: true)
            guard receipt.ok, receipt.accepted.count <= 64,
                  receipt.accepted.allSatisfy({ $0.count == 64 }) else {
                throw HostControlPlaneError.invalidResponse
            }
            return receipt.accepted
        }

        fileprivate func replyWallpaper(proof: HostAuthenticationProof, query: RemoteWallpaperQuery,
                                        envelope: RemoteWallpaperEnvelope) async throws {
            struct Receipt: Decodable { let accepted: Bool }
            let _: Receipt = try await post(path: "/api/v1/remote-host/wallpaper/reply", body: [
                "challengeId": proof.challengeId, "signature": proof.signature.remoteBase64URL,
                "publicKey": query.publicKey.base64EncodedString(), "version": query.version,
                "sender": envelope.sender.base64EncodedString(), "sealed": envelope.sealed.base64EncodedString()
            ])
        }

        public func uploadCover(
            proof: HostAuthenticationProof,
            jpeg: Data
        ) async throws {
            let response: CoverResponse = try await post(
                path: "/api/v1/remote-host/cover",
                body: CoverBody(
                    challengeId: proof.challengeId,
                    signature: proof.signature.remoteBase64URL,
                    imageBase64: jpeg.base64EncodedString()
                )
            )
            guard response.coverSha256.count == 64 else {
                throw HostControlPlaneError.invalidResponse
            }
        }

        public func requestRoomSignalCredential(
            proof: HostAuthenticationProof
        ) async throws -> HostRoomSignalCredentials {
            let response: HostRoomSignalCredentials = try await post(
                path: "/api/v1/remote-host/room-signal-credential",
                body: LeaveBody(
                    challengeId: proof.challengeId,
                    signature: proof.signature.remoteBase64URL
                )
            )
            guard Self.isOpaqueToken(response.signalToken),
                response.signalTokenExpiresAt > Int64(Date().timeIntervalSince1970 * 1_000)
            else { throw HostControlPlaneError.invalidResponse }
            return response
        }

        public func refreshSessionSignal(
            proof: HostAuthenticationProof,
            sessionId: String
        ) async throws -> HostSessionSignalCredentials {
            guard UUID(uuidString: sessionId) != nil else {
                throw HostControlPlaneError.invalidInput
            }
            let response: HostSessionSignalCredentials = try await post(
                path: "/api/v1/remote-host/sessions/\(sessionId)/signal-token",
                body: LeaveBody(challengeId: proof.challengeId, signature: proof.signature.remoteBase64URL)
            )
            guard Self.isOpaqueToken(response.signalToken),
                response.signalTokenExpiresAt > Int64(Date().timeIntervalSince1970 * 1_000),
                !response.iceServers.isEmpty, response.iceServers.count <= 16,
                response.iceServers.allSatisfy(Self.isValidIceServer)
            else { throw HostControlPlaneError.invalidResponse }
            return response
        }

        private static func isAllowedScope(_ scope: String) -> Bool {
            ["view", "input", "audio", "clipboard", "file", RemoteMicCapability.scope].contains(scope)
        }

        static let displaySwitchFeature =
            RemoteDisplayCapability.markerSwitchV2
        static let localCursorFeature = RemoteCursorCapability.localV1
        static let videoCursorFeature = RemoteCursorCapability.videoV1
        static let spriteCursorFeature = RemoteCursorCapability.spriteV1
        static let iceRestartRequestFeature =
            RemoteIceRestartCapability.restartRequestV1
        static let controlReadyRequestFeature =
            RemoteControlReadyRequestCapability.controlReadyRequestV1

        private static func isOpaqueToken(_ value: String) -> Bool {
            value.count == 43
                && value.allSatisfy {
                    $0.isASCII
                        && ($0.isLetter
                            || $0.isNumber
                            || $0 == "_"
                            || $0 == "-")
                }
        }

        private static func isValidIceServer(_ server: RemoteICEServer) -> Bool {
            !server.urls.isEmpty &&
                server.urls.allSatisfy { url in
                    url.range(of: "^(stun|stuns|turn|turns):\\S+$", options: .regularExpression) != nil
                } &&
                (server.username?.count ?? 0) <= 512 &&
                (server.credential?.count ?? 0) <= 2_048
        }

        private static func qualityProfile(
            _ capabilities: ClaimResponse.Session.RequestedCapabilities
        ) -> RemoteQualityProfile {
            HostRequestedQualityProfile.select(
                width: capabilities.width,
                height: capabilities.height
            )
        }

        private func post<Response: Decodable, Body: Encodable>(
            path: String,
            body: Body,
            timeoutInterval: TimeInterval = 15,
            preserveDiagnosticStatus: Bool = false,
            keepingErrors: Set<String> = []
        ) async throws -> Response {
            guard let url = URL(string: path, relativeTo: endpoints.baseURL) else {
                throw HostControlPlaneError.invalidInput
            }
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.timeoutInterval = timeoutInterval
            request.setValue(
                "application/json",
                forHTTPHeaderField: "Content-Type"
            )
            request.httpBody = try JSONEncoder().encode(body)
            let (data, response) = try await endpoints.data(for: request, using: session)
            guard
                data.count <= 1_048_576,
                let http = response as? HTTPURLResponse
            else {
                throw HostControlPlaneError.invalidResponse
            }
            guard (200..<300).contains(http.statusCode) else {
                if preserveDiagnosticStatus {
                    throw RemoteDiagnosticUploadFailure(statusCode: http.statusCode, retryAfter: http.value(forHTTPHeaderField: "Retry-After"))
                }
                if !keepingErrors.isEmpty,
                    let rejection = try? JSONDecoder().decode(Rejection.self, from: data),
                    keepingErrors.contains(rejection.error)
                {
                    throw HostControlPlaneError(code: rejection.error)
                }
                throw Self.rejection(statusCode: http.statusCode, data: data)
            }
            do {
                return try JSONDecoder().decode(Response.self, from: data)
            } catch {
                throw HostControlPlaneError.invalidResponse
            }
        }
    }

    extension Data {
        fileprivate var remoteBase64URL: String {
            base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        }
    }
#endif
