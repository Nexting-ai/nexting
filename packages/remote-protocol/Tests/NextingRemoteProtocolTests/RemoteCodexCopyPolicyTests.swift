import Foundation
import Testing
@testable import NextingRemoteProtocol

struct RemoteCodexCopyPolicyTests {
    let id = "019ef7f4-7978-7d51-9e5a-b54e6c6081cc"
    var link: String { "codex://threads/\(id)" }

    @Test func installedCopyDeeplinkCatalogIsEnoughRegardlessOfVersion() {
        let minified = Data("""
        {id:`copyDeeplink`,descriptionIntlId:`codex.commandDescription.copyDeeplink`,electron:{menuTitle:`Copy deeplink`,menuTitleIntlId:`codex.commandMenuTitle.copyDeeplink`,defaultKeybindings:[{key:`CmdOrCtrl+Alt+L`}]}}
        """.utf8)
        let quoted = Data(#"{id:"copyDeeplink",electron:{defaultKeybindings:[{key:"CmdOrCtrl+Alt+L"}]}}"#.utf8)
        let mappingAndCommand = Data("""
        "copy-deeplink":`copyDeeplink`,{id:`copyDeeplink`,electron:{defaultKeybindings:[{key:`CmdOrCtrl+Alt+L`}]}}
        """.utf8)
        #expect(RemoteCodexCopyPolicy.supportsDefaultCopyDeeplink(in: minified))
        #expect(RemoteCodexCopyPolicy.supportsDefaultCopyDeeplink(in: quoted))
        #expect(RemoteCodexCopyPolicy.supportsDefaultCopyDeeplink(in: mappingAndCommand))
    }

    @Test func missingOrRemappedCopyDeeplinkIsRejected() {
        #expect(!RemoteCodexCopyPolicy.supportsDefaultCopyDeeplink(in: Data()))
        #expect(!RemoteCodexCopyPolicy.supportsDefaultCopyDeeplink(in: Data("copyDeeplink".utf8)))
        #expect(!RemoteCodexCopyPolicy.supportsDefaultCopyDeeplink(in: Data(
            "{id:`copyDeeplink`,electron:{defaultKeybindings:[{key:`Cmd+Shift+U`}]}}".utf8)))
        #expect(!RemoteCodexCopyPolicy.supportsDefaultCopyDeeplink(in: Data(
            #"{id:"copyDeeplink",electron:{defaultKeybindings:[{key:"Command+Shift+C"}]}}"#.utf8)))
    }

    @Test func onlyCanonicalLocalThreadLinksAreAccepted() {
        #expect(RemoteCodexCopyPolicy.sessionId(in: link) == id)
        #expect(RemoteCodexCopyPolicy.sessionId(in: "codex://threads/\(id.uppercased())") == id)
        for bad in ["", id, link + "?host=other", link + "/", link + "#x", " \(link)",
                    link + "\n", "https://example.com/\(id)", "codex://threads/not-an-id",
                    "codex://other@threads/\(id)", "codex://threads/%30\(id.dropFirst())"] {
            #expect(RemoteCodexCopyPolicy.sessionId(in: bad) == nil)
        }
    }

    @Test func customOrUnreadableKeymapsDoNotCauseBlindKeystrokes() {
        #expect(RemoteCodexCopyPolicy.allowsDefaultShortcut(keymap: nil))
        #expect(RemoteCodexCopyPolicy.allowsDefaultShortcut(keymap: Data("[]".utf8)))
        #expect(RemoteCodexCopyPolicy.allowsDefaultShortcut(keymap: Data("[{\"command\":\"newTask\",\"key\":\"CmdOrCtrl+N\"}]".utf8)))
        for json in ["{}", "not json", "[{\"key\":\"L\"}]",
                     "[{\"command\":\"copyDeeplink\",\"key\":null}]",
                     "[{\"command\":\"copyDeeplink\",\"key\":\"CmdOrCtrl+Alt+L\"}]",
                     "[{\"command\":\"archiveThread\",\"key\":\"CmdOrCtrl+Alt+L\"}]",
                     "[{\"command\":\"other\",\"key\":\"Cmd+K L\"}]"] {
            #expect(!RemoteCodexCopyPolicy.allowsDefaultShortcut(keymap: Data(json.utf8)))
        }
    }

    @Test func staleClipboardIsNotAReplyAndFreshCopyMustSettle() {
        var receipt = RemoteCodexClipboardReceipt(initialRevision: 4)
        #expect(receipt.observe(revision: 4, text: link, elapsed: 0) == .waiting)
        #expect(receipt.observe(revision: 5, text: link, elapsed: 0.1) == .waiting)
        #expect(receipt.observe(revision: 5, text: link, elapsed: 0.15) == .waiting)
        #expect(receipt.observe(revision: 5, text: link, elapsed: 0.21) == .resolved(id))
        #expect(receipt.rejectionReason == nil)
    }

    @Test func competingOrInvalidWritesPermanentlyRejectTheRequest() {
        var burst = RemoteCodexClipboardReceipt(initialRevision: 4)
        #expect(burst.observe(revision: 6, text: link, elapsed: 0) == .rejected)
        #expect(burst.rejectionReason == "revision_jump")
        var receipt = RemoteCodexClipboardReceipt(initialRevision: 4)
        #expect(receipt.observe(revision: 5, text: link, elapsed: 0) == .waiting)
        #expect(receipt.observe(revision: 6, text: link, elapsed: 0.2) == .rejected)
        #expect(receipt.observe(revision: 6, text: link, elapsed: 0.4) == .rejected)
        var invalid = RemoteCodexClipboardReceipt(initialRevision: 4)
        #expect(invalid.observe(revision: 5, text: "user copied something", elapsed: 0) == .rejected)
        #expect(invalid.rejectionReason == "invalid_link")
        #expect(invalid.observe(revision: 6, text: link, elapsed: 0.5) == .rejected)
        #expect(invalid.rejectionReason == "invalid_link")
    }

    @Test func rejectionDiagnosticsDistinguishMissingChangedAndRevertedReplies() {
        var missing = RemoteCodexClipboardReceipt(initialRevision: 4)
        #expect(missing.observe(revision: 5, text: nil, elapsed: 0) == .rejected)
        #expect(missing.rejectionReason == "missing_text")
        var changed = RemoteCodexClipboardReceipt(initialRevision: 4)
        #expect(changed.observe(revision: 5, text: link, elapsed: 0) == .waiting)
        let other = "codex://threads/019ef7f4-7978-7d51-9e5a-b54e6c6081cd"
        #expect(changed.observe(revision: 5, text: other, elapsed: 0.2) == .rejected)
        #expect(changed.rejectionReason == "reply_changed")
        var reverted = RemoteCodexClipboardReceipt(initialRevision: 4)
        #expect(reverted.observe(revision: 5, text: link, elapsed: 0) == .waiting)
        #expect(reverted.observe(revision: 4, text: link, elapsed: 0.2) == .rejected)
        #expect(reverted.rejectionReason == "revision_reverted")
    }
}

