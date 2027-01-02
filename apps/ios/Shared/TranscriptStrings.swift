// Resolve the language at display time so a host can update it without reloading the session.

extension L10n.Chat {
    static var imageLoading: String { L10n.isZh ? "正在加载图片…" : "Loading image…" }
    static var imageLoadFailed: String { L10n.isZh ? "图片加载失败，请重试" : "Image failed to load. Try again." }
    static var selectText: String { L10n.isZh ? "选择文本" : "Select Text" }
    static var copyAll: String { L10n.isZh ? "复制全部" : "Copy All" }
    static var imagePending: String { L10n.isZh ? "图片暂未就绪 · 点按重试" : "Image not ready · tap to retry" }
}

extension L10n.Home {
    static var expand: String { L10n.isZh ? "展开" : "Expand" }
    static var collapse: String { L10n.isZh ? "收起" : "Collapse" }
}

extension L10n.Media {
    static var imageExpired: String { L10n.isZh ? "图片已过期" : "Image expired" }
}

extension L10n.CC {
    static var askAnsweredHeader: String { L10n.isZh ? "用户已回答提问" : "User answered Claude's questions" }
    static var askNoOptionSelected: String { L10n.isZh ? "未选择选项" : "No option selected" }
    static var askAnswerableTitle: String { L10n.isZh ? "Claude 想问你" : "Claude is asking you" }
    static var askAnsweredFooter: String { L10n.isZh ? "已作答" : "Answered" }
    static var askCheckResult: String { L10n.isZh ? "核对结果" : "Check result" }
    static var askConfirmUnknown: String { L10n.isZh ? "答案结果待确认，请核对电脑端状态" : "Answer not yet confirmed. Check its status." }
    static var askDismiss: String { L10n.isZh ? "忽略" : "Dismiss" }
    static var askedTitle: String { L10n.isZh ? "Claude 提了一个选择题" : "Claude asked a question" }
    static var askOther: String { L10n.isZh ? "其他…" : "Other…" }
    static var askOtherPlaceholder: String { L10n.isZh ? "输入你的答案" : "Type your answer" }
    static var askReadOnly: String { L10n.isZh ? "选择题记录" : "Question asked" }
    static var askSend: String { L10n.isZh ? "发送" : "Send" }
    static var askSending: String { L10n.isZh ? "发送中…" : "Sending…" }
    static var askSubmitted: String { L10n.isZh ? "已发送你的选择" : "Your answer was sent" }
    static var copyAll: String { L10n.isZh ? "复制全部" : "Copy All" }
    static var deliveryAwaitingConfirmation: String { L10n.isZh ? "等待确认" : "Awaiting confirmation" }
    static var hidePreview: String { L10n.isZh ? "隐藏预览" : "Hide preview" }
    static var queued: String { L10n.isZh ? "已排队" : "Queued" }
    static var runningTag: String { L10n.isZh ? "运行中" : "Running" }
    static var selectMultiple: String { L10n.isZh ? "可多选" : "Select one or more" }
    static var showPreview: String { L10n.isZh ? "显示预览" : "Show preview" }
    static var thinkingActive: String { L10n.isZh ? "思考中" : "Thinking" }
    static var thinkingTag: String { L10n.isZh ? "思考" : "Thinking" }
    static var voicePendingLabel: String { L10n.isZh ? "转文字中" : "Transcribing" }
    static var waitingForConnection: String { L10n.isZh ? "网络问题 · 正在重试" : "Network problem · Retrying" }
    static var interrupted: String { L10n.isZh ? "已中断" : "Interrupted" }
    static var attachmentOnlyPlaceholder: String { L10n.isZh ? "[附件]" : "[Attachment]" }
    static func taskSummary(pending: Int, inProgress: Int, completed: Int) -> String {
        L10n.isZh
            ? "+\(pending) 待办 · \(inProgress) 进行中 · \(completed) 已完成"
            : "+\(pending) pending · \(inProgress) in progress · \(completed) completed"
    }
    /// Collapsed subagent panel: `3 个子 Agent 运行中 · Read(a.ts)`.
    static func subagentRosterSummary(running: Int, activity: String?) -> String {
        let head = L10n.isZh ? "\(running) 个子 Agent 运行中" : (running == 1 ? "1 subagent running" : "\(running) subagents running")
        guard let activity, !activity.isEmpty else { return head }
        return "\(head) · \(activity)"
    }
    static func subagentStatus(_ status: String) -> String {
        switch status {
        case "running": return L10n.isZh ? "运行中" : "Running"
        case "completed": return L10n.isZh ? "已完成" : "Completed"
        case "failed": return L10n.isZh ? "失败" : "Failed"
        case "killed": return L10n.isZh ? "已停止" : "Stopped"
        default: return status
        }
    }
    static var subagentUntitled: String { L10n.isZh ? "子 Agent" : "Subagent" }
    static func taskBlockedBy(_ ids: [String]) -> String {
        L10n.isZh ? "被 #\(ids.joined(separator: "、#")) 阻塞" : "Blocked by #\(ids.joined(separator: ", #"))"
    }
    static var transcriptLoadingOlder: String { L10n.isZh ? "正在加载更早的对话…" : "Loading earlier messages…" }
}

