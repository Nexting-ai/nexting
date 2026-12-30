import CryptoKit
import Foundation
import Testing

@testable import NextingRemoteProtocol

// MARK: Wire

private let fixedID = UUID(uuidString: "6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11")!

@Test
func v1MessagesStayByteIdentical() throws {
    // Captured from the pre-v2 codec; any drift breaks shipped v1 peers.
    let digest = String(repeating: "a", count: 64)
    let cases: [(RemoteFileMessage, String)] = [
        (.offer(id: fixedID, name: "报告 final.pdf", size: 42, sha256: digest),
            #"{"id":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11","name":"报告 final.pdf","sha256":"\#(digest)","size":42,"type":"offer"}"#),
        (.accept(id: fixedID, offset: 16_384), #"{"id":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11","offset":16384,"type":"accept"}"#),
        (.reject(id: fixedID, reason: .diskFull), #"{"id":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11","reason":"disk_full","type":"reject"}"#),
        (.done(id: fixedID, savedName: "a (2).txt"), #"{"id":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11","savedName":"a (2).txt","type":"done"}"#),
        (.failed(id: fixedID, reason: .hashMismatch), #"{"id":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11","reason":"hash_mismatch","type":"failed"}"#),
        (.cancel(id: fixedID), #"{"id":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11","type":"cancel"}"#),
        (.list(requestId: fixedID, root: .desktop, path: ["Projects", "x"]),
            #"{"path":["Projects","x"],"requestId":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11","root":"desktop","type":"list"}"#),
        (.listing(requestId: fixedID, listing: .init(root: .downloads, path: [], entries: [
            .init(name: "dir", isDirectory: true, size: 0, modifiedMs: 1),
            .init(name: "f.txt", isDirectory: false, size: 9, modifiedMs: 2),
        ], truncated: true)),
            #"{"entries":[{"dir":true,"modifiedMs":1,"name":"dir","size":0},{"dir":false,"modifiedMs":2,"name":"f.txt","size":9}],"path":[],"requestId":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11","root":"downloads","truncated":true,"type":"listing"}"#),
        (.listFailed(requestId: fixedID, reason: .permissionDenied),
            #"{"reason":"permission_denied","requestId":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11","type":"listFailed"}"#),
        (.fetch(id: fixedID, root: .documents, path: ["a.txt"]),
            #"{"id":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11","path":["a.txt"],"root":"documents","type":"fetch"}"#),
        (.reveal(id: fixedID), #"{"id":"6E1A0E43-5D0C-4C1B-9E39-1B5E1D5C1E11","type":"reveal"}"#),
    ]
    for (message, json) in cases {
        let data = try RemoteFileFrameCodec.encode(message)
        #expect(String(decoding: data.dropFirst(), as: UTF8.self) == json)
    }
}

@Test
func v2MessagesRoundTrip() throws {
    let id = UUID(), task = UUID()
    let messages: [RemoteFileMessage] = [
        .ls(requestId: id, path: "", offset: 0),
        .ls(requestId: id, path: "/Users/sample/Movies", offset: 400),
        .lsResult(requestId: id, path: "", entries: [
            .init(name: "Desktop", isDirectory: true, size: 0, modifiedMs: 3, kind: .desktop, target: "/Users/e/Desktop"),
            .init(name: "Macintosh HD", isDirectory: true, size: 0, modifiedMs: 0, kind: .volume, target: "/"),
        ], offset: 0, total: 2),
        .mkdir(requestId: id, path: "/tmp", name: "未命名文件夹"),
        .rename(requestId: id, path: "/tmp", from: "a", to: "b.txt"),
        .delete(requestId: id, paths: ["/tmp/a", "/tmp/b"]),
        .opDone(requestId: id, name: "x"),
        .opDone(requestId: id, name: nil),
        .opFailed(requestId: id, reason: .permissionPending, failedNames: ["a"]),
        .opFailed(requestId: id, reason: .forbidden, failedNames: nil),
        .exists(requestId: id, path: "/tmp", names: ["a", "b"]),
        .existsResult(requestId: id, existing: ["a"]),
        .scan(requestId: id, path: "/tmp/dir", offset: 0),
        .scanResult(requestId: id, items: [
            .init(rel: ["dir"], isDirectory: true, size: 0, modifiedMs: 1),
            .init(rel: ["dir", ".hidden"], isDirectory: false, size: 5, modifiedMs: 2),
        ], offset: 0, total: 2),
        .put(.init(id: id, task: task, dest: "/Users/e/Desktop", rel: ["dir", "a.txt"], isDirectory: false,
            size: 5_000_000_000, modifiedMs: 99, conflict: .overwrite)),
        .put(.init(id: id, task: task, dest: nil, rel: ["empty"], isDirectory: true, size: 0, modifiedMs: 0, conflict: .skip)),
        .get(id: id, task: task, path: "/Users/e/a.mov"),
        .eof(id: id, sha256: String(repeating: "f", count: 64)),
        .pause(id: id),
        .skipped(id: id),
        .hashing(id: id),
        .taskEnd(.init(task: task, direction: .toHost, ok: 3, failed: 1, name: "dir", count: 4, dir: "/Users/e/Desktop")),
    ]
    for message in messages {
        let data = try RemoteFileFrameCodec.encode(message)
        #expect(try RemoteFileFrameCodec.decode(data) == .message(message))
        #expect(message.isV2Only)
    }
    #expect(RemoteFileTransferFailure.normalized("not_resumable") == .notResumable)
    #expect(RemoteFileTransferFailure.normalized("permission_pending") == .permissionPending)
    #expect(RemoteFileTransferFailure.normalized("exists") == .exists)
    #expect(RemoteFileTransferFailure.normalized("forbidden") == .forbidden)
}

@Test
func v2HostileInputsAreRejected() throws {
    func frame(_ json: String) -> Data { Data([0x01]) + Data(json.utf8) }
    let rid = fixedID.uuidString
    let deepRel = Array(repeating: #""d""#, count: 65).joined(separator: ",")
    let hostile = [
        #"{"type":"ls","requestId":"\#(rid)","path":"relative/path","offset":0}"#,
        #"{"type":"ls","requestId":"\#(rid)","path":"/a\u0000b","offset":0}"#,
        #"{"type":"ls","requestId":"\#(rid)","path":"/\#(String(repeating: "a", count: 4_096))","offset":0}"#,
        #"{"type":"ls","requestId":"\#(rid)","path":["Desktop"],"offset":0}"#,
        #"{"type":"mkdir","requestId":"\#(rid)","path":"/tmp","name":".."}"#,
        #"{"type":"mkdir","requestId":"\#(rid)","path":"/tmp","name":"a/b"}"#,
        #"{"type":"mkdir","requestId":"\#(rid)","path":"/tmp","name":""}"#,
        #"{"type":"mkdir","requestId":"\#(rid)","path":"/tmp","name":"\#(String(repeating: "长", count: 86))"}"#,
        #"{"type":"rename","requestId":"\#(rid)","path":"/tmp","from":"a","to":"."}"#,
        #"{"type":"delete","requestId":"\#(rid)","paths":[]}"#,
        #"{"type":"delete","requestId":"\#(rid)","paths":[""]}"#,
        #"{"type":"exists","requestId":"\#(rid)","path":"/tmp","names":["ok","x/y"]}"#,
        #"{"type":"put","id":"\#(rid)","task":"\#(rid)","rel":[],"dir":false,"size":1,"modifiedMs":0}"#,
        #"{"type":"put","id":"\#(rid)","task":"\#(rid)","rel":["..","x"],"dir":false,"size":1,"modifiedMs":0}"#,
        #"{"type":"put","id":"\#(rid)","task":"\#(rid)","rel":["a"],"dir":"/x","size":1,"modifiedMs":0}"#,
        #"{"type":"put","id":"\#(rid)","task":"\#(rid)","dest":"rel","rel":["a"],"dir":false,"size":1,"modifiedMs":0}"#,
        #"{"type":"put","id":"\#(rid)","task":"\#(rid)","rel":[\#(deepRel)],"dir":false,"size":1,"modifiedMs":0}"#,
        #"{"type":"get","id":"\#(rid)","task":"\#(rid)","path":""}"#,
        #"{"type":"eof","id":"\#(rid)","sha256":"XYZ"}"#,
        #"{"type":"scan","requestId":"\#(rid)","path":"/x","offset":-1}"#,
        #"{"type":"taskEnd","task":"\#(rid)","direction":"toHost","ok":1,"failed":0,"name":"n","count":1,"dir":true}"#,
        #"{"type":"taskEnd","task":"\#(rid)","direction":"sideways","ok":1,"failed":0,"name":"n","count":1,"dir":"/x"}"#,
    ]
    for json in hostile {
        #expect(throws: (any Error).self, "\(json.prefix(80))") { try RemoteFileFrameCodec.decode(frame(json)) }
    }
    // Oversized pages and frames.
    let many = (0...400).map { RemoteFileEntry(name: "f\($0)", isDirectory: false, size: 1, modifiedMs: 0) }
    #expect(throws: RemoteWireError.invalidValue) {
        try RemoteFileFrameCodec.encode(.lsResult(requestId: fixedID, path: "/x", entries: many, offset: 0, total: 401))
    }
    let huge = frame(#"{"type":"ls","requestId":"\#(rid)","path":"/","offset":0,"pad":"\#(String(repeating: "x", count: 200_000))"}"#)
    #expect(throws: RemoteWireError.messageTooLarge) { try RemoteFileFrameCodec.decode(huge) }
    // Unknown types and fields from newer peers are ignored.
    #expect(try RemoteFileFrameCodec.decode(frame(#"{"type":"mirror","id":"\#(rid)"}"#)) == .message(.ignored))
    #expect(try RemoteFileFrameCodec.decode(frame(#"{"type":"pause","id":"\#(rid)","future":1}"#)) == .message(.pause(id: fixedID)))
    // v2 sizes are bounded far below UInt64 overflow (4 EiB).
    let put = RemoteFilePut(id: fixedID, task: fixedID, dest: "/x", rel: ["big"], isDirectory: false,
        size: RemoteFileTransferLimits.maximumV2FileBytes, modifiedMs: 0, conflict: .keepBoth)
    #expect(try RemoteFileFrameCodec.decode(RemoteFileFrameCodec.encode(.put(put))) == .message(.put(put)))
    let hugePut = RemoteFilePut(id: fixedID, task: fixedID, dest: "/x", rel: ["big"], isDirectory: false,
        size: UInt64.max, modifiedMs: 0, conflict: .keepBoth)
    #expect(throws: RemoteWireError.invalidValue) { try RemoteFileFrameCodec.encode(.put(hugePut)) }
    #expect(throws: (any Error).self) {
        try RemoteFileFrameCodec.decode(frame(#"{"type":"put","id":"\#(rid)","task":"\#(rid)","rel":["a"],"dir":false,"size":18446744073709551615,"modifiedMs":0}"#))
    }
}

@Test
func negotiationPicksV2OnlyWhenBothSidesSupportIt() {
    #expect(RemoteFileTransferCapability.hostSupportsV2(hostFeatures: ["file.transfer.v1", "file.transfer.v2"]))
    #expect(!RemoteFileTransferCapability.hostSupportsV2(hostFeatures: ["file.transfer.v1"]))
    #expect(RemoteFileTransferCapability.negotiatedVersion(hostFeatures: ["file.transfer.v2"]) == .v2)
    #expect(RemoteFileTransferCapability.negotiatedVersion(hostFeatures: ["file.transfer.v1"]) == .v1)
    #expect(RemoteFileTransferCapability.negotiatedVersion(hostFeatures: ["file.transfer.v2"], controllerSupportsV2: false) == .v1)
    #expect(RemoteFileTransferCapabilities.v1.maxFileBytes == RemoteFileTransferLimits.maximumFileBytes)
    #expect(!RemoteFileTransferCapabilities.v1.canPause && RemoteFileTransferCapabilities.v2.canSendFolders)
    #expect(RemoteFilePath.parent(of: "/Users/sample") == "/Users")
    #expect(RemoteFilePath.parent(of: "/Users") == "/")
    #expect(RemoteFilePath.parent(of: "/") == "")
}

// MARK: File system service

@Test
func virtualRootListsFoldersVolumesAndSkipsTheRest() throws {
    let root = try V2Temp()
    let home = root.url.appendingPathComponent("home")
    for folder in ["Desktop", "Downloads", "Documents", "Music"] {
        try FileManager.default.createDirectory(at: home.appendingPathComponent(folder), withIntermediateDirectories: true)
    }
    let external = root.url.appendingPathComponent("USB")
    let readOnly = root.url.appendingPathComponent("CD")
    try FileManager.default.createDirectory(at: external, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: readOnly, withIntermediateDirectories: true)
    let fs = RemoteLocalFileSystem(
        home: home, defaultReceiveDirectory: { home },
        volumes: {
            [
                .init(url: URL(fileURLWithPath: "/"), name: "Root", isReadOnly: false),
                .init(url: URL(fileURLWithPath: "/System/Volumes/Data"), name: "Data", isReadOnly: false),
                .init(url: external, name: "USB", isReadOnly: false),
                .init(url: external, name: "USB again", isReadOnly: false),
                .init(url: readOnly, name: "CD", isReadOnly: true),
                .init(url: root.url.appendingPathComponent("gone"), name: "Gone", isReadOnly: false),
            ]
        },
        rootVolumeName: { nil })
    let page = try fs.list(path: "", offset: 0)
    #expect(page.entries.map(\.name) == ["Desktop", "Downloads", "Documents", "Music", "Macintosh HD", "USB"])
    #expect(page.entries.map(\.kind) == [.desktop, .downloads, .documents, .music, .volume, .volume])
    #expect(page.entries[4].target == "/")
    #expect(page.total == 6)
    #expect(throws: RemoteFileTransferFailure.forbidden) { try fs.makeDirectory(in: "", name: "x") }
    #expect(throws: RemoteFileTransferFailure.forbidden) { try fs.receiveDirectory(dest: "", rel: ["a"]) }
    #expect(throws: RemoteFileTransferFailure.forbidden) { try fs.existingNames(in: "", names: ["a"]) }
    // Root items themselves are never deleted.
    #expect(throws: RemoteFileOperationError(reason: .forbidden, failedNames: ["Desktop"])) {
        try fs.delete(paths: [home.appendingPathComponent("Desktop").path])
    }
}

@Test
func listingPagesFoldersFirstAndHidesDotFiles() throws {
    let root = try V2Temp()
    let dir = root.url.appendingPathComponent("big")
    try FileManager.default.createDirectory(at: dir.appendingPathComponent("zzz-folder"), withIntermediateDirectories: true)
    for index in 0..<450 { try Data([1]).write(to: dir.appendingPathComponent(String(format: "f%03d.txt", index))) }
    try Data("s".utf8).write(to: dir.appendingPathComponent(".secret"))
    let fs = root.fileSystem()
    let first = try fs.list(path: dir.path, offset: 0)
    #expect(first.total == 451)
    #expect(first.entries.count == 400)
    #expect(first.entries.first?.name == "zzz-folder")
    #expect(first.entries.first?.isDirectory == true)
    #expect(first.entries[1].name == "f000.txt")
    let second = try fs.list(path: dir.path, offset: try #require(first.nextOffset))
    #expect(second.entries.count == 51)
    #expect(second.nextOffset == nil)
    #expect(!(first.entries + second.entries).contains { $0.name.hasPrefix(".") })
    #expect(throws: RemoteFileTransferFailure.notFound) { try fs.list(path: dir.path + "/missing", offset: 0) }
    #expect(throws: RemoteFileTransferFailure.forbidden) { try fs.list(path: dir.path + "/../big", offset: 0) }
}

@Test
func mutationsFollowSpecRules() throws {
    let root = try V2Temp()
    let dir = root.url.appendingPathComponent("work")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let fs = root.fileSystem()
    #expect(try fs.makeDirectory(in: dir.path, name: "未命名文件夹") == "未命名文件夹")
    #expect(throws: RemoteFileTransferFailure.exists) { try fs.makeDirectory(in: dir.path, name: "未命名文件夹") }
    try Data("a".utf8).write(to: dir.appendingPathComponent("a.txt"))
    try Data("b".utf8).write(to: dir.appendingPathComponent("b.txt"))
    #expect(throws: RemoteFileTransferFailure.exists) { try fs.rename(in: dir.path, from: "a.txt", to: "b.txt") }
    try fs.rename(in: dir.path, from: "a.txt", to: "c.txt")
    #expect(try fs.existingNames(in: dir.path, names: ["a.txt", "c.txt", "b.txt", "nope"]) == ["c.txt", "b.txt"])
    #expect(throws: RemoteFileTransferFailure.notFound) { try fs.rename(in: dir.path, from: "zz", to: "yy") }
    // Recursive, permanent, per-item failures reported.
    try Data("x".utf8).write(to: dir.appendingPathComponent("未命名文件夹/inner.txt"))
    #expect(throws: RemoteFileOperationError(reason: .notFound, failedNames: ["ghost"])) {
        try fs.delete(paths: [dir.appendingPathComponent("未命名文件夹").path, dir.appendingPathComponent("ghost").path])
    }
    #expect(!FileManager.default.fileExists(atPath: dir.appendingPathComponent("未命名文件夹").path))
}

@Test
func scanIsRecursiveWithoutFollowingSymlinks() throws {
    let root = try V2Temp()
    let dir = root.url.appendingPathComponent("Project")
    try FileManager.default.createDirectory(at: dir.appendingPathComponent("src/deep"), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: dir.appendingPathComponent("empty"), withIntermediateDirectories: true)
    try Data("1".utf8).write(to: dir.appendingPathComponent("src/deep/a.swift"))
    try Data("22".utf8).write(to: dir.appendingPathComponent(".env"))
    try Data("p".utf8).write(to: dir.appendingPathComponent(".nexting-\(UUID().uuidString).part"))
    try FileManager.default.createSymbolicLink(
        at: dir.appendingPathComponent("link"), withDestinationURL: root.url)
    let fs = root.fileSystem()
    let page = try fs.scan(path: dir.path, offset: 0)
    let rels = Set(page.items.map { $0.rel.joined(separator: "/") })
    #expect(page.items.first?.rel == ["Project"])
    #expect(rels == ["Project", "Project/src", "Project/src/deep", "Project/src/deep/a.swift", "Project/empty", "Project/.env"])
    #expect(page.items.first { $0.rel.last == ".env" }?.size == 2)
    let single = try fs.scan(path: dir.appendingPathComponent(".env").path, offset: 0)
    #expect(single.items.map(\.rel) == [[".env"]])
}

@Test
func receiveDirectoryRejectsSymlinkEscapes() throws {
    let root = try V2Temp()
    let dest = root.url.appendingPathComponent("dest")
    let outside = root.url.appendingPathComponent("outside")
    try FileManager.default.createDirectory(at: dest, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(at: dest.appendingPathComponent("evil"), withDestinationURL: outside)
    let fs = root.fileSystem()
    #expect(throws: RemoteFileTransferFailure.forbidden) { try fs.receiveDirectory(dest: dest.path, rel: ["evil", "x.txt"]) }
    let made = try fs.receiveDirectory(dest: dest.path, rel: ["a", "b", "c.txt"])
    #expect(made.lastPathComponent == "b")
    #expect(throws: RemoteFileTransferFailure.forbidden) { try fs.receiveDirectory(dest: dest.path + "/../outside", rel: ["x"]) }
    // No destination → the configurable default directory (created on demand).
    let fallback = try fs.receiveDirectory(dest: nil, rel: ["x"])
    #expect(fallback.lastPathComponent == "Nexting")
}

@Test
func permissionFailuresMapToDeniedOrPending() throws {
    #expect(RemoteFilePermissionProbe.classify(.permissionDenied, elapsed: 0.1) == .permissionDenied)
    #expect(RemoteFilePermissionProbe.classify(.permissionDenied, elapsed: 2.5) == .permissionPending)
    #expect(RemoteFilePermissionProbe.classify(.notFound, elapsed: 9) == .notFound)
    var times = [Date(timeIntervalSince1970: 0), Date(timeIntervalSince1970: 3)]
    #expect(throws: RemoteFileTransferFailure.permissionPending) {
        try RemoteFilePermissionProbe.measure(now: { times.removeFirst() }) { () throws -> Int in
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(EACCES))
        }
    }
    let root = try V2Temp()
    let locked = root.url.appendingPathComponent("locked")
    try FileManager.default.createDirectory(at: locked, withIntermediateDirectories: true)
    try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: locked.path)
    defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: locked.path) }
    #expect(throws: RemoteFileTransferFailure.permissionDenied) { try root.fileSystem().list(path: locked.path, offset: 0) }
}

// MARK: Engine (v2 ↔ v2)

@Test
func uploadsFileAndFolderWithEmptyDirectory() async throws {
    let pair = try V2Pair()
    await pair.attach()
    let file = try pair.local("photo.jpg", bytes: v2Random(70_000))
    let folder = pair.localRoot.appendingPathComponent("Album")
    try FileManager.default.createDirectory(at: folder.appendingPathComponent("raw/empty"), withIntermediateDirectories: true)
    try v2Random(40_000).write(to: folder.appendingPathComponent("raw/b.dng"))
    try Data("h".utf8).write(to: folder.appendingPathComponent(".hidden"))
    let ids = await pair.controller.upload([
        .init(localURL: file, remoteDirectory: pair.hostDesktop.path),
        .init(localURL: folder, remoteDirectory: pair.hostDesktop.path),
    ])
    let fileTask = try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }
    let folderTask = try await v2Wait(pair.controller, ids[1]) { $0.state.isTerminal }
    #expect(fileTask.state == .done)
    #expect(fileTask.doneFileCount == 1)
    #expect(folderTask.state == .done)
    #expect(folderTask.fileCount == 2)
    #expect(folderTask.doneFileCount == 2)
    #expect(folderTask.totalBytes == 40_001)
    #expect(try Data(contentsOf: pair.hostDesktop.appendingPathComponent("photo.jpg")) == Data(contentsOf: file))
    #expect(try Data(contentsOf: pair.hostDesktop.appendingPathComponent("Album/raw/b.dng")).count == 40_000)
    #expect(FileManager.default.fileExists(atPath: pair.hostDesktop.appendingPathComponent("Album/raw/empty").path))
    #expect(FileManager.default.fileExists(atPath: pair.hostDesktop.appendingPathComponent("Album/.hidden").path))
    #expect(pair.leftoverParts(in: pair.hostDesktop).isEmpty)
    let ends = try await v2Eventually { pair.taskEnds.values.count == 2 ? pair.taskEnds.values : nil }
    #expect(ends.contains { $0.direction == .toHost && $0.ok == 2 && $0.count == 2 && $0.name == "Album" })
    #expect(await pair.controller.completedFileCount() == 3)
}

@Test
func phoneUploadFromVirtualRootLandsInHostDefaultDirectory() async throws {
    let pair = try V2Pair()
    await pair.attach()
    let file = try pair.local("note.txt", bytes: Data("new".utf8))
    try Data("old".utf8).write(to: pair.receiveDirectory.appendingPathComponent("note.txt"))
    let folder = pair.localRoot.appendingPathComponent("Trip")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try Data("1".utf8).write(to: folder.appendingPathComponent("1.png"))
    // An existing same-named folder is merged; its files are never clobbered.
    try FileManager.default.createDirectory(at: pair.receiveDirectory.appendingPathComponent("Trip"), withIntermediateDirectories: true)
    try Data("keep".utf8).write(to: pair.receiveDirectory.appendingPathComponent("Trip/1.png"))
    let ids = await pair.controller.upload([
        .receiverDefault(localURL: file),
        .receiverDefault(localURL: folder),
    ])
    let fileTask = try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }
    let folderTask = try await v2Wait(pair.controller, ids[1]) { $0.state.isTerminal }
    #expect(fileTask.state == .done)
    #expect(fileTask.name == "note (2).txt")
    #expect(fileTask.destination.path == "")
    #expect(folderTask.state == .done)
    #expect(try String(contentsOf: pair.receiveDirectory.appendingPathComponent("note.txt"), encoding: .utf8) == "old")
    #expect(try String(contentsOf: pair.receiveDirectory.appendingPathComponent("Trip/1.png"), encoding: .utf8) == "keep")
    #expect(try String(contentsOf: pair.receiveDirectory.appendingPathComponent("Trip/1 (2).png"), encoding: .utf8) == "1")
    // A plain empty destination is still the virtual root and refused.
    let refused = await pair.controller.upload([.init(localURL: file, remoteDirectory: "")])
    #expect(try await v2Wait(pair.controller, refused[0]) { $0.state.isTerminal }.state == .failed(.forbidden))
}

@Test
func downloadsFileAndFolder() async throws {
    let pair = try V2Pair()
    await pair.attach()
    let bytes = v2Random(90_000)
    try bytes.write(to: pair.hostDesktop.appendingPathComponent("plan.key"))
    let folder = pair.hostDesktop.appendingPathComponent("Docs")
    try FileManager.default.createDirectory(at: folder.appendingPathComponent("blank"), withIntermediateDirectories: true)
    try v2Random(20_000).write(to: folder.appendingPathComponent("x.pdf"))
    let into = pair.localRoot.appendingPathComponent("Downloads")
    try FileManager.default.createDirectory(at: into, withIntermediateDirectories: true)

    let listing = try await pair.controller.list(path: pair.hostDesktop.path)
    #expect(listing.entries.map(\.name) == ["Docs", "plan.key"])
    let ids = await pair.controller.download([
        .init(remotePath: pair.hostDesktop.appendingPathComponent("plan.key").path, isDirectory: false,
            size: 90_000, modifiedMs: listing.entries[1].modifiedMs, localDirectory: into),
        .init(remotePath: folder.path, isDirectory: true, localDirectory: into),
    ])
    let file = try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }
    let dir = try await v2Wait(pair.controller, ids[1]) { $0.state.isTerminal }
    #expect(file.state == .done)
    #expect(try Data(contentsOf: try #require(file.savedLocalURL)) == bytes)
    #expect(dir.state == .done)
    #expect(dir.savedLocalURL?.lastPathComponent == "Docs")
    #expect(try Data(contentsOf: into.appendingPathComponent("Docs/x.pdf")).count == 20_000)
    #expect(FileManager.default.fileExists(atPath: into.appendingPathComponent("Docs/blank").path))
    let ends = try await v2Eventually { pair.taskEnds.values.count == 2 ? pair.taskEnds.values : nil }
    #expect(ends.allSatisfy { $0.direction == .fromHost && $0.dir == pair.hostDesktop.path })
}

@Test
func browsingOperationsRoundTrip() async throws {
    let pair = try V2Pair()
    await pair.attach()
    let root = try await pair.controller.list(path: "")
    #expect(root.entries.contains { $0.kind == .desktop && $0.target == pair.hostDesktop.path })
    #expect(await pair.controller.parentPath(of: pair.hostDesktop.path) == "")
    let name = try await pair.controller.makeDirectory(in: pair.hostDesktop.path, name: "未命名文件夹")
    #expect(name == "未命名文件夹")
    await #expect(throws: RemoteFileTransferFailure.exists) {
        try await pair.controller.makeDirectory(in: pair.hostDesktop.path, name: "未命名文件夹")
    }
    try await pair.controller.rename(in: pair.hostDesktop.path, from: "未命名文件夹", to: "Renamed")
    #expect(try await pair.controller.existingNames(in: pair.hostDesktop.path, names: ["Renamed", "x"]) == ["Renamed"])
    try await pair.controller.delete(paths: [pair.hostDesktop.appendingPathComponent("Renamed").path])
    #expect(try await pair.controller.listAll(path: pair.hostDesktop.path).isEmpty)
    await #expect(throws: RemoteFileTransferFailure.forbidden) {
        try await pair.controller.makeDirectory(in: "", name: "x")
    }
}

@Test
func conflictPoliciesApplyOnTheReceiver() async throws {
    let pair = try V2Pair()
    await pair.attach()
    let target = pair.hostDesktop.appendingPathComponent("a.txt")
    try Data("old".utf8).write(to: target)
    let source = try pair.local("a.txt", bytes: Data("new".utf8))
    let skip = await pair.controller.upload([.init(localURL: source, remoteDirectory: pair.hostDesktop.path, conflict: .skip)])
    let skipped = try await v2Wait(pair.controller, skip[0]) { $0.state.isTerminal }
    #expect(skipped.state == .done)
    #expect(skipped.skippedFileCount == 1)
    #expect(pair.savedFiles.values.isEmpty)
    #expect(try String(contentsOf: target, encoding: .utf8) == "old")

    let keep = await pair.controller.upload([.init(localURL: source, remoteDirectory: pair.hostDesktop.path, conflict: .keepBoth)])
    let kept = try await v2Wait(pair.controller, keep[0]) { $0.state.isTerminal }
    #expect(kept.name == "a (2).txt")
    let actualCopy = pair.hostDesktop.resolvingSymlinksInPath().appendingPathComponent("a (2).txt")
    #expect(pair.savedFiles.values.map(\.path) == [actualCopy.path])
    #expect(try String(contentsOf: pair.hostDesktop.appendingPathComponent("a (2).txt"), encoding: .utf8) == "new")

    let over = await pair.controller.upload([.init(localURL: source, remoteDirectory: pair.hostDesktop.path, conflict: .overwrite)])
    #expect(try await v2Wait(pair.controller, over[0]) { $0.state.isTerminal }.state == .done)
    #expect(try String(contentsOf: target, encoding: .utf8) == "new")

    // Folder keepBoth renames the top level; files inside follow it.
    let folder = pair.localRoot.appendingPathComponent("Pics")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try Data("1".utf8).write(to: folder.appendingPathComponent("1.png"))
    try FileManager.default.createDirectory(at: pair.hostDesktop.appendingPathComponent("Pics"), withIntermediateDirectories: true)
    let both = await pair.controller.upload([.init(localURL: folder, remoteDirectory: pair.hostDesktop.path, conflict: .keepBoth)])
    let renamed = try await v2Wait(pair.controller, both[0]) { $0.state.isTerminal }
    #expect(renamed.name == "Pics (2)")
    // Folder contents must not open a Finder window for each nested file.
    #expect(pair.savedFiles.values.map(\.lastPathComponent) == ["a (2).txt", "a.txt"])
    #expect(FileManager.default.fileExists(atPath: pair.hostDesktop.appendingPathComponent("Pics (2)/1.png").path))
}

@Test
func pauseAndResumeMidFileReseedsHashes() async throws {
    let pair = try V2Pair()
    pair.link.chunkDelay = .milliseconds(2)
    await pair.attach()
    let bytes = v2Random(RemoteFileTransferLimits.chunkBytes * 60 + 77)
    let source = try pair.local("movie.mov", bytes: bytes)
    let ids = await pair.controller.upload([.init(localURL: source, remoteDirectory: pair.hostDesktop.path)])
    _ = try await v2Wait(pair.controller, ids[0]) { $0.transferredBytes > UInt64(RemoteFileTransferLimits.chunkBytes * 10) }
    await pair.controller.pause(ids[0])
    #expect(await pair.controller.tasks()[0].state == .paused)
    try await Task.sleep(for: .milliseconds(100))
    #expect(pair.leftoverParts(in: pair.hostDesktop).count == 1, "partial kept while paused")
    pair.link.chunkDelay = nil
    await pair.controller.resume(ids[0])
    let task = try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }
    #expect(task.state == .done)
    #expect(try Data(contentsOf: pair.hostDesktop.appendingPathComponent("movie.mov")) == bytes)
    #expect(pair.link.maxAcceptOffset > 0, "resumed from the stored partial")
    #expect(pair.leftoverParts(in: pair.hostDesktop).isEmpty)
}

@Test
func downloadPauseResumesFromTheLocalPartial() async throws {
    let pair = try V2Pair()
    pair.link.chunkDelay = .milliseconds(2)
    await pair.attach()
    let bytes = v2Random(RemoteFileTransferLimits.chunkBytes * 50 + 5)
    let remote = pair.hostDesktop.appendingPathComponent("clip.mp4")
    try bytes.write(to: remote)
    let into = pair.localRoot.appendingPathComponent("In")
    try FileManager.default.createDirectory(at: into, withIntermediateDirectories: true)
    let ids = await pair.controller.download([.init(remotePath: remote.path, isDirectory: false, localDirectory: into)])
    _ = try await v2Wait(pair.controller, ids[0]) { $0.transferredBytes > UInt64(RemoteFileTransferLimits.chunkBytes * 8) }
    await pair.controller.pause(ids[0])
    try await Task.sleep(for: .milliseconds(100))
    #expect(pair.leftoverParts(in: into).count == 1)
    pair.link.chunkDelay = nil
    await pair.controller.resume(ids[0])
    let task = try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }
    #expect(task.state == .done)
    #expect(try Data(contentsOf: into.appendingPathComponent("clip.mp4")) == bytes)
    #expect(pair.link.maxAcceptOffset > 0)
    #expect(pair.leftoverParts(in: into).isEmpty)

    // A host file that changed while paused cannot resume.
    let second = await pair.controller.download([.init(remotePath: remote.path, isDirectory: false, localDirectory: into)])
    pair.link.chunkDelay = .milliseconds(2)
    _ = try await v2Wait(pair.controller, second[0]) { $0.transferredBytes > 0 && $0.state == .transferring }
    await pair.controller.pause(second[0])
    try (bytes + Data("x".utf8)).write(to: remote)
    pair.link.chunkDelay = nil
    await pair.controller.resume(second[0])
    #expect(try await v2Wait(pair.controller, second[0]) { $0.state.isTerminal }.state == .failed(.notResumable))
    #expect(pair.leftoverParts(in: into).isEmpty)
}

@Test
func changedSourceFailsWithNotResumable() async throws {
    let pair = try V2Pair()
    pair.link.chunkDelay = .milliseconds(2)
    await pair.attach()
    let source = try pair.local("doc.bin", bytes: v2Random(RemoteFileTransferLimits.chunkBytes * 40))
    let ids = await pair.controller.upload([.init(localURL: source, remoteDirectory: pair.hostDesktop.path)])
    _ = try await v2Wait(pair.controller, ids[0]) { $0.transferredBytes > 0 && $0.state == .transferring }
    await pair.controller.pause(ids[0])
    let handle = try FileHandle(forWritingTo: source)
    try handle.seekToEnd()
    try handle.write(contentsOf: Data("more".utf8))
    try handle.close()
    pair.link.chunkDelay = nil
    await pair.controller.resume(ids[0])
    let task = try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }
    #expect(task.state == .failed(.notResumable))
    try await Task.sleep(for: .milliseconds(100))
    #expect(pair.leftoverParts(in: pair.hostDesktop).isEmpty, "receiver dropped the stale partial")
    // Retry = from the start with the new attributes.
    await pair.controller.retry(ids[0])
    #expect(try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }.state == .done)
}

