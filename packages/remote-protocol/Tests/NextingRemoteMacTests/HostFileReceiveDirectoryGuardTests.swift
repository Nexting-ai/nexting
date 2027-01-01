#if os(macOS)
  import Foundation
  import NextingRemoteProtocol
  import Testing
  @testable import NextingRemoteMac

  // The receive folder may never point inside an app bundle or system tree:
  // received files there break the app's code signature.

  @Test
  func receiveFolderInsideABundleIsRejectedByValidate() {
    let contents = URL(fileURLWithPath: "/Applications/Nexting.app/Contents", isDirectory: true)
    #expect(HostFileReceiveDirectory.validate(contents) == .forbidden)
    #expect(HostFileReceiveDirectory.validate(URL(fileURLWithPath: "/Library/LaunchDaemons")) == .forbidden)
  }

  @Test
  func storedForbiddenReceiveFolderFallsBackToDownloadsNexting() throws {
    let suite = "nexting.receive-guard.\(UUID().uuidString)"
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let home = URL(fileURLWithPath: "/Users/someone", isDirectory: true)

    defaults.set("/Applications/Nexting.app/Contents", forKey: HostFileReceiveDirectory.defaultsKey)
    #expect(HostFileReceiveDirectory.current(defaults: defaults, home: home) == HostFileTransfer.destination(home: home))

    defaults.set("/Users/someone/Desktop/Inbox", forKey: HostFileReceiveDirectory.defaultsKey)
    #expect(HostFileReceiveDirectory.current(defaults: defaults, home: home).path == "/Users/someone/Desktop/Inbox")
  }
#endif
