import Foundation

/// Minimal scan input for task-list derivation — deliberately decoupled from
/// the transcript entry type so this file stays Foundation-only and
/// the logic is swiftc-Checkable (no UIKit).
struct CCTodoScanEntry {
    let kind: String
    let name: String?
    let inputJson: String?
    let isError: Bool?
    let timestamp: String?
    let uuid: String?
    let toolUseId: String?
    let absoluteIndex: Int?

    init(
        kind: String,
        name: String?,
        inputJson: String?,
        isError: Bool?,
        timestamp: String?,
        uuid: String?,
        toolUseId: String?,
        absoluteIndex: Int? = nil
    ) {
        self.kind = kind
        self.name = name
        self.inputJson = inputJson
        self.isError = isError
        self.timestamp = timestamp
        self.uuid = uuid
        self.toolUseId = toolUseId
        self.absoluteIndex = absoluteIndex
    }
}

/// One Claude Code task. `id`/`blockedBy` are absent for legacy TodoWrite rows.
struct CCTodoItem: Equatable, Codable {
    let id: String?
    let content: String
    /// CLI status strings: "pending" | "in_progress" | "completed".
    let status: String
    let activeForm: String?
    let blockedBy: [String]

    init(
        id: String? = nil,
        content: String,
        status: String,
        activeForm: String?,
        blockedBy: [String] = []
    ) {
        self.id = id
        self.content = content
        self.status = status
        self.activeForm = activeForm
        self.blockedBy = blockedBy
    }

    private enum CodingKeys: String, CodingKey {
        case id, content, status, activeForm, blockedBy
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decodeIfPresent(String.self, forKey: .id)
        content = try values.decode(String.self, forKey: .content)
        status = try values.decode(String.self, forKey: .status)
        activeForm = try values.decodeIfPresent(String.self, forKey: .activeForm)
        blockedBy = try values.decodeIfPresent([String].self, forKey: .blockedBy) ?? []
    }

    var isPending: Bool { status == "pending" }
    var isInProgress: Bool { status == "in_progress" }
    var isCompleted: Bool { status == "completed" }
}

/// Result of `derive(from:current:)` — the three outcomes a rebuild cares
/// about, separated so an unchanged source never replaces published state.
enum CCTodoDeriveResult {
    case unchanged
    /// No task state in this window — keep the current list (cache/上一快照).
    case absent
    case found(CCTodoList)
}

/// The session's current task list is derived from two compatible protocols:
/// legacy TodoWrite full snapshots, and current Task* mutations plus periodic
/// task_reminder/TaskList full snapshots. It is persisted separately so a
/// bounded transcript window can apply a later TaskUpdate to cached tasks.
struct CCTodoList: Equatable, Codable {
    let items: [CCTodoItem]
    /// Stable identity of the last successfully applied snapshot/mutation.
    let sourceKey: String
    /// Monotonic physical transcript position of the applied task event.
    let sourceIndex: Int?
    /// Timestamp is retained for cache diagnostics and legacy migration only;
    /// ordering uses sourceIndex because appended JSONL timestamps can go backward.
    let sourceTimestamp: String?

    init(
        items: [CCTodoItem],
        sourceKey: String,
        sourceIndex: Int? = nil,
        sourceTimestamp: String? = nil
    ) {
        self.items = items
        self.sourceKey = sourceKey
        self.sourceIndex = sourceIndex
        self.sourceTimestamp = sourceTimestamp
    }

    private enum CodingKeys: String, CodingKey {
        case items, sourceKey, sourceIndex, sourceTimestamp
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        items = try values.decode([CCTodoItem].self, forKey: .items)
        sourceKey = try values.decode(String.self, forKey: .sourceKey)
        sourceIndex = try values.decodeIfPresent(Int.self, forKey: .sourceIndex)
        sourceTimestamp = try values.decodeIfPresent(String.self, forKey: .sourceTimestamp)
            ?? Self.timestampFromSourceKey(sourceKey)
    }

