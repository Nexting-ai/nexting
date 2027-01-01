import Foundation
import NextingRemoteProtocol

#if os(macOS)
/// Bounds the optional Cloud refresh before an ICE restart. The operation
/// includes challenge/signing/token retrieval and must cooperate with cancellation.
public enum HostIceCredentialRefresh {
    public enum Failure: Error, Equatable { case timedOut }

    /// Cloud TURN usernames are `<unix expiry>:<scope>` (10 min by default).
    /// The earliest expiry among them bounds the current configuration; nil
    /// when no TURN credential carries one (unknown, so refresh).
    public static func turnCredentialsExpireAt(_ servers: [RemoteICEServer]) -> Int64? {
        servers.compactMap { server -> Int64? in
            guard server.urls.contains(where: { $0.hasPrefix("turn") }),
                let prefix = server.username?.split(separator: ":").first else { return nil }
            return Int64(prefix)
        }.min()
    }

    /// Restart immediately while the current TURN credentials still have a
    /// safety margin: the Cloud refresh (up to 2 s) would otherwise sit in
    /// front of a ~0.5 s ICE restart. Expired or unknown credentials refresh.
    public static func shouldRefreshBeforeRestart(
        expiresAt: Int64?, now: Int64, margin: Int64 = 60
    ) -> Bool {
        guard let expiresAt else { return true }
        return expiresAt - now < margin
    }

    public static func run(
        timeout: Duration = .seconds(2),
        operation: @escaping @Sendable () async throws -> HostSessionSignalCredentials
    ) async throws -> HostSessionSignalCredentials {
        try Task.checkCancellation()
        return try await withThrowingTaskGroup(of: HostSessionSignalCredentials.self) { group in
            defer { group.cancelAll() }
            group.addTask {
                let credentials = try await operation()
                try Task.checkCancellation()
                return credentials
            }
            group.addTask {
                try await Task.sleep(for: timeout)
                throw Failure.timedOut
            }
            do {
                guard let credentials = try await group.next() else { throw CancellationError() }
                try Task.checkCancellation()
                return credentials
            } catch {
                try Task.checkCancellation()
                throw error
            }
        }
    }
}
#endif
