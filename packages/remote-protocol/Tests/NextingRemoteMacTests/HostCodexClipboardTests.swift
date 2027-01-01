import AppKit
import Testing
@testable import NextingRemoteMac

/// These tests use private, uniquely named pasteboards. Never read the user's
/// general pasteboard or send a key/event to Codex as part of a test.
struct HostCodexClipboardTests {
    let link = "codex://threads/019ef7f4-7978-7d51-9e5a-b54e6c6081cc"

    @Test func freshAttemptRequiresQuietClipboardCurrentRequestAndRemainingBudget() async {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        board.setString(link, forType: .string)
        let revision = board.changeCount
        let stable = await HostCodexSessionResolver.clipboardStayedQuiet(
            board, revision: revision, text: link, deadline: .now.advanced(by: .seconds(1)), isCurrent: { true })
        #expect(stable)
        let cancelled = await HostCodexSessionResolver.clipboardStayedQuiet(
            board, revision: revision, text: link, deadline: .now.advanced(by: .seconds(1)), isCurrent: { false })
        #expect(!cancelled)
        let expired = await HostCodexSessionResolver.clipboardStayedQuiet(
            board, revision: revision, text: link, deadline: .now, isCurrent: { true })
        #expect(!expired)
        board.clearContents()
        board.setString(link, forType: .string)
        let overwritten = await HostCodexSessionResolver.clipboardStayedQuiet(
            board, revision: revision, text: link, deadline: .now.advanced(by: .seconds(1)), isCurrent: { true })
        #expect(!overwritten)
        // Data can also change without another ownership revision.
        let changedText = await HostCodexSessionResolver.clipboardStayedQuiet(
            board, revision: board.changeCount, text: "different", deadline: .now.advanced(by: .seconds(1)), isCurrent: { true })
        #expect(!changedText)
    }

    @Test func restoresOriginalTextOnlyWhileTheReplyIsUnchanged() throws {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        board.setString("user's original text", forType: .string)
        let backup = try #require(HostCodexSessionResolver.snapshotClipboard(board))
        board.clearContents()
        board.setString(link, forType: .string)
        #expect(board.changeCount == backup.revision + 1)
        HostCodexSessionResolver.restoreIfUnchanged(backup, replyRevision: board.changeCount, replyText: link, to: board)
        #expect(board.string(forType: .string) == "user's original text")
    }

    @Test func doesNotOverwriteAConcurrentUserCopyEvenWhenItIsTheSameLink() throws {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        board.setString("original", forType: .string)
        let backup = try #require(HostCodexSessionResolver.snapshotClipboard(board))
        board.clearContents()
        board.setString(link, forType: .string)
        let revision = board.changeCount
        board.clearContents()
        board.setString(link, forType: .string)
        HostCodexSessionResolver.restoreIfUnchanged(backup, replyRevision: revision, replyText: link, to: board)
        #expect(board.string(forType: .string) == link)
    }

