#if os(macOS)
    import CryptoKit
    import Foundation
    import NextingRemoteProtocol

    public struct HostEnrollmentStartRequest: Equatable, Sendable {
        public let algorithm: String
        public let publicKey: Data
        public let displayName: String
        public let appVersion: String
        public let accessToken: String
        /// SHA-256 of IOPlatformUUID; nil only when the hardware UUID is
        /// unreadable. Cloud upserts one host row per (account, machine).
        public let machineId: String?
        public let hardwareName: String?
        public let hardwareModel: String?
        public let osVersion: String?

        public init(
            algorithm: String,
            publicKey: Data,
            displayName: String,
            appVersion: String,
            accessToken: String,
            machineId: String? = nil,
            hardwareName: String? = nil,
            hardwareModel: String? = nil,
            osVersion: String? = nil
        ) {
            self.algorithm = algorithm
            self.publicKey = publicKey
            self.displayName = displayName
            self.appVersion = appVersion
            self.accessToken = accessToken
            self.machineId = machineId
            self.hardwareName = hardwareName
            self.hardwareModel = hardwareModel
            self.osVersion = osVersion
        }
    }

    public struct HostEnrollmentAttempt: Equatable, Sendable {
        public let id: String
        public let deviceCode: String
        public let challenge: String
        public let expiresAt: Int64
        public let intervalSeconds: Int

        public init(
            id: String,
            deviceCode: String,
            challenge: String,
            expiresAt: Int64,
            intervalSeconds: Int
        ) {
            self.id = id
            self.deviceCode = deviceCode
            self.challenge = challenge
            self.expiresAt = expiresAt
            self.intervalSeconds = intervalSeconds
        }
    }

    public enum HostEnrollmentPollResult: Equatable, Sendable {
        case pending
        case approved(HostCredential)
        case expired
    }

    public protocol HostEnrollmentServing: Sendable {
        func start(
            _ request: HostEnrollmentStartRequest
        ) async throws -> HostEnrollmentAttempt
        func prove(deviceCode: String, signature: Data) async throws
        func poll(
            deviceCode: String
        ) async throws -> HostEnrollmentPollResult
    }

    public struct HostEnrollmentError: Error, Equatable, Sendable {
        public let code: String

        public static let invalidInput = Self(
            code: "remote_host_enrollment_invalid_input"
        )
        public static let invalidResponse = Self(
            code: "remote_host_enrollment_invalid_response"
        )
        public static let rejected = Self(
            code: "remote_host_enrollment_rejected"
        )
        public static let unauthorized = Self(
            code: "remote_host_enrollment_unauthorized"
        )
    }

    public actor HostEnrollmentCoordinator {
        private let identityStore: HostIdentityStore
        private let service: any HostEnrollmentServing
        private let machineIdProvider: @Sendable () -> String?

        public init(
            identityStore: HostIdentityStore,
            service: any HostEnrollmentServing,
            machineIdProvider: @escaping @Sendable () -> String? = {
                HostMachineIdentity.hashedId()
            }
        ) {
            self.identityStore = identityStore
            self.service = service
            self.machineIdProvider = machineIdProvider
        }

        public func begin(
            displayName: String,
            appVersion: String,
            accessToken: String,
            accountContext: HostIdentityAccountContext,
            hardwareName: String? = nil,
            hardwareModel: String? = nil,
            osVersion: String? = nil
        ) async throws -> HostEnrollmentAttempt {
            guard
                (1...64).contains(displayName.count),
                (1...32).contains(appVersion.count),
                !accessToken.isEmpty
            else {
                throw HostEnrollmentError.invalidInput
            }
            let identity = try await identityStore.loadOrCreate(
                context: accountContext
            )
            try Task.checkCancellation()
            let attempt = try await service.start(
                .init(
                    algorithm: identity.algorithm,
                    publicKey: identity.publicKey,
                    displayName: displayName,
                    appVersion: appVersion,
                    accessToken: accessToken,
                    machineId: machineIdProvider(),
                    hardwareName: hardwareName,
                    hardwareModel: hardwareModel,
                    osVersion: osVersion
                )
            )
            try Task.checkCancellation()
            guard
                !attempt.id.isEmpty,
                !attempt.deviceCode.isEmpty,
                !attempt.challenge.isEmpty,
                attempt.intervalSeconds >= 1
            else {
                throw HostEnrollmentError.invalidResponse
            }
            let payload = [
                "nexting-remote-enrollment-v1",
                attempt.id,
                attempt.challenge,
                String(attempt.expiresAt),
            ].joined(separator: "\0")
            let signature = try await identityStore.sign(
                Data(payload.utf8),
                context: accountContext
            )
            try Task.checkCancellation()
            try await proveWithRetry(
                deviceCode: attempt.deviceCode,
                signature: signature
            )
            return attempt
        }

        private func proveWithRetry(
            deviceCode: String,
            signature: Data
        ) async throws {
            for attempt in 0..<3 {
                do {
                    try await service.prove(
                        deviceCode: deviceCode,
                        signature: signature
                    )
                    return
                } catch let error as URLError
                    where error.code != .cancelled && attempt < 2
                {
                    try Task.checkCancellation()
                }
            }
        }

        public func poll(
            _ attempt: HostEnrollmentAttempt,
            accountContext: HostIdentityAccountContext
        ) async throws -> HostEnrollmentPollResult {
            try Task.checkCancellation()
            let result = try await service.poll(
                deviceCode: attempt.deviceCode
            )
            try Task.checkCancellation()
            if case .approved(let credential) = result {
                try await identityStore.bindCredential(
                    credential,
                    context: accountContext
                )
            }
            return result
        }
    }

    public final class HostEnrollmentClient:
        HostEnrollmentServing, @unchecked Sendable
    {
        private struct StartBody: Encodable {
            let algorithm: String
            let publicKey: String
            let displayName: String
            let capabilities: HostCapabilities
            let capabilityDigest: String
            let appVersion: String
            let machineId: String?
            let hardwareName: String?
            let hardwareModel: String?
            let osVersion: String?
        }

        private struct StartResponse: Decodable {
            let id: String
            let deviceCode: String
            let challenge: String
            let expiresAt: Int64
            let interval: Int
        }

        private struct ProveBody: Encodable {
            let deviceCode: String
            let signature: String
        }

        private struct ProveResponse: Decodable {
            let ok: Bool
        }

        private struct PollBody: Encodable {
            let deviceCode: String
        }

        private struct PollResponse: Decodable {
            struct Host: Decodable {
                let id: String
                let credentialVersion: Int
                let displayName: String
            }

            let status: String
            let host: Host?
        }

        private let endpoints: RemoteControlPlaneEndpoints
        private let session: URLSession

        public init(
            baseURL: URL? = nil,
            endpoints: RemoteControlPlaneEndpoints = .shared,
            session: URLSession = .shared
        ) {
            // A fixed base (tests, development) pins one endpoint.
            self.endpoints = baseURL.map { RemoteControlPlaneEndpoints(endpoints: [$0]) } ?? endpoints
            self.session = session
        }

        public func start(
            _ request: HostEnrollmentStartRequest
        ) async throws -> HostEnrollmentAttempt {
            let capabilities = HostCapabilityProfile.capabilities
            let digest = try HostCapabilityProfile.digest()
            let response: StartResponse = try await post(
                path: "/api/v1/remote/enrollments/start",
                body: StartBody(
                    algorithm: request.algorithm,
                    publicKey: request.publicKey.base64URL,
                    displayName: request.displayName,
                    capabilities: capabilities,
                    capabilityDigest: digest,
                    appVersion: request.appVersion,
                    machineId: request.machineId,
                    hardwareName: request.hardwareName,
                    hardwareModel: request.hardwareModel,
                    osVersion: request.osVersion
                ),
                accessToken: request.accessToken
            )
            return .init(
                id: response.id,
                deviceCode: response.deviceCode,
                challenge: response.challenge,
                expiresAt: response.expiresAt,
                intervalSeconds: response.interval
            )
        }

        public func prove(
            deviceCode: String,
            signature: Data
        ) async throws {
            let response: ProveResponse = try await post(
                path: "/api/v1/remote-host/enrollment/prove",
                body: ProveBody(
                    deviceCode: deviceCode,
                    signature: signature.base64URL
                )
            )
            guard response.ok else {
                throw HostEnrollmentError.rejected
            }
        }

        public func poll(
            deviceCode: String
        ) async throws -> HostEnrollmentPollResult {
            let response: PollResponse = try await post(
                path: "/api/v1/remote-host/enrollment/poll",
                body: PollBody(deviceCode: deviceCode)
            )
            switch response.status {
            case "pending":
                return .pending
            case "expired":
                return .expired
            case "approved":
                guard let host = response.host else {
                    throw HostEnrollmentError.invalidResponse
                }
                return .approved(
                    .init(
                        hostId: host.id,
                        credentialVersion: host.credentialVersion,
                        displayName: host.displayName
                    )
                )
            default:
                throw HostEnrollmentError.invalidResponse
            }
        }

        private func post<Response: Decodable, Body: Encodable>(
            path: String,
            body: Body,
            accessToken: String? = nil
        ) async throws -> Response {
            guard let url = URL(string: path, relativeTo: endpoints.baseURL) else {
                throw HostEnrollmentError.invalidInput
            }
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.timeoutInterval = 15
            request.setValue(
                "application/json",
                forHTTPHeaderField: "Content-Type"
            )
            if let accessToken {
                request.setValue(
                    "Bearer \(accessToken)",
                    forHTTPHeaderField: "Authorization"
                )
                request.setValue(
                    "mac",
                    forHTTPHeaderField: RemoteProductIdentity.platformHeader
                )
            }
            request.httpBody = try JSONEncoder().encode(body)
            let (data, response) = try await endpoints.data(for: request, using: session)
            guard
                data.count <= 1_048_576,
                let http = response as? HTTPURLResponse
            else {
                throw HostEnrollmentError.invalidResponse
            }
            guard (200..<300).contains(http.statusCode) else {
                if http.statusCode == 401, accessToken != nil {
                    throw HostEnrollmentError.unauthorized
                }
                throw HostEnrollmentError.rejected
            }
            do {
                return try JSONDecoder().decode(Response.self, from: data)
            } catch {
                throw HostEnrollmentError.invalidResponse
            }
        }
    }

    extension Data {
        fileprivate var base64URL: String {
            base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        }
    }
#endif
