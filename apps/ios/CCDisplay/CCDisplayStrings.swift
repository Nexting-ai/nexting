// Production paper strings used by the Claude Code display layer.
extension L10n {
  enum CC {
        static var askAnsweredHeader: String { isZh ? "用户已回答提问" : "User answered Claude's questions" }
        static var askNoOptionSelected: String { isZh ? "未选择选项" : "No option selected" }
        static var askAnswerableTitle: String { isZh ? "Claude 想问你" : "Claude is asking you" }
        static var askAnsweredFooter: String { isZh ? "已作答" : "Answered" }
        static var askCheckResult: String { isZh ? "核对结果" : "Check result" }
        static var askConfirmUnknown: String { isZh ? "答案结果待确认，请核对电脑端状态" : "Answer not yet confirmed. Check its status." }
        static var askDismiss: String     { isZh ? "忽略" : "Dismiss" }
        static var askedTitle: String     { isZh ? "Claude 提了一个选择题" : "Claude asked a question" }
        static var askOther: String       { isZh ? "其他…" : "Other…" }
        static var askOtherPlaceholder: String { isZh ? "输入你的答案" : "Type your answer" }
        static var askReadOnly: String    { isZh ? "选择题记录" : "Question asked" }
        static var askSend: String        { isZh ? "发送" : "Send" }
        static var askSending: String { isZh ? "发送中…" : "Sending…" }
        static var askSubmitted: String   { isZh ? "已发送你的选择" : "Your answer was sent" }
        static var copyAll: String        { isZh ? "复制全部" : "Copy All" }
        static var deliveryAwaitingConfirmation: String { isZh ? "等待确认" : "Awaiting confirmation" }
        static var hidePreview: String    { isZh ? "隐藏预览" : "Hide preview" }
        static var queued: String         { isZh ? "已排队" : "Queued" }
        static var runningTag: String     { isZh ? "运行中" : "Running" }
        static var selectMultiple: String { isZh ? "可多选" : "Select one or more" }
        static var showPreview: String    { isZh ? "显示预览" : "Show preview" }
        static var thinkingActive: String { isZh ? "思考中" : "Thinking" }
        static var thinkingTag: String    { isZh ? "思考" : "Thinking" }
        static var voicePendingLabel: String { isZh ? "转文字中" : "Transcribing" }
        static var waitingForConnection: String { isZh ? "网络问题 · 正在重试" : "Network problem · Retrying" }
        static var interrupted: String    { isZh ? "已中断" : "Interrupted" }
        static var attachmentOnlyPlaceholder: String { isZh ? "[附件]" : "[Attachment]" }
        static func taskSummary(pending: Int, inProgress: Int, completed: Int) -> String {
            isZh
                ? "+\(pending) 待办 · \(inProgress) 进行中 · \(completed) 已完成"
                : "+\(pending) pending · \(inProgress) in progress · \(completed) completed"
        }
        /// Collapsed subagent panel: `3 个子 Agent 运行中 · Read(a.ts)`.
        static func subagentRosterSummary(running: Int, activity: String?) -> String {
            let head = isZh ? "\(running) 个子 Agent 运行中" : (running == 1 ? "1 subagent running" : "\(running) subagents running")
            guard let activity, !activity.isEmpty else { return head }
            return "\(head) · \(activity)"
        }
        static func subagentStatus(_ status: String) -> String {
            switch status {
            case "running": return isZh ? "运行中" : "Running"
            case "completed": return isZh ? "已完成" : "Completed"
            case "failed": return isZh ? "失败" : "Failed"
            case "killed": return isZh ? "已停止" : "Stopped"
            default: return status
            }
        }
        static var subagentUntitled: String { isZh ? "子 Agent" : "Subagent" }
        static func taskBlockedBy(_ ids: [String]) -> String {
            isZh ? "被 #\(ids.joined(separator: "、#")) 阻塞" : "Blocked by #\(ids.joined(separator: ", #"))"
        }
    static var transcriptLoadingOlder: String { isZh ? "正在加载更早的对话…" : "Loading earlier messages…" }
    static var transcriptOlderFailed: String { isZh ? "更早的对话暂时加载不了，点按重试。" : "Could not load earlier messages. Tap to retry." }
  }
  enum Chat {
        static var imageLoading: String { isZh ? "正在加载图片…" : "Loading image…" }
        static var imageLoadFailed: String    { isZh ? "图片加载失败，请重试" : "Image failed to load. Try again." }
        static var selectText: String         { isZh ? "选择文本" : "Select Text" }
        static var copyAll: String            { isZh ? "复制全部" : "Copy All" }
  }
  enum Media {
        static var imageExpired: String { isZh ? "图片已过期" : "Image expired" }
  }
}
extension L10n.Codex {
        static var transcriptLoadingOlder: String { L10n.isZh ? "正在加载更早的对话…" : "Loading earlier messages…" }
        static var transcriptOlderFailed: String { L10n.isZh ? "更早的内容暂时未能加载，点按重试。" : "Could not load earlier messages. Tap to retry." }
        static var deliveryFailedRetryable: String { L10n.isZh ? "未送达" : "Not delivered" }
        static var deliveryRetry: String { L10n.isZh ? "重试" : "Retry" }
        static var deliveryDelete: String { L10n.isZh ? "删除" : "Delete" }
}
extension L10n {
  enum Home {
    static var expand: String { isZh ? "展开" : "Expand" }
    static var collapse: String { isZh ? "收起" : "Collapse" }
  }
}
