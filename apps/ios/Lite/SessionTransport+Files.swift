import Foundation

/// Files a Codex card or an ACP agent's reply mentions, read as text from the
/// paired computer (`readFile` in apps/web/native/session.js, apps/web/src/codex-files.ts,
/// apps/web/src/acp-transcript.ts).
extension SessionTransport {
  private static let fileWaiting = FileRequests()

  nonisolated func readFile(_ path: String) async -> CodexFileLoader.Result {
    let requestId = UUID().uuidString.lowercased()
    let fields: [String: Any]? = await withCheckedContinuation { continuation in
      Self.fileWaiting.add(requestId, continuation)
      action("readFile", ["requestId": requestId, "path": path] as [String: Any])
      DispatchQueue.global().asyncAfter(deadline: .now() + 45) { Self.fileWaiting.finish(requestId, nil) }
    }
    let title = (fields?["title"] as? String).flatMap { $0.isEmpty ? nil : $0 }
      ?? (path as NSString).lastPathComponent
    guard let fields else { return .init(title: title, error: "timeout") }
    var result = CodexFileLoader.Result(title: title, family: fields["family"] as? String,
                                        truncated: fields["truncated"] as? Bool ?? false,
                                        error: fields["error"] as? String)
    if let data = (fields["data"] as? String).flatMap({ Data(base64Encoded: $0) }) {
      result.text = String(decoding: data, as: UTF8.self)
    } else if let text = fields["text"] as? String {
      // ACP agents: the computer answers with the text itself.
      result.text = text
    }
    return result
  }

  /// The session protocol's answer to `readFile`. Returns true when consumed.
  static func receiveFile(_ value: Any) -> Bool {
    guard let fields = value as? [String: Any], let id = fields["requestId"] as? String else { return false }
    fileWaiting.finish(id, fields)
    return true
  }
}

private final class FileRequests: @unchecked Sendable {
  private let lock = NSLock()
  private var pending: [String: CheckedContinuation<[String: Any]?, Never>] = [:]
  func add(_ id: String, _ continuation: CheckedContinuation<[String: Any]?, Never>) {
    lock.withLock { pending[id] = continuation }
  }
  func finish(_ id: String, _ value: [String: Any]?) {
    let continuation = lock.withLock { pending.removeValue(forKey: id) }
    continuation?.resume(returning: value)
  }
}
