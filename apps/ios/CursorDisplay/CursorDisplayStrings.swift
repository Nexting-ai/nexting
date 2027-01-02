import Foundation

/// Cursor controls and status messages specific to this session reader.
extension L10n.Cursor {
    static var paperEmpty: String { L10n.isZh ? "这条会话暂无消息" : "No messages in this session yet" }
    static var deliveryWaiting: String { L10n.isZh ? "等待网络，恢复后自动发送" : "Waiting for the network; sends automatically" }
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
