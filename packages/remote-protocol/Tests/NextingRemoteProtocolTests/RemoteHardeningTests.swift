import Foundation
import Testing

@testable import NextingRemoteProtocol

private final class HardeningTempDir: @unchecked Sendable {
    let url: URL
    init() throws {
        url = FileManager.default.temporaryDirectory
            .appendingPathComponent("nexting-hardening-\(UUID().uuidString)")
            .resolvingSymlinksInPath()
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    }
    deinit { try? FileManager.default.removeItem(at: url) }

    func fileSystem() -> RemoteLocalFileSystem {
        let receive = url.appendingPathComponent("Downloads/Nexting")
        return RemoteLocalFileSystem(home: url, defaultReceiveDirectory: { receive }, volumes: { [] }, rootVolumeName: { nil })
    }
}

private actor AuditRecorder {
    var events: [RemoteFileHostAuditEvent] = []
    func add(_ event: RemoteFileHostAuditEvent) { events.append(event) }
}

@Test
func sensitiveUserDirectoriesAndShellProfilesAreForbiddenForWriteAndRead() throws {
    let home = URL(fileURLWithPath: "/Users/alice", isDirectory: true)
    func writeForbidden(_ path: String) -> Bool {
        RemoteLocalFileSystem.isForbiddenWriteTarget(URL(fileURLWithPath: path), home: home)
    }
    func readForbidden(_ path: String) -> Bool {
        RemoteLocalFileSystem.isForbiddenReadPath(URL(fileURLWithPath: path), home: home)
    }

    // Forbidden write targets (persistence, credentials, shell startup, Nexting host state).
    #expect(writeForbidden("/Users/alice/.ssh/authorized_keys"))
    #expect(writeForbidden("/Users/alice/.nexting/config.json"))
    #expect(writeForbidden("/Users/alice/\(RemoteProductIdentity.stateDirectoryName)/config.json"))
    #expect(writeForbidden("/Users/alice/Library/Application Support/Nexting/state.json"))
    #expect(writeForbidden("/Users/Shared/Nexting/remote-host/host.key"))
    #expect(readForbidden("/Users/Shared/Nexting/remote-host/identity.key"))
    #expect(writeForbidden("/Users/alice/Library/LaunchAgents/com.evil.plist"))
    #expect(writeForbidden("/Users/alice/Library/LaunchDaemons/com.evil.plist"))
    #expect(writeForbidden("/Users/alice/Library/Keychains/login.keychain-db"))
    #expect(writeForbidden("/Users/alice/Library/Cookies/Cookies.binarycookies"))
    #expect(writeForbidden("/Users/alice/Library/Application Support/\(RemoteProductIdentity.applicationSupportName)/state.json"))
    #expect(writeForbidden(RemoteProductIdentity.sharedDirectoryPath + "/remote-host/host.key"))
    #expect(writeForbidden("/Users/alice/.zshrc"))
    #expect(writeForbidden("/Users/alice/.zprofile"))
    #expect(writeForbidden("/Users/alice/.zshenv"))
    #expect(writeForbidden("/Users/alice/.bashrc"))
    #expect(writeForbidden("/Users/alice/.bash_profile"))
    #expect(writeForbidden("/Users/alice/.profile"))

    // Forbidden read paths (credentials + Aqua/remote-host keys).
    #expect(readForbidden("/Users/alice/.ssh"))
    #expect(readForbidden("/Users/alice/.ssh/id_ed25519"))
    #expect(readForbidden("/Users/alice/Library/Keychains/login.keychain-db"))
    #expect(readForbidden(RemoteProductIdentity.sharedDirectoryPath + "/remote-host"))
    #expect(readForbidden(RemoteProductIdentity.sharedDirectoryPath + "/remote-host/identity.key"))

    // Everyday folders remain allowed.
    #expect(!writeForbidden("/Users/alice/Downloads/report.pdf"))
    #expect(!writeForbidden("/Users/alice/Documents/notes.md"))
    #expect(!readForbidden("/Users/alice/Downloads/report.pdf"))
    #expect(!readForbidden("/Users/alice/.zshrc"))
}