    private static func timestampFromSourceKey(_ key: String) -> String? {
        let parts = key.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
        let candidates = parts.prefix(2)
        return candidates.first {
            $0.range(of: #"^\d{4}-\d{2}-\d{2}T"#, options: .regularExpression) != nil
        }
    }

    var pendingCount: Int { items.filter(\.isPending).count }
    var inProgressCount: Int { items.filter(\.isInProgress).count }
    var completedCount: Int { items.filter(\.isCompleted).count }

    private static func sourceKey(of entry: CCTodoScanEntry) -> String {
        let payload = entry.inputJson ?? ""
        if entry.kind == "tool_use", entry.name == "TodoWrite" {
            return [entry.timestamp ?? "", String(payload.count), String(payload.prefix(32))]
                .joined(separator: "|")
        }
        if entry.kind == "task_result", let toolUseId = entry.toolUseId {
            return [entry.kind, entry.timestamp ?? "", toolUseId].joined(separator: "|")
        }
        return [
            entry.kind,
            entry.timestamp ?? "",
            entry.uuid ?? entry.toolUseId ?? "",
            String(payload.count),
            String(payload.prefix(32)),
        ].joined(separator: "|")
    }

    private static func isTaskEntry(_ entry: CCTodoScanEntry) -> Bool {
        entry.kind == "task_snapshot" || entry.kind == "task_result"
            || (entry.kind == "tool_use"
                && (entry.name == "TodoWrite" || entry.name?.hasPrefix("Task") == true))
    }

    private static func jsonObject(_ inputJson: String?) -> [String: Any]? {
        guard let inputJson,
              let data = inputJson.data(using: .utf8)
        else { return nil }
        return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }

    private static func legacyItems(_ values: [[String: Any]]) -> [CCTodoItem] {
        values.compactMap { value in
            guard let content = value["content"] as? String, !content.isEmpty else { return nil }
            return CCTodoItem(
                content: content,
                status: value["status"] as? String ?? "pending",
                activeForm: value["activeForm"] as? String)
        }
    }

    private static func taskItems(_ values: [[String: Any]]) -> [CCTodoItem] {
        values.compactMap { value in
            guard let subject = value["subject"] as? String, !subject.isEmpty else { return nil }
            return CCTodoItem(
                id: value["id"] as? String,
                content: subject,
                status: value["status"] as? String ?? "pending",
                activeForm: value["activeForm"] as? String,
                blockedBy: value["blockedBy"] as? [String] ?? [])
        }
    }

    private enum LegacyWriteState {
        case pending
        case accepted
        case rejected
    }

    private static func legacyWriteState(at index: Int, in entries: [CCTodoScanEntry]) -> LegacyWriteState {
        let entry = entries[index]
        if let uuid = entry.uuid {
            guard index + 1 < entries.count,
                  let result = entries[(index + 1)...].first(where: {
                      $0.kind == "tool_result" && $0.toolUseId == uuid
                  })
            else { return .pending }
            return result.isError == true ? .rejected : .accepted
        }
        guard index + 1 < entries.count else { return .accepted }
        for following in entries[(index + 1)...] {
            if following.kind == "tool_use" { break }
            if following.kind == "tool_result" {
                return following.isError == true ? .rejected : .accepted
            }
        }
        return .accepted
    }

    private static func upsert(_ item: CCTodoItem, in items: inout [CCTodoItem]) {
        if let id = item.id, let index = items.firstIndex(where: { $0.id == id }) {
            items[index] = item
        } else {
            items.append(item)
        }
    }

    @discardableResult
    private static func applyUpdate(_ input: [String: Any], to items: inout [CCTodoItem]) -> Bool {
        guard let taskId = input["taskId"] as? String else { return false }
        var matchedTask = false
        if input["status"] as? String == "deleted" {
            matchedTask = items.contains { $0.id == taskId || $0.blockedBy.contains(taskId) }
            items.removeAll { $0.id == taskId }
            for index in items.indices where items[index].blockedBy.contains(taskId) {
                let item = items[index]
                items[index] = CCTodoItem(
                    id: item.id,
                    content: item.content,
                    status: item.status,
                    activeForm: item.activeForm,
                    blockedBy: item.blockedBy.filter { $0 != taskId })
            }
            return matchedTask
        }
        if let index = items.firstIndex(where: { $0.id == taskId }) {
            matchedTask = true
            let current = items[index]
            var blockedBy = current.blockedBy
            if let added = input["addBlockedBy"] as? [String] {
                for id in added where !blockedBy.contains(id) { blockedBy.append(id) }
            }
            items[index] = CCTodoItem(
                id: current.id,
                content: input["subject"] as? String ?? current.content,
                status: input["status"] as? String ?? current.status,
                activeForm: input["activeForm"] as? String ?? current.activeForm,
                blockedBy: blockedBy)
        }
        for blockedId in input["addBlocks"] as? [String] ?? [] {
            guard let index = items.firstIndex(where: { $0.id == blockedId }) else { continue }
            matchedTask = true
            guard !items[index].blockedBy.contains(taskId) else { continue }
            let blocked = items[index]
            items[index] = CCTodoItem(
                id: blocked.id,
                content: blocked.content,
                status: blocked.status,
                activeForm: blocked.activeForm,
                blockedBy: blocked.blockedBy + [taskId])
        }
        return matchedTask
    }

    static func derive(
        from entries: [CCTodoScanEntry],
        current: CCTodoList?
    ) -> CCTodoDeriveResult {
        guard !entries.isEmpty else { return .absent }
        var items = current?.items ?? []
        var toolUses: [String: CCTodoScanEntry] = [:]
        var latestKey = current?.sourceKey ?? ""
        var latestIndex = current?.sourceIndex
        var latestTimestamp = current?.sourceTimestamp
        let resumeIndex = current.flatMap { current in
            entries.lastIndex { entry in
                isTaskEntry(entry) && sourceKey(of: entry) == current.sourceKey
            }
        }
        var sawTaskEntry = resumeIndex != nil || entries.contains(where: isTaskEntry)
        var applied = false
        var generationUpgraded = false
        let startIndex: Int
        if let resumeIndex {
            if latestIndex == nil, let absoluteIndex = entries[resumeIndex].absoluteIndex {
                latestIndex = absoluteIndex
                generationUpgraded = true
            }
            startIndex = resumeIndex + 1
        } else if let sourceIndex = current?.sourceIndex {
            startIndex = entries.firstIndex {
                isTaskEntry($0) && ($0.absoluteIndex ?? Int.min) > sourceIndex
            } ?? entries.count
        } else if current != nil, entries.contains(where: { isTaskEntry($0) && $0.absoluteIndex != nil }) {
            // Legacy task caches have no sourceIndex. Cached-transcript replay is
            // suppressed by the model; an indexed network window is physical truth.
            startIndex = entries.firstIndex(where: isTaskEntry) ?? entries.count
        } else if let sourceTimestamp = current?.sourceTimestamp {
            // Foundation-only checks and pre-index callers retain the old fallback.
            startIndex = entries.firstIndex {
                isTaskEntry($0) && ($0.timestamp ?? "") > sourceTimestamp
            } ?? entries.count
        } else {
            startIndex = 0
        }

        for index in startIndex..<entries.count {
            let entry = entries[index]
            if entry.kind == "tool_use" {
                if entry.name == "TodoWrite" || entry.name?.hasPrefix("Task") == true {
                    sawTaskEntry = true
                }
                if let uuid = entry.uuid, entry.name?.hasPrefix("Task") == true {
                    toolUses[uuid] = entry
                }
                guard entry.name == "TodoWrite",
                      legacyWriteState(at: index, in: entries) == .accepted,
                      let todos = jsonObject(entry.inputJson)?["todos"] as? [[String: Any]]
                else { continue }
                items = legacyItems(todos)
                latestKey = sourceKey(of: entry)
                latestIndex = entry.absoluteIndex ?? latestIndex
                latestTimestamp = entry.timestamp ?? latestTimestamp
                applied = true
                continue
            }

            if entry.kind == "task_snapshot" || entry.kind == "task_result" {
                sawTaskEntry = true
            }
            if entry.kind == "task_snapshot",
               let tasks = jsonObject(entry.inputJson)?["tasks"] as? [[String: Any]] {
                items = taskItems(tasks)
                latestKey = sourceKey(of: entry)
                latestIndex = entry.absoluteIndex ?? latestIndex
                latestTimestamp = entry.timestamp ?? latestTimestamp
                applied = true
                continue
            }

            guard entry.kind == "task_result", entry.isError != true,
                  let result = jsonObject(entry.inputJson),
                  let toolUseId = entry.toolUseId
            else { continue }
            let correlatedUse = toolUses[toolUseId]
            let embeddedUse = result["_taskTool"] as? [String: Any]
            guard let useName = correlatedUse?.name ?? (embeddedUse?["name"] as? String)
            else { continue }
            let input = correlatedUse.flatMap { jsonObject($0.inputJson) }
                ?? (embeddedUse?["input"] as? [String: Any])
                ?? [:]

            if useName == "TaskList",
               let tasks = result["tasks"] as? [[String: Any]] {
                items = taskItems(tasks)
                latestKey = sourceKey(of: entry)
                latestIndex = entry.absoluteIndex ?? latestIndex
                latestTimestamp = entry.timestamp ?? latestTimestamp
                applied = true
                continue
            }

            switch useName {
            case "TaskCreate":
                guard let task = result["task"] as? [String: Any],
                      let id = task["id"] as? String,
                      let subject = (task["subject"] as? String) ?? (input["subject"] as? String),
                      !subject.isEmpty
                else { continue }
                upsert(CCTodoItem(
                    id: id,
                    content: subject,
                    status: task["status"] as? String ?? "pending",
                    activeForm: (task["activeForm"] as? String) ?? (input["activeForm"] as? String),
                    blockedBy: task["blockedBy"] as? [String] ?? []), in: &items)
            case "TaskUpdate":
                guard applyUpdate(input, to: &items) else { continue }
            default:
                continue
            }
            latestKey = sourceKey(of: entry)
            latestIndex = entry.absoluteIndex ?? latestIndex
            latestTimestamp = entry.timestamp ?? latestTimestamp
            applied = true
        }

        if !applied {
            if generationUpgraded, let current {
                return .found(CCTodoList(
                    items: current.items,
                    sourceKey: current.sourceKey,
                    sourceIndex: latestIndex,
                    sourceTimestamp: current.sourceTimestamp))
            }
            return sawTaskEntry ? .unchanged : .absent
        }
        let derived = CCTodoList(
            items: items,
            sourceKey: latestKey,
            sourceIndex: latestIndex,
            sourceTimestamp: latestTimestamp)
        return derived == current ? .unchanged : .found(derived)
    }

    static func derive(from entries: [CCTodoScanEntry]) -> CCTodoList? {
        switch derive(from: entries, current: nil) {
        case .found(let list): return list
        case .unchanged, .absent: return nil
        }
    }
}
