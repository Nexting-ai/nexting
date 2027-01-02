import Foundation

/// Read only the fields used to lay out committed rows. The caller owns
/// record identity, text decoding, pagination, live activity and media access.
protocol CCHistoryEntry {
    var kind: String { get }
    var uuid: String? { get }
    var text: String? { get }
    var name: String? { get }
    var inputJson: String? { get }
    var toolUseId: String? { get }
    var isError: Bool? { get }
    var subtype: String? { get }
    var outputTokens: Int? { get }
    var timestamp: String? { get }
    var media: CCTranscriptMedia? { get }
    var hiddenOnOfficialWindow: Bool? { get }
}

extension CCBlockPresentation {
    /// Project one page, including carry from a prior page. A reader that
    /// splits long replies can append several rows for the same source index.
    static func history<Entry: CCHistoryEntry>(
        from entries: [Entry], carry: BlockCarry,
        location: (Entry, Int) -> (index: Int, id: String),
        parseTime: (String?) -> Date?,
        decode: (String) -> String = { $0 },
        appendReply: (CCBlock, inout [CCBlock]) -> Void = { $1.append($0) }
    ) -> (rows: [CCBlock], carryOut: BlockCarry, backPatches: [BlockBackPatch]) {
        var out: [CCBlock] = []
        var turnStart = carry.turnStart
        var hideFollowing = carry.hideFollowing
        var openAsk = carry.openAsk
        openAsk?.offset = nil
        var backPatches: [BlockBackPatch] = []
        // First output row of each record of this call, by position in the
        // call (sequence numbers can repeat after a rewritten transcript).
        var entryStart: [Int] = []
        for (offset, e) in entries.enumerated() {
            let (abs, entryId) = location(e, offset)
            entryStart.append(out.count)
            if e.kind == "user_text" { turnStart = parseTime(e.timestamp) }
            guard let k = CCEntryPresentation.kind(e.kind, text: e.text, subtype: e.subtype) else { continue }
            let text: String
            switch e.kind {
            case "tool_use": text = e.inputJson ?? ""
            case "image": text = e.media?.filename ?? "[image]"
            case "system": text = L10n.CC.interrupted
            default: text = decode(e.text ?? "")
            }
            // A hidden send marker still starts a new turn, even if no
            // bubble remains after stripping it.
            var visible = k == .user ? NextingSendMarker.strip(text) : text
            if k == .user && visible.isEmpty && e.media == nil {
                hideFollowing = e.hiddenOnOfficialWindow == true
                continue
            }
            let attachments = k == .user ? (e.media?.attachments ?? []) : []
            if !attachments.isEmpty {
                visible = CCEntryPresentation.userBubbleText(
                    text: e.media?.attachmentsOnly == true ? "" : visible,
                    files: attachments.filter { !$0.isImageAttachment }.map(\.filename),
                    placeholder: L10n.CC.attachmentOnlyPlaceholder)
            }
            var block = CCBlock(id: entryId, kind: k, text: visible,
                                toolName: e.name, media: attachments.isEmpty ? e.media : nil,
                                isError: e.isError ?? false,
                                streamKey: nil)
            block.toolUseId = e.kind == "tool_use" ? e.uuid : e.toolUseId
            CCBlockPresentation.mark(&block, hidden: e.hiddenOnOfficialWindow == true,
                                     hideFollowing: &hideFollowing, turnStart: turnStart)
            if e.kind == "assistant_text" {
                block.statsLine = ChatTranscriptFormatting.statsLine(
                    tokens: e.outputTokens, started: turnStart, finished: parseTime(e.timestamp))
            }
            CCBlockPresentation.applyAnswer(&block, openAsk: &openAsk, starts: entryStart,
                                            rows: &out, backPatches: &backPatches)
            block.sourceKey = "\(abs).0"
            block.sourceIndex = abs
            if k == .assistant {
                appendReply(block, &out)
            } else {
                out.append(block)
            }
            var row = out.count - entryStart[offset]
            for (offset, attachment) in attachments.enumerated() where attachment.isImageAttachment {
                var image = CCBlock(
                    id: CCEntryPresentation.attachmentBlockId(entryId: entryId, offset: offset),
                    kind: .image, text: attachment.filename ?? "[image]",
                    toolName: nil, media: attachment, isError: false, streamKey: nil)
                image.isUserImage = true
                image.sourceKey = "\(abs).\(row)"
                image.sourceIndex = abs
                row += 1
                out.append(image)
            }
            CCBlockPresentation.trackQuestion(block, index: abs, offset: offset,
                                              row: out.count - 1 - entryStart[offset], openAsk: &openAsk)
        }
        openAsk?.offset = nil
        return (out, BlockCarry(turnStart: turnStart, hideFollowing: hideFollowing, openAsk: openAsk), backPatches)
    }
}