@Test
func cancelDeletesTheReceiverPartial() async throws {
    let pair = try V2Pair()
    pair.link.chunkDelay = .milliseconds(3)
    await pair.attach()
    let source = try pair.local("slow.bin", bytes: v2Random(RemoteFileTransferLimits.chunkBytes * 50))
    let ids = await pair.controller.upload([.init(localURL: source, remoteDirectory: pair.hostDesktop.path)])
    _ = try await v2Wait(pair.controller, ids[0]) { $0.transferredBytes > 0 && $0.state == .transferring }
    #expect(pair.leftoverParts(in: pair.hostDesktop).count == 1)
    await pair.controller.cancel(ids[0])
    #expect(await pair.controller.tasks()[0].state == .cancelled)
    _ = try await v2Eventually { pair.leftoverParts(in: pair.hostDesktop).isEmpty ? true : nil }
    #expect(FileManager.default.fileExists(atPath: source.path))
    await pair.controller.remove(ids[0])
    #expect(await pair.controller.tasks().isEmpty)
    #expect(pair.taskEnds.values.isEmpty, "cancelled tasks never notify")
}

@Test
func atMostTwoTasksRunPerDirection() async throws {
    let recorder = V2Recorder()
    let pair = try V2Pair(onChange: { recorder.record($0) })
    pair.link.chunkDelay = .milliseconds(1)
    await pair.attach()
    let sources = try (0..<4).map { try pair.local("f\($0).bin", bytes: v2Random(RemoteFileTransferLimits.chunkBytes * 12)) }
    let ids = await pair.controller.upload(sources.map { .init(localURL: $0, remoteDirectory: pair.hostDesktop.path) })
    for id in ids { #expect(try await v2Wait(pair.controller, id) { $0.state.isTerminal }.state == .done) }
    #expect(recorder.maxActive <= 2)
    #expect(recorder.maxActive == 2)
    #expect(recorder.sawWaitingWhileTwoActive)
}

@Test
func linkLossWaitsAndResumesOnReattach() async throws {
    let pair = try V2Pair()
    pair.link.failAfterChunks = 5
    await pair.attach()
    let bytes = v2Random(RemoteFileTransferLimits.chunkBytes * 20 + 9)
    let source = try pair.local("big.iso", bytes: bytes)
    let ids = await pair.controller.upload([.init(localURL: source, remoteDirectory: pair.hostDesktop.path)])
    let waiting = try await v2Wait(pair.controller, ids[0]) { $0.state == .waiting && $0.transferredBytes > 0 }
    #expect(waiting.transferredBytes > 0)
    // The sender queues chunks asynchronously. Require actual receiver progress
    // before disconnecting so this exercises a resume, even on a loaded host.
    let deadline = ContinuousClock.now + .seconds(5)
    while true {
        if let part = pair.leftoverParts(in: pair.hostDesktop).first,
           let size = try? pair.hostDesktop.appendingPathComponent(part)
               .resourceValues(forKeys: [.fileSizeKey]).fileSize, size > 0 { break }
        guard ContinuousClock.now < deadline else { throw V2WaitTimeout() }
        try await Task.sleep(for: .milliseconds(5))
    }
    await pair.host.detach()
    pair.link.failAfterChunks = nil
    // A reconnect builds a fresh host engine over the same partial store.
    pair.rebuildHost()
    await pair.attach()
    let task = try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }
    #expect(task.state == .done)
    #expect(try Data(contentsOf: pair.hostDesktop.appendingPathComponent("big.iso")) == bytes)
    #expect(pair.link.maxAcceptOffset > 0)
}

