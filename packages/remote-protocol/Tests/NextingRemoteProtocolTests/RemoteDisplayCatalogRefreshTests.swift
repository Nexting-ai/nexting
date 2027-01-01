import Foundation
import Testing
@testable import NextingRemoteProtocol

private func display(
    _ id: String, width: Int, height: Int, x: Double = 0, main: Bool = false
) -> RemoteDisplayInfo {
    .init(id: id, frameX: x, frameY: 0,
          frameWidth: Double(width), frameHeight: Double(height),
          pixelWidth: width, pixelHeight: height, isMain: main)
}

@Test func refreshedCatalogCarriesReplacementGeometryBeforeDisplayAcknowledgement() throws {
    let previous = [display("1", width: 1512, height: 982, main: true),
                    display("2", width: 1080, height: 1920, x: 1512)]
    let current = [previous[0], display("2", width: 1920, height: 1080, x: -1920)]
    let message = try #require(RemoteDisplayReportPolicy.message(displays: current, activeId: "2"))
    let wire = try RemoteHostMessageCodec.encode(message)
    #expect(try RemoteHostMessageCodec.decode(wire) == .displayList(displays: current, activeId: "2"))
    #expect(message != .displayList(displays: previous, activeId: "2"))
}

@Test func catalogRefreshDoesNotMoveSelectionToTheMainDisplay() {
    let current = [display("1", width: 1512, height: 982, main: true),
                   display("2", width: 1920, height: 1080)]
    #expect(RemoteDisplayReportPolicy.message(displays: current, activeId: "2")
        == .displayList(displays: current, activeId: "2"))
}

@Test func removedActiveDisplayCannotBeReportedAsAnUnprovenMainDisplaySwitch() {
    let remaining = [display("1", width: 1512, height: 982, main: true)]
    #expect(RemoteDisplayReportPolicy.message(displays: remaining, activeId: "2") == nil)
    #expect(RemoteDisplayReportPolicy.message(displays: [], activeId: "2") == nil)
}
