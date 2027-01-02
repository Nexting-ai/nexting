import Foundation

struct ConnectionModeListPreferences: Codable {
    private var order: [String] = []
    private var hidden: Set<String> = []
    private var removed: Set<String> = []

    func visibleIDs(among eligibleIDs: [String]) -> [String] {
        managedIDs(among: eligibleIDs).filter { !hidden.contains($0) }
    }

    func managedIDs(among eligibleIDs: [String]) -> [String] {
        orderedIDs(among: eligibleIDs).filter { !removed.contains($0) }
    }

    func removedIDs(among eligibleIDs: [String]) -> [String] {
        orderedIDs(among: eligibleIDs).filter { removed.contains($0) }
    }

    func isHidden(_ id: String) -> Bool { hidden.contains(id) }
    func isRemoved(_ id: String) -> Bool { removed.contains(id) }

    mutating func toggleVisibility(_ id: String) {
        if hidden.remove(id) == nil { hidden.insert(id) }
    }

    mutating func remove(_ id: String) {
        removed.insert(id)
    }

    mutating func restore(_ id: String, makeVisible: Bool = true) {
        removed.remove(id)
        if makeVisible { hidden.remove(id) }
    }

    mutating func reorder(_ reorderedIDs: [String], among eligibleIDs: [String]) {
        let movable = Set(managedIDs(among: eligibleIDs))
        guard reorderedIDs.count == movable.count, Set(reorderedIDs) == movable else { return }
        // Leave removed and temporarily unavailable IDs in their old slots.
        var next = reorderedIDs.makeIterator()
        order = mergedOrder(eligibleIDs).map { id in
            movable.contains(id) ? (next.next() ?? id) : id
        }
    }

    private func orderedIDs(among eligibleIDs: [String]) -> [String] {
        let eligible = Set(eligibleIDs)
        return mergedOrder(eligibleIDs).filter { eligible.contains($0) }
    }

    private func mergedOrder(_ eligibleIDs: [String]) -> [String] {
        var seen: Set<String> = []
        return (order + eligibleIDs).filter { seen.insert($0).inserted }
    }

    static func load(accountID: String?, from defaults: UserDefaults = .standard) -> Self {
        guard let data = defaults.data(forKey: key(accountID)),
              let decoded = try? JSONDecoder().decode(Self.self, from: data) else { return Self() }
        return decoded
    }

    func save(accountID: String?, to defaults: UserDefaults = .standard) {
        if let data = try? JSONEncoder().encode(self) {
            defaults.set(data, forKey: Self.key(accountID))
        }
    }

    private static func key(_ accountID: String?) -> String {
        let scope = accountID.map { "account.\($0)" } ?? "signed-out"
        return "nexting_connection_mode_list.v1.\(scope)"
    }
}