@Test
func v2ReceiverRejectsWhenDiskIsFull() async throws {
    let pair = try V2Pair(hostCapacity: 1_000)
    await pair.attach()
    let source = try pair.local("a.txt", bytes: v2Random(10))
    let ids = await pair.controller.upload([.init(localURL: source, remoteDirectory: pair.hostDesktop.path)])
    #expect(try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }.state == .failed(.diskFull))
    #expect(pair.savedFiles.values.isEmpty)
}

@Test
func snapshotRoundTripsAndRestoredTasksResume() async throws {
    let pair = try V2Pair()
    pair.link.chunkDelay = .milliseconds(2)
    await pair.attach()
    let bytes = v2Random(RemoteFileTransferLimits.chunkBytes * 40)
    let source = try pair.local("keep.bin", bytes: bytes)
    let ids = await pair.controller.upload([.init(localURL: source, remoteDirectory: pair.hostDesktop.path)])
    _ = try await v2Wait(pair.controller, ids[0]) { $0.transferredBytes > UInt64(RemoteFileTransferLimits.chunkBytes * 5) }
    await pair.controller.close()
    let snapshot = await pair.controller.snapshot()
    #expect(snapshot.tasks.first?.state == .paused)
    let decoded = try RemoteFileTaskSnapshot.decode(try snapshot.encoded())
    #expect(decoded == snapshot)

    pair.link.chunkDelay = nil
    pair.rebuildController()
    pair.rebuildHost()
    await pair.controller.restore(decoded)
    await pair.attach()
    #expect(await pair.controller.tasks().first?.state == .paused)
    await pair.controller.resume(ids[0])
    #expect(try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }.state == .done)
    #expect(try Data(contentsOf: pair.hostDesktop.appendingPathComponent("keep.bin")) == bytes)
    #expect(pair.link.maxAcceptOffset > 0)
}

