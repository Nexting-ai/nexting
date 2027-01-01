#if os(macOS)
import Foundation
import Testing
import NextingRemoteProtocol
import NextingRemoteWebRTC
@testable import NextingRemoteMac

private actor PumpInbox {
    var ready = false
    var chunks = 0
    var outputs = 0
    var bytes = 0
    var failed = false
    var end = false
    func receive(_ event: TerminalControllerEvent) {
        switch event {
        case .admitted: ready = true
        case .closed: failed = true
        case .frame(let frame):
            if frame.type == "snapshotChunk" {
                if frame.header["chunkOffset"] != .number(Double(chunks * 8192)) { failed = true }
                chunks += 1; bytes += frame.payload.count
            }
            if frame.type == "snapshotEnd" { end = true }
            if frame.type == "output" {
                if !end || frame.header["offset"] != .string(String(outputs * 8192)) { failed = true }
                outputs += 1; bytes += frame.payload.count
            }
        default: break
        }
    }
    func fail() { failed = true }
    func complete() -> Bool { outputs == 128 || failed }
}
private actor PumpBlockedEngine: DataChannelEngine {
    var control = 0
    var output = 0
    var blocked = true
    func setEventHandler(_ handler: @escaping @Sendable (DataChannelEngineEvent) async -> Void) {}
    func configure(iceServers: [RemoteICEServer]) {}
    func createChannel(_ label: String) {}
    func makeDescription(type: RemoteSDPType) -> RemoteSessionDescription { .init(type: type, sdp: "") }
    func setRemoteDescription(_ description: RemoteSessionDescription) {}
    func addRemoteCandidate(_ candidate: RemoteICECandidate) {}
    func updateIceServers(_ servers: [RemoteICEServer]) {}
    func restartIce() {}
    func send(_ data: Data, label: String) { if label == TerminalWireCodec.control { control += 1 } else { output += 1 } }
    func bufferedAmount(_ label: String) -> UInt64 { label == TerminalWireCodec.output && blocked ? 1048576 : 0 }
    func unblock() { blocked = false }
    func closeChannel(_ label: String) {}
    func close() {}
}
@Suite(.serialized)
struct TerminalHostOutputPumpTests {
    private func until(_ condition: () async -> Bool) async -> Bool {
        let end = ContinuousClock.now + .seconds(15)
        while ContinuousClock.now < end { if await condition() { return true }; try? await Task.sleep(for: .milliseconds(5)) }
        return false
    }
    @Test func revokeControlBypassesBlockedOutputAndDropsUnsentContent() async throws {
        let engine = PumpBlockedEngine(), inbox = PumpInbox()
        let pump = TerminalHostOutputPump(engine: engine) { _ in await inbox.fail() }
        for _ in 0..<1024 { try await pump.enqueue(Data(repeating: 65, count: 8192), channel: TerminalWireCodec.output) }
        try await pump.enqueue(Data(repeating: 1, count: 32), channel: TerminalWireCodec.control)
        #expect(await until { await engine.control == 1 })
        #expect(await engine.output == 0)
        await pump.discardOutput(); await engine.unblock()
        try await Task.sleep(for: .milliseconds(20))
        #expect(await engine.output == 0)
        #expect(await inbox.failed == false)
        await pump.close()
    }
    @Test func realDTLSCarriesFullSnapshotAndDeltaThroughProductionPump() async throws {
        let diagnostics = FileManager.default.temporaryDirectory.appendingPathComponent("terminal-pump-\(UUID().uuidString)")
        var options = DataChannelEngineOptions(allowsVPNAdapters: false, diagnosticsDirectory: diagnostics.path)
        options.allowedChannelLabels = [TerminalWireCodec.control, TerminalWireCodec.output]
        options.maximumMessageBytes = 16384; options.maximumBufferedBytes = 1048576
        let host = NativeDataChannelEngine(options: options), receiver = NativeDataChannelEngine(options: options)
        let inbox = PumpInbox()
        let controller = TerminalControllerTransport(hostID: "host", transportID: "transport", ticket: Data("synthetic".utf8), requestID: "admission", engine: receiver)
        let common: [String: TerminalJSON] = ["v": .number(1), "requestId": .string("admission"), "hostId": .string("host"), "transportId": .string("transport"), "managerEpoch": .string("manager"), "policyVersion": .string("1"), "stopGeneration": .string("0")]
        await host.setEventHandler { event in
            if case .localCandidate(let candidate) = event { try? await controller.addRemoteCandidate(candidate) }
            if case .message(let channel, let data) = event,
               let frame = try? TerminalWireCodec.decode(data, channel: channel, native: true), frame.type == "terminalAdmission" {
                var hello = common; hello["type"] = .string("hello"); hello["capabilities"] = .array(TerminalWireCodec.capabilities.map(TerminalJSON.string))
                do { try await host.send(TerminalWireCodec.encode(.init(header: hello)), label: TerminalWireCodec.control) }
                catch { await inbox.fail() }
            }
        }
        try await controller.start(iceServers: []) { event in
            if case .transport(.localCandidate(let candidate)) = event { try? await host.addRemoteCandidate(candidate) }
            await inbox.receive(event)
        }
        try await host.configure(iceServers: [])
        try await host.createChannel(TerminalWireCodec.control); try await host.createChannel(TerminalWireCodec.output)
        let offer = try await host.makeDescription(type: .offer)
        #expect(!offer.sdp.contains("m=audio") && !offer.sdp.contains("m=video"))
        try await controller.setRemoteDescription(offer)
        try await host.setRemoteDescription(controller.makeDescription(type: .answer))
        #expect(await until { await inbox.ready })
        let pump = TerminalHostOutputPump(engine: host) { _ in await inbox.fail() }
        do {
            var snapshot = common
            snapshot["ptyId"] = .string("pty"); snapshot["attachEpoch"] = .string("1"); snapshot["snapshotId"] = .string("snapshot")
            var begin = snapshot
            begin.merge(["type": .string("snapshotBegin"), "cols": .number(80), "rows": .number(24), "cutOffset": .string("0"), "historyDropped": .string("0"), "engine": .string("6.0.0"), "totalBytes": .number(8388608), "sha256": .string(String(repeating: "a", count: 64))]) { _, value in value }
            try await pump.enqueue(TerminalWireCodec.encode(.init(header: begin)), channel: TerminalWireCodec.output)
            let payload = Data(repeating: 65, count: 8192)
            for offset in stride(from: 0, to: 8388608, by: 8192) {
                var header = snapshot; header["type"] = .string("snapshotChunk"); header["chunkOffset"] = .number(Double(offset))
                try await pump.enqueue(TerminalWireCodec.encode(.init(header: header, payload: payload)), channel: TerminalWireCodec.output)
            }
            var end = snapshot; end["type"] = .string("snapshotEnd")
            try await pump.enqueue(TerminalWireCodec.encode(.init(header: end)), channel: TerminalWireCodec.output)
            for offset in stride(from: 0, to: 1048576, by: 8192) {
                var header = common; header.merge(["type": .string("output"), "ptyId": .string("pty"), "attachEpoch": .string("1"), "offset": .string(String(offset))]) { _, value in value }
                try await pump.enqueue(TerminalWireCodec.encode(.init(header: header, payload: payload)), channel: TerminalWireCodec.output)
            }
            #expect(await until { await inbox.complete() })
            #expect(await inbox.chunks == 1024)
            #expect(await inbox.bytes == 9 * 1048576)
            #expect(await inbox.failed == false)
        } catch {
            await pump.close(); await controller.close(); await host.close(); throw error
        }
        await pump.close(); await controller.close(); await host.close()
    }
}
#endif
