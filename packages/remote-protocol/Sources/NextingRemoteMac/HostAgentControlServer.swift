#if os(macOS)
    import Darwin
    import Foundation
    import NextingRemoteProtocol
    import Security

    public enum HostAgentPeerVerdict: Equatable, Sendable {
        case accepted
        case rejected(String)
    }

    /// Decides whether a connected local peer may speak the Agent control
    /// protocol. Runs before the first request is read.
    public protocol HostAgentPeerVerifier: Sendable {
        func verify(socket: Int32) -> HostAgentPeerVerdict
    }

    public enum HostAgentPeerPolicy {
        /// Developer ID team of the app and its bundled node.
        public static let teamId = RemoteProductIdentity.signingTeamIdentifier
        /// The App itself and the bundled node that runs the computer harness.
        public static let identifiers = [RemoteProductIdentity.desktopBundleIdentifier, "node"]
        /// `sockaddr_un.sun_path` holds 104 bytes including the terminator.
        public static let maximumPathBytes = 103

        public static func requirement(teamId: String, identifiers: [String]) -> String {
            let ids = identifiers.map { "identifier \"\($0)\"" }.joined(separator: " or ")
            return "anchor apple generic and certificate leaf[subject.OU] = \"\(teamId)\" and (\(ids))"
        }

        public static func socketPath(home: URL) -> URL? {
            let url = home
                .appendingPathComponent(RemoteProductIdentity.stateDirectoryName, isDirectory: true)
                .appendingPathComponent("remote-host", isDirectory: true)
                .appendingPathComponent("agent-control.sock", isDirectory: false)
            return url.path.utf8.count <= maximumPathBytes ? url : nil
        }
    }

    /// Production verifier: same uid, then the peer's audit token must
    /// resolve to code signed by the Nexting team with an allowed identifier.
    /// Debug / ad-hoc builds fail this check by design; there is no bypass.
    public struct HostCodeSignaturePeerVerifier: HostAgentPeerVerifier {
        private let requirement: String

        public init(
            teamId: String = HostAgentPeerPolicy.teamId,
            identifiers: [String] = HostAgentPeerPolicy.identifiers
        ) {
            requirement = HostAgentPeerPolicy.requirement(teamId: teamId, identifiers: identifiers)
        }

        public func verify(socket: Int32) -> HostAgentPeerVerdict {
            var uid: uid_t = 0
            var gid: gid_t = 0
            guard getpeereid(socket, &uid, &gid) == 0 else { return .rejected("peer_id") }
            guard uid == getuid() else { return .rejected("uid") }

            var token = audit_token_t()
            var length = socklen_t(MemoryLayout<audit_token_t>.size)
            guard getsockopt(socket, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &length) == 0,
                length == socklen_t(MemoryLayout<audit_token_t>.size)
            else { return .rejected("audit_token") }
            let tokenData = withUnsafeBytes(of: &token) { Data($0) }

            var code: SecCode?
            let attributes = [kSecGuestAttributeAudit: tokenData] as CFDictionary
            guard SecCodeCopyGuestWithAttributes(nil, attributes, [], &code) == errSecSuccess,
                let code
            else { return .rejected("code") }
            var parsed: SecRequirement?
            guard SecRequirementCreateWithString(requirement as CFString, [], &parsed) == errSecSuccess,
                let parsed
            else { return .rejected("requirement") }
            guard SecCodeCheckValidity(code, [], parsed) == errSecSuccess else {
                return .rejected("signature")
            }
            return .accepted
        }
    }

    /// Serialised writer for one connection. `subscribe` pushes through it.
    public final class HostAgentConnectionWriter: @unchecked Sendable {
        private let fd: Int32
        private let lock = NSLock()
        private var open = true
        private var closeHandlers: [@Sendable () -> Void] = []

        init(fd: Int32) {
            self.fd = fd
        }

        public var isOpen: Bool {
            lock.lock()
            defer { lock.unlock() }
            return open
        }

        /// Frames and writes one JSON body. Returns false once the peer is gone.
        @discardableResult
        public func send(_ json: Data) -> Bool {
            guard let framed = try? AgentControlFrameLength.encode(json) else { return false }
            lock.lock()
            defer { lock.unlock() }
            guard open else { return false }
            let ok = framed.withUnsafeBytes { raw -> Bool in
                var offset = 0
                while offset < raw.count {
                    let n = Darwin.write(fd, raw.baseAddress!.advanced(by: offset), raw.count - offset)
                    if n < 0 && errno == EINTR { continue }
                    guard n > 0 else { return false }
                    offset += n
                }
                return true
            }
            if !ok { closeLocked() }
            return ok
        }

        /// Runs once when the peer goes away (immediately if it already has).
        public func onClose(_ handler: @escaping @Sendable () -> Void) {
            lock.lock()
            guard open else {
                lock.unlock()
                handler()
                return
            }
            closeHandlers.append(handler)
            lock.unlock()
        }

        func markClosed() {
            lock.lock()
            closeLocked()
            lock.unlock()
        }

        /// Called with the lock held; releases it.
        private func closeLocked() {
            let handlers = open ? closeHandlers : []
            open = false
            closeHandlers = []
            lock.unlock()
            handlers.forEach { $0() }
            lock.lock()
        }
    }

    public struct HostAgentControlServerError: Error, Equatable, Sendable {
        public let code: String
    }

    /// Unix-socket server for the local Agent control IPC.
    /// Directory 0700, socket 0600, peer verified before any request.
    /// Requests on one connection are handled concurrently and answered by
    /// `id`, so a long `capture` wait never delays an `end`.
    public actor HostAgentControlServer {
        public typealias Handler = @Sendable (Data, HostAgentConnectionWriter) async -> Data?

        static let maximumConnections = 8
        private static let badFrame = Data(#"{"ok":false,"error":"bad_frame"}"#.utf8)
        private static let peerRejected = Data(#"{"ok":false,"error":"peer_rejected"}"#.utf8)

        private let path: URL
        private let verifier: any HostAgentPeerVerifier
        private let handler: Handler
        private var listenFD: Int32 = -1
        private var acceptSource: DispatchSourceRead?
        private let connections = ConnectionSet()

        public init(path: URL, verifier: any HostAgentPeerVerifier, handler: @escaping Handler) {
            self.path = path
            self.verifier = verifier
            self.handler = handler
        }

        public init(
            path: URL,
            verifier: any HostAgentPeerVerifier,
            handler: @escaping @Sendable (Data) async -> Data
        ) {
            self.init(path: path, verifier: verifier) { request, _ in await handler(request) }
        }

        public func start() throws {
            guard listenFD < 0 else { return }
            let socketPath = path.path
            guard socketPath.utf8.count <= HostAgentPeerPolicy.maximumPathBytes else {
                throw HostAgentControlServerError(code: "socket_path_too_long")
            }
            try Self.preparePrivateDirectory(path.deletingLastPathComponent())
            unlink(socketPath)

            let fd = socket(AF_UNIX, SOCK_STREAM, 0)
            guard fd >= 0 else { throw HostAgentControlServerError(code: "socket") }
            var address = sockaddr_un()
            address.sun_family = sa_family_t(AF_UNIX)
            let bytes = Array(socketPath.utf8)
            withUnsafeMutableBytes(of: &address.sun_path) { raw in
                for (index, byte) in bytes.enumerated() { raw[index] = byte }
                raw[bytes.count] = 0
            }
            let size = socklen_t(MemoryLayout<sockaddr_un>.size)
            let bound = withUnsafePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, size) }
            }
            guard bound == 0, chmod(socketPath, 0o600) == 0, listen(fd, 4) == 0 else {
                close(fd)
                unlink(socketPath)
                throw HostAgentControlServerError(code: "bind")
            }
            _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
            listenFD = fd

            let source = DispatchSource.makeReadSource(
                fileDescriptor: fd, queue: DispatchQueue(label: "ai.nexting.agent-control.accept"))
            let verifier = verifier
            let handler = handler
            let connections = connections
            source.setEventHandler {
                while true {
                    let client = accept(fd, nil, nil)
                    guard client >= 0 else { return }
                    Self.serve(client: client, verifier: verifier, handler: handler, connections: connections)
                }
            }
            source.setCancelHandler { close(fd) }
            source.resume()
            acceptSource = source
        }

        public func stop() {
            acceptSource?.cancel()
            acceptSource = nil
            listenFD = -1
            connections.closeAll()
            unlink(path.path)
        }

        private static func preparePrivateDirectory(_ directory: URL) throws {
            let manager = FileManager.default
            var isDirectory: ObjCBool = false
            if !manager.fileExists(atPath: directory.path, isDirectory: &isDirectory) {
                try manager.createDirectory(
                    at: directory, withIntermediateDirectories: true,
                    attributes: [.posixPermissions: 0o700])
                return
            }
            guard isDirectory.boolValue else { throw HostAgentControlServerError(code: "socket_directory") }
            // Tighten our own directory; never touch a shared one (tests use /tmp).
            var info = stat()
            guard stat(directory.path, &info) == 0 else { throw HostAgentControlServerError(code: "socket_directory") }
            if info.st_uid == getuid() { _ = chmod(directory.path, 0o700) }
        }

        private nonisolated static func serve(
            client: Int32,
            verifier: any HostAgentPeerVerifier,
            handler: @escaping Handler,
            connections: ConnectionSet
        ) {
            var on: Int32 = 1
            setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
            _ = fcntl(client, F_SETFL, fcntl(client, F_GETFL) & ~O_NONBLOCK)
            let writer = HostAgentConnectionWriter(fd: client)
            guard connections.insert(client) else {
                close(client)
                return
            }
            let thread = Thread {
                defer {
                    writer.markClosed()
                    connections.remove(client)
                    close(client)
                }
                guard verifier.verify(socket: client) == .accepted else {
                    writer.send(peerRejected)
                    return
                }
                while let body = readFrame(client) {
                    guard let body else {
                        writer.send(badFrame)
                        return
                    }
                    Task {
                        if let reply = await handler(body, writer) { writer.send(reply) }
                    }
                }
            }
            thread.name = "ai.nexting.agent-control.connection"
            thread.start()
        }

        /// nil = peer closed; .some(nil) = protocol error; .some(data) = one JSON object.
        private nonisolated static func readFrame(_ fd: Int32) -> Data?? {
            guard let header = readExactly(fd, 4) else { return nil }
            guard let length = try? AgentControlFrameLength.decodeLength(header) else { return .some(nil) }
            guard let body = readExactly(fd, length) else { return nil }
            guard (try? JSONSerialization.jsonObject(with: body)) is [String: Any] else { return .some(nil) }
            return .some(body)
        }

        private nonisolated static func readExactly(_ fd: Int32, _ count: Int) -> Data? {
            var data = Data(capacity: count)
            var buffer = [UInt8](repeating: 0, count: min(count, 65_536))
            while data.count < count {
                let n = Darwin.read(fd, &buffer, min(buffer.count, count - data.count))
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { return nil }
                data.append(contentsOf: buffer[0..<n])
            }
            return data
        }
    }

    final class ConnectionSet: @unchecked Sendable {
        private let lock = NSLock()
        private var fds: Set<Int32> = []

        func insert(_ fd: Int32) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            guard fds.count < HostAgentControlServer.maximumConnections else { return false }
            fds.insert(fd)
            return true
        }

        func remove(_ fd: Int32) {
            lock.lock()
            fds.remove(fd)
            lock.unlock()
        }

        /// Wakes every blocked reader; each connection thread closes its own fd.
        func closeAll() {
            // Under the lock: a connection removes itself before closing its
            // fd, so no descriptor here can have been reused.
            lock.lock()
            for fd in fds { shutdown(fd, SHUT_RDWR) }
            lock.unlock()
        }
    }
#endif
