#if os(macOS)
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteMac

@Test func switchedStaticDisplayRetainsFirstFrameEvidenceBeforeWaitBegins() throws {
    let a = HostDisplayGeometry(id: "1", framePoints: .init(x: 0, y: 0, width: 100, height: 100), pixelWidth: 100, pixelHeight: 100)
    let b = HostDisplayGeometry(id: "2", framePoints: .init(x: 100, y: 0, width: 100, height: 100), pixelWidth: 100, pixelHeight: 100)
    let epoch = HostCaptureOutputEpoch(display: a)
    let old = try #require(epoch.frameLease)
    #expect(epoch.acceptFrame(revision: old.revision))
    epoch.deactivate()
    epoch.replaceDisplay(b)
    epoch.activate()
    #expect(!epoch.hasDeliveredFrame)
    #expect(!epoch.acceptFrame(revision: old.revision))
    let target = try #require(epoch.frameLease)
    #expect(epoch.acceptFrame(revision: target.revision))
    // No subsequent frame is required for a static target or a rebuilt stream.
    #expect(epoch.hasDeliveredFrame)
    #expect(epoch.activeDisplay?.id == "2")
}
#endif
