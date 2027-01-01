import Darwin
import Foundation

/// `network/agent.sock` in the state folder: one JSON request line, one JSON
/// answer line, then optionally a raw byte stream. Only the agent's own uid
/// may connect (`getpeereid`); the socket is 0600 inside a 0700 directory.
public enum NetworkLocalPolicy {
    public static func accepts(peerUID: uid_t, ownUID: uid_t) -> Bool { peerUID == ownUID }
    public static let maxRequestBytes = 16 * 1024
    static let handshakeTimeout: Duration = .seconds(10)
    static let readChunkBytes = 64 * 1024
    static let writeStallMilliseconds: Int32 = 10_000
}

public enum NetworkLocalError: Error, Equatable { case pathTooLong, socket(Int32), closed, writeStalled }

public protocol NetworkLocalHandler: Sendable {
    /// The first request line. Return true to keep the connection (connect /
    /// accept / serve / indicator); false closes it after the answer.
    func handle(request: [String: Any], connection: NetworkLocalConnection) async -> Bool
}

public final class NetworkLocalConnection: @unchecked Sendable {
    public let peerUID: uid_t
    /// Raw bytes after the handshake, pulled on demand (the harness's writes
    /// are not buffered without bound). Peer close ends the sequence.
    public let bytes: AsyncThrowingStream<Data, Error>

    private let fd: Int32
    private let lock = NSLock()
    private let writeLock = NSLock()
    private var leftover = Data()
    private var closed = false
    private var source: DispatchSourceRead?
    private var sourceSuspended = true
    private var waiter: CheckedContinuation<Void, Never>?
    private var onClose: [@Sendable () -> Void] = []

    init(fd: Int32, peerUID: uid_t, queue: DispatchQueue) {
        self.fd = fd
        self.peerUID = peerUID
        let box = WeakConnection()
        bytes = AsyncThrowingStream(unfolding: { try await box.value?.readChunk() })
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        self.source = source
        source.setCancelHandler { Darwin.close(fd) }
        source.setEventHandler { [weak self] in self?.readable() }
        box.value = self
    }

    deinit { close() }

    /// JSON object + "\n".
    public func sendLine(_ object: [String: Any]) throws {
        var data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        data.append(0x0a)
        try write(data)
    }

    public func write(_ data: Data) throws {
        writeLock.lock(); defer { writeLock.unlock() }
        guard !isClosed else { throw NetworkLocalError.closed }
        try data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            guard var pointer = raw.baseAddress else { return }
            var remaining = raw.count
            while remaining > 0 {
                let n = Darwin.write(fd, pointer, remaining)
                if n > 0 { pointer += n; remaining -= n; continue }
                if n < 0, errno == EINTR { continue }
                if n < 0, errno == EAGAIN || errno == EWOULDBLOCK {
                    var p = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
                    let ready = poll(&p, 1, NetworkLocalPolicy.writeStallMilliseconds)
                    if ready > 0 { continue }
                    if ready < 0, errno == EINTR { continue }
                    throw NetworkLocalError.writeStalled
                }
                throw NetworkLocalError.socket(errno)
            }
        }
    }

    /// Half-close: the reader sees end of stream; reading continues.
    public func finishWriting() {
        writeLock.lock(); defer { writeLock.unlock() }
        guard !isClosed else { return }
        shutdown(fd, SHUT_WR)
    }

    public func close() {
        let (source, waiter, handlers): (DispatchSourceRead?, CheckedContinuation<Void, Never>?, [@Sendable () -> Void]) = lock.withLock {
            guard !closed else { return (nil, nil, []) }
            closed = true
            let source = self.source, waiter = self.waiter, handlers = onClose
            self.source = nil; self.waiter = nil; onClose = []
            if sourceSuspended { sourceSuspended = false; source?.resume() }
            return (source, waiter, handlers)
        }
        source?.cancel()   // the cancel handler closes the descriptor
        waiter?.resume()
        for handler in handlers { handler() }
    }

    public var isClosed: Bool { lock.withLock { closed } }

    /// Runs once when the connection closes (or immediately if it already has).
    func whenClosed(_ handler: @escaping @Sendable () -> Void) {
        let run = lock.withLock { () -> Bool in
            if closed { return true }
            onClose.append(handler)
            return false
        }
        if run { handler() }
    }

    func pushBack(_ data: Data) {
        guard !data.isEmpty else { return }
        lock.withLock { leftover = data + leftover }
    }

    /// One chunk of what is available, nil at end of stream.
    func readChunk() async throws -> Data? {
        while true {
            let (pending, isClosed) = lock.withLock { () -> (Data, Bool) in
                defer { leftover = Data() }
                return (leftover, closed)
            }
            if !pending.isEmpty { return pending }
            if isClosed { return nil }
            var buffer = [UInt8](repeating: 0, count: NetworkLocalPolicy.readChunkBytes)
            let n = Darwin.read(fd, &buffer, buffer.count)
            if n > 0 { return Data(buffer[0..<n]) }
            if n == 0 { return nil }
            switch errno {
            case EINTR: continue
            case EAGAIN, EWOULDBLOCK: await waitReadable()
            case EBADF: return nil
            default: throw NetworkLocalError.socket(errno)
            }
        }
    }

    private func waitReadable() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let resumeNow = lock.withLock { () -> Bool in
                if closed { return true }
                waiter = continuation
                if sourceSuspended { sourceSuspended = false; source?.resume() }
                return false
            }
            if resumeNow { continuation.resume() }
        }
    }

    private func readable() {
        let waiter = lock.withLock { () -> CheckedContinuation<Void, Never>? in
            if !sourceSuspended, !closed { sourceSuspended = true; source?.suspend() }
            defer { self.waiter = nil }
            return self.waiter
        }
        waiter?.resume()
    }
}

