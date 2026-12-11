import Foundation

/// Bounded on-device ring of warn-band paper hitches (~200ms load stalls).
/// Stays on this phone: persisted off the main thread to the app's own
/// Application Support folder. No conversation text, nothing uploaded.
final class PaperHitchLog: @unchecked Sendable {
    static let shared = PaperHitchLog()

    private let lock = NSLock()
    private var entries: [String] = []
    private lazy var fileURL: URL? = {
        guard let root = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask).first else { return nil }
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root.appendingPathComponent("paper-hitch.log")
    }()

    private static let df: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "MM-dd HH:mm:ss.SSS"
        return f
    }()

    func record(_ event: PaperHitchPolicy.Event) {
        guard let line = PaperHitchPolicy.line(event) else { return }
        let stamped = "\(Self.df.string(from: Date())) \(line)"
        lock.lock()
        PaperHitchPolicy.push(stamped, onto: &entries)
        let snapshot = PaperHitchPolicy.export(lines: entries)
        lock.unlock()
        let destination = fileURL
        DispatchQueue.global(qos: .utility).async {
            if let destination {
                try? snapshot.write(to: destination, atomically: true, encoding: .utf8)
            }
        }
    }

    func export() -> String {
        lock.lock(); defer { lock.unlock() }
        return PaperHitchPolicy.export(lines: entries)
    }
}