// MARK: Compatibility

@Test
func v2ControllerDegradesAgainstV1Host() async throws {
    let root = try V2Temp()
    let hostHome = root.url.appendingPathComponent("host")
    let desktop = hostHome.appendingPathComponent("Desktop")
    let received = hostHome.appendingPathComponent("Downloads/Nexting")
    try FileManager.default.createDirectory(at: desktop, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: received, withIntermediateDirectories: true)
    try Data("remote".utf8).write(to: desktop.appendingPathComponent("r.txt"))
    let host = RemoteFileTransferEngine(
        role: .host(browser: RemoteFileSystemBrowser(roots: [.desktop: desktop, .downloads: hostHome.appendingPathComponent("Downloads")]),
            reveal: { _ in }),
        storage: .init(destination: received, partials: received.appendingPathComponent(".nexting-partial"),
            availableCapacity: { _ in nil }))
    let localDir = root.url.appendingPathComponent("local")
    try FileManager.default.createDirectory(at: localDir, withIntermediateDirectories: true)
    let legacy = RemoteFileTransferEngine(
        role: .controller,
        storage: .init(destination: root.url.appendingPathComponent("staging"), partials: root.url.appendingPathComponent("staging-p"),
            availableCapacity: { _ in nil }))
    let controller = RemoteFileTaskEngine(
        role: .controller, protocolVersion: .v1, fileSystem: root.fileSystem(), partials: root.url.appendingPathComponent("idx"),
        legacy: legacy, configuration: .testing)
    #expect(controller.capabilities == .v1)
    await host.attach { data in controller.receive(data) }
    await controller.attach { data in host.receive(data) }

    let roots = try await controller.list(path: "")
    #expect(roots.entries.compactMap(\.target) == ["/downloads", "/desktop", "/documents"])
    let entries = try await controller.list(path: "/desktop")
    #expect(entries.entries.map(\.name) == ["r.txt"])
    #expect(await controller.parentPath(of: "/desktop") == "")
    await #expect(throws: RemoteFileTransferFailure.unsupported) { try await controller.makeDirectory(in: "/desktop", name: "x") }

    let upload = try root.write("up.txt", Data("hello".utf8))
    let folder = root.url.appendingPathComponent("folder")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let up = await controller.upload([.init(localURL: upload, remoteDirectory: "/ignored"), .init(localURL: folder, remoteDirectory: "/x")])
    #expect(try await v2Wait(controller, up[0]) { $0.state.isTerminal }.state == .done)
    #expect(try await v2Wait(controller, up[1]) { $0.state.isTerminal }.state == .failed(.unsupported))
    #expect(try String(contentsOf: received.appendingPathComponent("up.txt"), encoding: .utf8) == "hello")

    let down = await controller.download([.init(remotePath: "/desktop/r.txt", isDirectory: false, size: 6, localDirectory: localDir)])
    let task = try await v2Wait(controller, down[0]) { $0.state.isTerminal }
    #expect(task.state == .done)
    #expect(try String(contentsOf: localDir.appendingPathComponent("r.txt"), encoding: .utf8) == "remote")
    await controller.pause(down[0])
}

