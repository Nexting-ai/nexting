import Foundation

/// Transcript images. The computer seals each image with the conversation key
/// and stores it on the person's own server (`/selfhost/media/<id>/<capability>`).
/// The app downloads those bytes from the paired origin only, then the
/// session protocol opens them with the key; the paper never sees the key.
extension SessionTransport {
  private static let mediaPath = try! NSRegularExpression(pattern: #"^/selfhost/media/[a-f0-9-]{36}/[A-Za-z0-9_-]{43}$"#)
  private static let waiting = ImageRequests()

  /// Opened image bytes, or nil when the image is not on this server or
  /// cannot be opened.
  nonisolated func readImage(_ media: CCTranscriptMedia, address: String) async -> Data? {
    guard media.encrypted == true,
          let url = URL(string: address, relativeTo: origin)?.absoluteURL,
          url.scheme == origin.scheme, url.host == origin.host, url.port == origin.port,
          url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
          Self.mediaPath.firstMatch(in: url.path, range: NSRange(url.path.startIndex..., in: url.path)) != nil
    else { return nil }
    guard let data = await CappedDownload(url: url, limit: Self.imageLimit).run() else { return nil }
    // Encoding megabytes is kept off the main thread.
    let wire = await Task.detached(priority: .userInitiated) { data.base64EncodedString() }.value
    let requestId = UUID().uuidString
    let opened: String? = await withCheckedContinuation { continuation in
      Self.waiting.add(requestId, continuation)
      var fields: [String: Any] = ["encrypted": true]
      if let mime = media.mimeType { fields["mimeType"] = mime }
      if let session = media.e2eSessionId { fields["e2eSessionId"] = session }
      action("openImage", ["requestId": requestId, "wire": wire, "media": fields] as [String: Any])
      Self.protocolTimeout(requestId)
    }
    guard let opened else { return nil }
    return await Task.detached(priority: .userInitiated) { Data(base64Encoded: opened) }.value
  }

  static let imageLimit = 8 * 1024 * 1024

  /// The session protocol's answer to `openImage`. Returns true when consumed.
  static func receiveImage(_ value: Any) -> Bool {
    guard let fields = value as? [String: Any], let id = fields["requestId"] as? String else { return false }
    waiting.finish(id, fields["data"] as? String)
    return true
  }

  private static func protocolTimeout(_ id: String) {
    DispatchQueue.global().asyncAfter(deadline: .now() + 20) { waiting.finish(id, nil) }
  }
}

private final class ImageRequests: @unchecked Sendable {
  private let lock = NSLock()
  private var pending: [String: CheckedContinuation<String?, Never>] = [:]
  func add(_ id: String, _ continuation: CheckedContinuation<String?, Never>) {
    lock.withLock { pending[id] = continuation }
  }
  func finish(_ id: String, _ value: String?) {
    let continuation = lock.withLock { pending.removeValue(forKey: id) }
    continuation?.resume(returning: value)
  }
}

/// One image GET from the paired server: no redirects, no cache, no cookies,
/// and the body is streamed with a hard cap — the request is cancelled as
/// soon as it would exceed the limit, never buffered first.
final class CappedDownload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private let url: URL
  private let limit: Int
  private let lock = NSLock()
  private var data = Data()
  private var continuation: CheckedContinuation<Data?, Never>?
  private var finished = false

  init(url: URL, limit: Int) {
    self.url = url
    self.limit = limit
  }

  func run() async -> Data? {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.timeoutIntervalForRequest = 15
    let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    defer { session.finishTasksAndInvalidate() }
    return await withCheckedContinuation { continuation in
      lock.withLock { self.continuation = continuation }
      session.dataTask(with: url).resume()
    }
  }

  private func finish(_ value: Data?) {
    let waiting: CheckedContinuation<Data?, Never>? = lock.withLock {
      guard !finished else { return nil }
      finished = true
      return continuation
    }
    waiting?.resume(returning: value)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
    task.cancel()
    finish(nil)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                  completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    guard let http = response as? HTTPURLResponse, http.statusCode == 200,
          http.expectedContentLength <= Int64(limit) else {
      completionHandler(.cancel)
      finish(nil)
      return
    }
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive chunk: Data) {
    let over: Bool = lock.withLock {
      guard !finished else { return false }
      if data.count + chunk.count > limit { return true }
      data.append(chunk)
      return false
    }
    if over {
      dataTask.cancel()
      finish(nil)
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let body = lock.withLock { data }
    finish(error == nil ? body : nil)
  }
}
