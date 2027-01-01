import CryptoKit
import Foundation
import Testing

@testable import NextingRemoteMac
@testable import NextingRemoteProtocol

private let coverJPEG = Data([0xFF, 0xD8, 0xFF, 0x00])
private let coverSHA = SHA256.hash(data: coverJPEG).map { String(format: "%02x", $0) }.joined()
private func receipt(_ host: String = "account-a-host", version: Int = 1,
                     cover: HostCoverState? = nil) -> HostPresenceReceipt {
    .init(hostId: host, credentialVersion: version, expiresAt: 0, cover: cover)
}

@Test func coverSkipsDecodeOnlyAfterUploadForThisHost() async {
    let captures = Counter()
    let uploads = Counter()
    let publisher = HostCoverPublisher(inspect: { "wall-a" }, capture: {
        captures.increment()
        return HostCoverSnapshot(jpeg: coverJPEG, fingerprint: "wall-a")
    }, upload: { _, _ in uploads.increment() })
    await publisher.publish(event: .idleTick, presence: receipt())
    await publisher.publish(event: .idleTick, presence: receipt(cover: .init(sha256: coverSHA)))
    await publisher.publish(event: .sessionEnded, presence: receipt())
    #expect(captures.value == 1)
    #expect(uploads.value == 1)
}

@Test func unchangedWallpaperUploadsAfterAccountSwitchOrReenrollment() async {
    let targets = Box<[String]>([])
    let publisher = HostCoverPublisher(inspect: { "wall-a" }, capture: {
        HostCoverSnapshot(jpeg: coverJPEG, fingerprint: "wall-a")
    }, upload: { _, presence in
        targets.value.append("\(presence.hostId):\(presence.credentialVersion)")
    })
    await publisher.publish(event: .idleTick, presence: receipt())
    await publisher.publish(event: .idleTick, presence: receipt("account-b-host"))
    await publisher.publish(event: .idleTick, presence: receipt("account-b-host", version: 2))
    #expect(targets.value == ["account-a-host:1", "account-b-host:1", "account-b-host:2"])
}

@Test func cloudMissingOrDifferentCoverRepairsUnchangedWallpaper() async {
    let uploads = Counter()
    let publisher = HostCoverPublisher(inspect: { "wall-a" }, capture: {
        HostCoverSnapshot(jpeg: coverJPEG, fingerprint: "wall-a")
    }, upload: { _, _ in uploads.increment() })
    await publisher.publish(event: .idleTick, presence: receipt())
    await publisher.publish(event: .idleTick, presence: receipt(cover: .init(sha256: nil)))
    await publisher.publish(event: .idleTick, presence: receipt(cover: .init(sha256: "other")))
    await publisher.publish(event: .idleTick, presence: receipt(cover: .init(sha256: coverSHA)))
    #expect(uploads.value == 3)
}

@Test func failedCoverUploadRetriesAndWallpaperChangesUpload() async {
    let uploads = Counter()
    let wallpaper = Box("wall-a")
    let publisher = HostCoverPublisher(inspect: { wallpaper.value }, capture: {
        HostCoverSnapshot(jpeg: coverJPEG, fingerprint: wallpaper.value)
    }, upload: { _, _ in
        uploads.increment()
        if uploads.value == 1 { throw HostControlPlaneError.unavailable }
    })
    await publisher.publish(event: .idleTick, presence: receipt())
    await publisher.publish(event: .idleTick, presence: receipt())
    wallpaper.value = "wall-b"
    await publisher.publish(event: .idleTick, presence: receipt())
    #expect(uploads.value == 3)
}

@Test func oldServerGetsPeriodicCoverRepairWithoutUploadingEveryHeartbeat() async {
    let uploads = Counter()
    let now = Box(Date(timeIntervalSince1970: 100))
    let publisher = HostCoverPublisher(inspect: { "wall-a" }, capture: {
        HostCoverSnapshot(jpeg: coverJPEG, fingerprint: "wall-a")
    }, upload: { _, _ in uploads.increment() }, now: { now.value })
    await publisher.publish(event: .idleTick, presence: receipt())
    now.value.addTimeInterval(20)
    await publisher.publish(event: .idleTick, presence: receipt())
    #expect(uploads.value == 1)
    now.value.addTimeInterval(86_400)
    await publisher.publish(event: .idleTick, presence: receipt())
    #expect(uploads.value == 2)
}

private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var storage = 0

    var value: Int {
        lock.lock()
        defer { lock.unlock() }
        return storage
    }

    func increment() {
        lock.lock()
        storage += 1
        lock.unlock()
    }
}

private final class Box<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: Value

    var value: Value {
        get {
            lock.lock()
            defer { lock.unlock() }
            return storage
        }
        set {
            lock.lock()
            storage = newValue
            lock.unlock()
        }
    }

    init(_ value: Value) {
        storage = value
    }
}


@Test(arguments: ["legacy", "missing", "saved"])
func coverPresenceDecodesUnknownSeparatelyFromMissing(_ mode: String) async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [CoverPresenceURLProtocol.self]
    let session = URLSession(configuration: configuration)
    defer { session.invalidateAndCancel() }
    let client = HostControlPlaneClient(baseURL: URL(string: "https://\(mode).test")!, session: session)
    let presence = try await client.publishPresence(
        proof: .init(challengeId: "test", signature: Data([1])),
        appVersion: "1.0", capabilityDigest: "test", connectionGeneration: "test",
        sessionReady: true, availability: .init(state: .ready)
    )
    if mode == "legacy" { #expect(presence.cover == nil) }
    else if mode == "missing" { #expect(presence.cover == HostCoverState(sha256: nil)) }
    else { #expect(presence.cover == HostCoverState(sha256: coverSHA)) }
}

private final class CoverPresenceURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let cover: String
        switch request.url?.host {
        case "missing.test": cover = #", "cover": {"sha256": null}"#
        case "saved.test": cover = #", "cover": {"sha256": "\#(coverSHA)"}"#
        default: cover = ""
        }
        let body = #"{"online": true, "hostId": "host", "credentialVersion": 1, "expiresAt": 0\#(cover)}"#
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
