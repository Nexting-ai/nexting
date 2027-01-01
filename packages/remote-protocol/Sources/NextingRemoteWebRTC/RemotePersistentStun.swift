import Foundation
import NextingRemoteProtocol
import Security

/// Host-wide UDP like UURemoteServer: bind once, STUN keepalive, reuse for punch.
public actor RemotePersistentStun {
    public static let shared = RemotePersistentStun()

    private var socket: RemoteUdpSocket?
    private var task: Task<Void, Never>?

    public func start() {
        guard task == nil else { return }
        task = Task { await loop() }
    }

    func borrowSocket() -> RemoteUdpSocket? {
        socket
    }

    private func loop() async {
        let urls = [
            "stun:stun.cloudflare.com:3478",
            "stun:stun.l.google.com:19302",
        ]
        let endpoints = urls.compactMap(RemoteStunBinding.udpEndpoint(from:))
        while !Task.isCancelled {
            do {
                if socket == nil {
                    socket = try RemoteUdpSocket.bind()
                    record(phase: "bound", port: socket?.localPort)
                }
                if let socket {
                    for endpoint in endpoints {
                        var transactionId = Data(count: RemoteStunBinding.transactionIdLength)
                        transactionId.withUnsafeMutableBytes { bytes in
                            guard let base = bytes.baseAddress else { return }
                            _ = SecRandomCopyBytes(
                                kSecRandomDefault,
                                RemoteStunBinding.transactionIdLength,
                                base
                            )
                        }
                        try socket.send(
                            RemoteStunBinding.request(transactionId: transactionId),
                            host: endpoint.host,
                            port: endpoint.port
                        )
                        _ = try socket.receive(timeoutMs: 200)
                    }
                    record(phase: "keepalive", port: socket.localPort)
                }
            } catch {
                record(phase: "keepaliveFailed", port: socket?.localPort)
            }
            try? await Task.sleep(for: .seconds(20))
        }
    }

    private func record(phase: String, port: UInt16?) {
        var fields = ["phase": phase]
        if let port { fields["localPort"] = String(port) }
        _ = WebRTCIceDiagnosticJournal().append(
            .init(kind: "natPrewarm", fields: fields),
            peer: "host",
            generation: "prewarm"
        )
    }
}
