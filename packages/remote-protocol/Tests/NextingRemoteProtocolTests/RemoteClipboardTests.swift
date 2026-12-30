import Foundation
import Testing

@testable import NextingRemoteProtocol

private func decodeAll(_ frames: [RemoteClipboardFrame]) throws -> [RemoteClipboardFrame] {
    try frames.map { try RemoteClipboardCodec.decode(RemoteClipboardCodec.encode($0)) }
}

@Test
func clipboardFramesRoundTripAndStayBelowFrameLimit() throws {
    let content = RemoteClipboardContent(uniformType: RemoteClipboardPolicy.pngType,
                                         data: Data((0..<40_000).map { UInt8($0 % 251) }))
    let frames = RemoteClipboardCodec.frames(for: content, changeId: "c-1")
    #expect(frames.count == 1 + 3)
    for frame in frames {
        let wire = try RemoteClipboardCodec.encode(frame)
        #expect(wire.count <= RemoteClipboardPolicy.maxFrameBytes)
        #expect(try RemoteClipboardCodec.decode(wire) == frame)
    }
    let control: [RemoteClipboardFrame] = [
        .hello(.init(enabled: false)),
        .result(changeId: "c-1", applied: false, reason: .hashMismatch),
        .result(changeId: "c-1", applied: true, reason: nil),
        .skipped(uniformType: RemoteClipboardPolicy.textType, byteCount: 2_000_000, reason: .tooLarge),
    ]
    #expect(try decodeAll(control) == control)
}

@Test
func clipboardCodecDecodesCrossPlatformGoldenJSON() throws {
    let sha = RemoteClipboardContent.text("hello").sha256
    #expect(sha == "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
    let offer = #"{"byteCount":5,"changeId":"abc","chunkCount":1,"sha256":"\#(sha)","type":"clipboard.offer","uniformType":"public.utf8-plain-text"}"#
    #expect(try RemoteClipboardCodec.decode(Data(offer.utf8)) == .offer(
        .init(changeId: "abc", uniformType: RemoteClipboardPolicy.textType, byteCount: 5, sha256: sha), chunkCount: 1))
    let chunk = #"{"changeId":"abc","data":"aGVsbG8=","index":0,"type":"clipboard.chunk"}"#
    #expect(try RemoteClipboardCodec.decode(Data(chunk.utf8)) == .chunk(changeId: "abc", index: 0, data: Data("hello".utf8)))
    let hello = #"{"enabled":true,"maxImageBytes":4194304,"maxTextBytes":1048576,"type":"clipboard.hello","v":1}"#
    #expect(try RemoteClipboardCodec.decode(Data(hello.utf8)) == .hello(.init(enabled: true)))
    #expect(String(decoding: try RemoteClipboardCodec.encode(.hello(.init(enabled: true))), as: UTF8.self) == hello)
}

@Test
func clipboardCodecRejectsInvalidFrames() {
    let sha = String(repeating: "a", count: 64)
    let invalid = [
        #"{"type":"clipboard.offer","changeId":"a b","uniformType":"public.utf8-plain-text","byteCount":1,"sha256":"\#(sha)","chunkCount":1}"#,
        #"{"type":"clipboard.offer","changeId":"a","uniformType":"public.file-url","byteCount":1,"sha256":"\#(sha)","chunkCount":1}"#,
        #"{"type":"clipboard.offer","changeId":"a","uniformType":"public.utf8-plain-text","byteCount":2000000,"sha256":"\#(sha)","chunkCount":123}"#,
        #"{"type":"clipboard.offer","changeId":"a","uniformType":"public.utf8-plain-text","byteCount":1,"sha256":"\#(sha)","chunkCount":2}"#,
        #"{"type":"clipboard.offer","changeId":"a","uniformType":"public.utf8-plain-text","byteCount":1,"sha256":"ABC","chunkCount":1}"#,
        #"{"type":"clipboard.chunk","changeId":"a","index":-1,"data":"aGk="}"#,
        #"{"type":"clipboard.chunk","changeId":"a","index":0,"data":""}"#,
        #"{"type":"clipboard.hello","v":1,"enabled":"yes","maxTextBytes":1,"maxImageBytes":1}"#,
        #"{"type":"clipboard.unknown"}"#,
        "not json",
    ]
    for frame in invalid {
        #expect(throws: (any Error).self) { try RemoteClipboardCodec.decode(Data(frame.utf8)) }
    }
    #expect(throws: (any Error).self) {
        try RemoteClipboardCodec.decode(Data(repeating: 0x20, count: RemoteClipboardPolicy.maxFrameBytes + 1))
    }
}