private final class WeakConnection: @unchecked Sendable {
    weak var value: NetworkLocalConnection?
}

public final class NetworkLocalServer: @unchecked Sendable {
    private let path: String
    private let handler: NetworkLocalHandler
    private let queue = DispatchQueue(label: "ai.nexting.network.local")
    private let lock = NSLock()
    private var listenFD: Int32 = -1
    private var acceptSource: DispatchSourceRead?

    public init(path: String, handler: NetworkLocalHandler) {
        self.path = path
        self.handler = handler
    }

    deinit { stop() }

    /// Directory 0700, stale socket removed, bind, chmod 0600, listen(64).
    public func start() throws {
        let directory = (path as NSString).deletingLastPathComponent
        try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard chmod(directory, 0o700) == 0 else { throw NetworkLocalError.socket(errno) }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let capacity = MemoryLayout.size(ofValue: address.sun_path)
        guard path.utf8.count < capacity else { throw NetworkLocalError.pathTooLong }
        withUnsafeMutableBytes(of: &address.sun_path) { raw in
            raw.copyBytes(from: path.utf8)
            raw[path.utf8.count] = 0
        }
        unlink(path)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw NetworkLocalError.socket(errno) }
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard bound == 0, chmod(path, 0o600) == 0, listen(fd, 64) == 0 else {
            let code = errno
            Darwin.close(fd)
            throw NetworkLocalError.socket(code)
        }
        _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in self?.acceptPending() }
        source.setCancelHandler { Darwin.close(fd) }
        lock.withLock { listenFD = fd; acceptSource = source }
        source.resume()
    }

    public func stop() {
        let source = lock.withLock { () -> DispatchSourceRead? in
            defer { acceptSource = nil; listenFD = -1 }
            return acceptSource
        }
        guard let source else { return }
        source.cancel()
        unlink(path)
    }

    private func acceptPending() {
        let fd = lock.withLock { listenFD }
        guard fd >= 0 else { return }
        while true {
            let client = accept(fd, nil, nil)
            if client < 0 { return }   // EAGAIN: drained
            var uid: uid_t = 0, gid: gid_t = 0
            guard getpeereid(client, &uid, &gid) == 0,
                  NetworkLocalPolicy.accepts(peerUID: uid, ownUID: getuid()) else {
                Darwin.close(client)     // not this user: no bytes at all
                continue
            }
            var on: Int32 = 1
            setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
            _ = fcntl(client, F_SETFL, fcntl(client, F_GETFL) | O_NONBLOCK)
            _ = fcntl(client, F_SETFD, FD_CLOEXEC)
            let connection = NetworkLocalConnection(fd: client, peerUID: uid, queue: queue)
            let handler = handler
            Task { await Self.serve(connection, handler: handler) }
        }
    }

    private static func serve(_ connection: NetworkLocalConnection, handler: NetworkLocalHandler) async {
        let timeout = Task {
            try? await Task.sleep(for: NetworkLocalPolicy.handshakeTimeout)
            if !Task.isCancelled { connection.close() }
        }
        var line = Data()
        var request: [String: Any]?
        do {
            while request == nil {
                guard let chunk = try await connection.readChunk() else { connection.close(); timeout.cancel(); return }
                line.append(chunk)
                if let newline = line.firstIndex(of: 0x0a) {
                    guard newline - line.startIndex <= NetworkLocalPolicy.maxRequestBytes else { break }
                    connection.pushBack(Data(line[line.index(after: newline)...]))
                    guard let object = (try? JSONSerialization.jsonObject(with: Data(line[..<newline]))) as? [String: Any] else {
                        try? connection.sendLine(["ok": false, "error": "invalid_request"])
                        connection.close(); timeout.cancel(); return
                    }
                    request = object
                } else if line.count > NetworkLocalPolicy.maxRequestBytes {
                    break
                }
            }
        } catch {
            connection.close(); timeout.cancel(); return
        }
        timeout.cancel()
        guard let request else {
            try? connection.sendLine(["ok": false, "error": "request_too_large"])
            connection.close()
            return
        }
        if !(await handler.handle(request: request, connection: connection)) { connection.close() }
    }
}
