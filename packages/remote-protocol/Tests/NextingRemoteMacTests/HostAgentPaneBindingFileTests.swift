import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteMac

@Test func paneBindingFileRoundTripsAnExplicitBind() throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("pane-bind-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: url) }
    let record = RemoteAgentPaneBindingRecord(
        sourceDeviceId: "mac", surfaceId: UUID().uuidString, engine: .grok, sessionId: UUID().uuidString)
    HostAgentPaneBindingFile.save([record], to: url)
    #expect(HostAgentPaneBindingFile.load(from: url) == [record])
    #expect(HostAgentPaneBindingFile.load(from: url.appendingPathExtension("missing")).isEmpty)
}
