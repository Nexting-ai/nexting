import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteWebRTC

private actor TerminalFakeEngine: DataChannelEngine {
    var handler: (@Sendable (DataChannelEngineEvent) async -> Void)?
    var sent: [(Data, String)] = []
    var closed = false
    func setEventHandler(_ handler: @escaping @Sendable (DataChannelEngineEvent) async -> Void) { self.handler = handler }
    func configure(iceServers: [RemoteICEServer]) {}
    func createChannel(_ label: String) {}
    func makeDescription(type: RemoteSDPType) -> RemoteSessionDescription { .init(type: type, sdp: "") }
    func setRemoteDescription(_ description: RemoteSessionDescription) {}
    func addRemoteCandidate(_ candidate: RemoteICECandidate) {}
    func updateIceServers(_ servers: [RemoteICEServer]) {}
    func restartIce() {}
    func send(_ data: Data, label: String) { sent.append((data, label)) }
    func bufferedAmount(_ label: String) -> UInt64 { 0 }
    func closeChannel(_ label: String) {}
    func close() { closed = true }
    func emit(_ event: DataChannelEngineEvent) async { await handler?(event) }
}
private actor TerminalEventInbox {
    var admitted = 0
    var frames = 0
    func receive(_ event: TerminalControllerEvent) {
        switch event { case .admitted: admitted += 1; case .frame: frames += 1; default: break }
    }
}

struct TerminalControllerTransportTests {
    private func common(_ type: String, request: String = "r1") -> [String: TerminalJSON] {
        ["v": .number(1), "type": .string(type), "requestId": .string(request), "hostId": .string("h1"), "transportId": .string("t1"), "managerEpoch": .string("actual-manager"), "policyVersion": .string("2"), "stopGeneration": .string("0")]
    }
    @Test func admissionWaitsForBothChannelsAndAdoptsOnlyBoundHello() async throws {
        let engine = TerminalFakeEngine(), inbox = TerminalEventInbox()
        let peer = TerminalControllerTransport(hostID: "h1", transportID: "t1", ticket: Data("opaque".utf8), requestID: "admit1", engine: engine)
        try await peer.start(iceServers: []) { await inbox.receive($0) }
        await engine.emit(.channelOpened(TerminalWireCodec.control))
        #expect(await engine.sent.isEmpty)
        await engine.emit(.channelOpened(TerminalWireCodec.output))
        let sent = await engine.sent
        #expect(sent.count == 1)
        let admission = try TerminalWireCodec.decode(sent[0].0, channel: TerminalWireCodec.control, native: true)
        #expect(admission.type == "terminalAdmission")
        await engine.emit(.channelOpened(TerminalWireCodec.control))
        #expect(await engine.sent.count == 1)
        var hello = common("hello", request: "admit1"); hello["capabilities"] = .array(TerminalWireCodec.capabilities.map(TerminalJSON.string))
        await engine.emit(.message(label: TerminalWireCodec.control, data: try TerminalWireCodec.encode(.init(header: hello))))
        #expect(await inbox.admitted == 1)
        try await peer.sendApplication(.init(header: common("list")))
        var stale = common("list"); stale["managerEpoch"] = .string("old")
        await #expect(throws: (any Error).self) { try await peer.sendApplication(.init(header: stale)) }
        await peer.close()
        #expect(await engine.closed)
    }
    @Test func mismatchedAdmissionResponseClosesAndNeverPublishes() async throws {
        let engine = TerminalFakeEngine(), inbox = TerminalEventInbox()
        let peer = TerminalControllerTransport(hostID: "h1", transportID: "t1", ticket: Data("opaque".utf8), requestID: "admit1", engine: engine)
        try await peer.start(iceServers: []) { await inbox.receive($0) }
        await engine.emit(.channelOpened(TerminalWireCodec.control)); await engine.emit(.channelOpened(TerminalWireCodec.output))
        var hello = common("hello", request: "wrong"); hello["capabilities"] = .array([])
        await engine.emit(.message(label: TerminalWireCodec.control, data: try TerminalWireCodec.encode(.init(header: hello))))
        #expect(await engine.closed)
        #expect(await inbox.admitted == 0)
    }
    @Test func passwordOnlyUsesReceivedChallengeOnceAndClearsCallerBuffer() async throws {
        let engine = TerminalFakeEngine()
        let peer = TerminalControllerTransport(hostID: "h1", transportID: "t1", ticket: Data("opaque".utf8), requestID: "admit1", engine: engine)
        try await peer.start(iceServers: []) { _ in }
        await engine.emit(.channelOpened(TerminalWireCodec.control)); await engine.emit(.channelOpened(TerminalWireCodec.output))
        var hello = common("hello", request: "admit1"); hello["capabilities"] = .array([])
        await engine.emit(.message(label: TerminalWireCodec.control, data: try TerminalWireCodec.encode(.init(header: hello))))
        var challenge = common("authChallenge"); challenge.merge(["challengeId": .string("q1"), "lockEpoch": .string("4"), "expiresAt": .string("60000"), "purpose": .string("access")]) { _, b in b }
        await engine.emit(.message(label: TerminalWireCodec.control, data: try TerminalWireCodec.encode(.init(header: challenge))))
        var secret = Data("synthetic-only".utf8)
        try await peer.submitPassword(&secret, challengeID: "q1")
        #expect(secret.isEmpty)
        let messages = await engine.sent
        let password = try TerminalWireCodec.decode(messages.last!.0, channel: TerminalWireCodec.control, native: true)
        #expect(password.type == "nativeAuthSubmit")
        #expect(password.payload == Data("synthetic-only".utf8))
        var retry = Data("synthetic-only".utf8)
        await #expect(throws: (any Error).self) { try await peer.submitPassword(&retry, challengeID: "q1") }
        #expect(retry.isEmpty)
        await peer.close()
    }
}
