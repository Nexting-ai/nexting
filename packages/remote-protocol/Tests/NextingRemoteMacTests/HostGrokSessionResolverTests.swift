import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteMac

@Test func terminalResolverKeepsVerifiedBindingWhenTTYLookupIsUnavailable() async {
    let resolver = HostGrokSessionResolver()
    for engine in [RemoteAgentEngine.claude, .grok] {
        let context = RemoteAgentContext(engine: engine, sourceDeviceId: "mac", displayId: "1",
                                        surfaceId: UUID().uuidString, sessionId: UUID().uuidString)
        let result = await resolver.read(context: context, isCurrent: { true })
        #expect(result == context)
        #expect(await resolver.read(context: context, isCurrent: { false }) == nil)
    }
}
