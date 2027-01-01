#if os(macOS)
import Foundation
import Testing
@testable import NextingRemoteMac
struct TerminalPolicyFreshnessTests {
    @Test func delayedPolicyDoesNotGetANewLeaseAtNativeReceipt() throws {
        #expect(try TerminalHostControlPlane.sourceAge(validUntil: 25000, wallNow: 10000) == 0)
        #expect(try TerminalHostControlPlane.sourceAge(validUntil: 25000, wallNow: 22000) == 12000)
        #expect(try TerminalHostControlPlane.sourceAge(validUntil: 25000, wallNow: 26000) == 16000)
        #expect(throws: (any Error).self) { try TerminalHostControlPlane.sourceAge(validUntil: .infinity, wallNow: 10000) }
    }
}
#endif
