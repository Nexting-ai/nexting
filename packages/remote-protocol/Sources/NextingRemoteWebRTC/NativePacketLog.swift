import Foundation

/// Parser for the pinned M144 legacy EventLog protobuf. Never exports RTCP
/// contents, extension values, SDP, keys, addresses or packet payloads.
enum NativePacketLog {
    enum Invalid: Error { case malformed, unsupported, missingBoundary }
    struct Field { let number: Int; let integer: UInt64?; let bytes: Data? }
    struct Cursor {
        let data: Data
        var position = 0
        mutating func varint() throws -> UInt64 {
            var result: UInt64 = 0
            for shift in stride(from: 0, to: 70, by: 7) {
                guard position < data.count else { throw Invalid.malformed }
                let byte = data[position]; position += 1
                guard shift < 63 || byte <= 1 else { throw Invalid.malformed }
                result |= UInt64(byte & 127) << shift
                if byte < 128 { return result }
            }
            throw Invalid.malformed
        }
        mutating func field() throws -> Field {
            let key = try varint(); let number = Int(key >> 3)
            guard number > 0 else { throw Invalid.malformed }
            switch key & 7 {
            case 0: return Field(number: number, integer: try varint(), bytes: nil)
            case 2:
                let length = try varint()
                guard length <= 1024 * 1024, length <= data.count - position else { throw Invalid.malformed }
                defer { position += Int(length) }
                return Field(number: number, integer: nil, bytes: data.subdata(in: position..<position + Int(length)))
            case 1, 5:
                let length = key & 7 == 1 ? 8 : 4
                guard position + length <= data.count else { throw Invalid.malformed }
                position += length; return Field(number: number, integer: nil, bytes: nil)
            default: throw Invalid.unsupported
            }
        }
    }
    static func fields(_ data: Data) throws -> [Int: Field] {
        var cursor = Cursor(data: data); var result: [Int: Field] = [:]
        while cursor.position < data.count {
            let field = try cursor.field()
            // Repeated config subfields are deliberately ignored by callers.
            result[field.number] = field
            guard result.count <= 128 else { throw Invalid.malformed }
        }
        return result
    }
    static func decode(_ data: Data, startLower: Double, startUpper: Double,
                       emit: (String, Double, [String: Double]) -> Void) throws {
        guard data.count <= 16 * 1024 * 1024 else { throw Invalid.malformed }
        var cursor = Cursor(data: data); var began = false; var ended = false
        while cursor.position < data.count {
            let outer = try cursor.field()
            guard outer.number == 1, let bytes = outer.bytes else { throw Invalid.unsupported }
            let event = try fields(bytes)
            guard let stamp = event[1]?.integer, let type = event[2]?.integer else { throw Invalid.malformed }
            let time = Double(stamp) / 1e6
            if type == 1 {
                guard !began else { throw Invalid.malformed }; began = true
                emit("nativeLogStart", time, ["clockLower": startLower - time, "clockUpper": startUpper - time])
            } else if type == 2 { ended = true; emit("nativeLogEnd", time, [:]) }
            else if type == 3, let packet = event[3]?.bytes {
                let rtp = try fields(packet)
                guard let incoming = rtp[1]?.integer, incoming <= 1, let size = rtp[3]?.integer,
                      let header = rtp[4]?.bytes, header.count >= 12, header[0] >> 6 == 2 else { throw Invalid.malformed }
                func u32(_ at: Int) -> Double { Double(header[at..<at+4].reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }) }
                emit(incoming == 1 ? "nativeRtpReceive" : "nativeRtpSend", time,
                     ["bytes": Double(size), "sequence": Double(UInt16(header[2]) << 8 | UInt16(header[3])),
                      "rtp": u32(4), "ssrc": u32(8), "marker": header[1] & 128 != 0 ? 1 : 0, "payloadType": Double(header[1] & 127)])
            } else if type == 9, let config = event[9]?.bytes {
                let mapping = try fields(config)
                if let offset = mapping[100]?.integer, let ssrc = mapping[1]?.integer {
                    emit("nativeFrameMap", time, ["ssrc": Double(ssrc), "rtpOffset": Double(offset)])
                }
            } else if type == 4, let packet = event[4]?.bytes {
                let rtcp = try fields(packet)
                guard let incoming = rtcp[1]?.integer, let header = rtcp[3]?.bytes else { throw Invalid.malformed }
                var offset = 0
                while offset + 4 <= header.count {
                    let length = (Int(header[offset+2]) * 256 + Int(header[offset+3]) + 1) * 4
                    guard length >= 4, offset + length <= header.count else { throw Invalid.malformed }
                    emit(incoming == 1 ? "nativeRtcpReceive" : "nativeRtcpSend", time,
                         ["packetType": Double(header[offset+1]), "feedbackType": Double(header[offset] & 31), "bytes": Double(length)])
                    offset += length
                }
                guard offset == header.count else { throw Invalid.malformed }
            } else if (type == 20 || type == 21), let payload = event[Int(type)]?.bytes {
                let values = try fields(payload)
                var out: [String: Double] = [:]
                for (field, name) in [(1,"eventType"),(2,"pairID")] { if let value = values[field]?.integer { out[name] = Double(value) } }
                if type == 20 {
                    for (field, name) in [(3,"localType"),(7,"remoteType"),(9,"protocol")] { if let value = values[field]?.integer { out[name] = Double(value) } }
                }
                emit(type == 20 ? "nativeIceConfig" : "nativeIceEvent", time, out)
            }
        }
        guard began && ended else { throw Invalid.missingBoundary }
    }
    static func export(url: URL, directory: URL, sessionID: String, role: String,
                       parentEpoch: String, lower: Double, upper: Double) {
        defer { try? FileManager.default.removeItem(at: url) }
        guard let trace = RemotePathTrace(sessionID: sessionID, role: role, directory: directory,
                                         parentEpoch: parentEpoch, packetEventsAvailable: true) else { return }
        var count = 0
        do {
            let data = try Data(contentsOf: url, options: [.mappedIfSafe])
            try decode(data, startLower: lower, startUpper: upper) { stage, time, values in
                trace.record(stage, at: time, values: values); count += 1
                if count % 500 == 0 { trace.flushForTesting() }
            }
        } catch { trace.record("nativeLogFailure", values: ["result": 1]) }
        trace.stop()
    }
}