private func feed(_ assembler: inout RemoteClipboardAssembler, _ frame: RemoteClipboardFrame)
    -> RemoteClipboardAssembler.Outcome { assembler.receive(frame) }

private func observe(_ echo: inout RemoteClipboardEchoGuard, _ digest: String) -> Bool {
    echo.shouldSendObserved(digest)
}

@Test
func clipboardAssemblerVerifiesOrderSizeAndDigest() {
    let content = RemoteClipboardContent(uniformType: RemoteClipboardPolicy.pngType, data: Data(repeating: 7, count: 20_000))
    var assembler = RemoteClipboardAssembler()
    let frames = RemoteClipboardCodec.frames(for: content, changeId: "x")
    #expect(feed(&assembler, frames[0]) == .pending)
    #expect(feed(&assembler, frames[1]) == .pending)
    #expect(feed(&assembler, frames[2]) == .complete(changeId: "x", content: content))

    var outOfOrder = RemoteClipboardAssembler()
    _ = outOfOrder.receive(frames[0])
    #expect(feed(&outOfOrder, frames[2]) == .rejected(changeId: "x", reason: .invalid))

    var tampered = RemoteClipboardAssembler()
    guard case .offer(let metadata, let count) = frames[0] else { Issue.record("offer"); return }
    _ = tampered.receive(.offer(.init(changeId: "x", uniformType: metadata.uniformType, byteCount: metadata.byteCount,
                                      sha256: String(repeating: "0", count: 64)), chunkCount: count))
    _ = tampered.receive(frames[1])
    #expect(feed(&tampered, frames[2]) == .rejected(changeId: "x", reason: .hashMismatch))

    var superseded = RemoteClipboardAssembler()
    _ = superseded.receive(frames[0])
    let next = RemoteClipboardCodec.frames(for: .text("new"), changeId: "y")
    #expect(feed(&superseded, next[0]) == .pending)
    #expect(feed(&superseded, frames[1]) == .ignored)
    #expect(feed(&superseded, next[1]) == .complete(changeId: "y", content: .text("new")))

    var small = RemoteClipboardAssembler(limits: .init(enabled: true, maxTextBytes: 10, maxImageBytes: 10))
    #expect(feed(&small, frames[0]) == .rejected(changeId: "x", reason: .tooLarge))
    var disabled = RemoteClipboardAssembler(limits: .init(enabled: false))
    #expect(feed(&disabled, frames[0]) == .rejected(changeId: "x", reason: .disabled))
}

@Test
func clipboardEchoGuardSuppressesOwnWritesAndRestores() {
    var echo = RemoteClipboardEchoGuard(baseline: "old")
    #expect(!observe(&echo, "old"))
    #expect(observe(&echo, "a"))
    echo.noteSynced("a")
    echo.noteSynced("remote")          // applied from the peer
    #expect(!observe(&echo, "remote"))
    #expect(observe(&echo, "a")) // user copies older content again
    echo.noteSynced("a")
    echo.noteObserved("transient")     // suppressed scratch write
    #expect(!observe(&echo, "a")) // restored original: unchanged
}

private actor Wire {
    var frames: [RemoteClipboardFrame] = []
    var events: [RemoteClipboardEvent] = []
    var applied: [RemoteClipboardContent] = []
    var failNextWithBackpressure = 0
    func record(_ data: Data) throws {
        if failNextWithBackpressure > 0 {
            failNextWithBackpressure -= 1
            throw RemoteTransportError.dataChannelBackpressure
        }
        frames.append(try RemoteClipboardCodec.decode(data))
    }
    func event(_ event: RemoteClipboardEvent) { events.append(event) }
    func apply(_ content: RemoteClipboardContent) { applied.append(content) }
    func backpressure(_ count: Int) { failNextWithBackpressure = count }
    func reset() { frames.removeAll(); events.removeAll() }
}

private func session(_ role: RemoteClipboardSession.Role, wire: Wire, enabled: Bool = true,
                     timeout: Duration = .seconds(20)) -> RemoteClipboardSession {
    RemoteClipboardSession(role: role, localEnabled: enabled, retryDelay: .milliseconds(1), resultTimeout: timeout,
        send: { try await wire.record($0) },
        apply: { await wire.apply($0); return true },
        onEvent: { await wire.event($0) })
}

