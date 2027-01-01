import AppKit
import Foundation
import NextingRemoteProtocol
import Testing

@testable import NextingRemoteMac

@Suite(.serialized)
struct MacPasteboardClipboardTests {
    private func board() -> NSPasteboard {
        let board = NSPasteboard(name: .init("ai.nexting.remote.clipboard-test.\(UUID().uuidString)"))
        board.clearContents()
        return board
    }

    @Test func readsTextAndRoundTripsPNG() throws {
        let pasteboard = board()
        defer { pasteboard.releaseGlobally() }
        pasteboard.setString("hello", forType: .string)
        #expect(MacPasteboardClipboard.read(pasteboard) == .content(.text("hello")))

        let rep = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 4, pixelsHigh: 4,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        let png = try #require(rep.representation(using: .png, properties: [:]))
        let content = RemoteClipboardContent(uniformType: RemoteClipboardPolicy.pngType, data: png)
        #expect(MacPasteboardClipboard.write(content, to: pasteboard))
        #expect(MacPasteboardClipboard.read(pasteboard) == .content(content))

        // TIFF-only images are converted to PNG.
        pasteboard.clearContents()
        pasteboard.setData(try #require(rep.tiffRepresentation), forType: .tiff)
        guard case .content(let converted) = MacPasteboardClipboard.read(pasteboard) else {
            Issue.record("tiff not converted"); return
        }
        #expect(converted.uniformType == RemoteClipboardPolicy.pngType)
        #expect(!MacPasteboardClipboard.write(.init(uniformType: RemoteClipboardPolicy.pngType, data: Data("x".utf8)),
                                              to: pasteboard))
    }

    @Test func neverReadsConcealedTransientOrFileItems() {
        let pasteboard = board()
        defer { pasteboard.releaseGlobally() }
        for marker in ["org.nspasteboard.ConcealedType", "org.nspasteboard.TransientType", "public.file-url"] {
            pasteboard.clearContents()
            pasteboard.declareTypes([.string, .init(marker)], owner: nil)
            pasteboard.setString("secret", forType: .string)
            pasteboard.setData(Data(), forType: .init(marker))
            #expect(MacPasteboardClipboard.read(pasteboard) == .none)
        }
    }

    @Test func oversizeTextReportsSizeAndDigestOnly() {
        let pasteboard = board()
        defer { pasteboard.releaseGlobally() }
        let text = String(repeating: "a", count: RemoteClipboardPolicy.maxTextBytes + 1)
        pasteboard.setString(text, forType: .string)
        guard case .oversize(let type, let bytes, let digest) = MacPasteboardClipboard.read(pasteboard) else {
            Issue.record("expected oversize"); return
        }
        #expect(type == RemoteClipboardPolicy.textType)
        #expect(bytes == text.utf8.count)
        #expect(digest.count == 64)
    }

    @Test func watcherReportsChangesAndSuppressedWindowsQuietly() async throws {
        let pasteboard = board()
        defer { pasteboard.releaseGlobally() }
        let seen = ObservationLog()
        let name = pasteboard.name
        let task = Task {
            await MacPasteboardClipboard.watch(board: NSPasteboard(name: name), interval: .milliseconds(10)) {
                await seen.append($0)
            }
        }
        defer { task.cancel() }
        try await Task.sleep(for: .milliseconds(40))
        pasteboard.clearContents()
        pasteboard.setString("user copy", forType: .string)
        try await waitFor { await seen.items.count == 1 }
        #expect(await seen.items.first == .changed(.content(.text("user copy"))))

        let token = HostClipboardSuppression.begin()
        pasteboard.clearContents()
        pasteboard.setString("codex://scratch", forType: .string)
        try await Task.sleep(for: .milliseconds(40))
        pasteboard.clearContents()
        pasteboard.setString("user copy", forType: .string)
        HostClipboardSuppression.end(token)
        try await waitFor { await seen.items.count == 2 }
        #expect(await seen.items.last == .quiet(digest: RemoteClipboardContent.text("user copy").sha256))
    }

    private func waitFor(_ condition: @escaping () async -> Bool) async throws {
        for _ in 0..<200 {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        Issue.record("condition timed out")
    }
}

private actor ObservationLog {
    var items: [MacPasteboardClipboard.Observation] = []
    func append(_ item: MacPasteboardClipboard.Observation) { items.append(item) }
}
