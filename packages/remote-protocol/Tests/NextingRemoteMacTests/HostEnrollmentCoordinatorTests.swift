#if os(macOS)
    import Foundation
    import Testing
    @testable import NextingRemoteMac

    private let ownerAccountHash = String(repeating: "a", count: 64)

    private actor RecordingEnrollmentService: HostEnrollmentServing {
        private(set) var starts: [HostEnrollmentStartRequest] = []
        private(set) var proofs: [(String, Data)] = []
        private var pollResults: [HostEnrollmentPollResult]
        private var proofFailuresRemaining: Int

        init(
            pollResults: [HostEnrollmentPollResult],
            proofFailuresRemaining: Int = 0
        ) {
            self.pollResults = pollResults
            self.proofFailuresRemaining = proofFailuresRemaining
        }

        func start(
            _ request: HostEnrollmentStartRequest
        ) async throws -> HostEnrollmentAttempt {
            starts.append(request)
            return .init(
                id: "enrollment-id",
                deviceCode: String(repeating: "d", count: 43),
                challenge: String(repeating: "c", count: 43),
                expiresAt: 1_800_000_000_000,
                intervalSeconds: 3
            )
        }

        func prove(deviceCode: String, signature: Data) async throws {
            proofs.append((deviceCode, signature))
            if proofFailuresRemaining > 0 {
                proofFailuresRemaining -= 1
                throw URLError(.networkConnectionLost)
            }
        }

        func poll(
            deviceCode: String
        ) async throws -> HostEnrollmentPollResult {
            pollResults.isEmpty ? .expired : pollResults.removeFirst()
        }

        func snapshot() -> (
            [HostEnrollmentStartRequest],
            [(String, Data)]
        ) {
            (starts, proofs)
        }
    }

    @Test
    func enrollmentRetriesTheSameProofAfterALostNetworkResponse() async throws {
        let service = RecordingEnrollmentService(
            pollResults: [],
            proofFailuresRemaining: 1
        )
        let identityStore = HostIdentityStore(
            keychain: MemoryEnrollmentKeychain(),
            keyFactory: EnrollmentSigningKeyFactory()
        )
        let accountContext = try await identityStore.activateAccount(
            ownerAccountHash: ownerAccountHash
        )
        let coordinator = HostEnrollmentCoordinator(
            identityStore: identityStore,
            service: service
        )

        _ = try await coordinator.begin(
            displayName: "Example Mac",
            appVersion: "0.1.0",
            accessToken: "signed-in-account-token",
            accountContext: accountContext
        )

        let snapshot = await service.snapshot()
        #expect(snapshot.1.count == 2)
        #expect(snapshot.1[0].0 == snapshot.1[1].0)
        #expect(snapshot.1[0].1 == snapshot.1[1].1)
    }

    @Test
    func authenticatedEnrollmentClassifiesA401ForTokenRecovery() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [EnrollmentUnauthorizedURLProtocol.self]
        let client = HostEnrollmentClient(
            baseURL: URL(string: "https://api.nexting.test")!,
            session: URLSession(configuration: configuration)
        )

        do {
            _ = try await client.start(
                .init(
                    algorithm: "p256-secure-enclave",
                    publicKey: Data(repeating: 1, count: 65),
                    displayName: "Example Mac",
                    appVersion: "0.1.0",
                    accessToken: "expired-token"
                )
            )
            Issue.record("Expected the enrollment request to reject its token")
        } catch let error as HostEnrollmentError {
            #expect(error == .unauthorized)
        }
    }

    @Test
    func enrollmentProvesTheExactServerChallengeAndPersistsApproval() async throws {
        let keychain = MemoryEnrollmentKeychain()
        let identityStore = HostIdentityStore(
            keychain: keychain,
            keyFactory: EnrollmentSigningKeyFactory()
        )
        let approvedCredential = HostCredential(
            hostId: "18d895ce-60bb-4a28-b586-abab251eca7f",
            credentialVersion: 2,
            displayName: "Example Mac"
        )
        let service = RecordingEnrollmentService(
            pollResults: [
                .pending,
                .approved(approvedCredential),
            ]
        )
        let coordinator = HostEnrollmentCoordinator(
            identityStore: identityStore,
            service: service
        )

        let accountContext = try await identityStore.activateAccount(
            ownerAccountHash: ownerAccountHash
        )
        let attempt = try await coordinator.begin(
            displayName: "Example Mac",
            appVersion: "0.1.0",
            accessToken: "signed-in-account-token",
            accountContext: accountContext
        )
        #expect(
            try await coordinator.poll(attempt, accountContext: accountContext) == .pending
        )
        #expect(
            try await coordinator.poll(attempt, accountContext: accountContext)
                == .approved(approvedCredential)
        )
        #expect(
            try await identityStore.credential(context: accountContext) == approvedCredential
        )

        let snapshot = await service.snapshot()
        #expect(snapshot.0.first?.algorithm == "p256-secure-enclave")
        #expect(snapshot.0.first?.publicKey == Data("public".utf8))
        #expect(snapshot.0.first?.accessToken == "signed-in-account-token")
        let payload = [
            "nexting-remote-enrollment-v1",
            "enrollment-id",
            String(repeating: "c", count: 43),
            "1800000000000",
        ].joined(separator: "\0")
        #expect(
            snapshot.1.first?.1
                == Data("signed:\(payload)".utf8)
        )
    }

    @Test
    func enrollmentReportsStableMachineIdentityForServerSideDedup() async throws {
        let machineId = String(repeating: "b", count: 64)
        let service = RecordingEnrollmentService(pollResults: [])
        let identityStore = HostIdentityStore(
            keychain: MemoryEnrollmentKeychain(),
            keyFactory: EnrollmentSigningKeyFactory()
        )
        let accountContext = try await identityStore.activateAccount(
            ownerAccountHash: ownerAccountHash
        )
        let coordinator = HostEnrollmentCoordinator(
            identityStore: identityStore,
            service: service,
            machineIdProvider: { machineId }
        )

        _ = try await coordinator.begin(
            displayName: "Example Mac",
            appVersion: "0.1.0",
            accessToken: "signed-in-account-token",
            accountContext: accountContext
        )

        let snapshot = await service.snapshot()
        #expect(snapshot.0.first?.machineId == machineId)
    }

    private actor MemoryEnrollmentKeychain: HostKeychain {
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

    private struct EnrollmentSigningKey: HostSigningKey {
        let keyReference = Data("reference".utf8)
        let publicKey = Data("public".utf8)

        func signature(for challenge: Data) throws -> Data {
            Data("signed:".utf8) + challenge
        }
    }

    private struct EnrollmentSigningKeyFactory: HostSigningKeyFactory {
        func create() throws -> any HostSigningKey {
            EnrollmentSigningKey()
        }

        func restore(reference: Data) throws -> any HostSigningKey {
            EnrollmentSigningKey()
        }
    }

    private final class EnrollmentUnauthorizedURLProtocol:
        URLProtocol, @unchecked Sendable
    {
        override class func canInit(with request: URLRequest) -> Bool {
            true
        }

        override class func canonicalRequest(
            for request: URLRequest
        ) -> URLRequest {
            request
        }

        override func startLoading() {
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 401,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            client?.urlProtocol(
                self,
                didReceive: response,
                cacheStoragePolicy: .notAllowed
            )
            client?.urlProtocol(
                self,
                didLoad: Data("{\"error\":\"unauthorized\"}".utf8)
            )
            client?.urlProtocolDidFinishLoading(self)
        }

        override func stopLoading() {}
    }
#endif
