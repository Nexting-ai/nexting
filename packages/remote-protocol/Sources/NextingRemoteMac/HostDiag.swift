#if os(macOS)
    import Foundation

    public enum HostDiagLogPolicy {
        public static let maxBytes = 1_048_576

        public static func shouldRotate(byteCount: Int) -> Bool {
            byteCount > maxBytes
        }
    }

    /// Minimal file trace for field diagnosis of the host pipeline.
    /// Appends timestamped lines to /tmp/nextingmac-trace.log and
    /// rotates when the file exceeds one megabyte.
    public enum HostDiag {
        private static let lock = NSLock()
        private static let url = URL(
            fileURLWithPath: "/tmp/nextingmac-trace.log"
        )

        public static func log(_ message: String) {
            let line =
                "\(ISO8601DateFormatter().string(from: Date())) \(message)\n"
            lock.lock()
            defer { lock.unlock() }
            rotateIfNeeded()
            if let handle = try? FileHandle(forWritingTo: url) {
                handle.seekToEndOfFile()
                handle.write(Data(line.utf8))
                try? handle.close()
            } else {
                try? line.write(to: url, atomically: false, encoding: .utf8)
            }
        }

        private static func rotateIfNeeded() {
            let size = (try? FileManager.default.attributesOfItem(
                atPath: url.path
            )[.size] as? NSNumber)?.intValue ?? 0
            guard HostDiagLogPolicy.shouldRotate(byteCount: size) else { return }
            let rotated = url.deletingPathExtension().appendingPathExtension(
                "log.1"
            )
            try? FileManager.default.removeItem(at: rotated)
            try? FileManager.default.moveItem(at: url, to: rotated)
        }
    }
#endif
