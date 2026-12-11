import Foundation

/// Copy of the production Cursor paper (same Chinese and English wording).
extension L10n.Cursor {
    static var paperLoading: String { L10n.isZh ? "正在读取这场会话…" : "Loading this session…" }
    static var paperEmpty: String { L10n.isZh ? "这条会话暂无消息" : "No messages in this session yet" }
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
    static var deliveryWaiting: String { L10n.isZh ? "等待网络，恢复后自动发送" : "Waiting for the network; sends automatically" }
    static var deliveryUnknown: String {
        L10n.isZh ? "送达状态未知；为避免重复执行，没有自动重发" : "Delivery is unknown; it was not resent to avoid duplicate execution"
    }
    static var plan: String { L10n.isZh ? "Cursor 提交了一个计划" : "Cursor proposed a plan" }
    static var review: String { L10n.isZh ? "审查变更" : "Review changes" }
    static var reviewLoading: String { L10n.isZh ? "正在读取电脑上的变更…" : "Loading changes from your computer…" }
    static var reviewRefresh: String { L10n.isZh ? "刷新审查" : "Refresh review" }
    /// The computer could not read the working tree (its error code).
    static func reviewUnavailable(_ code: String) -> String {
        code == "cursor_scm_not_repository"
            ? (L10n.isZh ? "这个目录不是 git 仓库，无法显示改动。" : "This folder is not a git repository, so its changes can't be shown.")
            : (L10n.isZh ? "暂时读不到电脑上的变更，可以稍后刷新。" : "Couldn't read the changes on your computer. Try refreshing later.")
    }
    static func reviewSummary(_ changed: Int, truncated: Bool) -> String {
        L10n.isZh ? "\(changed) 个文件有改动\(truncated ? " · 差异已截断" : "")"
            : "\(changed) changed files\(truncated ? " · diff truncated" : "")"
    }
    static var footerPlan: String { L10n.isZh ? "计划" : "Plan" }
    static var generatedImage: String { L10n.isZh ? "生成的图片" : "Generated image" }
    static var generatedArtifact: String { L10n.isZh ? "生成内容" : "Generated artifact" }
    static var codeCopied: String { L10n.isZh ? "已复制代码" : "Code copied" }
}
