import Foundation
import NextingRemoteProtocol

/// The only product-facing type allowed to know that the native transport is
/// WebRTC. Native symbols remain behind `WebRTCPeerEngine`.
public actor WebRTCTransport: RemoteTransport {
    public typealias SendHandler =
        @Sendable (
            RemoteInputEvent,
            RemoteInputDelivery
        ) async throws -> Void

    private let connectHandler:
        @Sendable (
            RemoteTransportConfiguration
        ) async throws -> Void
    private let sendHandler: SendHandler
    private let closeHandler: @Sendable () async -> Void

    public init(
        connect:
            @escaping @Sendable (
                RemoteTransportConfiguration
            ) async throws -> Void,
        send: @escaping SendHandler,
        close: @escaping @Sendable () async -> Void
    ) {
        connectHandler = connect
        sendHandler = send
        closeHandler = close
    }

    public init(peer: WebRTCPeer) {
        connectHandler = { configuration in
            try await peer.connect(configuration)
        }
        sendHandler = { event, delivery in
            try await peer.send(event, delivery: delivery)
        }
        closeHandler = {
            await peer.close()
        }
    }

    public func connect(
        _ configuration: RemoteTransportConfiguration
    ) async throws {
        try await connectHandler(configuration)
    }

    public func send(
        _ event: RemoteInputEvent,
        delivery: RemoteInputDelivery
    ) async throws {
        try await sendHandler(event, delivery)
    }

    public func close() async {
        await closeHandler()
    }

    public static func unavailable() -> Self {
        Self(
            connect: { _ in
                throw RemoteTransportError.adapterUnavailable
            },
            send: { _, _ in
                throw RemoteTransportError.adapterUnavailable
            },
            close: {}
        )
    }
}
