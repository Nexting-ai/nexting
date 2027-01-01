#if os(macOS)
import Foundation
import NextingRemoteProtocol

/// App-scoped control endpoint, decoupled from Remote Access.
///
/// A separate `~/.nexting/app-control/app-control.sock` served by the signed App's native
/// helper while the user is signed in. It routes only `app_*` to a multi-session
/// `HostAppControlCoordinator`; there is no screen coordinator, injector, indicator,
/// display wake, power assertion or Cloud presence behind it. Peers pass the same
/// same-UID + Developer ID requirement as `agent-control.sock`.
@MainActor
public final class HostAppControlEndpoint {
    public nonisolated static func socketPath(home: URL) -> URL? {
        let url = home
            .appendingPathComponent(RemoteProductIdentity.stateDirectoryName, isDirectory: true)
            .appendingPathComponent("app-control", isDirectory: true)
            .appendingPathComponent("app-control.sock", isDirectory: false)
        return url.path.utf8.count <= HostAgentPeerPolicy.maximumPathBytes ? url : nil
    }

    private let path: URL?
    private let verifier: any HostAgentPeerVerifier
    private let makeCoordinator: @MainActor () -> HostAppControlCoordinator
    private var running: (server: HostAgentControlServer, coordinator: HostAppControlCoordinator, account: String)?
    private var chain: Task<Void, Never>?

    public init(
        path: URL?,
        verifier: any HostAgentPeerVerifier = HostCodeSignaturePeerVerifier(),
        makeCoordinator: @escaping @MainActor () -> HostAppControlCoordinator = {
            HostAppControlCoordinator(backend: HostAppAccessibility(), multiSession: true, signals: HostAppLiveHumanSignals())
        }
    ) {
        self.path = path; self.verifier = verifier; self.makeCoordinator = makeCoordinator
    }

    public var activeAccount: String? { running?.account }

    /// Idempotent for the same account; another account ends every session and restarts.
    @discardableResult
    public func activate(account: String) async -> Bool {
        await serialized { [self] in
            if running?.account == account { return }
            await stopRunning()
            guard let path else { return }
            let coordinator = makeCoordinator()
            let server = HostAgentControlServer(path: path, verifier: verifier) { request, writer in
                guard HostAppControlCoordinator.recognizes(request) else { return Self.refusal(request) }
                return await coordinator.handle(request, writer: writer)
            }
            do { try await server.start() } catch {
                HostDiag.log("app control socket unavailable")
                return
            }
            running = (server, coordinator, account)
        }
        return running?.account == account
    }

    /// Sign-out / account release: every surface ends, the socket is removed.
    public func deactivate() async {
        await serialized { [self] in await stopRunning() }
    }

    private func stopRunning() async {
        guard let current = running else { return }
        running = nil
        current.coordinator.endAll()
        await current.server.stop()
    }

    private func serialized(_ work: @escaping @MainActor () async -> Void) async {
        let previous = chain
        let next = Task { @MainActor in
            await previous?.value
            await work()
        }
        chain = next
        await next.value
    }

    private nonisolated static func refusal(_ request: Data) -> Data {
        let object = (try? JSONSerialization.jsonObject(with: request)) as? [String: Any]
        let answer: [String: Any] = ["v": 1, "id": object?["id"] ?? NSNull(), "ok": false, "error": "unsupported_op"]
        return (try? JSONSerialization.data(withJSONObject: answer)) ?? Data(#"{"ok":false,"error":"unsupported_op"}"#.utf8)
    }
}
#endif
