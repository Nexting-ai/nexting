import Foundation

struct CCSubagentOwnershipFence: Codable, Equatable, Hashable {
    let uid: String
    let bridgeId: String
    let epoch: Int
}

struct CCSubagentOwnershipControl: Codable, Equatable {
    let type: String
    let active: Bool
    let ownership: CCSubagentOwnershipFence

    init(active: Bool, ownership: CCSubagentOwnershipFence) {
        type = "cc_ownership_fence_changed"
        self.active = active
        self.ownership = ownership
    }
}

struct CCSubagentClientOwnershipToken: Codable, Equatable, Hashable {
    let fence: CCSubagentOwnershipFence
    let clientOwnershipGeneration: UInt64
}

struct CCSubagentCacheNamespace: Codable, Equatable, Hashable {
    let uid: String
    let bridgeId: String
    let epoch: Int
    let clientOwnershipGeneration: UInt64
    let parentHandle: String
    let childHandle: String
    let generation: String

    var pathComponents: [String] {
        [
            uid, bridgeId, String(epoch), String(clientOwnershipGeneration),
            parentHandle, childHandle, generation,
        ]
    }
}

enum CCSubagentStatus: String, Codable, CaseIterable {
    case running
    case completed
    case failed
    case killed
    case cancelled

    var isTerminal: Bool {
        switch self {
        case .completed, .failed, .killed, .cancelled: return true
        case .running: return false
        }
    }
}

enum CCSubagentIdentityState: String, Codable {
    case pending
    case authoritative
}

struct CCSubagentFailure: Codable, Equatable {
    let code: String
    let redactedReason: String?
    let nextAction: String?
}

struct CCSubagentSummary: Codable, Equatable {
    let parentHandle: String
    let parentSessionId: String
    let childHandle: String?
    let cardAnchor: String
    let toolUseId: String
    let identityState: CCSubagentIdentityState
    let status: CCSubagentStatus
    let resetEpoch: Int?
    let generation: String?
    let revision: Int?
    let detailAvailable: Bool
    let toolUsePlacementIndex: Int?
    let resultOnlyPlacementIndex: Int?
    let failure: CCSubagentFailure?

    var placementIndex: Int? {
        toolUsePlacementIndex ?? resultOnlyPlacementIndex
    }

    var isValidIdentityShape: Bool {
        switch identityState {
        case .pending:
            return status == .running && childHandle == nil &&
                resetEpoch == nil && generation == nil && revision == nil &&
                detailAvailable == false && failure == nil
        case .authoritative:
            return childHandle != nil && resetEpoch != nil &&
                generation != nil && revision != nil
        }
    }
}

struct CCSubagentEntry: Codable, Equatable, Identifiable {
    let absoluteIndex: Int
    let entryIdentity: String
    let type: String
    let text: String?
    let name: String?
    let inputJSON: String?
    let commandActions: Data?
    let fileChanges: Data?
    let media: Data?
    let timestamp: String?
    let toolUseId: String?
    let isError: Bool?

    init(
        absoluteIndex: Int,
        entryIdentity: String,
        type: String,
        text: String? = nil,
        name: String? = nil,
        inputJSON: String? = nil,
        commandActions: Data? = nil,
        fileChanges: Data? = nil,
        media: Data? = nil,
        timestamp: String? = nil,
        toolUseId: String? = nil,
        isError: Bool? = nil
    ) {
        self.absoluteIndex = absoluteIndex
        self.entryIdentity = entryIdentity
        self.type = type
        self.text = text
        self.name = name
        self.inputJSON = inputJSON
        self.commandActions = commandActions
        self.fileChanges = fileChanges
        self.media = media
        self.timestamp = timestamp
        self.toolUseId = toolUseId
        self.isError = isError
    }

    var id: String { "\(absoluteIndex):\(entryIdentity)" }

    func rowIdentity(childHandle: String, generation: String) -> CCSubagentRowIdentity {
        CCSubagentRowIdentity(
            childHandle: childHandle,
            generation: generation,
            absoluteIndex: absoluteIndex,
            entryIdentity: entryIdentity
        )
    }
}

struct CCSubagentRowIdentity: Codable, Equatable, Hashable {
    let childHandle: String
    let generation: String
    let absoluteIndex: Int
    let entryIdentity: String
}

struct CCSubagentTranscriptPage: Equatable {
    let requestId: String
    let sessionId: String
    let ownership: CCSubagentOwnershipFence
    let parentHandle: String
    let childHandle: String
    let cardAnchor: String
    let toolUseId: String
    let resetEpoch: Int
    let generation: String
    let revision: Int
    let authoritativeReset: Bool
    let startIndex: Int
    let total: Int
    let entries: [CCSubagentEntry]
    let failure: CCSubagentFailure?
}

struct CCSubagentFilePreview: Equatable {
    let requestId: String
    let sessionId: String
    let ownership: CCSubagentOwnershipFence
    let parentHandle: String
    let childHandle: String
    let cardAnchor: String
    let toolUseId: String
    let resetEpoch: Int
    let generation: String
    let absoluteIndex: Int
    let entryIdentity: String
    let pathOrdinal: Int
    let ok: Bool
    let name: String?
    let kind: String?
    let mimeType: String?
    let sizeBytes: Int?
    let lineStart: Int?
    let truncated: Bool?
    let text: String?
    let contentBase64: String?
    let error: String?
}

struct CCSubagentChanged: Equatable {
    let sessionId: String
    let ownership: CCSubagentOwnershipFence
    let parentHandle: String
    let childHandle: String
    let cardAnchor: String
    let toolUseId: String
    let resetEpoch: Int
    let generation: String
    let revision: Int
    let status: CCSubagentStatus
    let authoritativeReset: Bool
}

enum CCSubagentSemanticFrame {
    case transcript(CCSubagentTranscriptPage)
    case filePreview(CCSubagentFilePreview)
    case changed(CCSubagentChanged)
}