private func pipe(_ frames: [RemoteClipboardFrame], into target: RemoteClipboardSession) async throws {
    for frame in frames { await target.receive(try RemoteClipboardCodec.encode(frame)) }
}

@Test
func clipboardSessionNegotiatesAndSyncsBothWaysWithoutEcho() async throws {
    let hostWire = Wire(), phoneWire = Wire()
    let host = session(.host, wire: hostWire), phone = session(.controller, wire: phoneWire)

    // Controller never speaks first.
    await phone.localClipboardChanged(.text("early"))
    #expect(await phoneWire.frames.isEmpty)

    await host.start(attempts: 1)
    try await pipe(await hostWire.frames, into: phone)
    try await pipe(await phoneWire.frames, into: host)
    #expect(await host.isAvailable)
    #expect(await phone.isAvailable)
    await hostWire.reset(); await phoneWire.reset()

    // Host → phone automatic, with result.
    await host.localClipboardChanged(.text("from mac"))
    try await pipe(await hostWire.frames, into: phone)
    #expect(await phoneWire.applied == [.text("from mac")])
    #expect(await phoneWire.events.contains(.received(uniformType: RemoteClipboardPolicy.textType, byteCount: 8)))
    try await pipe(await phoneWire.frames, into: host)
    #expect(await hostWire.events.contains { if case .delivered = $0 { true } else { false } })

    // Phone's own write is not echoed back, and host does not resend unchanged.
    await phoneWire.reset(); await hostWire.reset()
    await phone.localClipboardChanged(.text("from mac"))
    await host.localClipboardChanged(.text("from mac"))
    #expect(await phoneWire.frames.isEmpty)
    #expect(await hostWire.frames.isEmpty)

    // Explicit phone → host send survives backpressure and reports delivery.
    await phoneWire.backpressure(3)
    let id = await phone.sendExplicit(.text("from phone"))
    #expect(id != nil)
    try await pipe(await phoneWire.frames, into: host)
    #expect(await hostWire.applied == [.text("from phone")])
    try await pipe(await hostWire.frames, into: phone)
    #expect(await phoneWire.events.contains(.delivered(changeId: id!, explicit: true)))
}

@Test
func clipboardSessionHonorsToggleLimitsAndTimeouts() async throws {
    let hostWire = Wire(), phoneWire = Wire()
    let host = session(.host, wire: hostWire), phone = session(.controller, wire: phoneWire, enabled: false,
                                                                timeout: .milliseconds(20))
    await host.start(attempts: 1)
    try await pipe(await hostWire.frames, into: phone)
    try await pipe(await phoneWire.frames, into: host)
    #expect(!(await host.isAvailable))
    await hostWire.reset()
    await host.localClipboardChanged(.text("blocked"))
    #expect(await hostWire.frames.isEmpty)

    // Explicit send while unavailable fails visibly.
    #expect(await phone.sendExplicit(.text("x")) == nil)
    #expect(await phoneWire.events.contains(.sendFailed(changeId: nil, reason: .unavailable, explicit: true)))

    // Enabling mid-session announces and makes both sides available.
    await phoneWire.reset()
    await phone.setLocalEnabled(true)
    try await pipe(await phoneWire.frames, into: host)
    #expect(await host.isAvailable)

    // Oversize host change is reported as skipped, never transferred.
    await hostWire.reset()
    await host.localClipboardSkipped(uniformType: RemoteClipboardPolicy.textType, byteCount: 2_000_000, digest: "big")
    try await pipe(await hostWire.frames, into: phone)
    #expect(await phoneWire.events.contains(.peerSkipped(
        uniformType: RemoteClipboardPolicy.textType, byteCount: 2_000_000, reason: .tooLarge)))

    // Unknown types are unsupported, not "too large".
    await phoneWire.reset()
    #expect(await phone.sendExplicit(.init(uniformType: "public.file-url", data: Data("x".utf8))) == nil)
    #expect(await phoneWire.events.contains(.sendFailed(changeId: nil, reason: .unsupportedType, explicit: true)))

    // No result in time → explicit timeout failure.
    await phoneWire.reset()
    let id = await phone.sendExplicit(.text("lost"))
    try await Task.sleep(for: .milliseconds(120))
    #expect(await phoneWire.events.contains(.sendFailed(changeId: id, reason: .timeout, explicit: true)))
    #expect(await phone.counters.failed >= 2)
}
