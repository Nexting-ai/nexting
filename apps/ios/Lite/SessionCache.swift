import CryptoKit
import Foundation

/// Called only on SessionTransport's protocol queue. A new grant gets a new directory.
final class SessionCache {
  struct Page: Codable, Equatable {
    let row: SessionRow
    let messages: [SessionLine]
  }
  private let directory: URL
  let bridges: [String: String]
  private var currentKey: String?
  private var page: Page?
  struct Bookmark: Codable, Equatable { let id: String; let page: Int?; let offset: Double }
  private var bookmark: Bookmark?
  private var draftText = ""
  /// Last confirmed session list per mode, shown at once on a cold start or a
  /// mode switch and replaced only by the computer's next list.
  private var savedRows = [String: [SessionRow]]()

  private static func digest(_ parts: [String]) -> String {
    SHA256.hash(data: try! JSONEncoder().encode(parts)).map { String(format: "%02x", $0) }.joined()
  }
  static var root: URL {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("AgentControlHistory", isDirectory: true)
  }
  init?(origin: URL, grant: [String: Any], root: URL = SessionCache.root) {
    guard let account = grant["accountScope"] as? String, let web = grant["web"] as? [String: Any],
          let device = web["deviceId"] as? String, let bridges = web["bridges"] as? [String: String] else { return nil }
    directory = root.appendingPathComponent(Self.digest([origin.absoluteString, account, device]), isDirectory: true)
    self.bridges = bridges
  }
  private func file(_ key: String, _ kind: String) -> URL { directory.appendingPathComponent(key + "." + kind) }
  private func key(_ engine: String, _ source: String, _ id: String) -> String? {
    guard let bridge = bridges[engine], !source.isEmpty, !id.isEmpty else { return nil }
    return Self.digest([engine, bridge, source, id])
  }
  private func write(_ data: Data, _ url: URL) throws {
    var dir = directory
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.complete])
    var attributes = URLResourceValues()
    attributes.isExcludedFromBackup = true
    try dir.setResourceValues(attributes)
    try data.write(to: url, options: [.atomic, .completeFileProtection])
  }
  #if NEXTING_COMMUNITY
  // Reports can be much larger than a Keychain item. Use the same locked,
  // backup-excluded directory and atomic writes as the session history.
  private func taskURL(_ key: String) throws -> URL {
    guard let bridge = bridges["scheduler"], !bridge.isEmpty, !key.isEmpty else {
      throw SessionFailure(L10n.isZh ? "没有任务权限" : "No task access")
    }
    return file(Self.digest(["scheduler", bridge, key]), "task")
  }
  func readTask(_ key: String) throws -> String? {
    let url = try taskURL(key)
    do { return try String(contentsOf: url, encoding: .utf8) }
    catch let error as CocoaError where error.code == .fileReadNoSuchFile { return nil }
  }
  func writeTask(_ key: String, _ value: String) throws {
    let url = try taskURL(key)
    try write(Data(value.utf8), url)
  }
  #endif

  func saveDraft(_ text: String, engine: String, source: String, id: String) throws {
    guard let key = key(engine, source, id) else { return }
    try write(Data(text.utf8), file(key, "draft"))
    if currentKey == key { draftText = text }
  }
  /// Undelivered bubbles of one conversation, owned by the session protocol.
  func outbox(engine: String, source: String, id: String) -> String? {
    guard let key = key(engine, source, id) else { return nil }
    return try? String(contentsOf: file(key, "outbox"), encoding: .utf8)
  }
  func saveOutbox(_ json: String, engine: String, source: String, id: String) throws {
    guard let key = key(engine, source, id) else { return }
    if json.isEmpty {
      if FileManager.default.fileExists(atPath: file(key, "outbox").path) { try FileManager.default.removeItem(at: file(key, "outbox")) }
    } else { try write(Data(json.utf8), file(key, "outbox")) }
  }
  func remember(_ mark: Bookmark?, engine: String, source: String, id: String) throws {
    guard let key = key(engine, source, id) else { return }
    try write(try JSONEncoder().encode(mark), file(key, "position"))
    if key == currentKey { bookmark = mark }
  }
  private func rowsKey(_ engine: String) -> String? {
    guard let bridge = bridges[engine] else { return nil }
    return Self.digest(["rows", engine, bridge])
  }
  /// The computer's list replaces the saved one; until it arrives (offline,
  /// still synchronizing, a failure) the saved list stays, marked as unconfirmed.
  func applyRows(_ screen: inout SessionScreen) throws {
    guard let key = rowsKey(screen.engine) else { return }
    if screen.directoryLoaded {
      guard savedRows[key] != screen.rows else { return }
      let data = try JSONEncoder().encode(screen.rows)
      guard data.count <= 8 * 1024 * 1024 else { return }
      try write(data, file(key, "rows"))
      savedRows[key] = screen.rows
    } else if screen.rows.isEmpty {
      if savedRows[key] == nil {
        savedRows[key] = (try? Data(contentsOf: file(key, "rows"))).flatMap { try? JSONDecoder().decode([SessionRow].self, from: $0) } ?? []
      }
      if let rows = savedRows[key], !rows.isEmpty {
        screen.rows = rows
        screen.rowsFromCache = true
      }
    }
  }
  func apply(_ screen: inout SessionScreen) throws {
    try applyRows(&screen)
    let row = screen.rows.first { $0.id == screen.selected }
    let source = row?.source ?? screen.restoreSource ?? ""
    let id = row?.id ?? screen.restoreID ?? ""
    guard let key = key(screen.engine, source, id) else { currentKey = nil; page = nil; return }
    if currentKey != key {
      currentKey = key
      page = (try? Data(contentsOf: file(key, "history"))).flatMap { try? JSONDecoder().decode(Page.self, from: $0) }
      bookmark = (try? Data(contentsOf: file(key, "position"))).flatMap { try? JSONDecoder().decode(Bookmark.self, from: $0) }
      draftText = (try? String(contentsOf: file(key, "draft"), encoding: .utf8)) ?? ""
    }
    screen.localDraft = draftText
    screen.bookmark = bookmark
    if let row, screen.historyLoaded, screen.state == "ready" {
      let snapshot = Page(row: row, messages: Array(screen.messages.suffix(250)))
      if page != snapshot {
        let data = try JSONEncoder().encode(snapshot)
        if data.count <= 8 * 1024 * 1024 { try write(data, file(key, "history")); page = snapshot }
      }
    } else if let page, page.row.id == id, page.row.source == source,
              !screen.historyLoaded || screen.state != "ready" {
      screen.isLastContent = true
      screen.canStop = false; screen.approvals = []
      // Only a conversation the protocol has not opened yet is shown from the
      // saved page; it stays read-only until the computer answers.
      if row == nil {
        // The saved list may already hold this row.
        if !screen.rows.contains(where: { $0.id == id && $0.source == source }) { screen.rows.append(page.row) }
        screen.selected = id
        screen.editable = false
      }
      if screen.messages.isEmpty {
        screen.messages = page.messages.compactMap { line in
          var line = line
          switch line.delivery {
          // The protocol restores undelivered bubbles itself once it opens this conversation.
          case "waiting", "sending", "unknown", "refused", "failed": return nil
          default: line.reason = nil; return line
          }
        }
      }
    }
  }
  func erase() throws {
    if FileManager.default.fileExists(atPath: directory.path) { try FileManager.default.removeItem(at: directory) }
    currentKey = nil; page = nil; draftText = ""; savedRows.removeAll()
  }
}
