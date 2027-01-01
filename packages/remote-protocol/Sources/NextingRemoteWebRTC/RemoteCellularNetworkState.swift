import Foundation
import Network

/// Thread-safe latest known interface state, fed by the client's network path
/// monitor and read by the WebRTC engine's candidate policy.
public final class RemoteCellularNetworkState: @unchecked Sendable {
    private let lock = NSLock()
    private var cellular = false

    public init() {}

    public var usesCellular: Bool {
        lock.withLock { cellular }
    }

    public func update(usesCellular: Bool) {
        lock.withLock { cellular = usesCellular }
    }

    /// Feed a system network path. Cellular means the physical link under the
    /// default route is cellular, the same reading as `networkPathClass`.
    ///
    /// `NWPath.usesInterfaceType(.cellular)` is true whenever cellular is
    /// merely available to the path. On a phone whose Wi-Fi path also lists
    /// the cellular fallback (VPN on, or the system keeping both up) that
    /// forced relay-only ICE on Wi-Fi: no host or srflx candidate, so a Mac on
    /// the same network was reached through a far relay (media samples said
    /// wifi while ICE gathered relay only).
    public func update(satisfied: Bool, interfaceTypes: [NWInterface.InterfaceType]) {
        update(usesCellular: Self.isCellular(satisfied: satisfied, interfaceTypes: interfaceTypes))
    }

    /// `interfaceTypes` in the system's preference order (`availableInterfaces`).
    public static func isCellular(satisfied: Bool, interfaceTypes: [NWInterface.InterfaceType]) -> Bool {
        RemoteNetworkPathClass.classify(satisfied: satisfied, interfaceTypes: interfaceTypes) == "cellular"
    }
}
