import Foundation

/// File trace shared with the host app diagnostics (same /tmp file).
enum WebRTCDiag {
    private static let lock = NSLock()
    private static let url = URL(
        fileURLWithPath: "/tmp/nextingmac-trace.log"
    )

    static func log(_ message: String) {
        let line =
            "\(ISO8601DateFormatter().string(from: Date())) \(message)\n"
        lock.lock()
        defer { lock.unlock() }
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile()
            handle.write(Data(line.utf8))
            try? handle.close()
        } else {
            try? line.write(to: url, atomically: false, encoding: .utf8)
        }
    }
}