@Test
func v1ControllerStillWorksAgainstV2Host() async throws {
    let pair = try V2Pair()
    let controller = RemoteFileTransferEngine(
        role: .controller,
        storage: .init(destination: pair.root.url.appendingPathComponent("phone"), partials: pair.root.url.appendingPathComponent("phone-p"),
            availableCapacity: { _ in nil }),
        acceptTimeout: .seconds(5), verifyTimeout: .seconds(5), fetchTimeout: .seconds(5), listTimeout: .seconds(5))
    let host = pair.host!
    await host.attach { data in controller.receive(data) }
    await controller.attach { data in host.receive(data) }
    let source = try pair.local("old.txt", bytes: Data("v1".utf8))
    let ids = await controller.send([.init(url: source, name: "old.txt", removeAfterTransfer: false)])
    var item: RemoteFileTransferItem?
    for _ in 0..<1_000 {
        item = await controller.items().first { $0.id == ids[0] && $0.state.isTerminal }
        if item != nil { break }
        try await Task.sleep(for: .milliseconds(5))
    }
    #expect(item?.state == .done)
    #expect(try String(contentsOf: pair.receiveDirectory.appendingPathComponent("old.txt"), encoding: .utf8) == "v1")
    try Data("d".utf8).write(to: pair.hostDesktop.appendingPathComponent("d.txt"))
    let listing = try await controller.list(root: .desktop, path: [])
    #expect(listing.entries.map(\.name) == ["d.txt"])
}

// MARK: Review regressions

@Test
func peerFailureMidUploadEndsTaskAndFreesTheSlot() async throws {
    let pair = try V2Pair(configure: { $0.maximumRunningTasksPerDirection = 1 })
    pair.link.chunkDelay = .milliseconds(3)
    await pair.attach()
    let source = try pair.local("big.bin", bytes: v2Random(RemoteFileTransferLimits.chunkBytes * 80))
    let next = try pair.local("next.txt", bytes: Data("n".utf8))
    let ids = await pair.controller.upload([
        .init(localURL: source, remoteDirectory: pair.hostDesktop.path),
        .init(localURL: next, remoteDirectory: pair.hostDesktop.path),
    ])
    let running = try await v2Wait(pair.controller, ids[0]) { $0.transferredBytes > 0 && $0.state == .transferring }
    let fileID = try #require(running.files.first?.id)
    // The host reports a mid-stream failure (e.g. its disk filled up).
    pair.controller.receive(try RemoteFileFrameCodec.encode(.failed(id: fileID, reason: .diskFull)))
    let failed = try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }
    #expect(failed.state == .failed(.diskFull))
    pair.link.chunkDelay = nil
    #expect(try await v2Wait(pair.controller, ids[1]) { $0.state.isTerminal }.state == .done, "slot released")
}

