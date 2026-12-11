import Foundation

/// Files a Codex card mentions. The phone never opens a local file URL: the
/// app installs `read`, which asks the paired computer for the file through
/// the session protocol (`SessionTransport.readFile`). Only text comes back.
final class CodexFileLoader: @unchecked Sendable {
    static let shared = CodexFileLoader()

    struct Result: Equatable {
        var title: String
        var text: String?
        var family: String?
        var truncated = false
        var error: String?
    }

    var read: (@Sendable (_ path: String) async -> Result)?
}
