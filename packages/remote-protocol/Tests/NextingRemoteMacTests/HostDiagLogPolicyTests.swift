import Foundation
import Testing

@testable import NextingRemoteMac

@Test
func hostDiagRotatesWhenTheLogExceedsTheCap() {
    #expect(!HostDiagLogPolicy.shouldRotate(byteCount: 0))
    #expect(!HostDiagLogPolicy.shouldRotate(byteCount: HostDiagLogPolicy.maxBytes))
    #expect(HostDiagLogPolicy.shouldRotate(byteCount: HostDiagLogPolicy.maxBytes + 1))
}
