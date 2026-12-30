import CryptoKit
import Foundation
import Testing

@testable import NextingRemoteProtocol

// MARK: Wire

@Test
func fileMessagesRoundTrip() throws {
    let id = UUID()
    let messages: [RemoteFileMessage] = [
        .offer(id: id, name: "报告 final.pdf", size: 42, sha256: String(repeating: "a", count: 64)),
        .accept(id: id, offset: 16_384),
        .reject(id: id, reason: .diskFull),
        .done(id: id, savedName: "a (2).txt"),
        .failed(id: id, reason: .hashMismatch),
        .cancel(id: id),
        .list(requestId: id, root: .desktop, path: ["Projects", "x"]),
        .listing(requestId: id, listing: .init(root: .downloads, path: [], entries: [
            .init(name: "dir", isDirectory: true, size: 0, modifiedMs: 1),
            .init(name: "f.txt", isDirectory: false, size: 9, modifiedMs: 2),
        ], truncated: true)),
        .listFailed(requestId: id, reason: .permissionDenied),
        .fetch(id: id, root: .documents, path: ["a.txt"]),
        .reveal(id: id),
    ]
    for message in messages {
        let data = try RemoteFileFrameCodec.encode(message)
        #expect(data.first == 0x01)
        #expect(try RemoteFileFrameCodec.decode(data) == .message(message))
    }
}

@Test
func fileChunkFrameRoundTripsAndBoundsPayload() throws {
    let id = UUID()
    let payload = Data((0..<1_000).map { UInt8($0 % 251) })
    let frame = try RemoteFileFrameCodec.encodeChunk(id: id, offset: 0x0102_0304_0506, payload: payload)
    #expect(frame.count == 25 + payload.count)
    #expect(try RemoteFileFrameCodec.decode(frame) == .chunk(id: id, offset: 0x0102_0304_0506, payload: payload))
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteFileFrameCodec.encodeChunk(id: id, offset: 0, payload: Data())
    }
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteFileFrameCodec.encodeChunk(id: id, offset: 0,
            payload: Data(count: RemoteFileTransferLimits.chunkBytes + 1))
    }
}

