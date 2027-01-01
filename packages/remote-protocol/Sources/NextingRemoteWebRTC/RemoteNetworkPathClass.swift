import Foundation
import Network

/// Physical link under this peer's default route, attached to each media
/// record so latency can be compared across Wi-Fi, wired and cellular use.
/// A VPN tunnel (`other`) is skipped in favor of the interface beneath it.
/// Records only the interface class: never names, addresses or SSIDs.
enum RemoteNetworkPathClass {
    static func classify(satisfied: Bool, interfaceTypes: [NWInterface.InterfaceType]) -> String {
        guard satisfied else { return "unavailable" }
        let physical = interfaceTypes.first { $0 != .other && $0 != .loopback }
        switch physical {
        case .wifi: return "wifi"
        case .wiredEthernet: return "wired"
        case .cellular: return "cellular"
        default: return "other"
        }
    }

    /// Latest class from a process-wide monitor; nil until the first update.
    static var current: String? { observer.current }

    private static let observer = Observer()

    private final class Observer: @unchecked Sendable {
        private let lock = NSLock()
        private var value: String?
        private let monitor = NWPathMonitor()

        init() {
            monitor.pathUpdateHandler = { [weak self] path in
                guard let self else { return }
                let pathClass = RemoteNetworkPathClass.classify(
                    satisfied: path.status == .satisfied,
                    interfaceTypes: path.availableInterfaces.map(\.type))
                lock.withLock { value = pathClass }
            }
            monitor.start(queue: DispatchQueue(label: "ai.nexting.remote.network-path-class", qos: .utility))
        }

        var current: String? { lock.withLock { value } }
    }
}
