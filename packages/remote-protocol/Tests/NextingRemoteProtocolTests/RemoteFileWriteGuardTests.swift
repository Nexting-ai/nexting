import Foundation
import Testing

@testable import NextingRemoteProtocol

// A 162 MB video sent into the open remote folder
// `/Applications/Nexting.app/Contents` broke the app's code signature. No
// transfer or file operation may write inside a system tree or an installed
// app bundle; the existing `forbidden` reason is the only outcome.

@Test
func writeGuardRefusesSystemTreesAndInstalledBundles() {
    let home = URL(fileURLWithPath: "/Users/someone", isDirectory: true)
    func forbidden(_ path: String, own: String? = nil) -> Bool {
        RemoteLocalFileSystem.isForbiddenWriteDirectory(
            URL(fileURLWithPath: path, isDirectory: true), home: home, ownBundle: own.map { URL(fileURLWithPath: $0) })
    }
    #expect(forbidden("/Applications/Nexting.app/Contents"))
    #expect(forbidden("/Applications/Nexting.app"))
    #expect(forbidden("/APPLICATIONS/nexting.APP/contents"))
    #expect(forbidden("/Applications/Tools/Other.app/Contents/Frameworks/X.framework/Versions"))
    #expect(forbidden("/Users/someone/Applications/Other.app/Contents/Resources"))
    #expect(forbidden("/System/Library"))
    #expect(forbidden("/Library/LaunchDaemons"))
    #expect(forbidden("/usr/local/bin"))
    #expect(forbidden("/etc"))
    #expect(forbidden("/private/etc"))
    // The running app's own bundle, wherever it was launched from.
    #expect(forbidden("/Users/someone/Downloads/Nexting.app/Contents", own: "/Users/someone/Downloads/Nexting.app"))

    #expect(!forbidden("/Applications"))
    #expect(!forbidden("/Applications/Tools"))
    #expect(!forbidden("/Users/someone/Downloads"))
    #expect(!forbidden("/Users/someone/Library/Application Support"))
    #expect(!forbidden("/Users/someone/Downloads/Copied.app/Contents"))
    #expect(!forbidden("/Volumes/USB/Apps"))
    // A non-app own bundle (test runners, CLIs) protects nothing extra.
    #expect(!forbidden("/Users/someone/Downloads/x", own: "/Users/someone/Downloads"))
}

@Test
func receiveIntoAnInstalledBundleIsForbiddenAndWritesNothing() throws {
    let temp = try GuardTemp()
    let contents = try temp.installedBundleContents()
    let fs = temp.fileSystem()
    let before = try FileManager.default.contentsOfDirectory(atPath: contents.path).sorted()

    #expect(throws: RemoteFileTransferFailure.forbidden) {
        try fs.receiveDirectory(dest: contents.path, rel: ["2026-10-07 01-58-24.mov"])
    }
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        try fs.receiveDirectory(dest: contents.deletingLastPathComponent().path, rel: ["movie.mov"])
    }
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        try fs.receiveDirectory(dest: contents.path, rel: ["Folder", "inner.txt"])
    }
    #expect(try FileManager.default.contentsOfDirectory(atPath: contents.path).sorted() == before)
}

@Test
func folderReceiveCannotEnterAnInstalledBundleAndLeavesNoFolders() throws {
    let temp = try GuardTemp()
    _ = try temp.installedBundleContents()
    let applications = temp.url.appendingPathComponent("Applications")
    let fs = temp.fileSystem()

    // Merging an uploaded folder into the installed app.
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        try fs.receiveDirectory(dest: applications.path, rel: ["Nexting.app", "Contents", "evil.dylib"])
    }
    // A new bundle under Applications is refused before any folder is created.
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        try fs.receiveDirectory(dest: applications.path, rel: ["New.app", "Contents", "Info.plist"])
    }
    #expect(!FileManager.default.fileExists(atPath: applications.appendingPathComponent("New.app").path))
    #expect(!FileManager.default.fileExists(atPath: applications.appendingPathComponent("Nexting.app/Contents/evil.dylib").path))

    // Plain files next to apps and app folders sent to user folders still work.
    #expect(try fs.receiveDirectory(dest: applications.path, rel: ["notes.txt"]).path == applications.path)
    let downloads = temp.url.appendingPathComponent("Downloads")
    try FileManager.default.createDirectory(at: downloads, withIntermediateDirectories: true)
    let received = try fs.receiveDirectory(dest: downloads.path, rel: ["Copied.app", "Contents", "Info.plist"])
    #expect(received.path == downloads.appendingPathComponent("Copied.app/Contents").path)
}

