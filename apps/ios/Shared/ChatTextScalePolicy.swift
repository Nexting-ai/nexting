import Foundation

enum ChatTextScalePolicy {
    enum Level: String, CaseIterable, Equatable {
        case small
        case standard
        case large
        case extraLarge
    }

    static let storageKey = "nexting_text_scale"
    static let didChangeNotification = Notification.Name("nextingTextScaleDidChange")

    static func parse(_ raw: String?) -> Level {
        Level(rawValue: raw ?? "") ?? .standard
    }

    static func multiplier(for level: Level) -> Double {
        switch level {
        case .small: return 0.85
        case .standard: return 1.0
        case .large: return 1.18
        case .extraLarge: return 1.35
        }
    }

    static func scaled(_ base: Double, level: Level) -> Double {
        (base * multiplier(for: level)).rounded()
    }

    static func cacheToken(for level: Level) -> String {
        level.rawValue
    }

    enum Relayout {
        static let dropHeightCache = true
        static let dropMarkdownCache = true
        static let recreateHostController = false
        /// Passing heightCache as `inout` into reloadData/scrollToItem is a
        /// Swift exclusivity abort: sizeForItemAt re-enters the same dict.
        static let holdHeightCacheAcrossReload = false
        /// Flow-layout preparation may invalidate itself while resolving the
        /// visible frontier. Keep that synchronous work finite and defer a
        /// scale notification until any active size measurement has returned.
        static let maxPaperPreparationPasses = 4
        static let deferScaleChangeDuringMeasurement = true
        static let previewIsAction = false
    }

    enum Surfaces {
        static let transcriptPaper = true
        static let composer = false
        /// Row gap, page inset, bubble pad — same multiplier as type.
        static let paperSpacing = true
        static let homeInbox = false
        static let header = false
        static let settingsChrome = false
        static let sessionPicker = false
        static let remoteDesktop = false
    }

    private static let standardMemo = StandardDefaultsStringMemo(key: storageKey)

    /// Read per cell/row by every paper; `.standard` is memoized.
    static func currentLevel(defaults: UserDefaults = .standard) -> Level {
        parse(defaults === UserDefaults.standard
            ? standardMemo.value
            : defaults.string(forKey: storageKey))
    }

    static func setLevel(
        _ level: Level,
        defaults: UserDefaults = .standard,
        post: Bool = true
    ) {
        guard currentLevel(defaults: defaults) != level else { return }
        defaults.set(level.rawValue, forKey: storageKey)
        guard post else { return }
        // UIKit observers invalidate layouts and Cursor also retypesets its
        // committed pages. Never run that work inside SwiftUI's ButtonAction.
        // Read the persisted final level when the queued notification arrives.
        let enqueue = {
            let notification = Notification(name: didChangeNotification)
            NotificationQueue.default.enqueue(
                notification,
                postingStyle: .asap,
                coalesceMask: .onName,
                forModes: [.common])
        }
        if Thread.isMainThread { enqueue() }
        else { DispatchQueue.main.async(execute: enqueue) }
    }
}

/// Per-string / per-row reads hit CFPrefs on every call. Memoize one
/// UserDefaults string and invalidate it via KVO on any in-process write
/// (`set`, `@AppStorage`, `removeObject`). The lock is never held while
/// calling into UserDefaults, so a KVO callback can never wait on it.
fileprivate final class StandardDefaultsStringMemo: NSObject, @unchecked Sendable {
    private let key: String
    private let lock = NSLock()
    private var cached: String??
    private var generation = 0

    init(key: String) {
        self.key = key
        super.init()
        UserDefaults.standard.addObserver(self, forKeyPath: key, options: [], context: nil)
    }

    var value: String? {
        lock.lock()
        if let cached { lock.unlock(); return cached }
        let started = generation
        lock.unlock()
        let fresh = UserDefaults.standard.string(forKey: key)
        lock.lock()
        if generation == started { cached = .some(fresh) }
        lock.unlock()
        return fresh
    }

    override func observeValue(forKeyPath keyPath: String?, of object: Any?,
                               change: [NSKeyValueChangeKey: Any]?, context: UnsafeMutableRawPointer?) {
        lock.lock()
        generation += 1
        cached = nil
        lock.unlock()
    }
}
