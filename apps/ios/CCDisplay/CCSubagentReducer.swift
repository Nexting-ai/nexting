import Foundation

enum CCSubagentReductionResult: Equatable {
    case applied
    case ignoredStale
    case needsReconcile
    case protocolConflict
}

struct CCSubagentCardState: Equatable {
    var childHandle: String?
    let cardAnchor: String
    let parentHandle: String
    let parentSessionId: String
    let toolUseId: String
    var identityState: CCSubagentIdentityState
    var status: CCSubagentStatus
    var resetEpoch: Int?
    var generation: String?
    var revision: Int?
    var toolUsePlacementIndex: Int?
    var resultOnlyPlacementIndex: Int?
    var total: Int
    var entriesByIndex: [Int: CCSubagentEntry]
    var failure: CCSubagentFailure?
    var detailAvailable: Bool = false

    var placementIndex: Int? { toolUsePlacementIndex ?? resultOnlyPlacementIndex }
    var showsSpinner: Bool { status == .running }
    /// Child transcript revisions do not change the parent card's ink.
    var presentationKey: String {
        "\(parentHandle)|\(cardAnchor)|\(childHandle ?? "")|\(status.rawValue)|\(identityState.rawValue)|\(detailAvailable)|\(failure?.redactedReason ?? "")"
    }
    var summary: CCSubagentSummary {
        CCSubagentSummary(parentHandle: parentHandle, parentSessionId: parentSessionId,
            childHandle: childHandle, cardAnchor: cardAnchor, toolUseId: toolUseId,
            identityState: identityState, status: status, resetEpoch: resetEpoch,
            generation: generation, revision: revision, detailAvailable: detailAvailable,
            toolUsePlacementIndex: toolUsePlacementIndex, resultOnlyPlacementIndex: resultOnlyPlacementIndex,
            failure: failure)
    }
    var entries: [CCSubagentEntry] {
        entriesByIndex.keys.sorted().compactMap { entriesByIndex[$0] }
    }
}

struct CCSubagentReducerState: Equatable {
    var cards: [String: CCSubagentCardState] = [:]
    var highestRevisionSeen: Int = 0
}

struct CCSubagentReducer {
    private(set) var state = CCSubagentReducerState()

    @discardableResult
    mutating func apply(_ summary: CCSubagentSummary) -> CCSubagentReductionResult {
        guard summary.isValidIdentityShape else { return .protocolConflict }
        guard var current = state.cards[summary.cardAnchor] else {
            state.cards[summary.cardAnchor] = CCSubagentCardState(
                childHandle: summary.childHandle,
                cardAnchor: summary.cardAnchor,
                parentHandle: summary.parentHandle,
                parentSessionId: summary.parentSessionId,
                toolUseId: summary.toolUseId,
                identityState: summary.identityState,
                status: summary.status,
                resetEpoch: summary.resetEpoch,
                generation: summary.generation,
                revision: summary.revision,
                toolUsePlacementIndex: summary.toolUsePlacementIndex,
                resultOnlyPlacementIndex: summary.resultOnlyPlacementIndex,
                total: 0,
                entriesByIndex: [:],
                failure: summary.failure,
                detailAvailable: summary.detailAvailable
            )
            if let revision = summary.revision {
                state.highestRevisionSeen = max(state.highestRevisionSeen, revision)
            }
            return .applied
        }
        guard current.parentHandle == summary.parentHandle,
              current.parentSessionId == summary.parentSessionId,
              current.toolUseId == summary.toolUseId else {
            return .protocolConflict
        }
        if let currentChild = current.childHandle,
           let incomingChild = summary.childHandle,
           currentChild != incomingChild {
            return .protocolConflict
        }

        var advancesGeneration = false
        if let currentEpoch = current.resetEpoch, let incomingEpoch = summary.resetEpoch {
            if incomingEpoch < currentEpoch { return .ignoredStale }
            if incomingEpoch == currentEpoch,
               let currentGeneration = current.generation,
               let incomingGeneration = summary.generation,
               currentGeneration != incomingGeneration {
                return .protocolConflict
            }
            if incomingEpoch > currentEpoch {
                advancesGeneration = true
                current.entriesByIndex.removeAll(keepingCapacity: false)
                current.total = 0
                current.revision = nil
                current.failure = nil
            }
        }

        if !advancesGeneration,
           current.status.isTerminal && !summary.status.isTerminal {
            return .ignoredStale
        }
        if !advancesGeneration,
           let currentRevision = current.revision,
           let incomingRevision = summary.revision,
           incomingRevision < currentRevision,
           summary.status == current.status {
            return .ignoredStale
        }

        current.detailAvailable = summary.detailAvailable
        current.childHandle = summary.childHandle ?? current.childHandle
        current.identityState = summary.identityState
        current.status = advancesGeneration
            ? summary.status
            : monotonicStatus(current: current.status, incoming: summary.status)
        current.resetEpoch = summary.resetEpoch ?? current.resetEpoch
        current.generation = summary.generation ?? current.generation
        if let revision = summary.revision {
            current.revision = max(current.revision ?? 0, revision)
            state.highestRevisionSeen = max(state.highestRevisionSeen, revision)
        }
        if let toolIndex = summary.toolUsePlacementIndex {
            current.toolUsePlacementIndex = toolIndex
            current.resultOnlyPlacementIndex = nil
        } else if current.toolUsePlacementIndex == nil {
            current.resultOnlyPlacementIndex = summary.resultOnlyPlacementIndex ?? current.resultOnlyPlacementIndex
        }
        current.failure = summary.failure ?? current.failure
        state.cards[summary.cardAnchor] = current
        return .applied
    }

