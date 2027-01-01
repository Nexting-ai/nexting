import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteWebRTC

private actor TerminalLoopbackInbox {
    var admission: TerminalFrame?
    var output = false
    var password: Data?
    func record(_ frame: TerminalFrame) { if frame.type == "terminalAdmission" { admission = frame }; if frame.type == "nativeAuthSubmit" { password = frame.payload } }
    func sawOutput() { output = true }
}

@Suite(.serialized)
struct TerminalDataChannelLoopbackTests {
    private func until(_ condition: () async -> Bool) async -> Bool {
        let end = ContinuousClock.now + .seconds(15)
        while ContinuousClock.now < end { if await condition() { return true }; try? await Task.sleep(for: .milliseconds(20)) }
        return false
    }
    @Test func realDataOnlyDTLSCarriesAdmissionAndSyntheticNativePassword() async throws {
        var options = DataChannelEngineOptions(allowsVPNAdapters: false, diagnosticsDirectory: FileManager.default.temporaryDirectory.appendingPathComponent("nexting-terminal-test-\(UUID().uuidString)").path)
        options.allowedChannelLabels = [TerminalWireCodec.control, TerminalWireCodec.output]
        options.maximumMessageBytes = 16384; options.maximumBufferedBytes = 1048576
        let host = NativeDataChannelEngine(options: options), controllerEngine = NativeDataChannelEngine(options: options)
        let inbox = TerminalLoopbackInbox()
        let controller = TerminalControllerTransport(hostID: "host", transportID: "transport", ticket: Data("synthetic-ticket".utf8), requestID: "admission", engine: controllerEngine)
        let common: [String: TerminalJSON] = ["v": .number(1), "requestId": .string("admission"), "hostId": .string("host"), "transportId": .string("transport"), "managerEpoch": .string("real-manager-epoch"), "policyVersion": .string("1"), "stopGeneration": .string("0")]
        await host.setEventHandler { event in
            if case .localCandidate(let candidate) = event { try? await controller.addRemoteCandidate(candidate) }
            if case .message(let channel, let data) = event, let frame = try? TerminalWireCodec.decode(data, channel: channel, native: true) {
                await inbox.record(frame)
                if frame.type == "terminalAdmission" {
                    var hello = common; hello["type"] = .string("hello"); hello["capabilities"] = .array(TerminalWireCodec.capabilities.map(TerminalJSON.string))
                    try? await host.send(TerminalWireCodec.encode(.init(header: hello)), label: TerminalWireCodec.control)
                    var challenge = common; challenge["type"] = .string("authChallenge"); challenge["challengeId"] = .string("challenge"); challenge["lockEpoch"] = .string("1"); challenge["expiresAt"] = .string("60000"); challenge["purpose"] = .string("access")
                    try? await host.send(TerminalWireCodec.encode(.init(header: challenge)), label: TerminalWireCodec.control)
                }
            }
        }
        try await controller.start(iceServers: []) { event in
            if case .transport(.localCandidate(let candidate)) = event { try? await host.addRemoteCandidate(candidate) }
            if case .frame(let frame) = event, frame.type == "authChallenge" { await inbox.sawOutput() }
        }
        try await host.configure(iceServers: [])
        await #expect(throws: (any Error).self) { try await host.createChannel("screen-control") }
        try await host.createChannel(TerminalWireCodec.control); try await host.createChannel(TerminalWireCodec.output)
        let offer = try await host.makeDescription(type: .offer)
        #expect(!offer.sdp.contains("m=audio") && !offer.sdp.contains("m=video"))
        #expect(offer.sdp.contains("a=fingerprint:sha-256 "))
        try await controller.setRemoteDescription(offer)
        let answer = try await controller.makeDescription(type: .answer)
        try await host.setRemoteDescription(answer)
        #expect(await until { await inbox.output })
        #expect(await inbox.admission?.header["ticket"] == .string("synthetic-ticket"))
        var secret = Data("fixture-only".utf8)
        try await controller.submitPassword(&secret, challengeID: "challenge")
        #expect(secret.isEmpty)
        #expect(await until { await inbox.password == Data("fixture-only".utf8) })
        await controller.close(); await host.close()
    }
}
