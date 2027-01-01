import Foundation
import NextingRemoteProtocol
@testable import NextingRemoteWebRTC

actor FakeDataChannelEngine: DataChannelEngine {
    var calls: [String] = []
    var sent: [(label: String, data: Data)] = []
    var buffered: UInt64 = 0
    private var handler: (@Sendable (DataChannelEngineEvent) async -> Void)?
    let fingerprint: String
    init(fingerprint: String) { self.fingerprint = fingerprint }
    func setEventHandler(_ h: @escaping @Sendable (DataChannelEngineEvent) async -> Void) { handler = h }
    func emit(_ e: DataChannelEngineEvent) async { await handler?(e) }
    func setBuffered(_ value: UInt64) { buffered = value }
    func configure(iceServers: [RemoteICEServer]) { calls.append("configure:\(iceServers.count)") }
    func createChannel(_ label: String) { calls.append("create:\(label)") }
    func makeDescription(type: RemoteSDPType) -> RemoteSessionDescription { calls.append("make:\(type.rawValue)"); return RemoteSessionDescription(type: type, sdp: "v=0\r\na=fingerprint:\(fingerprint)\r\n") }
    func setRemoteDescription(_ d: RemoteSessionDescription) { calls.append("remote:\(d.type.rawValue)") }
    func addRemoteCandidate(_ c: RemoteICECandidate) { calls.append("candidate") }
    func updateIceServers(_ s: [RemoteICEServer]) { calls.append("update:\(s.count)") }
    func restartIce() { calls.append("restart") }
    func send(_ data: Data, label: String) { sent.append((label, data)) }
    func bufferedAmount(_ label: String) -> UInt64 { buffered }
    func closeChannel(_ label: String) { calls.append("closeChannel:\(label)") }
    func close() { calls.append("close") }
}