extension L10n.Codex {
    static var transcriptLoadingOlder: String { L10n.isZh ? "正在加载更早的对话…" : "Loading earlier messages…" }
    static var transcriptOlderFailed: String { L10n.isZh ? "更早的内容暂时未能加载，点按重试。" : "Could not load earlier messages. Tap to retry." }
    static var deliveryFailedRetryable: String { L10n.isZh ? "未送达" : "Not delivered" }
    static var deliveryRetry: String { L10n.isZh ? "重试" : "Retry" }
    static var deliveryDelete: String { L10n.isZh ? "删除" : "Delete" }
    static var stopFinished: String { L10n.isZh ? "已结束" : "Finished" }
    static var subagent: String { L10n.isZh ? "子代理" : "Subagent" }
    static var interrupted: String { L10n.isZh ? "已中断" : "Interrupted" }
    static var askAnswerableTitle: String { L10n.isZh ? "Codex 想问你" : "Codex is asking you" }
    static var askDismiss: String { L10n.isZh ? "忽略" : "Dismiss" }
    static var askOther: String { L10n.isZh ? "其他…" : "Other…" }
    static var askOtherPlaceholder: String { L10n.isZh ? "输入你的答案" : "Type your answer" }
    static var askSend: String { L10n.isZh ? "发送" : "Send" }
    static var askSending: String { L10n.isZh ? "发送中…" : "Sending…" }
    static var askSkip: String { L10n.isZh ? "跳过" : "Skip" }
    static var close: String { L10n.isZh ? "关闭" : "Close" }
    static var closeQueue: String { L10n.isZh ? "关闭排队" : "Close Queue" }
    static var copyAction: String { L10n.isZh ? "复制" : "Copy" }
    static var deliveryAccessibilityConfirming: String { L10n.isZh ? "正在交给 Codex" : "Handing off to Codex" }
    static var deliveryAccessibilityFailed: String { L10n.isZh ? "这条消息未送达，可以重试" : "This message was not delivered and can be retried" }
    static var deliveryWaitingForConnection: String { L10n.isZh ? "网络问题 · 正在重试" : "Network problem · Retrying" }
    static var diffTruncated: String { L10n.isZh ? "… 差异内容过长，已截断显示 …" : "… Diff truncated for display …" }
    static var doneFence: String { L10n.isZh ? "完成" : "Done" }
    static var editMessage: String { L10n.isZh ? "编辑消息" : "Edit Message" }
    static var expandFence: String { L10n.isZh ? "展开" : "Expand" }
    static var fileChangeSubtitle: String { L10n.isZh ? "文件变更" : "File change" }
    static var fileDiff: String { L10n.isZh ? "文件差异" : "File diff" }
    static var messages: String { L10n.isZh ? "条消息" : "messages" }
    static var noDiffAvailable: String { L10n.isZh ? "这次更改没有可显示的差异" : "No diff is available for this change" }
    static var open: String { L10n.isZh ? "打开" : "Open" }
    static var openFile: String { L10n.isZh ? "打开文件" : "Open File" }
    static var pending: String { L10n.isZh ? "等待中" : "pending" }
    static var pendingImagePreviewUnavailable: String { L10n.isZh ? "无法在本机预览这张图片" : "This image can't be previewed on this phone" }
    static var plainTextFence: String { L10n.isZh ? "纯文本" : "Plain text" }
    static var queued: String { L10n.isZh ? "已排队" : "Queued" }
    static var quoteAction: String { L10n.isZh ? "引用" : "Quote" }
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
    static var running: String { L10n.isZh ? "运行中" : "running" }
    static var selectMultiple: String { L10n.isZh ? "可多选" : "Select one or more" }
    static var steerQueued: String { L10n.isZh ? "引导" : "Steer" }
    static var undoChange: String { L10n.isZh ? "撤销" : "Undo" }
    static func undoChanges(_ fileCount: Int) -> String {
        L10n.isZh ? "撤销这次对 \(fileCount) 个文件的更改" : "Undo changes in \(fileCount) files"
    }
    static var undoingChange: String { L10n.isZh ? "正在撤销" : "Undoing" }
    static var voicePendingLabel: String { L10n.isZh ? "转文字中" : "Transcribing" }
    static var recentSessions: String { L10n.isZh ? "最近会话" : "Recent sessions" }
    static var viewAll: String { L10n.isZh ? "查看全部" : "View all" }
    static var newSession: String { L10n.isZh ? "新建会话" : "New session" }
}