    @discardableResult
    mutating func apply(_ page: CCSubagentTranscriptPage) -> CCSubagentReductionResult {
        var current: CCSubagentCardState
        if let existing = state.cards[page.cardAnchor] {
            current = existing
        } else {
            guard page.authoritativeReset else { return .needsReconcile }
            current = CCSubagentCardState(
                childHandle: page.childHandle,
                cardAnchor: page.cardAnchor,
                parentHandle: page.parentHandle,
                parentSessionId: page.sessionId,
                toolUseId: page.toolUseId,
                identityState: .authoritative,
                status: .running,
                resetEpoch: page.resetEpoch,
                generation: page.generation,
                revision: nil,
                toolUsePlacementIndex: nil,
                resultOnlyPlacementIndex: nil,
                total: 0,
                entriesByIndex: [:],
                failure: nil
            )
        }
        guard current.parentHandle == page.parentHandle,
              current.parentSessionId == page.sessionId,
              current.toolUseId == page.toolUseId else {
            return .protocolConflict
        }
        if let currentChild = current.childHandle,
           currentChild != page.childHandle {
            return .protocolConflict
        }

        if let currentEpoch = current.resetEpoch {
            if page.resetEpoch < currentEpoch { return .ignoredStale }
            if page.resetEpoch == currentEpoch,
               let currentGeneration = current.generation,
               currentGeneration != page.generation {
                return .protocolConflict
            }
            if page.resetEpoch > currentEpoch {
                guard page.authoritativeReset else { return .needsReconcile }
            }
        }

        guard page.startIndex >= 0, page.total >= 0,
              page.entries.enumerated().allSatisfy({ offset, entry in
                  entry.absoluteIndex == page.startIndex + offset
              }) else {
            return .protocolConflict
        }

        if page.authoritativeReset {
            current.entriesByIndex.removeAll(keepingCapacity: false)
            current.total = 0
            current.revision = nil
            current.failure = nil
        } else {
            for entry in page.entries {
                if let existing = current.entriesByIndex[entry.absoluteIndex],
                   existing.entryIdentity != entry.entryIdentity {
                    return .needsReconcile
                }
            }
        }
        for entry in page.entries {
            current.entriesByIndex[entry.absoluteIndex] = entry
        }
        current.detailAvailable = true
        current.childHandle = page.childHandle
        current.identityState = .authoritative
        current.resetEpoch = page.resetEpoch
        current.generation = page.generation
        current.revision = max(current.revision ?? 0, page.revision)
        current.total = page.authoritativeReset
            ? page.total
            : max(current.total, page.total)
        current.failure = page.failure ?? current.failure
        state.highestRevisionSeen = max(state.highestRevisionSeen, page.revision)
        state.cards[page.cardAnchor] = current
        return .applied
    }

