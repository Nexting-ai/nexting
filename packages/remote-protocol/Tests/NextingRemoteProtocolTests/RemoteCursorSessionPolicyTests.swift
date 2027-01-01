import Foundation
import Testing
@testable import NextingRemoteProtocol

struct RemoteCursorSessionPolicyTests {
    let device = "mac-primary"
    let native = "11111111-2222-4333-8444-555555555555"
    var catalog: String {
        "desktop:\(device):cf4c4732fd3b8f8a55b60871950a2f22c893ea7afd75d2146826534e3f67cc49"
    }

    @Test func desktopCatalogIdHashesTheNativeThreadNotItsTitle() {
        #expect(RemoteCursorSessionPolicy.catalogSessionId(sourceDeviceId: device, nativeThreadId: native) == catalog)
        #expect(
            RemoteCursorSessionPolicy.catalogSessionId(sourceDeviceId: "mac-secondary", nativeThreadId: native)
                != catalog)
        #expect(
            RemoteCursorSessionPolicy.catalogSessionId(sourceDeviceId: device, nativeThreadId: native)
                != native)
        #expect(
            RemoteCursorSessionPolicy.catalogSessionId(
                sourceDeviceId: device, nativeThreadId: "Testing response request") == nil)
    }

    @Test func glassSelectedAgentResolvesOnlyWithMatchingComposerEvidence() {
        let composer = """
            {"type":"head","composerId":"\(native)","name":"Testing response request","isBestOfNSubcomposer":false}
            """
        #expect(
            RemoteCursorSessionPolicy.resolvedSessionId(
                selectedAgent: native, composerValue: composer, isSubagent: 0, sourceDeviceId: device)
                == catalog)
        #expect(
            RemoteCurrentSessionMatch.matchesRow(
                key: catalog, sourceDeviceId: device,
                context: RemoteAgentContext(
                    engine: .cursor, sourceDeviceId: device, displayId: "1", surfaceId: "app-12",
                    sessionId: catalog)))
        #expect(
            !RemoteCurrentSessionMatch.matchesRow(
                key: native, sourceDeviceId: device,
                context: RemoteAgentContext(
                    engine: .cursor, sourceDeviceId: device, displayId: "1", surfaceId: "app-12",
                    sessionId: catalog)))
    }

    @Test func draftsSubagentsTitlesAndMissingComposersNeverBecomeCurrent() {
        let composer = """
            {"type":"head","composerId":"\(native)","name":"Testing response request"}
            """
        for selected in [nil, "", "new", "empty-state-draft", "not-a-uuid", " Testing response request "] {
            #expect(
                RemoteCursorSessionPolicy.resolvedSessionId(
                    selectedAgent: selected, composerValue: composer, isSubagent: 0, sourceDeviceId: device)
                    == nil)
        }
        #expect(
            RemoteCursorSessionPolicy.resolvedSessionId(
                selectedAgent: native, composerValue: composer, isSubagent: 1, sourceDeviceId: device)
                == nil)
        #expect(
            RemoteCursorSessionPolicy.resolvedSessionId(
                selectedAgent: native,
                composerValue: #"{"composerId":"\#(native)","isBestOfNSubcomposer":true}"#,
                isSubagent: 0, sourceDeviceId: device) == nil)
        #expect(
            RemoteCursorSessionPolicy.resolvedSessionId(
                selectedAgent: native,
                composerValue: #"{"composerId":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","name":"Testing response request"}"#,
                isSubagent: 0, sourceDeviceId: device) == nil)
        #expect(
            RemoteCursorSessionPolicy.resolvedSessionId(
                selectedAgent: native, composerValue: nil, isSubagent: 0, sourceDeviceId: device) == nil)
    }
}
