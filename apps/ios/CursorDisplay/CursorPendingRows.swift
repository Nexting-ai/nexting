import Foundation

/// A single conversation's visible user rows. Rebuild for each snapshot so
/// opening another paper (or removing a row) never consumes a future send.
struct CursorPendingRows {
    private var rowIDs = Set<String>()
    private var intents = Set<String>()

    /// Seed with the current user rows, including the computer's echoes.
    /// Tool and assistant blocks can carry the same intent and must not
    /// prevent the user's message from appearing.
    mutating func observeUser(id: String, intentId: String?) {
        rowIDs.insert(id)
        if let intentId, !intentId.isEmpty { intents.insert(intentId) }
    }

    /// Preserve the first local row and its delivery state. Equal text,
    /// timestamps or attachments do not establish identity.
    mutating func claim(id: String, intentId: String?) -> Bool {
        guard !rowIDs.contains(id) else { return false }
        if let intentId, !intentId.isEmpty, intents.contains(intentId) { return false }
        observeUser(id: id, intentId: intentId)
        return true
    }
}
