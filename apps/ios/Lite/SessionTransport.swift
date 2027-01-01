import CryptoKit
import Foundation
import JavaScriptCore
import Security

/// Only the bundled, signed protocol code runs in JavaScriptCore. All I/O is
/// pinned to the origin explicitly confirmed during pairing.
final class SessionTransport: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  let origin: URL
  // Keep all JS contexts, replay counters, timers and socket callbacks ordered
  // even when a re-pair briefly overlaps teardown of the previous transport.
  private static let protocolQueue = DispatchQueue(label: "ai.nexting.sessions.protocol", qos: .userInitiated)
  @MainActor var event: ((String, Any) -> Void)?
  private var js: JSContext?
  private var cache: SessionCache?
  private var grantToken: String?
  private var stopped = false
  private var directoryRows = [SessionRow]()
  private var activityOrder = [SessionRow]()
  private var sockets: [Int: URLSessionWebSocketTask] = [:]
  private lazy var network: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.timeoutIntervalForRequest = 15
    let delegates = OperationQueue()
    delegates.maxConcurrentOperationCount = 1
    delegates.underlyingQueue = Self.protocolQueue
    return URLSession(configuration: config, delegate: self, delegateQueue: delegates)
  }()
  init(origin: URL) { self.origin = origin }
  func start(_ grant: [String: Any]) async throws {
    CCMediaLoader.shared.fetch = { [weak self] media, address in await self?.readImage(media, address: address) }
    CodexFileLoader.shared.read = { [weak self] path in
      await self?.readFile(path) ?? .init(title: (path as NSString).lastPathComponent, error: "closed")
    }
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      Self.protocolQueue.async {
        do { try self.startProtocol(grant); continuation.resume() }
        catch { continuation.resume(throwing: error) }
      }
    }
  }
  private func startProtocol(_ grant: [String: Any]) throws {
    guard !stopped else { throw CancellationError() }
    guard let context = JSContext(),
      let file = Bundle.main.url(forResource: "SessionProtocol", withExtension: "js")
    else { throw SessionFailure(L10n.ui("安装包缺少会话组件。")) }
    cache = SessionCache(origin: origin, grant: grant)
    grantToken = (grant["web"] as? [String: Any])?["token"] as? String
    js = context
    let host: @convention(block) (String, String) -> String = { [weak self] name, json in
      do {
        guard let self, let args = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [Any]
        else { throw SessionFailure(L10n.ui("会话已关闭。")) }
        return Self.json(["value": try self.call(name, args)])
      } catch { return Self.json(["error": error.localizedDescription]) }
    }
    let openEnvelope: @convention(block) (String, String, String) -> NSDictionary = { value, key, aad in
      do {
        guard value.hasPrefix("e2e:v1:") else { throw SessionFailure(L10n.ui("无法验证加密消息。")) }
        let plaintext = try SessionKeys.open(SessionKeys.bytes(String(value.dropFirst(7))),
          SymmetricKey(data: SessionKeys.bytes(key)), aad)
        guard let text = String(data: plaintext, encoding: .utf8) else {
          throw SessionFailure(L10n.ui("无法验证加密消息。"))
        }
        return ["value": text]
      } catch { return ["error": error.localizedDescription] }
    }
    context.setObject(host, forKeyedSubscript: "nativeCall" as NSString)
    context.setObject(openEnvelope, forKeyedSubscript: "nativeOpenEnvelope" as NSString)
    context.evaluateScript(try String(contentsOf: file, encoding: .utf8))
    guard context.exception == nil,
      context.objectForKeyedSubscript("sessionAction")?.isUndefined == false
    else { throw SessionFailure(L10n.ui("无法初始化会话协议。")) }
    invokeAction("start", grant)
  }
  func remember(_ mark: SessionCache.Bookmark?, engine: String, source: String, id: String) {
    Self.protocolQueue.async {
      guard !self.stopped else { return }
      try? self.cache?.remember(mark, engine: engine, source: source, id: id)
    }
  }
  func saveDraft(_ text: String, engine: String, source: String, id: String) {
    Self.protocolQueue.async {
      guard !self.stopped else { return }
      do { try self.cache?.saveDraft(text, engine: engine, source: source, id: id) }
      catch { DispatchQueue.main.async { self.event?("failed", L10n.isZh ? "草稿未保存到本机" : "Draft could not be saved") } }
    }
  }
  func action(_ name: String, _ value: Any = NSNull()) {
    Self.protocolQueue.async { self.invokeAction(name, value) }
  }
  private func invokeAction(_ name: String, _ value: Any) {
    js?.objectForKeyedSubscript("sessionAction")?.call(withArguments: [name, value])
  }
  @MainActor func stop() {
    event = nil
    Self.protocolQueue.async {
      self.stopped = true
      self.invokeAction("close", NSNull())
      self.js = nil
      self.grantToken = nil
      self.sockets.values.forEach { $0.cancel(with: .goingAway, reason: nil) }
      self.sockets.removeAll()
      self.network.invalidateAndCancel()
    }
  }
  static func forget() async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      protocolQueue.async {
        do {
          if FileManager.default.fileExists(atPath: SessionCache.root.path) {
            try FileManager.default.removeItem(at: SessionCache.root)
          }
          try SessionKeys.clearLocalPairings()
          continuation.resume()
        } catch { continuation.resume(throwing: error) }
      }
    }
  }
  static func json(_ value: Any) -> String {
    guard
      let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])
    else { return "null" }
    return String(decoding: data, as: UTF8.self)
  }
  private func deliver(_ kind: String, _ id: Int, _ value: Any) {
    js?.objectForKeyedSubscript("nativeEvent")?.call(withArguments: [kind, id, value])
  }
  private func endpoint(_ raw: String, socket: Bool = false) throws -> URL {
    guard let u = URL(string: raw), u.scheme == (socket ? "wss" : "https"),
      u.host?.lowercased() == origin.host?.lowercased(),
      (u.port ?? 443) == (origin.port ?? 443), u.user == nil, u.password == nil, u.fragment == nil
    else { throw SessionFailure(L10n.ui("连接地址与配对不一致，请重新扫码。")) }
    return u
  }
  @MainActor static func pair(_ invitation: URL) async throws -> URL {
    guard SelfHostedSessions.invitation(invitation.absoluteString) != nil else { throw SessionFailure(L10n.ui("请使用新的配对码。")) }
    guard let origin = SelfHostedSessions.pairingOrigin(invitation) else { throw SessionFailure(L10n.ui("连接地址无效，请重新扫码。")) }
    let transport = SessionTransport(origin: origin)
    defer { transport.stop() }
    let grant = try await transport.redeem(invitation)
    try SessionKeys.write("grant:" + origin.absoluteString, json(grant))
    return origin
  }
  @MainActor func redeem(_ url: URL) async throws -> [String: Any] {
    // Hosted codes carry the computer's bridge keys. They are fixed here,
    // before the relay is asked anything, and saved only with the grant.
    let hosted = HostedPairingCode.parse(url)
    guard SelfHostedSessions.invitation(url.absoluteString) != nil,
      let code = hosted?.invite ?? url.fragment.map({ String($0.dropFirst(7)) })
    else { throw SessionFailure(L10n.ui("请使用新的配对码。")) }
    var request = URLRequest(url: origin.appendingPathComponent("selfhost/invitations/redeem"))
    request.httpMethod = "POST"
    request.setValue("Bearer " + code, forHTTPHeaderField: "Authorization")
    let (data, response) = try await network.data(for: request)
    if (response as? HTTPURLResponse)?.statusCode == 410 { throw PairingCodeUnavailable() }
    guard let http = response as? HTTPURLResponse, http.statusCode == 200 || http.statusCode == 201,
      let grant = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      let server = grant["serverUrl"] as? String, URL(string: server)?.query == nil,
      try endpoint(server).path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).isEmpty,
      grant["version"] as? Int == 1, let scope = grant["accountScope"] as? String, !scope.isEmpty,
      let token = grant["token"] as? String, token.count >= 32,
      let device = grant["deviceId"] as? String, !device.isEmpty,
      let bridges = grant["bridges"] as? [String: String], !bridges.isEmpty,
      Set(bridges.keys).isSubset(of: HostedPairingCode.engines),
      bridges.values.allSatisfy({ !$0.isEmpty })
    else { throw SessionFailure(L10n.ui("配对未完成，请在电脑上生成新的配对码。")) }
    var result: [String: Any] = [
      "version": 1, "serverUrl": server, "accountScope": scope,
      "web": ["deviceId": device, "token": token, "bridges": bridges] as [String: Any],
    ]
    if let hosted {
      guard hosted.accepts(grantComputerId: grant["computerId"] as? String, engines: Set(bridges.keys)) else {
        throw SessionFailure(L10n.ui("中转返回的配对与二维码不一致，未保存。请在电脑上生成新的配对码。"))
      }
      result["computerId"] = hosted.computerId
      result["bridgeKeys"] = hosted.bridgeKeys
      result["pairingSecret"] = hosted.secret
    }
    return result
  }
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) { completionHandler(nil) }
  private func call(_ name: String, _ args: [Any]) throws -> Any {
    func s(_ index: Int) throws -> String {
      guard args.indices.contains(index), let v = args[index] as? String else {
        throw SessionFailure(L10n.ui("无效的会话参数。"))
      }
      return v
    }
    func i(_ index: Int) throws -> Int {
      guard args.indices.contains(index), let v = args[index] as? Int else {
        throw SessionFailure(L10n.ui("无效的会话序号。"))
      }
      return v
    }
    switch name {
    case "uuid": return UUID().uuidString.lowercased()
    case "utf8": return try Array(s(0).utf8)
    case "random":
      let n = try i(0)
      guard (1...4096).contains(n) else { throw SessionFailure(L10n.ui("无效长度。")) }
      var b = [UInt8](repeating: 0, count: n)
      guard SecRandomCopyBytes(kSecRandomDefault, n, &b) == errSecSuccess else {
        throw SessionFailure(L10n.ui("无法生成密钥。"))
      }
      return b
    case "base64":
      guard let b = args.first as? [UInt8] else { throw SessionFailure(L10n.ui("无效字节。")) }
      return Data(b).base64EncodedString()
    case "pairingMac":
      guard let mac = try HostedPairingCode.pairingMac(secret: s(0), info: s(1), message: s(2)) else {
        throw SessionFailure(L10n.ui("配对信息无效，请重新扫码。"))
      }
      return mac
    case "terminalText":
      let text = try String(decoding: SessionKeys.bytes(s(0)), as: UTF8.self)
      return text.replacingOccurrences(
        of: #"\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))"#, with: "",
        options: .regularExpression)
    case "bytes": return try Array(SessionKeys.bytes(s(0)))
    case "identity":
      return try (SessionKeys.spki + SessionKeys.identity(s(0)).publicKey.rawRepresentation)
        .base64EncodedString()
    case "wrap":
      let key = Curve25519.KeyAgreement.PrivateKey()
      let k = try SessionKeys.wrapping(key, SessionKeys.bytes(s(1)), s(2))
      return try "wrap:v1:"
        + (SessionKeys.spki + key.publicKey.rawRepresentation
        + SessionKeys.seal(SessionKeys.bytes(s(0)), k)).base64EncodedString()
    case "unwrap":
      let input = try s(0)
      guard input.hasPrefix("wrap:v1:") else { throw SessionFailure(L10n.ui("无效的密钥信封。")) }
      let buf = try SessionKeys.bytes(String(input.dropFirst(8)))
      guard buf.count == 104 else { throw SessionFailure(L10n.ui("密钥长度不匹配。")) }
      let key = try SessionKeys.wrapping(SessionKeys.identity(s(1)), Data(buf.prefix(44)), s(2))
      return try SessionKeys.open(Data(buf.dropFirst(44)), key).base64EncodedString()
    case "seal", "sealBytes", "openBytes":
      let key = try SymmetricKey(data: SessionKeys.bytes(s(1)))
      let aad = try s(2)
      let v = try s(0)
      if name == "seal" {
        return try "e2e:v1:" + SessionKeys.seal(Data(v.utf8), key, aad).base64EncodedString()
      }
      if name == "sealBytes" {
        return try SessionKeys.seal(SessionKeys.bytes(v), key, aad).base64EncodedString()
      }
      return try SessionKeys.open(SessionKeys.bytes(v), key, aad).base64EncodedString()
    #if NEXTING_COMMUNITY
    case "reportDigest": return try SHA256.hash(data: Data(s(0).utf8)).map { String(format: "%02x", $0) }.joined()
    case "taskRead", "taskWrite":
      guard let cache else { throw SessionFailure(L10n.isZh ? "任务存储不可用" : "Task storage unavailable") }
      if name == "taskRead" { return try cache.readTask(s(0)).map { $0 as Any } ?? NSNull() }
      try cache.writeTask(s(0), s(1))
    #endif
    case "outboxRead": return try cache?.outbox(engine: s(0), source: s(1), id: s(2)).map { $0 as Any } ?? NSNull()
    case "outboxWrite":
      let json = try s(3)
      guard json.utf8.count <= 1024 * 1024 else { throw SessionFailure(L10n.ui("未发出的消息太多，无法保存。")) }
      try cache?.saveOutbox(json, engine: s(0), source: s(1), id: s(2))
    case "read": return try SessionKeys.read(s(0)).map { $0 as Any } ?? NSNull()
    case "write": try SessionKeys.write(s(0), s(1))
    case "floor", "nextSequence":
      let key = try "sequence:" + s(0)
      let prev = try SessionKeys.read(key)
      guard let count = Int(prev ?? "0"), (0..<9_007_199_254_740_991).contains(count) else {
        throw SessionFailure(L10n.ui("消息序号无效。"))
      }
      let next = try name == "floor" ? max(count, i(1) - 1) : count + 1
      try SessionKeys.write(key, String(next))
      return next
    case "url":
      let base = try s(1)
      guard let u = try URL(string: s(0), relativeTo: URL(string: base))?.absoluteURL,
        let c = URLComponents(url: u, resolvingAgainstBaseURL: true), let scheme = c.scheme,
        let host = c.host
      else { throw SessionFailure(L10n.ui("无效地址。")) }
      let address = scheme + "://" + host + (c.port.map { ":\($0)" } ?? "")
      return [
        "protocol": scheme + ":", "origin": address, "hostname": host,
        "tail": String(u.absoluteString.dropFirst(scheme.count + 1)),
        "pathname": c.path.isEmpty ? "/" : c.path, "search": c.query ?? "",
        "hash": c.fragment ?? "", "username": c.user ?? "", "password": c.password ?? "",
      ]
    case "timer":
      let id = try i(0)
      let delay = try i(1)
      Self.protocolQueue.asyncAfter(deadline: .now() + Double(max(0, delay)) / 1000) {
        [weak self] in self?.deliver("timer", id, NSNull())
      }
    case "http":
      let id = try i(0)
      var r = try URLRequest(url: endpoint(s(1)))
      r.httpMethod = try s(2)
      r.allHTTPHeaderFields = args[3] as? [String: String]
      r.httpBody = (args[4] as? String).map { Data($0.utf8) }
      network.dataTask(with: r) { [weak self] data, response, error in
        let value: [String: Any]
        if let http = response as? HTTPURLResponse, let data, data.count <= 8 * 1024 * 1024,
          error == nil
        {
          value = ["status": http.statusCode, "body": String(decoding: data, as: UTF8.self)]
        } else {
          value = ["error": error?.localizedDescription ?? L10n.ui("电脑返回的数据不可用。")]
        }
        Self.protocolQueue.async {
          if value["status"] as? Int == 401 { self?.invalidateCache() }
          self?.deliver("http", id, value)
        }
      }.resume()
    case "socket":
      let id = try i(0)
      let task = try network.webSocketTask(with: endpoint(s(1), socket: true))
      task.maximumMessageSize = 8 * 1024 * 1024
      sockets[id] = task
      task.resume()
      listen(id, task)
    case "send":
      let id = try i(0)
      guard let task = sockets[id] else { throw SessionFailure(L10n.ui("连接已关闭。")) }
      try task.send(.string(s(1))) { [weak self] error in
        if error != nil { Self.protocolQueue.async { self?.closed(id, 1006) } }
      }
    case "close":
      let id = try i(0)
      sockets[id]?.cancel(
        with: URLSessionWebSocketTask.CloseCode(rawValue: try i(1)) ?? .goingAway, reason: nil)
    case "event":
      let eventName = try s(0)
      #if NEXTING_COMMUNITY
      if eventName == "tasks" {
        do {
          let data = try JSONSerialization.data(withJSONObject: args[1])
          let tasks = try JSONDecoder().decode(CommunityTasks.self, from: data)
          DispatchQueue.main.async { [weak self] in self?.event?("tasks", tasks) }
        } catch {
          DispatchQueue.main.async { [weak self] in self?.event?("tasksFailed", "invalid") }
        }
        return NSNull()
      }
      #endif
      let value: Any
      if eventName == "view" {
        let data = try JSONSerialization.data(withJSONObject: args[1])
        var screen = try JSONDecoder().decode(SessionScreen.self, from: data)
        // Cache first: the saved list and conversation fill in before the
        // recent-activity order is derived, so a cold start paints at once.
        do { try cache?.apply(&screen) }
        catch { screen.detail = L10n.isZh ? "本机保存失败，请检查存储空间。" : "Local save failed. Check available storage." }
        if directoryRows != screen.rows {
          directoryRows = screen.rows
          activityOrder = screen.rows.map { ($0, $0.activityDate ?? .distantPast) }
            .sorted { $0.1 > $1.1 }.map { $0.0 }
        }
        screen.activityOrder = activityOrder
        value = screen
      } else if eventName == "image" {
        _ = Self.receiveImage(args[1])
        return NSNull()
      } else if eventName == "file" {
        _ = Self.receiveFile(args[1])
        return NSNull()
      } else { value = args[1] }
      DispatchQueue.main.async { [weak self] in self?.event?(eventName, value) }
    default: throw SessionFailure(L10n.ui("不支持的协议操作。"))
    }
    return NSNull()
  }
  private func listen(_ id: Int, _ task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      Self.protocolQueue.async {
        guard let self, self.sockets[id] === task else { return }
        if case .success(.string(let value)) = result {
          self.deliver("message", id, value)
          self.listen(id, task)
        } else {
          self.closed(id, task.closeCode == .invalid ? 1006 : task.closeCode.rawValue)
        }
      }
    }
  }
  private func invalidateCache() {
    guard let token = grantToken, !stopped else { return }
    grantToken = nil
    let erased: Bool
    do { try cache?.erase(); erased = true } catch { erased = false }
    cache = nil
    DispatchQueue.main.async {
      do {
        try SessionKeys.discardRevokedGrant(origin: self.origin, token: token)
        self.event?("authorizationLost", erased)
      } catch { self.event?("authorizationLost", false) }
    }
  }
  private func closed(_ id: Int, _ code: Int) {
    guard let s = sockets.removeValue(forKey: id) else { return }
    s.cancel()
    if code == 4001 { invalidateCache() }
    deliver("closed", id, code)
  }
  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol protocol: String?
  ) {
    if let id = sockets.first(where: { $0.value === webSocketTask })?.key {
      deliver("connected", id, NSNull())
    }
  }
  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?
  ) {
    if let id = sockets.first(where: { $0.value === webSocketTask })?.key {
      closed(id, closeCode.rawValue)
    }
  }
}

/// The computer no longer accepts this one-time code: it expired or was already used.
struct PairingCodeUnavailable: LocalizedError {
  var errorDescription: String? {
    L10n.ui("这个配对码已过期或已经用过。请在电脑上按回车生成新码，再扫一次。")
  }
}
