import Darwin
import Foundation

final class RemoteUdpSocket: @unchecked Sendable {
    private var fd: Int32
    let localPort: UInt16

    init(fd: Int32, localPort: UInt16) {
        self.fd = fd
        self.localPort = localPort
    }

    deinit { close() }

    static func bind() throws -> RemoteUdpSocket {
        try bind(port: 0)
    }

    static func bind(port: UInt16) throws -> RemoteUdpSocket {
        let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { throw POSIXError.fromErrno() }
        var reuse: Int32 = 1
        _ = setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout.size(ofValue: reuse)))
        _ = setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &reuse, socklen_t(MemoryLayout.size(ofValue: reuse)))
        var flags = fcntl(fd, F_GETFL, 0)
        if flags >= 0 { _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr = in_addr(s_addr: INADDR_ANY)
        address.sin_port = port.bigEndian
        let bindResult = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindResult == 0 else {
            Darwin.close(fd)
            throw POSIXError.fromErrno()
        }
        var bound = sockaddr_in()
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let nameResult = withUnsafeMutablePointer(to: &bound) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(fd, $0, &length)
            }
        }
        guard nameResult == 0 else {
            Darwin.close(fd)
            throw POSIXError.fromErrno()
        }
        let port = UInt16(bigEndian: bound.sin_port)
        guard port > 0 else {
            Darwin.close(fd)
            throw POSIXError(.EADDRNOTAVAIL)
        }
        return RemoteUdpSocket(fd: fd, localPort: port)
    }

    func send(_ data: Data, host: String, port: UInt16) throws {
        var hints = addrinfo()
        hints.ai_family = AF_INET
        hints.ai_socktype = SOCK_DGRAM
        var info: UnsafeMutablePointer<addrinfo>?
        let lookup = host.withCString { hostPointer in
            getaddrinfo(hostPointer, String(port), &hints, &info)
        }
        guard lookup == 0, let resolved = info else { throw POSIXError(.EHOSTUNREACH) }
        defer { freeaddrinfo(resolved) }
        let sent = data.withUnsafeBytes { buffer in
            Darwin.sendto(
                fd,
                buffer.baseAddress,
                buffer.count,
                0,
                resolved.pointee.ai_addr,
                resolved.pointee.ai_addrlen
            )
        }
        guard sent == data.count else { throw POSIXError.fromErrno() }
    }

    func receive(timeoutMs: Int32) throws -> (Data, String, UInt16)? {
        var pollFd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        let ready = poll(&pollFd, 1, timeoutMs)
        if ready == 0 { return nil }
        guard ready > 0 else { throw POSIXError.fromErrno() }
        var storage = sockaddr_in()
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        var buffer = [UInt8](repeating: 0, count: 512)
        let received = withUnsafeMutablePointer(to: &storage) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { address in
                recvfrom(fd, &buffer, buffer.count, 0, address, &length)
            }
        }
        guard received > 0 else { return nil }
        let port = UInt16(bigEndian: storage.sin_port)
        var hostBuffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        let host: String = withUnsafePointer(to: storage.sin_addr) { address in
            hostBuffer.withUnsafeMutableBufferPointer { pointer in
                guard inet_ntop(AF_INET, address, pointer.baseAddress, socklen_t(INET_ADDRSTRLEN)) != nil else {
                    return "0.0.0.0"
                }
                return String(cString: pointer.baseAddress!)
            }
        }
        return (Data(buffer.prefix(received)), host, port)
    }

    func close() {
        let current = fd
        fd = -1
        if current >= 0 { Darwin.close(current) }
    }
}

private extension POSIXError {
    static func fromErrno() -> POSIXError {
        POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
}