struct RemoteCodexFreshAttemptTests {
    private let link = "codex://threads/019ef7f4-7978-7d51-9e5a-b54e6c6081cc"

    @Test func coldBurstNeverBecomesAnIdentityButCanRequestOneFreshAttempt() {
        var first = RemoteCodexClipboardReceipt(initialRevision: 100)
        #expect(first.observe(revision: 139, text: link, elapsed: 0.02) == .rejected)
        #expect(first.permitsFreshAttempt)
        #expect(first.observe(revision: 139, text: link, elapsed: 1) == .rejected)
        var fresh = RemoteCodexClipboardReceipt(initialRevision: 139)
        #expect(fresh.observe(revision: 139, text: link, elapsed: 0) == .waiting)
        #expect(fresh.observe(revision: 140, text: link, elapsed: 0.02) == .waiting)
        #expect(fresh.observe(revision: 140, text: link, elapsed: 0.13) == .resolved("019ef7f4-7978-7d51-9e5a-b54e6c6081cc"))
    }

    @Test func changedCandidateRevertedCounterAndInvalidTextCannotRequestRecovery() {
        var changed = RemoteCodexClipboardReceipt(initialRevision: 100)
        _ = changed.observe(revision: 101, text: link, elapsed: 0.01)
        #expect(changed.observe(revision: 102, text: link, elapsed: 0.02) == .rejected)
        #expect(!changed.permitsFreshAttempt)
        var reverted = RemoteCodexClipboardReceipt(initialRevision: 100)
        _ = reverted.observe(revision: 99, text: link, elapsed: 0.01)
        #expect(!reverted.permitsFreshAttempt)
        var invalid = RemoteCodexClipboardReceipt(initialRevision: 100)
        _ = invalid.observe(revision: 101, text: "not a link", elapsed: 0.01)
        #expect(!invalid.permitsFreshAttempt)
    }
}