@Test
func symlinkedDestinationIntoABundleIsForbidden() throws {
    let temp = try GuardTemp()
    let contents = try temp.installedBundleContents()
    let downloads = temp.url.appendingPathComponent("Downloads")
    try FileManager.default.createDirectory(at: downloads, withIntermediateDirectories: true)
    let link = downloads.appendingPathComponent("shortcut")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: contents)
    let fs = temp.fileSystem()

    #expect(throws: RemoteFileTransferFailure.forbidden) { try fs.receiveDirectory(dest: link.path, rel: ["a.mov"]) }
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        try fs.receiveDirectory(dest: downloads.path, rel: ["shortcut", "a.mov"])
    }
}

@Test
func defaultReceiveFolderInsideABundleIsForbiddenAndNotCreated() throws {
    let temp = try GuardTemp()
    let contents = try temp.installedBundleContents()
    let stored = contents.appendingPathComponent("Nexting")
    let fs = RemoteLocalFileSystem(
        home: temp.url, defaultReceiveDirectory: { stored }, volumes: { [] }, rootVolumeName: { nil })

    #expect(throws: RemoteFileTransferFailure.forbidden) { try fs.receiveDirectory(dest: nil, rel: ["a.mov"]) }
    #expect(!FileManager.default.fileExists(atPath: stored.path))
}

@Test
func operationsInsideABundleAreForbidden() throws {
    let temp = try GuardTemp()
    let contents = try temp.installedBundleContents()
    let fs = temp.fileSystem()

    #expect(throws: RemoteFileTransferFailure.forbidden) { try fs.makeDirectory(in: contents.path, name: "x") }
    #expect(throws: RemoteFileTransferFailure.forbidden) {
        try fs.rename(in: contents.path, from: "Info.plist", to: "Info.old")
    }
    #expect(throws: RemoteFileOperationError(reason: .forbidden, failedNames: ["Info.plist"])) {
        try fs.delete(paths: [contents.appendingPathComponent("Info.plist").path])
    }
    #expect(FileManager.default.fileExists(atPath: contents.appendingPathComponent("Info.plist").path))
}

@Test
func controllerPlaceIntoABundleIsForbiddenAndKeepsTheDownload() throws {
    let temp = try GuardTemp()
    let downloaded = temp.url.appendingPathComponent("movie.mov")
    try Data([1, 2, 3]).write(to: downloaded)

    // Never name a real app bundle here: if the guard regressed, `place`
    // would move the file into it. SIP-protected /System fails closed instead.
    let result = RemoteFileTaskEngine.place(
        downloaded, into: URL(fileURLWithPath: "/System/Library/Nexting-guard-test"), conflict: .keepBoth)
    #expect(result == .failure(.forbidden))
    #expect(FileManager.default.fileExists(atPath: downloaded.path))
}

private final class GuardTemp: @unchecked Sendable {
    let url: URL
    init() throws {
        url = FileManager.default.temporaryDirectory.appendingPathComponent("nexting-guard-\(UUID().uuidString)")
            .resolvingSymlinksInPath()
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    }
    deinit { try? FileManager.default.removeItem(at: url) }

    /// `<home>/Applications/Nexting.app/Contents` with an Info.plist.
    func installedBundleContents() throws -> URL {
        let contents = url.appendingPathComponent("Applications/Nexting.app/Contents")
        try FileManager.default.createDirectory(at: contents, withIntermediateDirectories: true)
        try Data("plist".utf8).write(to: contents.appendingPathComponent("Info.plist"))
        return contents
    }

    func fileSystem() -> RemoteLocalFileSystem {
        let receive = url.appendingPathComponent("Downloads/Nexting")
        return RemoteLocalFileSystem(home: url, defaultReceiveDirectory: { receive }, volumes: { [] }, rootVolumeName: { nil })
    }
}
