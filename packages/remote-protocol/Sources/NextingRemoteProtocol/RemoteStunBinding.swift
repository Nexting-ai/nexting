import Foundation

public enum RemoteStunBinding {
    public struct MappedAddress: Equatable, Sendable {
        public var address: String
        public var port: UInt16

        public init(address: String, port: UInt16) {
            self.address = address
            self.port = port
        }
    }

    public static let transactionIdLength = 12
    private static let magicCookie: [UInt8] = [0x21, 0x12, 0xa4, 0x42]
    private static let xorMappedType: UInt16 = 0x0020
    private static let mappedType: UInt16 = 0x0001

    public static func udpEndpoint(from url: String) -> (host: String, port: UInt16)? {
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.lowercased().hasPrefix("stun:"),
            !trimmed.lowercased().hasPrefix("stuns:")
        else {
            return nil
        }
        let rest = String(trimmed.dropFirst(5))
        guard !rest.contains("/"), !rest.contains("@") else { return nil }
        let parts = rest.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 2,
            parts[0].utf8.count >= 3,
            parts[0].utf8.count <= 253,
            let port = UInt16(parts[1]),
            port > 0
        else {
            return nil
        }
        return (String(parts[0]), port)
    }

    public static func request(transactionId: Data) -> Data {
        let tid = transactionId.count == transactionIdLength
            ? transactionId
            : Data(count: transactionIdLength)
        var data = Data([0x00, 0x01, 0x00, 0x00])
        data.append(contentsOf: magicCookie)
        data.append(tid)
        return data
    }

    public static func mappedAddress(
        from response: Data,
        transactionId: Data
    ) -> MappedAddress? {
        guard response.count >= 20,
            response[0] == 0x01,
            response[1] == 0x01,
            Array(response[4..<8]) == magicCookie,
            response.subdata(in: 8..<20) == transactionId
        else {
            return nil
        }
        let length = Int(u16(response, 2))
        guard response.count >= 20 + length else { return nil }
        var offset = 20
        let end = 20 + length
        while offset + 4 <= end {
            let type = u16(response, offset)
            let attrLength = Int(u16(response, offset + 2))
            let valueStart = offset + 4
            let valueEnd = valueStart + attrLength
            guard valueEnd <= response.count else { return nil }
            if type == xorMappedType || type == mappedType,
                let mapped = parseAddress(
                    response.subdata(in: valueStart..<valueEnd),
                    xor: type == xorMappedType
                )
            {
                return mapped
            }
            offset = valueEnd + (attrLength % 4 == 0 ? 0 : 4 - attrLength % 4)
        }
        return nil
    }

    private static func parseAddress(_ value: Data, xor: Bool) -> MappedAddress? {
        guard value.count >= 8, value[1] == 0x01 else { return nil }
        var port = u16(value, 2)
        var octets = [UInt8](value.subdata(in: 4..<8))
        if xor {
            port ^= 0x2112
            for index in octets.indices {
                octets[index] ^= magicCookie[index]
            }
        }
        guard port > 0 else { return nil }
        return .init(
            address: octets.map(String.init).joined(separator: "."),
            port: port
        )
    }

    private static func u16(_ data: Data, _ offset: Int) -> UInt16 {
        UInt16(data[offset]) << 8 | UInt16(data[offset + 1])
    }
}