@Test
func peerCancelMidUploadCancelsTheTask() async throws {
    let pair = try V2Pair(configure: { $0.maximumRunningTasksPerDirection = 1 })
    pair.link.chunkDelay = .milliseconds(3)
    await pair.attach()
    let source = try pair.local("big.bin", bytes: v2Random(RemoteFileTransferLimits.chunkBytes * 80))
    let next = try pair.local("next.txt", bytes: Data("n".utf8))
    let ids = await pair.controller.upload([
        .init(localURL: source, remoteDirectory: pair.hostDesktop.path),
        .init(localURL: next, remoteDirectory: pair.hostDesktop.path),
    ])
    let running = try await v2Wait(pair.controller, ids[0]) { $0.transferredBytes > 0 && $0.state == .transferring }
    pair.controller.receive(try RemoteFileFrameCodec.encode(.cancel(id: try #require(running.files.first?.id))))
    #expect(try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }.state == .cancelled)
    pair.link.chunkDelay = nil
    #expect(try await v2Wait(pair.controller, ids[1]) { $0.state.isTerminal }.state == .done)
}

@Test
func filePresentationNeedsVerifiedBytesAndNeverRepeatsForReplayedPut() async throws {
    let pair = try V2Pair()
    let frames = V2Frames()
    await pair.host.attach { frames.append($0) }
    let task = UUID()
    pair.host.receive(try RemoteFileFrameCodec.encode(.taskEnd(.init(
        task: task, direction: .toHost, ok: 1, failed: 0, name: "untrusted.png", count: 1, dir: "/tmp"
    ))))
    let body = Data("image".utf8)
    let digest = SHA256.hash(data: body).map { String(format: "%02x", $0) }.joined()
    for valid in [false, true] {
        let id = UUID()
        let put = try RemoteFileFrameCodec.encode(.put(.init(
            id: id, task: task, dest: pair.hostDesktop.path, rel: ["Shot.png"], isDirectory: false,
            size: UInt64(body.count), modifiedMs: 1, conflict: .keepBoth)))
        pair.host.receive(put)
        _ = try await v2Eventually { frames.messages.contains(.accept(id: id, offset: 0)) ? true : nil }
        pair.host.receive(try RemoteFileFrameCodec.encodeChunk(id: id, offset: 0, payload: body))
        #expect(pair.savedFiles.values.isEmpty)
        pair.host.receive(try RemoteFileFrameCodec.encode(.eof(id: id, sha256: valid ? digest : String(repeating: "0", count: 64))))
        if !valid {
            _ = try await v2Eventually { frames.messages.contains(.failed(id: id, reason: .hashMismatch)) ? true : nil }
            #expect(pair.savedFiles.values.isEmpty)
            continue
        }
        let done = RemoteFileMessage.done(id: id, savedName: "Shot.png")
        _ = try await v2Eventually { frames.messages.contains(done) ? true : nil }
        pair.host.receive(put)
        _ = try await v2Eventually { frames.messages.filter { $0 == done }.count == 2 ? true : nil }
        #expect(pair.savedFiles.values.map(\.lastPathComponent) == ["Shot.png"])
        #expect(try Data(contentsOf: #require(pair.savedFiles.values.first)) == body)
    }
    await pair.host.close()
}

@Test
func overflowingChunkOffsetFailsWithProtocolInsteadOfTrapping() async throws {
    let pair = try V2Pair()
    let frames = V2Frames()
    await pair.host.attach { frames.append($0) }
    let id = UUID()
    pair.host.receive(try RemoteFileFrameCodec.encode(.put(.init(
        id: id, task: UUID(), dest: pair.hostDesktop.path, rel: ["x.bin"], isDirectory: false, size: 100,
        modifiedMs: 0, conflict: .keepBoth))))
    _ = try await v2Eventually { frames.messages.contains(.accept(id: id, offset: 0)) ? true : nil }
    pair.host.receive(try RemoteFileFrameCodec.encodeChunk(id: id, offset: UInt64.max - 3, payload: Data(count: 16)))
    _ = try await v2Eventually { frames.messages.contains(.failed(id: id, reason: .protocolError)) ? true : nil }
}

@Test
func slowPrefixRehashKeepsUploadResumeAlive() async throws {
    let pair = try V2Pair(configure: {
        $0.replyTimeout = .milliseconds(300)
        $0.stallTimeout = .milliseconds(300)
        $0.hashingKeepaliveInterval = .milliseconds(50)
        $0.prefixHashDelay = .milliseconds(900)
    })
    pair.link.chunkDelay = .milliseconds(2)
    await pair.attach()
    let bytes = v2Random(RemoteFileTransferLimits.chunkBytes * 60 + 3)
    let source = try pair.local("movie.mov", bytes: bytes)
    let ids = await pair.controller.upload([.init(localURL: source, remoteDirectory: pair.hostDesktop.path)])
    _ = try await v2Wait(pair.controller, ids[0]) { $0.transferredBytes > UInt64(RemoteFileTransferLimits.chunkBytes * 5) }
    await pair.controller.pause(ids[0])
    try await Task.sleep(for: .milliseconds(100))
    pair.link.chunkDelay = nil
    await pair.controller.resume(ids[0])
    // Receiver re-hash (900 ms) > replyTimeout, then sender re-hash (900 ms).
    let task = try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }
    #expect(task.state == .done)
    #expect(pair.link.maxAcceptOffset > 0)
    #expect(pair.link.hashingFrames > 0)
    #expect(try Data(contentsOf: pair.hostDesktop.appendingPathComponent("movie.mov")) == bytes)
}

@Test
func slowPrefixRehashKeepsDownloadResumeAlive() async throws {
    let pair = try V2Pair(configure: {
        $0.replyTimeout = .milliseconds(300)
        $0.stallTimeout = .milliseconds(300)
        $0.hashingKeepaliveInterval = .milliseconds(50)
        $0.prefixHashDelay = .milliseconds(900)
    })
    pair.link.chunkDelay = .milliseconds(2)
    await pair.attach()
    let bytes = v2Random(RemoteFileTransferLimits.chunkBytes * 50 + 5)
    let remote = pair.hostDesktop.appendingPathComponent("clip.mp4")
    try bytes.write(to: remote)
    let into = pair.localRoot.appendingPathComponent("In")
    try FileManager.default.createDirectory(at: into, withIntermediateDirectories: true)
    let ids = await pair.controller.download([.init(remotePath: remote.path, isDirectory: false, localDirectory: into)])
    _ = try await v2Wait(pair.controller, ids[0]) { $0.transferredBytes > UInt64(RemoteFileTransferLimits.chunkBytes * 5) }
    await pair.controller.pause(ids[0])
    try await Task.sleep(for: .milliseconds(100))
    pair.link.chunkDelay = nil
    await pair.controller.resume(ids[0])
    let task = try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }
    #expect(task.state == .done)
    #expect(pair.link.maxAcceptOffset > 0)
    #expect(try Data(contentsOf: into.appendingPathComponent("clip.mp4")) == bytes)
}

@Test
func hostSweepsSilentIncomingFilesAndKeepsTheirPartial() async throws {
    let pair = try V2Pair(configure: { $0.incomingIdleTimeout = .milliseconds(200) })
    let frames = V2Frames()
    await pair.host.attach { frames.append($0) }
    let id = UUID()
    let put = RemoteFilePut(id: id, task: UUID(), dest: pair.hostDesktop.path, rel: ["x.bin"], isDirectory: false,
        size: 100_000, modifiedMs: 0, conflict: .keepBoth)
    pair.host.receive(try RemoteFileFrameCodec.encode(.put(put)))
    _ = try await v2Eventually { frames.messages.contains(.accept(id: id, offset: 0)) ? true : nil }
    pair.host.receive(try RemoteFileFrameCodec.encodeChunk(id: id, offset: 0, payload: v2Random(1_000)))
    // Sender goes silent without pause/cancel.
    _ = try await v2Eventually { frames.messages.contains(.failed(id: id, reason: .timeout)) ? true : nil }
    #expect(pair.leftoverParts(in: pair.hostDesktop).count == 1, "partial kept for resume")
    // Same id again resumes from the stored bytes.
    pair.host.receive(try RemoteFileFrameCodec.encode(.put(put)))
    _ = try await v2Eventually { frames.messages.contains(.accept(id: id, offset: 1_000)) ? true : nil }
}

@Test
func cancelWhilePreparingLeavesNoRecordOrPartial() async throws {
    let pair = try V2Pair(configure: {
        $0.prefixHashDelay = .milliseconds(400)
        $0.maximumConcurrentIncoming = 1
    })
    let frames = V2Frames()
    await pair.host.attach { frames.append($0) }
    let id = UUID()
    let put = RemoteFilePut(id: id, task: UUID(), dest: pair.hostDesktop.path, rel: ["x.bin"], isDirectory: false,
        size: 100_000, modifiedMs: 0, conflict: .keepBoth)
    pair.host.receive(try RemoteFileFrameCodec.encode(.put(put)))
    _ = try await v2Eventually { frames.messages.contains(.accept(id: id, offset: 0)) ? true : nil }
    pair.host.receive(try RemoteFileFrameCodec.encodeChunk(id: id, offset: 0, payload: v2Random(1_000)))
    pair.host.receive(try RemoteFileFrameCodec.encode(.pause(id: id)))
    try await Task.sleep(for: .milliseconds(50))
    // Resume (slow re-hash), cancelled before the accept.
    frames.clear()
    pair.host.receive(try RemoteFileFrameCodec.encode(.put(put)))
    try await Task.sleep(for: .milliseconds(50))
    pair.host.receive(try RemoteFileFrameCodec.encode(.cancel(id: id)))
    try await Task.sleep(for: .milliseconds(700))
    #expect(!frames.messages.contains { if case .accept = $0 { true } else { false } })
    #expect(pair.leftoverParts(in: pair.hostDesktop).isEmpty)
    // The slot is free again (limit 1).
    let other = UUID()
    pair.host.receive(try RemoteFileFrameCodec.encode(.put(.init(
        id: other, task: UUID(), dest: pair.hostDesktop.path, rel: ["y.bin"], isDirectory: false, size: 10,
        modifiedMs: 0, conflict: .keepBoth))))
    _ = try await v2Eventually { frames.messages.contains(.accept(id: other, offset: 0)) ? true : nil }
}

@Test
func deleteAndRenameRefuseHomeRootsVolumesAndAncestors() throws {
    let root = try V2Temp()
    let home = root.url.appendingPathComponent("Users/me")
    let desktop = home.appendingPathComponent("Desktop")
    let volume = root.url.appendingPathComponent("Volumes/USB")
    for dir in [desktop.appendingPathComponent("work"), volume] {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }
    let alias = root.url.appendingPathComponent("alias")
    try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: root.url.appendingPathComponent("Users"))
    let fs = RemoteLocalFileSystem(
        home: home, defaultReceiveDirectory: { home }, volumes: { [.init(url: volume, name: "USB", isReadOnly: false)] },
        rootVolumeName: { nil })
    for path in [home.path, root.url.appendingPathComponent("Users").path, desktop.path, volume.path,
        alias.appendingPathComponent("me").path, home.path.uppercased()]
    {
        #expect(throws: RemoteFileOperationError.self, "\(path)") { try fs.delete(paths: [path]) }
    }
    #expect(throws: RemoteFileTransferFailure.forbidden) { try fs.rename(in: home.path, from: "Desktop", to: "D2") }
    #expect(throws: RemoteFileTransferFailure.forbidden) { try fs.rename(in: root.url.appendingPathComponent("Users").path, from: "me", to: "x") }
    #expect(throws: RemoteFileTransferFailure.forbidden) { try fs.rename(in: root.url.appendingPathComponent("Volumes").path, from: "USB", to: "x") }
    #expect(FileManager.default.fileExists(atPath: desktop.appendingPathComponent("work").path))
    #expect(FileManager.default.fileExists(atPath: volume.path))
    let protected = fs.protectedPaths()
    #expect(protected.contains(home.appendingPathComponent("Library/Application Support").standardizedFileURL.path.lowercased()))
    for path in ["/", "/volumes", "/users", "/system", "/library", "/applications"] { #expect(protected.contains(path)) }
    // Ordinary items inside stay mutable; deleting a symlink only removes the link.
    try fs.rename(in: desktop.path, from: "work", to: "work2")
    try fs.delete(paths: [desktop.appendingPathComponent("work2").path, alias.path])
    #expect(FileManager.default.fileExists(atPath: home.path))
}

@Test
func fullySkippedFolderEndsDoneWithoutTaskEnd() async throws {
    let pair = try V2Pair()
    await pair.attach()
    let folder = pair.localRoot.appendingPathComponent("Pics")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try Data("1".utf8).write(to: folder.appendingPathComponent("1.png"))
    try FileManager.default.createDirectory(at: pair.hostDesktop.appendingPathComponent("Pics"), withIntermediateDirectories: true)
    let ids = await pair.controller.upload([.init(localURL: folder, remoteDirectory: pair.hostDesktop.path, conflict: .skip)])
    let task = try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }
    #expect(task.state == .done)
    #expect(task.skippedFileCount == 1)
    #expect(task.doneFileCount == 0)
    // A real one afterwards proves taskEnd still flows; the skipped one never notified.
    let file = try pair.local("a.txt", bytes: Data("a".utf8))
    let after = await pair.controller.upload([.init(localURL: file, remoteDirectory: pair.hostDesktop.path)])
    _ = try await v2Wait(pair.controller, after[0]) { $0.state.isTerminal }
    let ends = try await v2Eventually { pair.taskEnds.values.isEmpty ? nil : pair.taskEnds.values }
    #expect(ends.map(\.task) == [after[0]])
}

