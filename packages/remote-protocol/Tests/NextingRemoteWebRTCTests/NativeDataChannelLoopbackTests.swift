import CryptoKit
import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

private actor Inbox {
    var events: [DataChannelEngineEvent] = []
    var bytes = Data()
    func add(_ e: DataChannelEngineEvent) { events.append(e); if case .message(_, let d) = e { bytes.append(d) } }
    func opened(_ label: String) -> Bool { events.contains { if case .channelOpened(let l) = $0 { return l == label }; return false } }
    func closed(_ label: String) -> Bool { events.contains { if case .channelClosed(let l) = $0 { return l == label }; return false } }
    func pair() -> DataChannelSelectedPair? { events.reversed().compactMap { if case .selectedPair(let p) = $0 { return p }; return nil }.first }
    func connected() -> Bool { events.contains { if case .state(.connected) = $0 { return true }; return false } }
    func lowEvents() -> Int { events.filter { if case .bufferedAmountLow = $0 { return true }; return false }.count }
}

/// Two real LiveKitWebRTC peers in one process exchanging descriptions and
/// trickled candidates, like `NativeClipboardLoopbackTests`.
@Suite(.serialized) struct NativeDataChannelLoopbackTests {
    private static let stream = "nn1:00000000-0000-0000-0000-000000000001"

    private func wire(_ a: NativeDataChannelEngine, _ b: NativeDataChannelEngine, _ ia: Inbox, _ ib: Inbox) async {
        await a.setEventHandler { e in await ia.add(e); if case .localCandidate(let c) = e { try? await b.addRemoteCandidate(c) } }
        await b.setEventHandler { e in await ib.add(e); if case .localCandidate(let c) = e { try? await a.addRemoteCandidate(c) } }
    }
    private func until(_ seconds: Double = 15, _ check: () async -> Bool) async -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end { if await check() { return true }; try? await Task.sleep(for: .milliseconds(20)) }
        return false
    }
    private func options() -> DataChannelEngineOptions { .init(diagnosticsDirectory: FileManager.default.temporaryDirectory.appendingPathComponent("nn-ice-\(UUID().uuidString)").path) }

    @Test func connectsOverHostCandidatesAndMovesFourMiBInOrder() async throws {
        let target = NativeDataChannelEngine(options: options()), source = NativeDataChannelEngine(options: options())
        let it = Inbox(), isrc = Inbox()
        await wire(target, source, it, isrc)
        try await target.configure(iceServers: []); try await source.configure(iceServers: [])
        try await target.createChannel("nn-ctl")
        let offer = try await target.makeDescription(type: .offer)
        try await source.setRemoteDescription(offer)
        try await target.setRemoteDescription(try await source.makeDescription(type: .answer))
        #expect(await until { await isrc.opened("nn-ctl") })
        #expect(await until { await isrc.connected() })
        try await source.createChannel(Self.stream)
        #expect(await until { await it.opened(Self.stream) })
        #expect(await until { await isrc.opened(Self.stream) })
        let payload = Data((0..<(4 << 20)).map { UInt8(truncatingIfNeeded: $0 &* 31) })
        var offset = 0
        while offset < payload.count {
            while await source.bufferedAmount(Self.stream) > (1 << 20) { try await Task.sleep(for: .milliseconds(2)) }
            let end = min(offset + 64 * 1024, payload.count)
            try await source.send(payload.subdata(in: offset..<end), label: Self.stream)
            offset = end
        }
        #expect(await until(30) { await it.bytes.count == payload.count })
        #expect(SHA256.hash(data: await it.bytes) == SHA256.hash(data: payload))
        let pair = try #require(await isrc.pair())
        #expect(pair.localType == "host" && pair.remoteType == "host")
        await source.closeChannel(Self.stream)
        #expect(await until { await it.closed(Self.stream) }, "the far side learns a stream closed")
        await source.close(); await target.close()
    }

    @Test func eachSideOffersASha256Fingerprint() async throws {
        let target = NativeDataChannelEngine(options: options())
        try await target.configure(iceServers: [])
        try await target.createChannel("nn-ctl")
        let offer = try await target.makeDescription(type: .offer)
        #expect(offer.sdp.contains("a=fingerprint:sha-256 "))
        #expect(!offer.sdp.contains("m=video") && !offer.sdp.contains("m=audio"), "data only")
        await #expect(throws: DataChannelEngineError.unknownChannel("nn-ctl")) { try await target.createChannel("nn-ctl") }
        await #expect(throws: DataChannelEngineError.unknownChannel("nn1:missing")) { try await target.send(Data([1]), label: "nn1:missing") }
        await #expect(throws: DataChannelEngineError.channelNotOpen("nn-ctl")) { try await target.send(Data([1]), label: "nn-ctl") }
        await target.close()
        await #expect(throws: DataChannelEngineError.closed) { try await target.createChannel("x") }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["NEXTING_TAILNET_SPIKE"] == "1"))
    func collectsTailnetCandidatesWhenVPNAllowed() async throws {
        let engine = NativeDataChannelEngine(options: .init(allowsVPNAdapters: true, diagnosticsDirectory: FileManager.default.temporaryDirectory.appendingPathComponent("nn-ice-spike").path)), inbox = Inbox()
        await engine.setEventHandler { await inbox.add($0) }
        try await engine.configure(iceServers: [])
        try await engine.createChannel("nn-ctl")
        _ = try await engine.makeDescription(type: .offer)
        #expect(await until(5) { await inbox.events.contains { if case .localCandidate(let c) = $0 { return c.candidate.contains(" 100.") }; return false } })
        await engine.close()
    }
}
