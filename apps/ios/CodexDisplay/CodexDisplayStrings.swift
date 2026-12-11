// Production paper strings used by the Codex display layer.
extension L10n.Chat {
        static var imagePending: String { L10n.isZh ? "图片暂未就绪 · 点按重试" : "Image not ready · tap to retry" }
}
extension L10n.Codex {
        static var stopFinished: String { L10n.isZh ? "已结束" : "Finished" }
        static var subagent: String { L10n.isZh ? "子代理" : "Subagent" }
        static var interrupted: String    { L10n.isZh ? "已中断" : "Interrupted" }
        static var askAnswerableTitle: String { L10n.isZh ? "Codex 想问你" : "Codex is asking you" }
        static var askDismiss: String     { L10n.isZh ? "忽略" : "Dismiss" }
        static var askOther: String       { L10n.isZh ? "其他…" : "Other…" }
        static var askOtherPlaceholder: String { L10n.isZh ? "输入你的答案" : "Type your answer" }
        static var askSend: String        { L10n.isZh ? "发送" : "Send" }
        static var askSending: String { L10n.isZh ? "发送中…" : "Sending…" }
        static var askSkip: String { L10n.isZh ? "跳过" : "Skip" }
        static var close: String          { L10n.isZh ? "关闭" : "Close" }
        static var closeQueue: String     { L10n.isZh ? "关闭排队" : "Close Queue" }
        static var copyAction: String     { L10n.isZh ? "复制" : "Copy" }
        static var deliveryAccessibilityConfirming: String { L10n.isZh ? "正在交给 Codex" : "Handing off to Codex" }
        static var deliveryAccessibilityFailed: String { L10n.isZh ? "这条消息未送达，可以重试" : "This message was not delivered and can be retried" }
        static var deliveryWaitingForConnection: String { L10n.isZh ? "网络问题 · 正在重试" : "Network problem · Retrying" }
        static var diffTruncated: String { L10n.isZh ? "… 差异内容过长，已截断显示 …" : "… Diff truncated for display …" }
        static var doneFence: String      { L10n.isZh ? "完成" : "Done" }
        static var editMessage: String    { L10n.isZh ? "编辑消息" : "Edit Message" }
        static var expandFence: String    { L10n.isZh ? "展开" : "Expand" }
        static var fileChangeSubtitle: String { L10n.isZh ? "文件变更" : "File change" }
        static var fileDiff: String { L10n.isZh ? "文件差异" : "File diff" }
        static var messages: String       { L10n.isZh ? "条消息" : "messages" }
        static var noDiffAvailable: String { L10n.isZh ? "这次更改没有可显示的差异" : "No diff is available for this change" }
        static var open: String { L10n.isZh ? "打开" : "Open" }
        static var openFile: String { L10n.isZh ? "打开文件" : "Open File" }
        static var pending: String        { L10n.isZh ? "等待中" : "pending" }
        static var pendingImagePreviewUnavailable: String { L10n.isZh ? "无法在本机预览这张图片" : "This image can't be previewed on this phone" }
        static var plainTextFence: String { L10n.isZh ? "纯文本" : "Plain text" }
        static var queued: String         { L10n.isZh ? "已排队" : "Queued" }
        static var quoteAction: String    { L10n.isZh ? "引用" : "Quote" }
        static var reapplyChange: String { L10n.isZh ? "重新应用" : "Reapply" }
        static func reapplyChanges(_ fileCount: Int) -> String {
            L10n.isZh ? "重新应用这次对 \(fileCount) 个文件的更改" : "Reapply changes in \(fileCount) files"
        }
        static var reapplyingChange: String { L10n.isZh ? "正在应用" : "Reapplying" }
        static var resumeQueued: String { L10n.isZh ? "发送此条" : "Send this message" }
        static func reviewChanges(_ fileCount: Int) -> String {
            L10n.isZh ? "查看这次对 \(fileCount) 个文件的更改" : "Review changes in \(fileCount) files"
        }
        static var reviewChangesTitle: String { L10n.isZh ? "审核更改" : "Review Changes" }
        static func reviewFile(_ index: Int, title: String) -> String {
            L10n.isZh ? "查看第 \(index) 个文件：\(title)" : "Review file \(index): \(title)"
        }
        static func reviewSummary(shown: Int, total: Int) -> String {
            total > shown
                ? (L10n.isZh ? "只读审核 · 显示前 \(shown) / \(total) 个文件" : "Read-only review · first \(shown) of \(total) files")
                : (L10n.isZh ? "只读审核 · \(shown) 个文件" : "Read-only review · \(shown) files")
        }
        static var running: String        { L10n.isZh ? "运行中" : "running" }
        static var selectMultiple: String { L10n.isZh ? "可多选" : "Select one or more" }
        /// The open-source session already words the computer's refusal.
        static func sendFailureReason(_ reason: String?) -> String? {
            reason.flatMap { $0.isEmpty ? nil : $0 }
        }
        static var steerQueued: String    { L10n.isZh ? "引导" : "Steer" }
        static var undoChange: String { L10n.isZh ? "撤销" : "Undo" }
        static func undoChanges(_ fileCount: Int) -> String {
            L10n.isZh ? "撤销这次对 \(fileCount) 个文件的更改" : "Undo changes in \(fileCount) files"
        }
        static var undoingChange: String { L10n.isZh ? "正在撤销" : "Undoing" }
        static var voicePendingLabel: String { L10n.isZh ? "转文字中" : "Transcribing" }
}
extension L10n {
    enum CodexTable {
        static func column(_ n: Int) -> String { L10n.isZh ? "第 \(n) 列" : "Column \(n)" }
        static var compare: String { L10n.isZh ? "表格对照" : "Compare" }
        static var copied: String { L10n.isZh ? "已复制完整表格" : "Complete table copied" }
        static var copy: String { L10n.isZh ? "复制完整表格" : "Copy complete table" }
        static func field(_ row: Int, _ header: String, continuation: Bool) -> String {
            let label = L10n.isZh ? "第 \(row) 行 · \(header)" : "Row \(row) · \(header)"
            return continuation ? label + (L10n.isZh ? "（续）" : " (continued)") : label
        }
        static func header(_ column: Int, continuation: Bool) -> String {
            let label = L10n.isZh ? "表头 · 第 \(column) 列" : "Header · column \(column)"
            return continuation ? label + (L10n.isZh ? "（续）" : " (continued)") : label
        }
        static var open: String { L10n.isZh ? "展开表格" : "Open table" }
        static func preview(_ shown: Int, _ rows: Int, _ columns: Int) -> String {
            L10n.isZh ? "预览前 \(shown) 行 · 查看全部 \(rows) 行、\(columns) 列" : "Preview: \(shown) rows · Open all \(rows) rows, \(columns) columns"
        }
        static var read: String { L10n.isZh ? "逐条阅读" : "Read" }
        static func readRow(_ n: Int) -> String { L10n.isZh ? "阅读第 \(n) 行全文" : "Read full row \(n)" }
        static var snapshot: String { L10n.isZh ? "表格 · 打开时的内容" : "Table · snapshot at opening" }
        static var title: String { L10n.isZh ? "表格" : "Table" }
    }
}