@Test
func unknownFileMessageIsIgnoredAndHostileNamesRejected() throws {
    let unknown = Data([0x01]) + Data(#"{"type":"futureThing","id":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11"}"#.utf8)
    #expect(try RemoteFileFrameCodec.decode(unknown) == .message(.ignored))
    let traversal = Data([0x01]) + Data(
        #"{"type":"list","requestId":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11","root":"desktop","path":[".."]}"#.utf8)
    #expect(throws: RemoteWireError.invalidValue) { try RemoteFileFrameCodec.decode(traversal) }
    let slash = Data([0x01]) + Data(
        #"{"type":"offer","id":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11","name":"../x","size":1,"sha256":"\#(String(repeating: "0", count: 64))"}"#.utf8)
    #expect(throws: RemoteWireError.invalidValue) { try RemoteFileFrameCodec.decode(slash) }
    #expect(throws: RemoteWireError.invalidValue) { try RemoteFileFrameCodec.decode(Data([0x09, 0x00])) }
    #expect(RemoteFileTransferFailure.normalized("weird") == .ioError)
}

// MARK: Naming

@Test
func sanitizedNamesAreSingleVisibleComponents() {
    #expect(RemoteFileNaming.sanitized("../../etc/passwd") == "_.._etc_passwd")
    #expect(RemoteFileNaming.sanitized(".hidden") == "hidden")
    #expect(RemoteFileNaming.sanitized("   ") == "file")
    #expect(RemoteFileNaming.sanitized("a\u{0}b\nc.txt") == "a_b_c.txt")
    let long = String(repeating: "长", count: 200) + ".jpeg"
    let truncated = RemoteFileNaming.sanitized(long)
    #expect(truncated.utf8.count <= 255)
    #expect(truncated.hasSuffix(".jpeg"))
}

@Test
func collisionFreeNamesCountUpAndKeepExtension() {
    var taken: Set<String> = ["a.txt", "a (2).txt"]
    #expect(RemoteFileNaming.collisionFreeName(for: "a.txt") { taken.contains($0) } == "a (3).txt")
    #expect(RemoteFileNaming.collisionFreeName(for: "b.txt") { taken.contains($0) } == "b.txt")
    taken = ["Makefile"]
    #expect(RemoteFileNaming.collisionFreeName(for: "Makefile") { taken.contains($0) } == "Makefile (2)")
}

// MARK: Browser

@Test
func browserListsVisibleEntriesAndRejectsEscapes() throws {
    let root = try TempDirectory()
    let downloads = root.url.appendingPathComponent("Downloads")
    try FileManager.default.createDirectory(at: downloads.appendingPathComponent("Zed"), withIntermediateDirectories: true)
    try Data("hi".utf8).write(to: downloads.appendingPathComponent("b.txt"))
    try Data("x".utf8).write(to: downloads.appendingPathComponent(".secret"))
    try Data("s".utf8).write(to: root.url.appendingPathComponent("outside.txt"))
    try FileManager.default.createSymbolicLink(
        at: downloads.appendingPathComponent("escape"), withDestinationURL: root.url.appendingPathComponent("outside.txt"))
    let browser = RemoteFileSystemBrowser(roots: [.downloads: downloads])

    let listing = try browser.list(root: .downloads, path: [])
    #expect(listing.entries.map(\.name) == ["Zed", "b.txt"])
    #expect(listing.entries.first?.isDirectory == true)
    #expect(listing.entries.last?.size == 2)
    #expect(throws: RemoteFileTransferFailure.notFound) { try browser.resolveFile(root: .downloads, path: ["escape"]) }
    #expect(throws: RemoteFileTransferFailure.notFound) { try browser.list(root: .desktop, path: []) }
    #expect(throws: RemoteFileTransferFailure.notFound) { try browser.list(root: .downloads, path: ["missing"]) }
    #expect(try browser.resolveFile(root: .downloads, path: ["b.txt"]).lastPathComponent == "b.txt")
}

// MARK: Engine

@Test
func uploadVerifiesAndSavesCollisionSafeNames() async throws {
    let pair = try EnginePair()
    try Data("old".utf8).write(to: pair.hostDestination.appendingPathComponent("photo.jpg"))
    let bytes = randomBytes(70_000)
    let source = try pair.stage(bytes, name: "photo.jpg")
    await pair.attach()

    let ids = await pair.controller.send([.init(url: source, name: "photo.jpg", removeAfterTransfer: true)])
    let item = try await waitFor(pair.controller, ids[0]) { $0.state.isTerminal }
    #expect(item.state == .done)
    #expect(item.savedName == "photo (2).jpg")
    #expect(try Data(contentsOf: pair.hostDestination.appendingPathComponent("photo (2).jpg")) == bytes)
    #expect(!FileManager.default.fileExists(atPath: source.path))
    #expect(pair.partialCount() == 0)
    let diagnostics = pair.diagnostics.values
    #expect(diagnostics.contains { $0.direction == .incoming && $0.outcome == "done" && $0.bytes == 70_000 })
}

@Test
func zeroByteAndExactChunkFilesComplete() async throws {
    let pair = try EnginePair()
    await pair.attach()
    let empty = try pair.stage(Data(), name: "empty.txt")
    let exact = try pair.stage(randomBytes(RemoteFileTransferLimits.chunkBytes * 2), name: "exact.bin")
    let ids = await pair.controller.send([
        .init(url: empty, name: "empty.txt", removeAfterTransfer: false),
        .init(url: exact, name: "exact.bin", removeAfterTransfer: false),
    ])
    #expect(try await waitFor(pair.controller, ids[0]) { $0.state.isTerminal }.state == .done)
    #expect(try await waitFor(pair.controller, ids[1]) { $0.state.isTerminal }.state == .done)
    #expect(try Data(contentsOf: pair.hostDestination.appendingPathComponent("exact.bin")).count == 32_768)
}

@Test
func corruptedChunkFailsVerificationOnBothSides() async throws {
    let pair = try EnginePair()
    pair.link.corruptChunkIndex = 1
    await pair.attach()
    let source = try pair.stage(randomBytes(50_000), name: "x.bin")
    let ids = await pair.controller.send([.init(url: source, name: "x.bin", removeAfterTransfer: true)])
    let item = try await waitFor(pair.controller, ids[0]) { $0.state.isTerminal }
    #expect(item.state == .failed(.hashMismatch))
    #expect(FileManager.default.fileExists(atPath: source.path), "kept for retry")
    #expect(pair.partialCount() == 0)
    #expect(!FileManager.default.fileExists(atPath: pair.hostDestination.appendingPathComponent("x.bin").path))

    pair.link.corruptChunkIndex = nil
    await pair.controller.retry(ids[0])
    #expect(try await waitFor(pair.controller, ids[0]) { $0.state.isTerminal }.state == .done)
}

@Test
func transferResumesFromStoredOffsetAfterLinkLoss() async throws {
    let pair = try EnginePair()
    pair.link.failAfterChunks = 3
    await pair.attach()
    let bytes = randomBytes(RemoteFileTransferLimits.chunkBytes * 8 + 123)
    let source = try pair.stage(bytes, name: "big.mov")
    let ids = await pair.controller.send([.init(url: source, name: "big.mov", removeAfterTransfer: false)])
    let paused = try await waitFor(pair.controller, ids[0]) { $0.state == .waitingForConnection }
    #expect(paused.transferred > 0)
    await pair.host.detach()
    try await Task.sleep(for: .milliseconds(50))
    #expect(pair.partialCount() == 2, "part + metadata kept for resume")

    // A reconnect builds a fresh host engine over the same partial store.
    pair.link.failAfterChunks = nil
    let freshHost = pair.makeHost()
    await pair.attach(host: freshHost)
    let item = try await waitFor(pair.controller, ids[0]) { $0.state.isTerminal }
    #expect(item.state == .done)
    #expect(try Data(contentsOf: pair.hostDestination.appendingPathComponent("big.mov")) == bytes)
    let resumed = pair.diagnostics.values.first { $0.direction == .outgoing && $0.outcome == "done" }
    #expect((resumed?.resumedFromBytes ?? 0) > 0)
}

@Test
func replacementLinkWithoutCloseResumesTheTransfer() async throws {
    let pair = try EnginePair()
    pair.link.chunkDelay = .milliseconds(3)
    await pair.attach()
    let bytes = randomBytes(RemoteFileTransferLimits.chunkBytes * 30)
    let source = try pair.stage(bytes, name: "swap.bin")
    let ids = await pair.controller.send([.init(url: source, name: "swap.bin", removeAfterTransfer: false)])
    _ = try await waitFor(pair.controller, ids[0]) { $0.transferred > UInt64(RemoteFileTransferLimits.chunkBytes * 4) }
    // A rebuilt peer opens its file channel before the old close arrives.
    await pair.attach()
    pair.link.chunkDelay = nil
    let item = try await waitFor(pair.controller, ids[0]) { $0.state.isTerminal }
    #expect(item.state == .done)
    #expect(try Data(contentsOf: pair.hostDestination.appendingPathComponent("swap.bin")) == bytes)
}

@Test
func framesThatArriveBeforeAttachWaitForTheLink() async throws {
    let pair = try EnginePair()
    let host = pair.host!
    let controller = pair.controller
    // The controller's channel is up, but the host's attach is still queued.
    await controller.attach { data in host.receive(data) }
    let source = try pair.stage(randomBytes(30_000), name: "early.txt")
    let ids = await controller.send([.init(url: source, name: "early.txt", removeAfterTransfer: false)])
    try await Task.sleep(for: .milliseconds(50))
    #expect(await controller.items().first?.state == .preparing)
    await host.attach { data in controller.receive(data) }
    #expect(try await waitFor(controller, ids[0]) { $0.state.isTerminal }.state == .done)
}

@Test
func backpressureIsRetriedNotFatal() async throws {
    let pair = try EnginePair()
    pair.link.backpressureEvery = 2
    await pair.attach()
    let bytes = randomBytes(100_000)
    let source = try pair.stage(bytes, name: "b.bin")
    let ids = await pair.controller.send([.init(url: source, name: "b.bin", removeAfterTransfer: false)])
    #expect(try await waitFor(pair.controller, ids[0]) { $0.state.isTerminal }.state == .done)
    #expect(pair.link.backpressureHits > 0)
}

@Test
func cancelStopsTransferAndRemovesPartial() async throws {
    let pair = try EnginePair()
    pair.link.chunkDelay = .milliseconds(5)
    await pair.attach()
    let source = try pair.stage(randomBytes(RemoteFileTransferLimits.chunkBytes * 40), name: "slow.bin")
    let ids = await pair.controller.send([.init(url: source, name: "slow.bin", removeAfterTransfer: true)])
    _ = try await waitFor(pair.controller, ids[0]) { $0.state == .transferring && $0.transferred > 0 }
    await pair.controller.cancel(ids[0])
    #expect(await pair.controller.items().first?.state == .cancelled)
    let hostItem = try await waitFor(pair.host, ids[0]) { $0.state.isTerminal }
    #expect(hostItem.state == .cancelled)
    #expect(pair.partialCount() == 0)
    #expect(FileManager.default.fileExists(atPath: source.path), "cancelled rows can retry")
    await pair.controller.dismiss(ids[0])
    #expect(await pair.controller.items().isEmpty)
    #expect(!FileManager.default.fileExists(atPath: source.path))
}

@Test
func receiverRejectsWhenDiskIsFull() async throws {
    let pair = try EnginePair(hostCapacity: 1_000)
    await pair.attach()
    let source = try pair.stage(randomBytes(10), name: "a.txt")
    let ids = await pair.controller.send([.init(url: source, name: "a.txt", removeAfterTransfer: false)])
    #expect(try await waitFor(pair.controller, ids[0]) { $0.state.isTerminal }.state == .failed(.diskFull))
}

@Test
func oversizedFilesFailBeforeOffer() async throws {
    let pair = try EnginePair()
    let url = pair.root.url.appendingPathComponent("huge.bin")
    FileManager.default.createFile(atPath: url.path, contents: nil)
    let handle = try FileHandle(forWritingTo: url)
    try handle.truncate(atOffset: RemoteFileTransferLimits.maximumFileBytes + 1)
    try handle.close()
    let ids = await pair.controller.send([.init(url: url, name: "huge.bin", removeAfterTransfer: false)])
    #expect(await pair.controller.items().first { $0.id == ids[0] }?.state == .failed(.tooLarge))
}

@Test
func controllerBrowsesAndFetchesFromHost() async throws {
    let pair = try EnginePair()
    let bytes = randomBytes(40_000)
    try FileManager.default.createDirectory(at: pair.hostDesktop.appendingPathComponent("Work"), withIntermediateDirectories: true)
    try bytes.write(to: pair.hostDesktop.appendingPathComponent("Work/plan.key"))
    await pair.attach()

    let top = try await pair.controller.list(root: .desktop, path: [])
    #expect(top.entries.map(\.name) == ["Work"])
    let work = try await pair.controller.list(root: .desktop, path: ["Work"])
    #expect(work.entries.first?.size == 40_000)
    await #expect(throws: RemoteFileTransferFailure.notFound) {
        try await pair.controller.list(root: .desktop, path: ["Nope"])
    }

    let id = try #require(await pair.controller.fetch(root: .desktop, path: ["Work", "plan.key"], size: 40_000))
    let item = try await waitFor(pair.controller, id) { $0.state.isTerminal }
    #expect(item.state == .done)
    let local = try #require(item.localURL)
    #expect(try Data(contentsOf: local) == bytes)

    let missing = try #require(await pair.controller.fetch(root: .desktop, path: ["gone.txt"], size: 1))
    #expect(try await waitFor(pair.controller, missing) { $0.state.isTerminal }.state == .failed(.notFound))
}

@Test
func controllerRejectsUnsolicitedOffers() async throws {
    let pair = try EnginePair()
    await pair.attach()
    let source = try pair.stage(randomBytes(10), name: "push.txt")
    // A host may not push files the controller never fetched.
    let hostSource = RemoteFileTransferSource(url: source, name: "push.txt", removeAfterTransfer: false)
    let ids = await pair.host.send([hostSource])
    #expect(try await waitFor(pair.host, ids[0]) { $0.state.isTerminal }.state == .failed(.unsupported))
}

@Test
func listFailsPromptlyWhenDetached() async throws {
    let pair = try EnginePair()
    await #expect(throws: RemoteFileTransferFailure.connectionLost) {
        try await pair.controller.list(root: .downloads, path: [])
    }
}

@Test
func closeFailsPendingTransfersVisibly() async throws {
    let pair = try EnginePair()
    let source = try pair.stage(randomBytes(10), name: "a.txt")
    let ids = await pair.controller.send([.init(url: source, name: "a.txt", removeAfterTransfer: true)])
    #expect(await pair.controller.items().first?.state == .waitingForConnection)
    await pair.controller.close()
    #expect(await pair.controller.items().first { $0.id == ids[0] }?.state == .failed(.connectionLost))
    #expect(!FileManager.default.fileExists(atPath: source.path))
}

@Test
func expiredPartialsArePurged() throws {
    let dir = try TempDirectory()
    let old = dir.url.appendingPathComponent("x.part")
    try Data("x".utf8).write(to: old)
    try FileManager.default.setAttributes(
        [.modificationDate: Date(timeIntervalSinceNow: -RemoteFileTransferLimits.partialLifetime - 60)], ofItemAtPath: old.path)
    let fresh = dir.url.appendingPathComponent("y.part")
    try Data("y".utf8).write(to: fresh)
    RemoteFileTransferEngine.purgeExpiredPartials(in: dir.url)
    #expect(!FileManager.default.fileExists(atPath: old.path))
    #expect(FileManager.default.fileExists(atPath: fresh.path))
}

// MARK: Harness

private final class TempDirectory: @unchecked Sendable {
    let url: URL
    init() throws {
        url = FileManager.default.temporaryDirectory.appendingPathComponent("nexting-file-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    }
    deinit { try? FileManager.default.removeItem(at: url) }
}

private final class LoopbackLink: @unchecked Sendable {
    private let lock = NSLock()
    private var _failAfterChunks: Int?
    private var _corruptChunkIndex: Int?
    private var _backpressureEvery: Int?
    private var _chunkDelay: Duration?
    private var chunksSent = 0
    private var attempts = 0
    private(set) var backpressureHits = 0

    var failAfterChunks: Int? { get { lock.withLock { _failAfterChunks } } set { lock.withLock { _failAfterChunks = newValue; chunksSent = 0 } } }
    var corruptChunkIndex: Int? { get { lock.withLock { _corruptChunkIndex } } set { lock.withLock { _corruptChunkIndex = newValue; chunksSent = 0 } } }
    var backpressureEvery: Int? { get { lock.withLock { _backpressureEvery } } set { lock.withLock { _backpressureEvery = newValue } } }
    var chunkDelay: Duration? { get { lock.withLock { _chunkDelay } } set { lock.withLock { _chunkDelay = newValue } } }

    /// Applies faults to controller→host chunk frames.
    func filter(_ data: Data) throws -> (Data, Duration?) {
        try lock.withLock {
            guard data.first == 0x02 else { return (data, nil) }
            attempts += 1
            if let every = _backpressureEvery, attempts % every == 0 {
                backpressureHits += 1
                throw RemoteTransportError.dataChannelBackpressure
            }
            defer { chunksSent += 1 }
            if let limit = _failAfterChunks, chunksSent >= limit { throw RemoteTransportError.closed }
            if chunksSent == _corruptChunkIndex {
                var copy = data
                copy[copy.count - 1] ^= 0xFF
                return (copy, _chunkDelay)
            }
            return (data, _chunkDelay)
        }
    }
}

private final class DiagnosticLog: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [RemoteFileTransferDiagnostic] = []
    func append(_ entry: RemoteFileTransferDiagnostic) { lock.withLock { entries.append(entry) } }
    var values: [RemoteFileTransferDiagnostic] { lock.withLock { entries } }
}

private final class EnginePair: @unchecked Sendable {
    let root: TempDirectory
    let link = LoopbackLink()
    let diagnostics = DiagnosticLog()
    let hostDestination: URL
    let hostPartials: URL
    let hostDesktop: URL
    let hostCapacity: UInt64?
    private(set) var host: RemoteFileTransferEngine!
    let controller: RemoteFileTransferEngine

    init(hostCapacity: UInt64? = nil) throws {
        root = try TempDirectory()
        hostDestination = root.url.appendingPathComponent("Downloads/Nexting")
        hostPartials = root.url.appendingPathComponent("Downloads/Nexting/.nexting-partial")
        hostDesktop = root.url.appendingPathComponent("Desktop")
        try FileManager.default.createDirectory(at: hostDestination, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: hostDesktop, withIntermediateDirectories: true)
        self.hostCapacity = hostCapacity
        let diagnostics = diagnostics
        controller = RemoteFileTransferEngine(
            role: .controller,
            storage: .init(destination: root.url.appendingPathComponent("Phone/Received"),
                partials: root.url.appendingPathComponent("Phone/Partial")),
            acceptTimeout: .seconds(5), verifyTimeout: .seconds(5), fetchTimeout: .seconds(5), listTimeout: .seconds(5),
            onDiagnostic: { diagnostics.append($0) })
        host = makeHost()
    }

    func makeHost() -> RemoteFileTransferEngine {
        let capacity = hostCapacity
        let diagnostics = diagnostics
        let engine = RemoteFileTransferEngine(
            role: .host(browser: RemoteFileSystemBrowser(roots: [
                .downloads: root.url.appendingPathComponent("Downloads"), .desktop: hostDesktop,
            ]), reveal: { _ in }),
            storage: .init(destination: hostDestination, partials: hostPartials,
                availableCapacity: { _ in capacity }),
            acceptTimeout: .seconds(5), verifyTimeout: .seconds(5),
            onDiagnostic: { diagnostics.append($0) })
        host = engine
        return engine
    }

    func attach(host: RemoteFileTransferEngine? = nil) async {
        let hostEngine = host ?? self.host!
        let controller = controller
        let link = link
        await hostEngine.attach { data in controller.receive(data) }
        await controller.attach { data in
            let (frame, delay) = try link.filter(data)
            if let delay { try? await Task.sleep(for: delay) }
            hostEngine.receive(frame)
        }
    }

    func stage(_ bytes: Data, name: String) throws -> URL {
        let dir = root.url.appendingPathComponent("Staging/\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent(name)
        try bytes.write(to: url)
        return url
    }

    func partialCount() -> Int {
        (try? FileManager.default.contentsOfDirectory(atPath: hostPartials.path).count) ?? 0
    }
}

private func randomBytes(_ count: Int) -> Data {
    var generator = SystemRandomNumberGenerator()
    return Data((0..<count).map { _ in UInt8.random(in: 0...255, using: &generator) })
}

private struct WaitTimeout: Error {}

private func waitFor(
    _ engine: RemoteFileTransferEngine,
    _ id: UUID,
    timeout: Duration = .seconds(10),
    _ predicate: (RemoteFileTransferItem) -> Bool
) async throws -> RemoteFileTransferItem {
    let deadline = ContinuousClock.now + timeout
    while ContinuousClock.now < deadline {
        if let item = await engine.items().first(where: { $0.id == id }), predicate(item) { return item }
        try await Task.sleep(for: .milliseconds(5))
    }
    throw WaitTimeout()
}
