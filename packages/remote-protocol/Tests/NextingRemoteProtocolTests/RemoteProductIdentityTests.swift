import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test func placeholderIdentityReachesNoServerAndNamesNoProduct() {
    #expect(!RemoteProductIdentity.controlPlaneURLs.isEmpty)
    for url in RemoteProductIdentity.controlPlaneURLs {
        #expect(url.scheme == "https")
        #expect(url.host?.hasSuffix(".invalid") == true)
    }
    for name in [
        RemoteProductIdentity.desktopBundleIdentifier, RemoteProductIdentity.hostLabel,
        RemoteProductIdentity.lockAgentLabel, RemoteProductIdentity.notificationPrefix,
        RemoteProductIdentity.keychainPrefix, RemoteProductIdentity.microphoneUID,
        RemoteProductIdentity.microphoneFeederUID,
    ] {
        #expect(name.hasPrefix("org.example."))
    }
}