@Test
func hostIgnoresZeroCountTaskEnd() async throws {
    let pair = try V2Pair()
    await pair.host.attach { _ in }
    pair.host.receive(try RemoteFileFrameCodec.encode(.taskEnd(.init(
        task: UUID(), direction: .toHost, ok: 0, failed: 0, name: "Pics", count: 0, dir: "/x"))))
    try await Task.sleep(for: .milliseconds(100))
    #expect(pair.taskEnds.values.isEmpty)
}

@Test
func listingPagesStayEncodableWithEscapedNames() async throws {
    let pair = try V2Pair()
    await pair.attach()
    let dir = pair.hostDesktop.appendingPathComponent("odd")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let control = String(repeating: "\u{01}", count: 240)
    for index in 0..<300 {
        try Data([1]).write(to: dir.appendingPathComponent(control + String(format: "%04d", index)))
    }
    let entries = try await pair.controller.listAll(path: dir.path)
    #expect(entries.count == 300)
}

@Test
func unencodableOpReplyAnswersProtocolInsteadOfSilence() async throws {
    let root = try V2Temp()
    let host = RemoteFileTaskEngine(
        role: .host, protocolVersion: .v2, fileSystem: BrokenListing(), partials: root.url.appendingPathComponent("h"),
        configuration: .testing)
    let controller = RemoteFileTaskEngine(
        role: .controller, protocolVersion: .v2, fileSystem: root.fileSystem(), partials: root.url.appendingPathComponent("c"),
        configuration: .testing)
    await host.attach { controller.receive($0) }
    await controller.attach { host.receive($0) }
    let started = ContinuousClock.now
    await #expect(throws: RemoteFileTransferFailure.protocolError) { try await controller.list(path: "/x") }
    #expect(ContinuousClock.now - started < .seconds(2))
}

@Test
func uploadsASelectedSymlinkAsItsTarget() async throws {
    let pair = try V2Pair()
    await pair.attach()
    let real = try pair.local("real.txt", bytes: Data("linked".utf8))
    let link = pair.localRoot.appendingPathComponent("shortcut.txt")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
    let folder = pair.localRoot.appendingPathComponent("RealDir")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try Data("in".utf8).write(to: folder.appendingPathComponent("in.txt"))
    let folderLink = pair.localRoot.appendingPathComponent("DirLink")
    try FileManager.default.createSymbolicLink(at: folderLink, withDestinationURL: folder)
    let ids = await pair.controller.upload([
        .init(localURL: link, remoteDirectory: pair.hostDesktop.path),
        .init(localURL: folderLink, remoteDirectory: pair.hostDesktop.path),
    ])
    #expect(try await v2Wait(pair.controller, ids[0]) { $0.state.isTerminal }.state == .done)
    #expect(try await v2Wait(pair.controller, ids[1]) { $0.state.isTerminal }.state == .done)
    #expect(try String(contentsOf: pair.hostDesktop.appendingPathComponent("shortcut.txt"), encoding: .utf8) == "linked")
    #expect(try String(contentsOf: pair.hostDesktop.appendingPathComponent("DirLink/in.txt"), encoding: .utf8) == "in")
}

@Test
func hostPurgesExpiredPartialsAtSessionStartAndOnStrayCancel() async throws {
    let pair = try V2Pair()
    let index = pair.root.url.appendingPathComponent("host-index")
    try FileManager.default.createDirectory(at: index, withIntermediateDirectories: true)
    func plant(_ id: UUID, age: TimeInterval) throws -> URL {
        let part = pair.hostDesktop.appendingPathComponent(".nexting-\(id.uuidString).part")
        try Data("p".utf8).write(to: part)
        let meta = index.appendingPathComponent("\(id.uuidString).json")
        try JSONEncoder().encode(RemoteFileTaskEngine.PartialMeta(part: part.path, size: 9, modifiedMs: 0, createdMs: 0))
            .write(to: meta)
        try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-age)], ofItemAtPath: meta.path)
        return part
    }
    let expired = try plant(UUID(), age: RemoteFileTransferLimits.partialLifetime + 60)
    let strayID = UUID()
    let stray = try plant(strayID, age: 10)
    await pair.host.attach { _ in }
    _ = try await v2Eventually { FileManager.default.fileExists(atPath: expired.path) ? nil : true }
    #expect(FileManager.default.fileExists(atPath: stray.path), "fresh partials survive")
    pair.host.receive(try RemoteFileFrameCodec.encode(.cancel(id: strayID)))
    _ = try await v2Eventually { FileManager.default.fileExists(atPath: stray.path) ? nil : true }
}

private final class BrokenListing: RemoteFileSystemServing, @unchecked Sendable {
    func list(path: String, offset: Int) throws -> RemoteFilePage {
        .init(path: path, entries: [.init(name: "a/b", isDirectory: false, size: 1, modifiedMs: 0)], offset: 0, total: 1)
    }
    func makeDirectory(in parent: String, name: String) throws -> String { throw RemoteFileTransferFailure.unsupported }
    func rename(in parent: String, from: String, to: String) throws { throw RemoteFileTransferFailure.unsupported }
    func delete(paths: [String]) throws { throw RemoteFileTransferFailure.unsupported }
    func existingNames(in directory: String, names: [String]) throws -> [String] { [] }
    func scan(path: String, offset: Int) throws -> RemoteFileScanPage { throw RemoteFileTransferFailure.unsupported }
    func readableFile(_ path: String) throws -> RemoteFileSourceInfo { throw RemoteFileTransferFailure.unsupported }
    func receiveDirectory(dest: String?, rel: [String]) throws -> URL { throw RemoteFileTransferFailure.unsupported }
    func rootTargets() -> [String] { [] }
}

private final class V2Frames: @unchecked Sendable {
    private let lock = NSLock()
    private var frames: [Data] = []
    func append(_ data: Data) { lock.withLock { frames.append(data) } }
    func clear() { lock.withLock { frames.removeAll() } }
    var messages: [RemoteFileMessage] {
        lock.withLock {
            frames.compactMap { if case .message(let message)? = try? RemoteFileFrameCodec.decode($0) { message } else { nil } }
        }
    }
}

@Test
func v1TasksFailRetryablyOnLinkLossInsteadOfStayingInProgress() async throws {
    let root = try V2Temp()
    let hostHome = root.url.appendingPathComponent("host")
    let received = hostHome.appendingPathComponent("Downloads/Nexting")
    try FileManager.default.createDirectory(at: received, withIntermediateDirectories: true)
    let host = RemoteFileTransferEngine(
        role: .host(browser: RemoteFileSystemBrowser(roots: [.downloads: hostHome.appendingPathComponent("Downloads")]),
            reveal: { _ in }),
        storage: .init(destination: received, partials: received.appendingPathComponent(".nexting-partial"),
            availableCapacity: { _ in nil }))
    let legacy = RemoteFileTransferEngine(
        role: .controller,
        storage: .init(destination: root.url.appendingPathComponent("staging"), partials: root.url.appendingPathComponent("staging-p"),
            availableCapacity: { _ in nil }))
    let controller = RemoteFileTaskEngine(
        role: .controller, protocolVersion: .v1, fileSystem: root.fileSystem(), partials: root.url.appendingPathComponent("idx"),
        legacy: legacy, configuration: .testing)
    let link = V2Link()
    link.chunkDelay = .milliseconds(3)
    func connect() async {
        await host.attach { data in controller.receive(data) }
        await controller.attach { data in
            if let delay = try link.filter(data) { try? await Task.sleep(for: delay) }
            host.receive(data)
        }
    }
    await connect()
    let bytes = v2Random(RemoteFileTransferLimits.chunkBytes * 200)
    let source = try root.write("slow.bin", bytes)
    let ids = await controller.upload([.init(localURL: source, remoteDirectory: "/ignored")])
    _ = try await v2Wait(controller, ids[0]) { $0.state == .transferring && $0.transferredBytes > 0 }
    await controller.detach()
    await host.detach()
    let lost = try await v2Wait(controller, ids[0]) { $0.state.isTerminal }
    #expect(lost.state == .failed(.connectionLost))
    try await Task.sleep(for: .milliseconds(100))
    #expect(await controller.tasks()[0].state == .failed(.connectionLost), "never resurrected as 进行中")
    #expect(await legacy.items().isEmpty, "the stale v1 transfer was dropped")
    // Retryable on the next link.
    link.chunkDelay = nil
    await connect()
    await controller.retry(ids[0])
    #expect(try await v2Wait(controller, ids[0]) { $0.state.isTerminal }.state == .done)
    #expect(try Data(contentsOf: received.appendingPathComponent("slow.bin")) == bytes)
}

