#if os(macOS)
    import Foundation
    import NextingRemoteProtocol
    import Testing
    @testable import NextingRemoteMac

    private actor RecordingHostControlPlane: HostControlPlaneMetadataServing {
        private(set) var metadata: [String?] = []
        private(set) var presenceFeatures: [[String]] = []
        private(set) var claimFeatures: [[String]] = []
        private(set) var presenceProofs: [HostAuthenticationProof] = []
        private(set) var leaveProofs: [HostAuthenticationProof] = []
        private(set) var claimProofs: [HostAuthenticationProof] = []
        private(set) var claimWaits: [Int] = []
        private(set) var decisions:
            [(HostAuthenticationProof, String, HostApprovalDecision)] = []
        private(set) var stateReports:
            [(String, String?, String?, String?)] = []
        private(set) var uploadedCovers = 0
        private(set) var authenticationStarts = 0
        private(set) var signalRefreshes: [(HostAuthenticationProof, String)] = []
        private var authenticationDelay: Duration = .zero
        private var presenceDelay: Duration = .zero
        private var shouldBlockAuthentication = false
        private var authenticationWaiters: [CheckedContinuation<Void, Never>] = []
        private var authenticationRelease: CheckedContinuation<Void, Never>?
        var nextClaim: HostSessionClaim = .none

        func startAuthentication(
            credential: HostCredential
        ) async throws -> HostAuthenticationChallenge {
            authenticationStarts += 1
            try await Task.sleep(for: authenticationDelay)
            if shouldBlockAuthentication {
                for waiter in authenticationWaiters {
                    waiter.resume()
                }
                authenticationWaiters.removeAll()
                await withCheckedContinuation { continuation in
                    authenticationRelease = continuation
                }
                shouldBlockAuthentication = false
            }
            return .init(
                id: "challenge-id-123",
                challenge: "server-nonce",
                expiresAt: 1_800_000_000_000
            )
        }

        func publishPresence(
            proof: HostAuthenticationProof,
            appVersion: String,
            capabilityDigest: String,
            connectionGeneration: String,
            sessionReady: Bool,
            availability: HostPresenceAvailability
        ) async throws -> HostPresenceReceipt {
            try await Task.sleep(for: presenceDelay)
            try Task.checkCancellation()
            _ = sessionReady
            _ = availability
            presenceProofs.append(proof)
            return .init(
                hostId: "18d895ce-60bb-4a28-b586-abab251eca7f",
                credentialVersion: 2,
                expiresAt: 1_800_000_045_000
            )
        }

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
        ) async throws -> HostPresenceReceipt {
            metadata = [hardwareName, hardwareModel, osVersion]
            return try await publishPresence(
                proof: proof, appVersion: appVersion,
                capabilityDigest: capabilityDigest,
                connectionGeneration: connectionGeneration,
                sessionReady: sessionReady, availability: availability
            )
        }

        func publishPresence(
            proof: HostAuthenticationProof, appVersion: String, capabilityDigest: String,
            connectionGeneration: String, sessionReady: Bool, availability: HostPresenceAvailability,
            hardwareName: String?, hardwareModel: String?, osVersion: String?, features: [String]
        ) async throws -> HostPresenceReceipt {
            presenceFeatures.append(features)
            return try await publishPresence(
                proof: proof, appVersion: appVersion, capabilityDigest: capabilityDigest,
                connectionGeneration: connectionGeneration, sessionReady: sessionReady,
                availability: availability, hardwareName: hardwareName,
                hardwareModel: hardwareModel, osVersion: osVersion
            )
        }

        func leavePresence(proof: HostAuthenticationProof) async throws {
            leaveProofs.append(proof)
        }

        func claimSession(
            proof: HostAuthenticationProof,
            waitMilliseconds: Int,
            features: [String]
        ) async throws -> HostSessionClaim {
            claimProofs.append(proof)
            claimWaits.append(waitMilliseconds)
            claimFeatures.append(features)
            return nextClaim
        }

        func submitApprovalDecision(
            proof: HostAuthenticationProof,
            approvalId: String,
            decision: HostApprovalDecision
        ) async throws {
            decisions.append((proof, approvalId, decision))
        }

        func uploadCover(
            proof: HostAuthenticationProof,
            jpeg: Data
        ) async throws {
            _ = proof
            _ = jpeg
            uploadedCovers += 1
        }

        func refreshSessionSignal(
            proof: HostAuthenticationProof, sessionId: String
        ) async throws -> HostSessionSignalCredentials {
            signalRefreshes.append((proof, sessionId))
            return .init(
                signalToken: String(repeating: "s", count: 43),
                signalTokenExpiresAt: 2_000_000_000_000,
                iceServers: [.init(urls: ["stun:example.test:3478"], username: nil, credential: nil)]
            )
        }

        func reportSessionState(
            proof: HostAuthenticationProof,
            sessionId: String,
            state: String?,
            pathType: String?,
            closeReason: String?
        ) async throws {
            stateReports.append((sessionId, state, pathType, closeReason))
        }

        func snapshot() -> (
            [HostAuthenticationProof],
            [HostAuthenticationProof]
        ) {
            (presenceProofs, claimProofs)
        }

        func waits() -> [Int] { claimWaits }

        func leaves() -> [HostAuthenticationProof] { leaveProofs }

        func setClaim(_ claim: HostSessionClaim) { nextClaim = claim }

        func recordedDecisions()
            -> [(HostAuthenticationProof, String, HostApprovalDecision)]
        {
            decisions
        }

        func decisionCount() -> Int { decisions.count }

        func reports() -> [(String, String?, String?, String?)] {
            stateReports
        }

        func setDelays(authentication: Duration, presence: Duration) {
            authenticationDelay = authentication; presenceDelay = presence
        }

        func authenticationStartCount() -> Int { authenticationStarts }

        func blockNextAuthentication() {
            shouldBlockAuthentication = true
        }

        func waitUntilAuthenticationStarts() async {
            guard authenticationStarts == 0 else { return }
            await withCheckedContinuation { continuation in
                authenticationWaiters.append(continuation)
            }
        }

        func releaseAuthentication() {
            authenticationRelease?.resume()
            authenticationRelease = nil
        }
    }

    @Test
    func activeRenewalScheduleFitsTwoTimeoutsAndRecoveryBeforeServerExpiry() {
        let interval = HostPresenceRenewalPolicy.delay(after: .zero, active: true, idleInterval: .seconds(20))
        let budget = HostPresenceRenewalPolicy.budget
        let firstRetry = HostPresenceRenewalPolicy.retryDelay(attempt: 0, active: true)
        let secondRetry = HostPresenceRenewalPolicy.retryDelay(attempt: 1, active: true)
        #expect(interval + budget + firstRetry + budget + secondRetry + budget < .seconds(45))
        #expect(HostPresenceRenewalPolicy.delay(after: .seconds(8), active: true, idleInterval: .seconds(20)) == .seconds(2))
        #expect(HostPresenceRenewalPolicy.retryDelay(attempt: 99, active: true) == .seconds(2))
        #expect(HostPresenceRenewalPolicy.delay(after: .seconds(30), active: true, idleInterval: .seconds(20)) == .zero)
    }

    @Test
    func idleRenewalLeavesTimeForRecoveryAndRespectsServerBackoff() {
        let interval = HostPresenceRenewalPolicy.delay(after: .zero, active: false, idleInterval: .seconds(20))
        let budget = HostPresenceRenewalPolicy.budget
        func retry(_ attempt: Int) -> Duration {
            HostPresenceRenewalPolicy.retryDelay(attempt: attempt, active: false, error: URLError(.timedOut))
        }
        #expect(interval + budget + retry(0) + budget + retry(1) + budget < .seconds(45))
        #expect(retry(5) == .seconds(4))
        #expect(HostPresenceRenewalPolicy.retryDelay(attempt: 5, active: false,
            error: HostControlPlaneError.unavailable) == .seconds(30))
    }

    private final class StalledPresence: URLProtocol, @unchecked Sendable {
        static let lock = NSLock()
        nonisolated(unsafe) static var requests: [String] = []
        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func stopLoading() {}
        override func startLoading() {
            let url = request.url!
            Self.lock.withLock { Self.requests.append(url.absoluteString) }
            let json: String
            if url.path.hasSuffix("/auth/start") {
                json = #"{"id":"challenge-\#(url.host!)","challenge":"signed","expiresAt":4102444800}"#
            } else if url.host == "backup.test" {
                json = #"{"online":true,"hostId":"18d895ce-60bb-4a28-b586-abab251eca7f","credentialVersion":2,"expiresAt":4102444800}"#
            } else {
                return // The write may have reached the primary.
            }
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: 200,
                httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(json.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    @Test
    func deadlineRotatesOnlyTheStalledRenewalAndNextAttemptAuthenticatesAgain() async throws {
        let primary = URL(string: "https://primary.test")!
        let backup = URL(string: "https://backup.test")!
        let routes = RemoteControlPlaneEndpoints(endpoints: [primary, backup])
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StalledPresence.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let host = try await coordinator(using: HostControlPlaneClient(
            endpoints: routes, session: session, machineIdProvider: { nil }))
        @Sendable func renew() async throws {
            _ = try await host.publishPresence(appVersion: "1", connectionGeneration: "test",
                sessionReady: true, availability: .init(state: .ready))
        }
        StalledPresence.lock.withLock { StalledPresence.requests = [] }
        let cancelled = Task { try await renew() }
        for _ in 0..<200 {
            if StalledPresence.lock.withLock({ StalledPresence.requests.count == 2 }) { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        cancelled.cancel()
        await #expect(throws: (any Error).self) { try await cancelled.value }
        #expect(routes.baseURL == primary)
        #expect(StalledPresence.lock.withLock { StalledPresence.requests.count } == 2)
        StalledPresence.lock.withLock { StalledPresence.requests = [] }
        await #expect(throws: URLError(.timedOut)) { try await renew() }
        try #require(routes.baseURL == backup)
        try await renew()
        let requests = StalledPresence.lock.withLock { StalledPresence.requests }
        #expect(requests == [primary, backup].flatMap { base in
            ["/auth/start", "/presence"].map { base.absoluteString + "/api/v1/remote-host" + $0 }
        })
    }

    @Test
    func presenceHasOneDeadlineAcrossAuthenticationAndPublish() async throws {
        let fixture = try await makeCoordinator()
        // Both requests are below the HTTP 15s timeout; together they must
        // still fit a renewal budget, not consume the 45s session lease.
        await fixture.service.setDelays(authentication: .seconds(5), presence: .seconds(5))
        await #expect(throws: URLError(.timedOut)) {
            _ = try await fixture.coordinator.publishPresence(
                appVersion: "0.1.5", connectionGeneration: UUID().uuidString,
                sessionReady: true, availability: .init(state: .ready)
            )
        }
        #expect(await fixture.service.presenceProofs.isEmpty)
        await fixture.service.setDelays(authentication: .zero, presence: .zero)
        _ = try await fixture.coordinator.publishPresence(
            appVersion: "0.1.5", connectionGeneration: UUID().uuidString,
            sessionReady: true, availability: .init(state: .ready)
        )
        #expect(await fixture.service.presenceProofs.count == 1)
    }

    @Test
    func presenceMetadataSurvivesProtocolDispatch() async throws {
        let fixture = try await makeCoordinator()
        _ = try await fixture.coordinator.publishPresence(
            appVersion: "0.1.1", connectionGeneration: "metadata-test",
            sessionReady: true, availability: .init(state: .ready),
            hardwareName: "Mac mini", hardwareModel: "Mac17,16", osVersion: "27.0"
        )
        #expect(await fixture.service.metadata == ["Mac mini", "Mac17,16", "27.0"])
    }

    @Test
    func hostAdvertisesFileOnlySessionsInClaimAndPresence() async throws {
        let fixture = try await makeCoordinator()
        _ = try await fixture.coordinator.publishPresence(
            appVersion: "0.1.1", connectionGeneration: "features-test",
            sessionReady: false, availability: .init(state: .needsPermission, missingPermissions: ["screenRecording"])
        )
        #expect(
            await fixture.service.presenceFeatures == [
                [
                    "file.transfer.v1",
                    "file.transfer.v2",
                    "session.fileOnly.v1",
                    RemoteAdaptiveCapability.adaptivePresetV1,
                    RemoteMicCapability.v1,
                    RemoteMicCapability.hotkeyV1,
                    RemoteMicCapability.micOnlySession,
                    HostLocalPrivacyCover.releaseCapability,
                ]
            ]
        )
        #expect(RemoteFileTransferCapability.fileOnlySession == "session.fileOnly.v1")
        #expect(RemoteMicCapability.micOnlySession == "session.micOnly.v1")
        _ = try await fixture.coordinator.claimSession(waitMilliseconds: 0)
        let claimed = try #require(await fixture.service.claimFeatures.last)
        #expect(claimed.contains(RemoteFileTransferCapability.fileOnlySession))
        #expect(claimed.contains(RemoteFileTransferCapability.v1))
        #expect(claimed.contains(RemoteFileTransferCapability.v2))
        #expect(claimed.contains(RemoteAdaptiveCapability.adaptivePresetV1))
        #expect(claimed.contains(RemoteMicCapability.v1))
        #expect(claimed.contains(RemoteMicCapability.hotkeyV1))
        #expect(claimed.contains(RemoteMicCapability.micOnlySession))
        #expect(claimed.count <= 16)
    }

    @Test
    func hostAdvertisesLocalPrivacyReleaseAndDecodesThePhonesRequest() async throws {
        let fixture = try await makeCoordinator()
        _ = try await fixture.coordinator.claimSession(waitMilliseconds: 0)
        let claimed = try #require(await fixture.service.claimFeatures.last)
        #expect(claimed.contains(HostLocalPrivacyCover.releaseCapability))
        #expect(claimed.count <= 16) // Cloud keeps only the first 16 claim features

        let release = try HostControlPlaneClient.decodeClaim(Data(
            #"{"session":null,"pendingApprovals":[],"privacyRelease":{"requestId":"5b0c6f3e-1111-4222-8333-944455556666"}}"#.utf8))
        #expect(release == .privacyRelease(requestId: "5b0c6f3e-1111-4222-8333-944455556666"))
        // Old shape (no privacyRelease key) is unchanged.
        #expect(try HostControlPlaneClient.decodeClaim(Data(#"{"session":null,"pendingApprovals":[]}"#.utf8)) == .none)
        // A release wins over approvals in the same reply; Cloud keeps the approvals pending.
        let both = try HostControlPlaneClient.decodeClaim(Data(
            #"{"session":null,"pendingApprovals":[{"id":"a1","hostId":"h","controllerDeviceId":"c","scopes":["view"],"expiresAt":"2026-10-22T00:00:00Z"}],"privacyRelease":{"requestId":"r1"}}"#.utf8))
        #expect(both == .privacyRelease(requestId: "r1"))
        #expect(throws: HostControlPlaneError.self) {
            try HostControlPlaneClient.decodeClaim(Data(#"{"session":null,"privacyRelease":{"requestId":""}}"#.utf8))
        }
    }

    @Test
    func revokedHostAtChallengeStartIsTerminalButExpiredProofAndCloudErrorsAreRetryable() {
        let revoked = HostControlPlaneClient.rejection(
            statusCode: 401, data: Data(#"{"error":"invalid_host_credential"}"#.utf8)
        )
        #expect(RemoteSignalRecoveryPolicy.isTerminal(code: revoked.code))
        let proof = HostControlPlaneClient.rejection(
            statusCode: 401, data: Data(#"{"error":"invalid_host_proof"}"#.utf8)
        )
        #expect(!RemoteSignalRecoveryPolicy.isTerminal(code: proof.code))
        let unavailable = HostControlPlaneClient.rejection(
            statusCode: 503, data: Data(#"{"error":"invalid_host_credential"}"#.utf8)
        )
        #expect(unavailable == .unavailable)
        #expect(HostControlPlaneClient.rejection(statusCode: 502, data: Data("proxy error".utf8)) == .unavailable)
    }

    @Test
    func sessionSignalRefreshUsesFreshSignedProofAndRejectsInvalidOrCancelledWork() async throws {
        let fixture = try await makeCoordinator()
        let sessionId = UUID().uuidString
        let credentials = try await fixture.coordinator.refreshSessionSignal(sessionId: sessionId)
        #expect(credentials.signalToken.count == 43)
        #expect(await fixture.service.signalRefreshes.count == 1)
        #expect(await fixture.service.signalRefreshes.first?.1 == sessionId)
        #expect(await fixture.service.authenticationStartCount() == 1)
        await #expect(throws: HostControlPlaneError.invalidInput) {
            _ = try await fixture.coordinator.refreshSessionSignal(sessionId: "../other-session")
        }
        #expect(await fixture.service.authenticationStartCount() == 1)

        let blocked = try await makeCoordinator()
        await blocked.service.blockNextAuthentication()
        let request = Task { try await blocked.coordinator.refreshSessionSignal(sessionId: sessionId) }
        await blocked.service.waitUntilAuthenticationStarts()
        request.cancel()
        await blocked.service.releaseAuthentication()
        await #expect(throws: CancellationError.self) { _ = try await request.value }
        #expect(await blocked.service.signalRefreshes.isEmpty)
    }

    @Test
    func deactivatedAccountCannotStartOrSignRemoteHostAuthentication() async throws {
        let identityStore = HostIdentityStore(
            keychain: MemoryControlPlaneKeychain(),
            keyFactory: ControlPlaneSigningKeyFactory()
        )
        let context = try await identityStore.activateAccount(
            ownerAccountHash: String(repeating: "a", count: 64)
        )
        _ = try await identityStore.loadOrCreate(context: context)
        try await identityStore.bindCredential(
            HostCredential(
                hostId: "18d895ce-60bb-4a28-b586-abab251eca7f",
                credentialVersion: 2,
                displayName: "Owner A Mac"
            ),
            context: context
        )
        let service = RecordingHostControlPlane()
        let coordinator = HostControlPlaneCoordinator(
            identityStore: identityStore,
            service: service
        )
        await coordinator.activateAccount(context)
        await coordinator.deactivateAccount(context)

        await #expect(throws: HostIdentityError.accountChanged) {
            _ = try await coordinator.publishPresence(
                appVersion: "0.1.0",
                connectionGeneration: "generation-a",
                sessionReady: true,
                availability: .init(state: .ready)
            )
        }
        #expect(await service.authenticationStartCount() == 0)
        #expect(await service.snapshot().0.isEmpty)
    }

    @Test
    func cancelledAccountWorkCannotReachRemoteMutationAfterAuthentication() async throws {
        let fixture = try await makeCoordinator()
        await fixture.service.blockNextAuthentication()
        let publish = Task {
            try await fixture.coordinator.publishPresence(
                appVersion: "0.1.0",
                connectionGeneration: "owner-a-generation",
                sessionReady: true,
                availability: .init(state: .ready)
            )
        }
        await fixture.service.waitUntilAuthenticationStarts()

        publish.cancel()
        await fixture.service.releaseAuthentication()

        await #expect(throws: CancellationError.self) {
            _ = try await publish.value
        }
        #expect(await fixture.service.snapshot().0.isEmpty)
    }

    @Test
    func hostAuthSignsExactServerChallengeForEveryMutation() async throws {
        let credential = HostCredential(
            hostId: "18d895ce-60bb-4a28-b586-abab251eca7f",
            credentialVersion: 2,
            displayName: "Example Mac"
        )
        let keychain = MemoryControlPlaneKeychain()
        let identityStore = HostIdentityStore(
            keychain: keychain,
            keyFactory: ControlPlaneSigningKeyFactory()
        )
        let accountContext = try await identityStore.activateAccount(
            ownerAccountHash: String(repeating: "a", count: 64)
        )
        _ = try await identityStore.loadOrCreate(context: accountContext)
        try await identityStore.bindCredential(credential, context: accountContext)
        let service = RecordingHostControlPlane()
        let coordinator = HostControlPlaneCoordinator(
            identityStore: identityStore,
            service: service
        )
        await coordinator.activateAccount(accountContext)

        _ = try await coordinator.publishPresence(
            appVersion: "0.1.0",
            connectionGeneration: "process-generation",
            sessionReady: true,
            availability: .init(state: .ready)
        )
        #expect(
            try await coordinator.claimSession(waitMilliseconds: 15_000)
                == .none
        )

        let payload = [
            "nexting-remote-host-auth-v1",
            "challenge-id-123",
            "server-nonce",
            "1800000000000",
        ].joined(separator: "\0")
        let expected = Data("signed:\(payload)".utf8)
        let snapshot = await service.snapshot()
        try await coordinator.leavePresence()
        #expect(snapshot.0.map(\.signature) == [expected])
        #expect(snapshot.1.map(\.signature) == [expected])
        #expect(snapshot.0.first?.challengeId == "challenge-id-123")
        #expect(await service.waits() == [15_000])
        #expect(await service.leaves().map(\.signature) == [expected])
    }

    @Test
    func approvalsClaimValidatesHostOwnership() async throws {
        let coordinator = try await makeCoordinator()
        let service = coordinator.service

        await service.setClaim(
            .approvals([
                .init(
                    id: "approval-1",
                    hostId: "18d895ce-60bb-4a28-b586-abab251eca7f",
                    controllerDeviceId: "controller-abc",
                    scopes: ["view", "input"],
                    expiresAt: "2026-08-06T00:01:30.000Z"
                )
            ])
        )
        let claim = try await coordinator.coordinator.claimSession(
            waitMilliseconds: 15_000
        )
        guard case .approvals(let list) = claim else {
            Issue.record("expected approvals claim, got \(claim)")
            return
        }
        #expect(list.count == 1)
        #expect(list[0].id == "approval-1")
        #expect(list[0].scopes == ["view", "input"])

        await service.setClaim(
            .approvals([
                .init(
                    id: "approval-2",
                    hostId: "00000000-0000-4000-8000-000000000000",
                    controllerDeviceId: "controller-abc",
                    scopes: ["view"],
                    expiresAt: "2026-08-06T00:01:30.000Z"
                )
            ])
        )
        await #expect(throws: HostControlPlaneError.invalidResponse) {
            _ = try await coordinator.coordinator.claimSession(
                waitMilliseconds: 15_000
            )
        }
    }

    @Test
    func approvalDecisionSubmitsSignedProofAndValidatesId() async throws {
        let coordinator = try await makeCoordinator()
        let service = coordinator.service

        await #expect(throws: HostControlPlaneError.invalidInput) {
            _ = try await coordinator.coordinator.submitApprovalDecision(
                approvalId: "",
                decision: .allowOnce
            )
        }
        #expect(await service.decisionCount() == 0)

        try await coordinator.coordinator.submitApprovalDecision(
            approvalId: "approval-1",
            decision: .alwaysAllow
        )
        let decisions = await service.recordedDecisions()
        #expect(decisions.count == 1)
        #expect(decisions.first?.1 == "approval-1")
        #expect(decisions.first?.2 == .alwaysAllow)
        let payload = [
            "nexting-remote-host-auth-v1",
            "challenge-id-123",
            "server-nonce",
            "1800000000000",
        ].joined(separator: "\0")
        #expect(
            decisions.first?.0.signature == Data("signed:\(payload)".utf8)
        )
    }

    @Test
    func coverUploadRejectsReceiptsFromAnotherAccountOrCredential() async throws {
        let fixture = try await makeCoordinator()
        let jpeg = Data([0xFF, 0xD8, 0xFF, 0x00])
        let presence = try await fixture.coordinator.publishPresence(
            appVersion: "1.0", connectionGeneration: "test",
            sessionReady: true, availability: .init(state: .ready)
        )
        for stale in [
            HostPresenceReceipt(hostId: "another-account-host", credentialVersion: 2, expiresAt: 0),
            HostPresenceReceipt(hostId: presence.hostId, credentialVersion: 1, expiresAt: 0),
        ] {
            await #expect(throws: HostControlPlaneError.rejected) {
                try await fixture.coordinator.uploadCover(jpeg, for: stale)
            }
        }
        #expect(await fixture.service.uploadedCovers == 0)
        try await fixture.coordinator.uploadCover(jpeg, for: presence)
        #expect(await fixture.service.uploadedCovers == 1)
    }

    @Test
    func sessionStateReportValidatesStatesAndPaths() async throws {
        let fixture = try await makeCoordinator()
        let service = fixture.service

        await #expect(throws: HostControlPlaneError.invalidInput) {
            _ = try await fixture.coordinator.reportSessionState(
                sessionId: "session-1",
                state: "authorized",
                pathType: nil
            )
        }
        await #expect(throws: HostControlPlaneError.invalidInput) {
            _ = try await fixture.coordinator.reportSessionState(
                sessionId: "session-1",
                state: nil,
                pathType: "satellite"
            )
        }
        await #expect(throws: HostControlPlaneError.invalidInput) {
            _ = try await fixture.coordinator.reportSessionState(
                sessionId: "session-1",
                state: nil,
                pathType: nil
            )
        }
        #expect(await service.reports().isEmpty)

        try await fixture.coordinator.reportSessionState(
            sessionId: "session-1",
            state: "streaming",
            pathType: "p2p"
        )
        try await fixture.coordinator.reportSessionState(
            sessionId: "session-1",
            state: "closed",
            pathType: nil,
            closeReason: "host_closed"
        )
        let reports = await service.reports()
        #expect(reports.count == 2)
        #expect(
            reports[0].0 == "session-1" && reports[0].1 == "streaming"
                && reports[0].2 == "p2p"
        )
        #expect(
            reports[1].1 == "closed" && reports[1].3 == "host_closed"
        )
    }

    private struct CoordinatorFixture {
        let coordinator: HostControlPlaneCoordinator
        let service: RecordingHostControlPlane
    }

    private func makeCoordinator() async throws -> CoordinatorFixture {
        let service = RecordingHostControlPlane()
        return .init(coordinator: try await coordinator(using: service), service: service)
    }

    private func coordinator(using service: any HostControlPlaneServing) async throws -> HostControlPlaneCoordinator {
        let credential = HostCredential(
            hostId: "18d895ce-60bb-4a28-b586-abab251eca7f",
            credentialVersion: 2,
            displayName: "Example Mac"
        )
        let keychain = MemoryControlPlaneKeychain()
        let identityStore = HostIdentityStore(
            keychain: keychain,
            keyFactory: ControlPlaneSigningKeyFactory()
        )
        let accountContext = try await identityStore.activateAccount(
            ownerAccountHash: String(repeating: "a", count: 64)
        )
        _ = try await identityStore.loadOrCreate(context: accountContext)
        try await identityStore.bindCredential(credential, context: accountContext)
        let coordinator = HostControlPlaneCoordinator(identityStore: identityStore, service: service)
        await coordinator.activateAccount(accountContext)
        return coordinator
    }

    @Test
    func hostCapabilityDigestIsCanonicalAndStable() throws {
        #expect(
            try HostCapabilityProfile.digest()
                == "89cc8fcf180f96b25e9e2d3230606302d79fb26e8d4339f06426fd9ff3e57868"
        )
    }

    @Test
    func legacyImmediateClaimResponsesAreRateLimited() {
        #expect(
            HostControlPlaneCoordinator.idleRetryDelay(
                after: .milliseconds(100)
            ) == .milliseconds(900)
        )
        #expect(
            HostControlPlaneCoordinator.idleRetryDelay(
                after: .seconds(15)
            ) == .zero
        )
    }

    @Test
    func requestedCaptureDimensionsMapToTheMatchingQualityTier() {
        #expect(
            HostRequestedQualityProfile.select(
                width: 1_280,
                height: 720
            ) == .responsive
        )
        #expect(
            HostRequestedQualityProfile.select(
                width: 1_920,
                height: 1_080
            ) == .balanced
        )
        #expect(
            HostRequestedQualityProfile.select(
                width: 2_560,
                height: 1_440
            ) == .balanced
        )
        #expect(
            HostRequestedQualityProfile.select(
                width: 3_840,
                height: 2_160
            ) == .sharp
        )
    }

    private actor MemoryControlPlaneKeychain: HostKeychain {
        private var value: Data?

        func data(account: String) async throws -> Data? {
            value
        }

        func setData(
            _ data: Data,
            account: String,
            accessibility: HostKeychainAccessibility
        ) async throws {
            value = data
        }

        func delete(account: String) async throws {
            value = nil
        }
    }

    private struct ControlPlaneSigningKey: HostSigningKey {
        let keyReference = Data("reference".utf8)
        let publicKey = Data("public".utf8)

        func signature(for challenge: Data) throws -> Data {
            Data("signed:".utf8) + challenge
        }
    }

    private struct ControlPlaneSigningKeyFactory: HostSigningKeyFactory {
        func create() throws -> any HostSigningKey {
            ControlPlaneSigningKey()
        }

        func restore(reference: Data) throws -> any HostSigningKey {
            ControlPlaneSigningKey()
        }
    }
#endif