    @Test func emptyClipboardCanBeRestoredAndLargePayloadsAreSkipped() throws {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let empty = try #require(HostCodexSessionResolver.snapshotClipboard(board))
        board.setString(link, forType: .string)
        HostCodexSessionResolver.restoreIfUnchanged(empty, replyRevision: board.changeCount, replyText: link, to: board)
        #expect(board.string(forType: .string) == nil)
        board.setData(Data(repeating: 0, count: 16_777_217), forType: .png)
        #expect(HostCodexSessionResolver.snapshotClipboard(board) == nil)
    }
    @Test func restoresScreenshotRichTextAndNativeMacFormats() throws {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let values: [NSPasteboard.PasteboardType: Data] = [
            .png: Data([137, 80, 78, 71]), .html: Data("<b>text</b>".utf8),
            .string: Data("text".utf8), .init("com.apple.traditional-mac-plain-text"): Data([1, 2]),
            .init("dyn.ah62d4rv4gk81g7d3ru"): Data([3, 4])
        ]
        let original = NSPasteboardItem()
        for (type, data) in values { original.setData(data, forType: type) }
        board.writeObjects([original])
        let backup = try #require(HostCodexSessionResolver.snapshotClipboard(board))
        board.clearContents()
        board.setString(link, forType: .string)
        HostCodexSessionResolver.restoreIfUnchanged(backup, replyRevision: board.changeCount, replyText: link, to: board)
        for (type, data) in values { #expect(board.data(forType: type) == data) }
    }

    @Test func restoresMultipleClipboardItemsWithoutOpeningFiles() throws {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let originals = ["file:///tmp/one", "file:///tmp/two"].map { value in
            let item = NSPasteboardItem()
            item.setString(value, forType: .fileURL)
            return item
        }
        board.writeObjects(originals)
        let backup = try #require(HostCodexSessionResolver.snapshotClipboard(board))
        board.clearContents()
        board.setString(link, forType: .string)
        HostCodexSessionResolver.restoreIfUnchanged(backup, replyRevision: board.changeCount, replyText: link, to: board)
        #expect(board.pasteboardItems?.map { $0.string(forType: .fileURL) } == ["file:///tmp/one", "file:///tmp/two"])
    }

    @Test func unreadableTextAliasesDoNotRejectMaterializedTextAndRichFormats() throws {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let aliases = ["com.apple.traditional-mac-plain-text", "public.utf16-plain-text",
                       "com.trolltech.anymime.text--plain"].map { NSPasteboard.PasteboardType($0) }
        let provider = MissingClipboardDataProvider()
        let original = NSPasteboardItem()
        original.setDataProvider(provider, forTypes: aliases)
        let text = Data("original UTF-8 中文".utf8)
        let html = Data("<b>original UTF-8 中文</b>".utf8)
        original.setData(text, forType: .string)
        original.setData(html, forType: .html)
        original.setData(Data(), forType: .init("com.apple.is-remote-clipboard"))
        board.writeObjects([original])
        // Reproduce the real clipboard: advertised aliases whose provider returns no data.
        for type in aliases { #expect(board.pasteboardItems?.first?.data(forType: type) == nil) }
        let backup = try #require(HostCodexSessionResolver.snapshotClipboard(board))
        board.clearContents()
        board.setString(link, forType: .string)
        HostCodexSessionResolver.restoreIfUnchanged(backup, replyRevision: board.changeCount, replyText: link, to: board)
        #expect(board.data(forType: .string) == text)
        #expect(board.data(forType: .html) == html)
        #expect(board.data(forType: .init("com.apple.is-remote-clipboard")) == Data())
        withExtendedLifetime(provider) {}
    }

    @Test func unreadableNonTextDataStillDeclinesCopyWithoutChangingClipboard() {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let provider = MissingClipboardDataProvider()
        let original = NSPasteboardItem()
        original.setDataProvider(provider, forTypes: [.init("com.example.promised-file")])
        original.setString("keep me", forType: .string)
        board.writeObjects([original])
        let revision = board.changeCount
        #expect(HostCodexSessionResolver.snapshotClipboard(board) == nil)
        #expect(board.changeCount == revision)
        #expect(board.string(forType: .string) == "keep me")
        withExtendedLifetime(provider) {}
    }

    @Test func unreadableTextAliasRequiresValidMaterializedUTF8() {
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let provider = MissingClipboardDataProvider()
        for data in [Data?.none, Data([0xff, 0xfe])] {
            board.clearContents()
            let original = NSPasteboardItem()
            original.setDataProvider(provider, forTypes: [.init("public.utf16-plain-text")])
            if let data { original.setData(data, forType: .string) }
            board.writeObjects([original])
            #expect(HostCodexSessionResolver.snapshotClipboard(board) == nil)
        }
        withExtendedLifetime(provider) {}
    }

}


private final class MissingClipboardDataProvider: NSObject, NSPasteboardItemDataProvider {
    func pasteboard(_ pasteboard: NSPasteboard?, item: NSPasteboardItem,
                    provideDataForType type: NSPasteboard.PasteboardType) {
        // Advertise the type but provide no bytes, as Universal Clipboard can do.
    }
}
