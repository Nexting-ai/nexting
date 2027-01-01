import Foundation

/// Local socket write completion is not a receipt from the remote peer. Keep
/// the current answer and ICE candidates until a new offer or session replaces
/// them, so a replacement signaling socket can recover an unfinished handshake.
public struct RemoteControllerHandshakeReplay: Sendable {
    private var answer: RemoteSessionDescription?
    private var records: [Data] = []
    public init() {}
    public var messages: [Data] { answer == nil ? [] : records }

    @discardableResult
    public mutating func record(_ signal: RemoteSignalMessage) throws -> Bool {
        switch signal {
        case .description(let value) where value.type == .answer:
            if answer == value { return true }
            let data = try RemoteSignalCodec.encode(signal)
            answer = value
            records = [data]
        case .candidate:
            let data = try RemoteSignalCodec.encode(signal)
            guard !records.contains(data) else { return true }
            guard records.count < 64,
                records.reduce(data.count, { $0 + $1.count }) <= 2_097_152
            else { return false } // Cache pressure must never drop a live ICE send.
            records.append(data)
        default: break
        }
        return true
    }
}
