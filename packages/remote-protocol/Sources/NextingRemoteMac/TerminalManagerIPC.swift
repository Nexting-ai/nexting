#if os(macOS)
import Darwin
import Foundation
import NextingRemoteProtocol

public enum TerminalManagerIPCError: String, Error, Sendable {
    case unavailable, unsafeEndpoint, malformed, timeout, rejected
    case requestQueueFull, writeFailed
}

/// Private same-UID IPC; password bytes are never accepted by this interface.
public actor TerminalManagerIPC {
    public static let defaultRequestTimeout: Duration = .seconds(6)
    /// OwnedProcessSession.stop() budgets 5s per session; stopAll/localStop need headroom above 6s.
    public static let stopRequestTimeout: Duration = .seconds(15)
    private struct PendingRequest {
        let completion: @Sendable (Result<TerminalJSON, Error>) -> Void
        let timeoutTask: Task<Void, Never>
    }
    private var fd: Int32 = -1
    private var reader: Task<Void, Never>?
    private var events: Task<Void, Never>?
    private var eventSink: AsyncStream<TerminalJSON>.Continuation?
    private var pending: [String: PendingRequest] = [:]
    private var handshake: CheckedContinuation<Void, Error>?
    private var ready = false
    private var used = false
    private var queuedEventBytes = 0
    public init() {}
    public func connect(path: String, nonce: String, onEvent: @escaping @Sendable (TerminalJSON) async -> Void) async throws {
        guard !used, fd < 0, nonce.count == 64, nonce.allSatisfy({ $0.isHexDigit }) else { throw TerminalManagerIPCError.unavailable }
        used = true
        let socket = try Self.open(path: path)
        fd = socket
        // A legal 8MiB snapshot uses 1024 chunks, followed by up to 1MiB
        // deltas. Bound both encoded bytes and count, including JSON/base64.
        let (stream, continuation) = AsyncStream<TerminalJSON>.makeStream(bufferingPolicy: .bufferingOldest(2432))
        eventSink = continuation
        events = Task { [weak self] in
            for await event in stream {
                guard await self?.takeEvent(event) == true else { return }
                await onEvent(event)
            }
        }
        reader = Task.detached { [weak self] in
            do {
                while !Task.isCancelled {
                    let prefix = try Self.readExactly(socket, count: 4)
                    let length = prefix.reduce(0) { ($0 << 8) | Int($1) }
                    guard (2...1048576).contains(length) else { throw TerminalManagerIPCError.malformed }
                    let body = try Self.readExactly(socket, count: length)
                    let value = try TerminalWireCodec.strictJSON(body)
                    await self?.receive(value)
                }
            } catch { await self?.close() }
        }
        do {
            try await withCheckedThrowingContinuation { continuation in
                handshake = continuation
                do { try write(.object(["type": .string("hello"), "nonce": .string(nonce)])) }
                catch { handshake = nil; continuation.resume(throwing: error) }
                Task { [weak self] in try? await Task.sleep(for: .seconds(5)); await self?.handshakeExpired() }
            }
        } catch { await close(); throw error }
    }
    static func timeout(for fields: [String: TerminalJSON]) -> Duration {
        switch fields["kind"]?.string {
        case "stopAll", "localStop": return stopRequestTimeout
        default: return defaultRequestTimeout
        }
    }
    public func request(_ fields: [String: TerminalJSON], timeout: Duration? = nil) async throws -> TerminalJSON {
        try await withCheckedThrowingContinuation { continuation in
            do { try enqueue(fields, timeout: timeout) { continuation.resume(with: $0) } }
            catch { continuation.resume(throwing: error) }
        }
    }
    /// Writes in actor call order, but does not hold a native RTC event handler
    /// until a manager operation (e.g. snapshot or stop) has completed.
    func enqueue(_ fields: [String: TerminalJSON], timeout: Duration? = nil, completion: @escaping @Sendable (Result<TerminalJSON, Error>) -> Void) throws {
        guard ready, fd >= 0 else { throw TerminalManagerIPCError.unavailable }
        guard !["nativeAuthSubmit", "authSubmit"].contains(fields["kind"]?.string ?? ""), fields["password"] == nil else {
            throw TerminalManagerIPCError.malformed
        }
        guard pending.count < 128 else { throw TerminalManagerIPCError.requestQueueFull }
        let id = UUID().uuidString
        var body = fields; body["requestId"] = .string(id)
        let effectiveTimeout = timeout ?? Self.timeout(for: fields)
        do { try write(.object(body)) } catch { throw error }
        let timeoutTask = Task { [weak self] in
            do {
                try await Task.sleep(for: effectiveTimeout)
                await self?.expire(id)
            } catch {
                // Cancelled when reply arrives or socket closes.
            }
        }
        pending[id] = PendingRequest(completion: completion, timeoutTask: timeoutTask)
    }
    public func close() async {
        guard fd >= 0 else { return }
        ready = false
        queuedEventBytes = 0
        let old = fd; fd = -1
        Darwin.shutdown(old, SHUT_RDWR); Darwin.close(old)
        reader?.cancel(); reader = nil
        eventSink?.finish(); eventSink = nil; events?.cancel(); events = nil
        handshake?.resume(throwing: TerminalManagerIPCError.unavailable); handshake = nil
        let waiting = pending; pending = [:]
        for entry in waiting.values {
            entry.timeoutTask.cancel()
            entry.completion(.failure(TerminalManagerIPCError.unavailable))
        }
    }
    private func receive(_ value: TerminalJSON) async {
        guard fd >= 0, let object = value.object else { await close(); return }
        if !ready {
            guard object == ["type": .string("ready")], let handshake else { await close(); return }
            self.handshake = nil; ready = true; handshake.resume(); return
        }
        if let id = object["requestId"]?.string, let entry = pending.removeValue(forKey: id) {
            entry.timeoutTask.cancel()
            if object["ok"] == .bool(false) { entry.completion(.failure(TerminalManagerIPCError.rejected)) }
            else { entry.completion(.success(value)) }
        } else if object["kind"] == .string("frame") {
            guard Set(object.keys) == ["kind", "transportId", "channel", "bytes"],
                  let transport = object["transportId"]?.string, (1...128).contains(transport.utf8.count),
                  [TerminalWireCodec.control, TerminalWireCodec.output].contains(object["channel"]?.string ?? ""),
                  let bytes = object["bytes"]?.string, bytes.utf8.count <= 24000,
                  queuedEventBytes + bytes.utf8.count <= 32 * 1048576 else { await close(); return }
            queuedEventBytes += bytes.utf8.count
            if let eventSink, case .dropped = eventSink.yield(value) { await close() }
        } else { await close() }
    }
    private func takeEvent(_ value: TerminalJSON) -> Bool {
        guard ready else { return false }
        queuedEventBytes -= value.object?["bytes"]?.string?.utf8.count ?? 0
        return true
    }
    private func expire(_ id: String) {
        guard let entry = pending.removeValue(forKey: id) else { return }
        entry.completion(.failure(TerminalManagerIPCError.timeout))
    }
    private func handshakeExpired() async { if handshake != nil { await close() } }
    private func write(_ value: TerminalJSON) throws {
        let body = try JSONEncoder().encode(value)
        guard body.count <= 1048576 else { throw TerminalManagerIPCError.malformed }
        var prefix = UInt32(body.count).bigEndian
        var bytes = withUnsafeBytes(of: &prefix) { Data($0) }; bytes.append(body)
        try bytes.withUnsafeBytes { buffer in
            var sent = 0
            while sent < buffer.count {
                let n = Darwin.write(fd, buffer.baseAddress!.advanced(by: sent), buffer.count-sent)
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { throw TerminalManagerIPCError.writeFailed }
                sent += n
            }
        }
    }
    private static func readExactly(_ fd: Int32, count: Int) throws -> Data {
        var data = Data(count: count)
        try data.withUnsafeMutableBytes { buffer in
            var received = 0
            while received < count {
                let n = Darwin.read(fd, buffer.baseAddress!.advanced(by: received), count-received)
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { throw TerminalManagerIPCError.unavailable }
                received += n
            }
        }
        return data
    }
    private static func open(path: String) throws -> Int32 {
        let url = URL(fileURLWithPath: path)
        var info = stat(), parent = stat()
        guard path.utf8.count < MemoryLayout.size(ofValue: sockaddr_un().sun_path),
              lstat(path, &info) == 0, (info.st_mode & S_IFMT) == S_IFSOCK, info.st_uid == getuid(), (info.st_mode & 0o777) == 0o600,
              lstat(url.deletingLastPathComponent().path, &parent) == 0, (parent.st_mode & S_IFMT) == S_IFDIR,
              parent.st_uid == getuid(), (parent.st_mode & 0o777) == 0o700 else { throw TerminalManagerIPCError.unsafeEndpoint }
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw TerminalManagerIPCError.unavailable }
        var success = false
        defer { if !success { Darwin.close(fd) } }
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout.size(ofValue: one)))
        var timeout = timeval(tv_sec: 2, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        var address = sockaddr_un(); address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &address.sun_path) { bytes in bytes.copyBytes(from: Array(path.utf8) + [0]) }
        let status = withUnsafePointer(to: &address) { pointer in pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        var uid: uid_t = 0, gid: gid_t = 0
        guard status == 0, getpeereid(fd, &uid, &gid) == 0, uid == getuid() else { throw TerminalManagerIPCError.unsafeEndpoint }
        success = true; return fd
    }
}
#endif
