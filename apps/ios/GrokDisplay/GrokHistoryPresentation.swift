import Foundation

/// A server can report a ready attachment before the phone has loaded the image.
enum GrokHistoryAttachmentState: String, Equatable {
    case pending
    case loading
    case ready
    case unavailable
}

extension GrokHistoryRecoveryPolicy {
    static func clientMediaState(
        serverState: String?,
        imageLoaded: Bool,
        downloadFailed: Bool
    ) -> GrokHistoryAttachmentState {
        if downloadFailed { return .unavailable }
        if imageLoaded { return .ready }
        let server = GrokHistoryAttachmentState(rawValue: serverState ?? "")
            ?? ((serverState == nil || serverState == "ready") ? .loading : .pending)
        if server == .ready { return .loading }
        return server
    }
}

extension GrokHistoryUserCopy {
    static func imageUnavailable(isZh: Bool) -> String {
        isZh ? "图片暂时无法显示" : "Image can't be shown right now"
    }

    static func recordUnavailable(isZh: Bool) -> String {
        isZh ? "这条内容暂时无法显示" : "This item can't be shown right now"
    }

    static func olderPageFailed(isZh: Bool) -> String {
        isZh ? "更早消息暂未加载 · 重试" : "Earlier messages didn't load · Retry"
    }

    static func retryImage(isZh: Bool) -> String {
        isZh ? "重试图片" : "Retry image"
    }

    static func attachmentCopy(reason: String?, isZh: Bool) -> String {
        if reason == "source_missing" { return sourceImageMissing(isZh: isZh) }
        return imageUnavailable(isZh: isZh)
    }
}