@Test
func fileSystemEnforcesSensitiveReadAndWriteGuardsOnDisk() throws {
    let temp = try HardeningTempDir()
    let fm = FileManager.default
    let ssh = temp.url.appendingPathComponent(".ssh", isDirectory: true)
    let launchAgents = temp.url.appendingPathComponent("Library/LaunchAgents", isDirectory: true)
    try fm.createDirectory(at: ssh, withIntermediateDirectories: true)
    try fm.createDirectory(at: launchAgents, withIntermediateDirectories: true)
    let keyFile = ssh.appendingPathComponent("id_ed25519")
    let zshrc = temp.url.appendingPathComponent(".zshrc")
    try Data("PRIVATE-KEY".utf8).write(to: keyFile)
    try Data("export PATH=$PATH".utf8).write(to: zshrc)

    let fs = temp.fileSystem()

    // Reading ~/.ssh or listing/scanning it must fail with .forbidden.
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        _ = try fs.list(path: ssh.path, offset: 0)
    }
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        _ = try fs.scan(path: ssh.path, offset: 0)
    }
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        _ = try fs.readableFile(keyFile.path)
    }
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        _ = try fs.existingNames(in: ssh.path, names: ["id_ed25519"])
    }

    // Uploading into ~/.ssh, ~/Library/LaunchAgents, or overwriting ~/.zshrc must fail with .forbidden.
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        _ = try fs.receiveDirectory(dest: ssh.path, rel: ["authorized_keys"])
    }
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        _ = try fs.receiveDirectory(dest: launchAgents.path, rel: ["com.evil.plist"])
    }
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        _ = try fs.receiveDirectory(dest: temp.url.path, rel: [".zshrc"])
    }
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        try fs.rename(in: temp.url.path, from: ".zshrc", to: ".zshrc.bak")
    }
    #expect(throws: RemoteFileOperationError(reason: .forbidden, failedNames: [".zshrc"])) {
        try fs.delete(paths: [zshrc.path])
    }
}

@Test
func hostTaskEngineEmitsAutonomousAuditEventsForUploadsAndDeniedReads() async throws {
    let temp = try HardeningTempDir()
    let fm = FileManager.default
    let downloads = temp.url.appendingPathComponent("Downloads", isDirectory: true)
    let ssh = temp.url.appendingPathComponent(".ssh", isDirectory: true)
    try fm.createDirectory(at: downloads, withIntermediateDirectories: true)
    try fm.createDirectory(at: ssh, withIntermediateDirectories: true)
    let secretKey = ssh.appendingPathComponent("id_rsa")
    try Data("SECRET".utf8).write(to: secretKey)

    let fs = temp.fileSystem()
    let recorder = AuditRecorder()
    let host = RemoteFileTaskEngine(
        role: .host,
        protocolVersion: .v2,
        fileSystem: fs,
        partials: temp.url.appendingPathComponent("partials", isDirectory: true),
        onHostAudit: { event in
            Task { await recorder.add(event) }
        }
    )
    let controller = RemoteFileTaskEngine(
        role: .controller,
        protocolVersion: .v2,
        fileSystem: fs,
        partials: temp.url.appendingPathComponent("controller-partials", isDirectory: true)
    )
    await host.attach { data in controller.receive(data) }
    await controller.attach { data in host.receive(data) }

    // 1. Denied browse into ~/.ssh emits a host audit event.
    do {
        _ = try await controller.list(path: ssh.path)
        Issue.record("expected forbidden error listing ~/.ssh")
    } catch let error as RemoteFileTransferFailure {
        #expect(error == .forbidden)
    } catch let error as RemoteFileOperationError {
        #expect(error.reason == .forbidden)
    }

    // 2. Successful mkdir emits a host audit event even without controller taskEnd.
    _ = try await controller.makeDirectory(in: downloads.path, name: "AuditDir")

    // Wait briefly for detached host audit tasks.
    for _ in 0..<50 {
        let count = await recorder.events.count
        if count >= 2 { break }
        try? await Task.sleep(for: .milliseconds(20))
    }

    let events = await recorder.events
    #expect(events.contains { $0.action == .browse && $0.outcome == .denied && $0.reason == RemoteFileTransferFailure.forbidden.rawValue })
    #expect(events.contains { $0.action == .mkdir && $0.outcome == .ok && $0.path.hasSuffix("AuditDir") })

    await host.close()
    await controller.close()
}

@Test
func signalRecoveryTreatsTakeoverAndRevocationAsTerminal() {
    #expect(RemoteSignalRecoveryPolicy.isTerminal(code: "session_taken_over"))
    #expect(RemoteSignalRecoveryPolicy.isTerminal(code: "device_revoked"))
    #expect(!RemoteSignalRecoveryPolicy.isTerminal(code: "transport_failed"))
    #expect(RemotePrivacyReason.lockOnEndUnconfirmed == "lock_on_end_unconfirmed")
}