extension L10n.Cursor {
    static var paperLoading: String { L10n.isZh ? "正在读取这场会话…" : "Loading this session…" }
    static var copyReply: String { L10n.isZh ? "复制" : "Copy" }
    static var readFull: String { L10n.isZh ? "阅读全文 ›" : "Read in full ›" }
    static var paperTailTruncated: String {
        L10n.isZh ? "回复过长，纸面只显示了前段 — 点「阅读全文」查看完整内容"
            : "Very long reply: the paper shows the beginning only — tap Read in full for the complete text"
    }
    static var sort: String { L10n.isZh ? "排序" : "Sort" }
    static var thought: String { L10n.isZh ? "思考" : "Thought" }
    static func changesCount(_ n: Int) -> String { L10n.isZh ? "更改 +\(n)" : "Changes +\(n)" }
    static var deliveryFailedRetryable: String { L10n.isZh ? "未送达" : "Not delivered" }
    static var deliveryRetry: String { L10n.isZh ? "重试" : "Retry" }
    static var deliveryDelete: String { L10n.isZh ? "删除" : "Delete" }
    static var deliveryUnknown: String {
        L10n.isZh ? "送达状态未知；为避免重复执行，没有自动重发" : "Delivery is unknown; it was not resent to avoid duplicate execution"
    }
    static var plan: String { L10n.isZh ? "Cursor 提交了一个计划" : "Cursor proposed a plan" }
    static var review: String { L10n.isZh ? "审查变更" : "Review changes" }
}

extension L10n.Grok {
    static var sending: String { L10n.isZh ? "发送中…" : "Sending…" }
    static var queued: String { L10n.isZh ? "已排队" : "Queued" }
    static var attachmentUploadFailed: String { L10n.isZh ? "附件上传失败" : "Attachment upload failed" }
    static var attachmentTooLarge: String { L10n.isZh ? "附件过大" : "Attachment too large" }
    static var attachmentUnsupported: String { L10n.isZh ? "附件类型不支持" : "Attachment type not supported" }
    static var attachmentSignIn: String { L10n.isZh ? "需要重新登录才能上传" : "Sign in again to upload" }
    static var attachmentMissing: String { L10n.isZh ? "附件已不在这台手机上" : "Attachment is no longer on this phone" }
    static var computerOffline: String { L10n.isZh ? "电脑不在线，消息未发送" : "Computer offline · not sent" }
    static var imageUnavailable: String { L10n.isZh ? "电脑没能取得图片，消息未发送" : "The computer could not get the image · not sent" }
    static var mediaKeyUnavailable: String { L10n.isZh ? "加密图片无法解密，消息未发送" : "An encrypted image couldn't be decrypted · not sent" }
    static var notConnected: String { L10n.isZh ? "未连接，消息未发送" : "No connection · not sent" }
    static var signIn: String { L10n.isZh ? "登录" : "Sign in" }
    static var waitingForConnection: String { L10n.isZh ? "网络问题 · 正在重试" : "Network problem · Retrying" }
    static func attachmentLimit(_ max: Int) -> String { L10n.isZh ? "最多 \(max) 个附件" : "Up to \(max) attachments" }
}
