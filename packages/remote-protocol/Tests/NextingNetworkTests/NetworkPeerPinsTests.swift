import Foundation
import Testing
@testable import NextingNetwork

@Suite struct NetworkPeerPinsTests {
    @Test func pinsAreTrustOnFirstUseAndChangesAreReported() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("pins-\(UUID()).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let pins = NetworkPeerPins(file: file)
        #expect(try pins.check(accountId: "u", deviceId: "computer-a", keyId: "nk_1") == .firstSeen)
        #expect(try pins.check(accountId: "u", deviceId: "computer-a", keyId: "nk_1") == .known)
        #expect(try pins.check(accountId: "u", deviceId: "computer-a", keyId: "nk_2") == .changed(previousKeyId: "nk_1"))
        #expect(try pins.check(accountId: "other", deviceId: "computer-a", keyId: "nk_2") == .firstSeen, "pins are per account")
        try pins.trust(accountId: "u", deviceId: "computer-a", keyId: "nk_2")
        #expect(try pins.check(accountId: "u", deviceId: "computer-a", keyId: "nk_2") == .known)
        let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
        #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
    }

    @Test func aDamagedPinFileFailsClosed() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("pins-\(UUID()).json")
        defer { try? FileManager.default.removeItem(at: file) }
        try Data("{".utf8).write(to: file)
        #expect(throws: (any Error).self) { try NetworkPeerPins(file: file).check(accountId: "u", deviceId: "computer-a", keyId: "nk_1") }
    }
}
