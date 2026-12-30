import Foundation

public struct RemoteNatPmpMapping: Equatable, Sendable {
    public var internalPort: UInt16
    public var externalPort: UInt16
    public var lifetimeSeconds: UInt32

    public init(internalPort: UInt16, externalPort: UInt16, lifetimeSeconds: UInt32) {
        self.internalPort = internalPort
        self.externalPort = externalPort
        self.lifetimeSeconds = lifetimeSeconds
    }
}

public enum RemoteNatPmp {
    public static func mapRequest(internalPort: UInt16, lifetimeSeconds: UInt32, externalPort: UInt16? = nil) -> Data {
        // RFC 6886 section 3.4: deletion identifies the internal port; its suggested
        // external port must be zero even when the allocated port is known.
        let externalPort: UInt16 = lifetimeSeconds == 0 ? 0 : (externalPort ?? internalPort)
        var data = Data([0x00, 0x01, 0x00, 0x00])
        data.append(contentsOf: [
            UInt8(internalPort >> 8), UInt8(internalPort & 0xFF),
            UInt8(externalPort >> 8), UInt8(externalPort & 0xFF),
        ])
        data.append(contentsOf: [
            UInt8(lifetimeSeconds >> 24), UInt8((lifetimeSeconds >> 16) & 0xFF),
            UInt8((lifetimeSeconds >> 8) & 0xFF), UInt8(lifetimeSeconds & 0xFF),
        ])
        return data
    }

    public static let publicAddressRequest = Data([0, 0])

    public static func parsePublicAddressResponse(_ data: Data) -> String? {
        guard data.count == 12, data[0] == 0, data[1] == 128, data[2] == 0, data[3] == 0 else { return nil }
        let address = data[8..<12].map(String.init).joined(separator: ".")
        return RemoteNatPortMapPolicy.isPublicIPv4(address) ? address : nil
    }

    public static func parseMapResponse(_ data: Data) -> RemoteNatPmpMapping? {
        guard data.count >= 16, data[0] == 0, data[1] == 0x81 else { return nil }
        let result = UInt16(data[2]) << 8 | UInt16(data[3])
        guard result == 0 else { return nil }
        let internalPort = UInt16(data[8]) << 8 | UInt16(data[9])
        let externalPort = UInt16(data[10]) << 8 | UInt16(data[11])
        let lifetime =
            UInt32(data[12]) << 24 | UInt32(data[13]) << 16
            | UInt32(data[14]) << 8 | UInt32(data[15])
        guard internalPort > 0, externalPort > 0, lifetime > 0 else { return nil }
        return .init(
            internalPort: internalPort,
            externalPort: externalPort,
            lifetimeSeconds: lifetime
        )
    }
}

public enum RemoteNatPortMapPolicy {
    public static func shouldMap(
        address: String,
        protocolName: String,
        candidateType: String
    ) -> Bool {
        guard protocolName.lowercased() == "udp",
            candidateType.lowercased() == "host"
        else {
            return false
        }
        return isRfc1918(address)
    }

    public static func isPublicIPv4(_ address: String) -> Bool {
        let fields = address.split(separator: ".", omittingEmptySubsequences: false)
        guard fields.count == 4, fields.allSatisfy({ UInt8($0) != nil }) else { return false }
        let p = fields.compactMap { UInt8($0) }
        return p[0] > 0 && p[0] < 224 && p[0] != 127 && !isRfc1918(address)
            && !(p[0] == 100 && (64...127).contains(p[1]))
            && !(p[0] == 169 && p[1] == 254)
            && !(p[0] == 192 && p[1] == 0 && p[2] == 0)
            && !(p[0] == 198 && (18...19).contains(p[1]))
    }

    public static func isRfc1918(_ address: String) -> Bool {
        let fields = address.split(separator: ".", omittingEmptySubsequences: false)
        guard fields.count == 4, fields.allSatisfy({ UInt8($0) != nil }) else { return false }
        let parts = fields.compactMap { UInt8($0) }
        guard parts.count == 4 else { return false }
        if parts[0] == 10 { return true }
        if parts[0] == 192, parts[1] == 168 { return true }
        if parts[0] == 172, (16...31).contains(parts[1]) { return true }
        return false
    }
}