    @discardableResult
    mutating func apply(_ changed: CCSubagentChanged) -> CCSubagentReductionResult {
        if let current = state.cards[changed.cardAnchor] {
            guard current.childHandle == changed.childHandle,
                  current.parentHandle == changed.parentHandle,
                  current.parentSessionId == changed.sessionId,
                  current.toolUseId == changed.toolUseId else {
                return .protocolConflict
            }
            if let currentEpoch = current.resetEpoch {
                if changed.resetEpoch > currentEpoch, !changed.authoritativeReset {
                    return .needsReconcile
                }
            } else if !changed.authoritativeReset {
                return .needsReconcile
            }
        } else if !changed.authoritativeReset {
            return .needsReconcile
        }
        return apply(CCSubagentSummary(
            parentHandle: changed.parentHandle,
            parentSessionId: changed.sessionId,
            childHandle: changed.childHandle,
            cardAnchor: changed.cardAnchor,
            toolUseId: changed.toolUseId,
            identityState: .authoritative,
            status: changed.status,
            resetEpoch: changed.resetEpoch,
            generation: changed.generation,
            revision: changed.revision,
            detailAvailable: true,
            toolUsePlacementIndex: nil,
            resultOnlyPlacementIndex: nil,
            failure: nil
        ))
    }

    mutating func removeAll() {
        state = CCSubagentReducerState()
    }

    private func monotonicStatus(
        current: CCSubagentStatus,
        incoming: CCSubagentStatus
    ) -> CCSubagentStatus {
        if current.isTerminal { return current }
        if incoming.isTerminal { return incoming }
        return .running
    }
}


/// Only authenticated, currently-owned summaries can decorate matching rows.
/// Names, ordering and launch text are never identity or completion evidence.
enum CCSubagentPresentation {
    static func readableText(_ entry: CCSubagentEntry) -> String {
        let payloads = [entry.commandActions, entry.fileChanges, entry.media]
            .compactMap { $0.flatMap { String(data: $0, encoding: .utf8) } }
        return ([entry.name ?? entry.type] + [entry.text, entry.inputJSON].compactMap { $0 } + payloads)
            .filter { !$0.isEmpty }.joined(separator: "\n")
    }
    struct Row {
        let id: String
        let toolUseId: String?
        let isAgent: Bool
        let isResult: Bool
    }
    struct Placement {
        let rowId: String
        let card: CCSubagentCardState
    }
    static func placements(rows: [Row], cards: [CCSubagentCardState],
                           sessionId: String, parentHandle: String?) -> [Placement] {
        guard let parentHandle else { return [] }
        let scoped = cards.filter { $0.parentSessionId == sessionId && $0.parentHandle == parentHandle }
        let grouped = Dictionary(grouping: scoped, by: \.toolUseId)
        let rowsByTool = Dictionary(grouping: rows, by: \.toolUseId)
        var emitted = Set<String>()
        return rows.compactMap { row in
            guard let tool = row.toolUseId, !emitted.contains(tool),
                  let matches = grouped[tool], matches.count == 1,
                  let card = matches.first else { return nil }
            let matchingRows = rowsByTool[tool] ?? []
            guard !matchingRows.contains(where: { !$0.isAgent && !$0.isResult }) else { return nil }
            let uses = matchingRows.filter(\.isAgent)
            guard uses.count <= 1 else { return nil }
            let results = matchingRows.filter(\.isResult)
            guard let anchor = uses.first ?? results.first, anchor.id == row.id else { return nil }
            emitted.insert(tool)
            return Placement(rowId: anchor.id, card: card)
        }
    }
}