// MARK: Harness

extension RemoteFileTaskEngineConfiguration {
    static var testing: Self {
        var configuration = Self()
        configuration.replyTimeout = .seconds(5)
        configuration.stallTimeout = .seconds(5)
        configuration.requestTimeout = .seconds(5)
        configuration.progressInterval = .milliseconds(20)
        return configuration
    }
}

private final class V2Temp: @unchecked Sendable {
    let url: URL
    init() throws {
        url = FileManager.default.temporaryDirectory.appendingPathComponent("nexting-v2-\(UUID().uuidString)")
            .resolvingSymlinksInPath()
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    }
    deinit { try? FileManager.default.removeItem(at: url) }

    func fileSystem() -> RemoteLocalFileSystem {
        let receive = url.appendingPathComponent("receive/Nexting")
        return RemoteLocalFileSystem(home: url, defaultReceiveDirectory: { receive }, volumes: { [] }, rootVolumeName: { nil })
    }

    func write(_ name: String, _ data: Data) throws -> URL {
        let file = url.appendingPathComponent(name)
        try data.write(to: file)
        return file
    }
}

private final class V2Link: @unchecked Sendable {
    private let lock = NSLock()
    private var _chunkDelay: Duration?
    private var _failAfterChunks: Int?
    private var chunks = 0
    private var _maxAccept: UInt64 = 0
    private var _hashing = 0

    var chunkDelay: Duration? { get { lock.withLock { _chunkDelay } } set { lock.withLock { _chunkDelay = newValue } } }
    var failAfterChunks: Int? {
        get { lock.withLock { _failAfterChunks } }
        set { lock.withLock { _failAfterChunks = newValue; chunks = 0 } }
    }
    var maxAcceptOffset: UInt64 { lock.withLock { _maxAccept } }
    var hashingFrames: Int { lock.withLock { _hashing } }

    func filter(_ data: Data) throws -> Duration? {
        try lock.withLock {
            if data.first == 0x01, case .message(.accept(_, let offset))? = try? RemoteFileFrameCodec.decode(data) {
                _maxAccept = max(_maxAccept, offset)
            }
            if data.first == 0x01, case .message(.hashing)? = try? RemoteFileFrameCodec.decode(data) { _hashing += 1 }
            guard data.first == 0x02 else { return nil }
            defer { chunks += 1 }
            if let limit = _failAfterChunks, chunks >= limit { throw RemoteTransportError.closed }
            return _chunkDelay
        }
    }
}

private final class V2Log<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [Value] = []
    func append(_ end: Value) { lock.withLock { entries.append(end) } }
    var values: [Value] { lock.withLock { entries } }
}

private final class V2Recorder: @unchecked Sendable {
    private let lock = NSLock()
    private var _maxActive = 0
    private var _sawWaiting = false
    func record(_ tasks: [RemoteFileTask]) {
        lock.withLock {
            let active = tasks.filter { $0.state.isActive }.count
            _maxActive = max(_maxActive, active)
            if active == 2, tasks.contains(where: { $0.state == .waiting }) { _sawWaiting = true }
        }
    }
    var maxActive: Int { lock.withLock { _maxActive } }
    var sawWaitingWhileTwoActive: Bool { lock.withLock { _sawWaiting } }
}

private final class V2Pair: @unchecked Sendable {
    let root: V2Temp
    let link = V2Link()
    let taskEnds = V2Log<RemoteFileTaskEnd>()
    let savedFiles = V2Log<URL>()
    let hostHome: URL
    let hostDesktop: URL
    let receiveDirectory: URL
    let localRoot: URL
    let hostCapacity: UInt64?
    let onChange: RemoteFileTaskEngine.ChangeHandler
    let configure: (inout RemoteFileTaskEngineConfiguration) -> Void
    private(set) var host: RemoteFileTaskEngine!
    private(set) var controller: RemoteFileTaskEngine!

    init(
        hostCapacity: UInt64? = nil, onChange: @escaping RemoteFileTaskEngine.ChangeHandler = { _ in },
        configure: @escaping (inout RemoteFileTaskEngineConfiguration) -> Void = { _ in }
    ) throws {
        root = try V2Temp()
        hostHome = root.url.appendingPathComponent("host")
        hostDesktop = hostHome.appendingPathComponent("Desktop")
        receiveDirectory = hostHome.appendingPathComponent("Downloads/Nexting")
        localRoot = root.url.appendingPathComponent("local")
        for dir in [hostDesktop, receiveDirectory, localRoot] {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        self.hostCapacity = hostCapacity
        self.onChange = onChange
        self.configure = configure
        rebuildHost()
        rebuildController()
    }

    func rebuildHost() {
        let receive = receiveDirectory
        var configuration = RemoteFileTaskEngineConfiguration.testing
        let capacity = hostCapacity
        configuration.availableCapacity = { _ in capacity }
        configure(&configuration)
        let ends = taskEnds
        let legacy = RemoteFileTransferEngine(
            role: .host(browser: RemoteFileSystemBrowser(roots: [.desktop: hostDesktop]), reveal: { _ in }),
            storage: .init(destination: receive, partials: receive.appendingPathComponent(".nexting-partial"),
                availableCapacity: { _ in capacity }),
            acceptTimeout: .seconds(5), verifyTimeout: .seconds(5))
        host = RemoteFileTaskEngine(
            role: .host, protocolVersion: .v2,
            fileSystem: RemoteLocalFileSystem(home: hostHome, defaultReceiveDirectory: { receive }, volumes: { [] }, rootVolumeName: { nil }),
            partials: root.url.appendingPathComponent("host-index"), legacy: legacy, configuration: configuration,
            onTaskEnd: { ends.append($0) },
            onHostFileSaved: { [savedFiles] in savedFiles.append($0) })
    }

    func rebuildController() {
        var configuration = RemoteFileTaskEngineConfiguration.testing
        configuration.availableCapacity = { _ in nil }
        configure(&configuration)
        controller = RemoteFileTaskEngine(
            role: .controller, protocolVersion: .v2, fileSystem: root.fileSystem(),
            partials: root.url.appendingPathComponent("controller-index"), configuration: configuration, onChange: onChange)
    }

    func attach() async {
        let host = host!, controller = controller!, link = link
        await host.attach { data in
            let delay = try link.filter(data)
            if let delay { try? await Task.sleep(for: delay) }
            controller.receive(data)
        }
        await controller.attach { data in
            let delay = try link.filter(data)
            if let delay { try? await Task.sleep(for: delay) }
            host.receive(data)
        }
    }

    func local(_ name: String, bytes: Data) throws -> URL {
        let url = localRoot.appendingPathComponent(name)
        try bytes.write(to: url)
        return url
    }

    func leftoverParts(in directory: URL) -> [String] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
        return names.filter { $0.hasPrefix(RemoteLocalFileSystem.partialPrefix) && $0.hasSuffix(RemoteLocalFileSystem.partialSuffix) }
    }
}

private func v2Random(_ count: Int) -> Data {
    var data = Data(count: count)
    data.withUnsafeMutableBytes { buffer in
        guard let base = buffer.baseAddress else { return }
        arc4random_buf(base, count)
    }
    return data
}

private struct V2WaitTimeout: Error {}

private func v2Wait(
    _ engine: RemoteFileTaskEngine, _ id: UUID, timeout: Duration = .seconds(15),
    _ predicate: (RemoteFileTask) -> Bool
) async throws -> RemoteFileTask {
    let deadline = ContinuousClock.now + timeout
    while ContinuousClock.now < deadline {
        if let task = await engine.tasks().first(where: { $0.id == id }), predicate(task) { return task }
        try await Task.sleep(for: .milliseconds(5))
    }
    throw V2WaitTimeout()
}

private func v2Eventually<T>(timeout: Duration = .seconds(5), _ probe: () -> T?) async throws -> T {
    let deadline = ContinuousClock.now + timeout
    while ContinuousClock.now < deadline {
        if let value = probe() { return value }
        try await Task.sleep(for: .milliseconds(5))
    }
    throw V2WaitTimeout()
}

@Test func windowsVolumeRootsReturnToThisComputer() {
    #expect(RemoteFilePath.parent(of: "/C:", isWindows: true) == "")
    #expect(RemoteFilePath.parent(of: "/D:/", isWindows: true) == "")
    #expect(RemoteFilePath.parent(of: "/C:/Users", isWindows: true) == "/C:")
    #expect(RemoteFilePath.parent(of: "/C:") == "/")
    #expect(RemoteFilePath.windowsDisplayPath("/C:") == "C:\\")
    #expect(RemoteFilePath.windowsDisplayPath("/C:/Users/项目") == "C:\\Users\\项目")
    #expect(RemoteFilePath.windowsDisplayPath("/tmp") == nil)
}
