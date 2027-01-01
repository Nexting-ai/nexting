import Foundation
import NextingRemoteProtocol

/// Accessed only while HostAgentContextProbe owns its process-wide admission.
/// Process lifetime, not a conversation ID, is the durable evidence within this
/// host lifetime. Every explicit open must re-read the native registration.
struct HostAgentTerminalBindings {
    struct Process: Equatable {
        let pid: Int32
        let startedAt: TimeInterval
        let tty: String
        let engine: RemoteAgentEngine
    }
    struct Scope: Hashable {
        let device: String
        let applicationPID: Int32
        let applicationStartedAt: TimeInterval
        let surface: String
    }
    private var values: [Scope: Process] = [:]
    private var order: [Scope] = []
    let capacity: Int
    var count: Int { values.count }

    init(capacity: Int = 128) { self.capacity = max(1, min(128, capacity)) }

    mutating func bind(_ process: Process, to scope: Scope) {
        // A process cannot be manually assigned to two panes of the same app.
        let displaced = values.filter {
            $0.key.device == scope.device && $0.key.applicationPID == scope.applicationPID && $0.value == process
        }.map(\.key)
        for key in displaced { remove(key) }
        remove(scope)
        if order.count >= capacity, let oldest = order.first { remove(oldest) }
        values[scope] = process
        order.append(scope)
    }

    mutating func resolve(_ scope: Scope, live: [Process]) -> Process? {
        guard let value = values[scope] else { return nil }
        guard live.contains(value) else { remove(scope); return nil }
        return value
    }

    private mutating func remove(_ scope: Scope) {
        values.removeValue(forKey: scope)
        order.removeAll { $0 == scope }
    }
}
