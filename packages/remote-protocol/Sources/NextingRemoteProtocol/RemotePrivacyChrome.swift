import Foundation

/// Whether the claimed host understands `RemotePrivacyCapability.v1`.
/// `unknown` means the feature lookup failed; it is never treated as support.
public enum RemotePrivacySupport: String, Equatable, Sendable {
    case checking
    case supported
    case unsupported
    case unknown

    public static func from(hostFeatures: [String]?) -> Self {
        guard let hostFeatures else { return .unknown }
        return hostFeatures.contains(RemotePrivacyCapability.v1) ? .supported : .unsupported
    }
}

/// Top-bar pill state. Every case is derived from host truth plus the one
/// request this controller has in flight; the controller never guesses.
public enum RemotePrivacyPill: String, Equatable, Sendable {
    /// Host lacks the capability: gray, tap explains the update.
    case unsupported
    /// Feature lookup failed: gray, tap checks again.
    case unknown
    /// Supported (or still checking) but no host state yet: disabled spinner.
    case awaiting
    /// Supported, yet no host state arrived within `firstStateTimeout` after
    /// control became ready (or `controlReadyFallbackTimeout` after the first
    /// picture when control never became ready): gray, tap asks for the
    /// cover (never a spinner forever).
    case stateMissing
    case turningOn
    case turningOff
    case on
    case off
    /// Requested but not in force: orange, tap retries.
    case failed

    public enum Style: String, Equatable, Sendable {
        case muted
        case plain
        case filled
        case warning
    }

    public var style: Style {
        switch self {
        case .unsupported, .unknown, .stateMissing: return .muted
        case .on: return .filled
        case .failed: return .warning
        case .awaiting, .turningOn, .turningOff, .off: return .plain
        }
    }

    public var showsProgress: Bool {
        self == .awaiting || self == .turningOn || self == .turningOff
    }

    public var isEnabled: Bool { !showsProgress }

    public var systemImage: String {
        switch self {
        case .on: return "eye.slash.fill"
        case .failed: return "exclamationmark.triangle.fill"
        case .stateMissing: return "exclamationmark.circle"
        default: return "eye"
        }
    }

    public func title(chinese: Bool) -> String {
        switch self {
        case .turningOn: return chinese ? "开启中" : "Turning on"
        case .turningOff: return chinese ? "关闭中" : "Turning off"
        case .on: return chinese ? "防窥中" : "Privacy on"
        case .failed: return chinese ? "防窥失效" : "Privacy failed"
        case .unsupported, .unknown, .stateMissing, .awaiting, .off: return chinese ? "防窥" : "Privacy"
        }
    }

    public func accessibilityLabel(chinese: Bool) -> String {
        let status: String
        switch self {
        case .unsupported: status = chinese ? "这台电脑暂不支持" : "Not supported on this computer"
        case .unknown: status = chinese ? "暂时无法确认" : "Not confirmed"
        case .awaiting: status = chinese ? "正在读取" : "Loading"
        case .stateMissing: status = chinese ? "未收到电脑状态" : "No status from the computer"
        case .turningOn: status = chinese ? "开启中" : "Turning on"
        case .turningOff: status = chinese ? "关闭中" : "Turning off"
        case .on: status = chinese ? "已开启" : "On"
        case .off: status = chinese ? "已关闭" : "Off"
        case .failed: status = chinese ? "失效" : "Not in effect"
        }
        return chinese ? "被控端防窥，\(status)" : "Host privacy screen, \(status)"
    }

    public func accessibilityHint(chinese: Bool) -> String {
        let tap: String
        switch self {
        case .on: tap = chinese ? "点按关闭" : "Tap to turn off"
        case .off: tap = chinese ? "点按开启" : "Tap to turn on"
        case .failed, .stateMissing: tap = chinese ? "点按重试" : "Tap to retry"
        case .unsupported: tap = chinese ? "点按查看原因" : "Tap for details"
        case .unknown: tap = chinese ? "点按重新确认" : "Tap to check again"
        case .awaiting, .turningOn, .turningOff: tap = ""
        }
        let more = chinese ? "长按打开安全设置" : "Touch and hold for security settings"
        return tap.isEmpty ? more : (chinese ? "\(tap)，\(more)" : "\(tap). \(more)")
    }
}

/// Short-lived controller notice. `offersUndo` adds a 撤销 action that turns
/// the cover back on.
public struct RemotePrivacyNotice: Equatable, Sendable {
    public enum Kind: String, Equatable, Sendable {
        case turnedOff
        case releasedLocally
        case captureExclusionUnavailable
        case displayUncovered
        case lockOnEndUnconfirmed
        case muteUnavailable
        case updateRequired
        case supportUnknown
        case controlNotReady
        case noResponse
    }

    public let kind: Kind

    public init(_ kind: Kind) {
        self.kind = kind
    }

    public var offersUndo: Bool { kind == .turnedOff }

    public var duration: Duration { kind == .turnedOff ? .seconds(3) : .seconds(4) }

    public func text(chinese: Bool, platform: String? = nil) -> String {
        switch kind {
        case .turnedOff:
            return chinese ? "已关闭防窥，电脑屏幕已亮" : "Privacy screen off. The computer screen is visible"
        case .releasedLocally:
            return chinese ? "电脑本地已解除防窥" : "Privacy screen was turned off on the computer"
        case .captureExclusionUnavailable:
            return chinese
                ? "这台电脑当前无法防窥（画面采集不支持遮挡）"
                : "This computer can't use the privacy screen right now (capture can't exclude it)"
        case .displayUncovered:
            return chinese ? "有显示器未被遮挡，点按重试" : "A display isn't covered. Tap to retry"
        case .lockOnEndUnconfirmed:
            return chinese
                ? "结束锁屏未确认，电脑仍保持防窥遮挡"
                : "Screen lock was not confirmed. The computer screen remains covered."
        case .muteUnavailable:
            return chinese ? "电脑无法静音" : "The computer couldn't be muted"
        case .updateRequired:
            if RemoteTargetPlatform(platform) == .macOS {
                return chinese ? "Mac 上的 Nexting 需要更新后才能防窥" : "Update Nexting on the Mac to use the privacy screen"
            }
            return chinese ? "这台电脑暂不支持防窥。" : "Privacy screen is not supported on this computer."
        case .supportUnknown:
            return chinese
                ? "暂时无法确认这台电脑是否支持防窥，请稍后再试"
                : "Couldn't confirm privacy screen support. Try again shortly"
        case .controlNotReady:
            return chinese ? "控制连接暂未就绪，请稍后再试" : "Control connection is not ready. Try again shortly"
        case .noResponse:
            return chinese ? "电脑未响应防窥设置，请重试" : "The computer didn't respond. Try again"
        }
    }

    public static func undoTitle(chinese: Bool) -> String {
        chinese ? "撤销" : "Undo"
    }

    /// Host reason → notice. `screen_locked` stays quiet: the cover resumes
    /// after unlock.
    public static func forReason(_ reason: String?) -> Self? {
        switch reason {
        case RemotePrivacyReason.releasedLocally: return Self(.releasedLocally)
        case RemotePrivacyReason.captureExclusionUnavailable: return Self(.captureExclusionUnavailable)
        case RemotePrivacyReason.displayUncovered: return Self(.displayUncovered)
        case RemotePrivacyReason.lockOnEndUnconfirmed: return Self(.lockOnEndUnconfirmed)
        case RemotePrivacyReason.muteUnavailable: return Self(.muteUnavailable)
        default: return nil
        }
    }
}

/// Copy for the 「安全」 sheet, shared by every controller.
public enum RemotePrivacySheetCopy {
    public static func title(chinese: Bool) -> String { chinese ? "安全" : "Security" }
    public static func screen(chinese: Bool) -> String { chinese ? "被控端防窥" : "Host privacy screen" }
    public static func mute(chinese: Bool) -> String { chinese ? "被控端静音" : "Mute the host" }
    public static func lockOnEnd(chinese: Bool) -> String {
        chinese ? "远程结束后锁定这台电脑" : "Lock this computer when the session ends"
    }
    public static func remembered(chinese: Bool) -> String {
        chinese ? "设置会记住，下次连接这台电脑时沿用" : "These settings are remembered for the next session with this computer"
    }
    public static func localRelease(chinese: Bool, platform: String? = nil) -> String {
        if RemoteTargetPlatform(platform) == .macOS {
            return chinese ? "在 Mac 上按解除防窥快捷键（默认 ⌃⌥⌘P）可本地解除" : "Press the release shortcut on the Mac (default ⌃⌥⌘P) to turn the privacy screen off locally"
        }
        return chinese ? "请在被控电脑的 Nexting 中检查防窥设置。" : "Check privacy screen settings in Nexting on the controlled computer."
    }
    public static func done(chinese: Bool) -> String { chinese ? "完成" : "Done" }
    public static func open(chinese: Bool) -> String { chinese ? "安全设置" : "Security Settings" }
    public static func mutedActual(chinese: Bool, muted: Bool) -> String {
        muted ? (chinese ? "电脑已静音" : "Computer is muted") : (chinese ? "电脑未静音" : "Computer is not muted")
    }
}

public struct RemotePrivacyRequest: Equatable, Sendable {
    public let sequence: UInt64
    public let settings: RemotePrivacySettings
}

/// Pure controller-side privacy state. One instance per controller; reset
/// at every connection attempt. Sequences stay monotonic across resets so a
/// late answer from an older attempt cannot match a newer request.
public struct RemotePrivacyControllerModel: Equatable, Sendable {
    /// Bound on a single request round trip before the spinner fails visibly.
    public static let requestTimeout: Duration = .seconds(10)
    /// After control is ready, a supporting host sends its state at once.
    /// Past this bound the pill stops spinning and offers a retry.
    public static let firstStateTimeout: Duration = .seconds(10)
    /// The host sends privacy state only after controlReady, so the first
    /// picture alone never starts `firstStateTimeout`. A host that shows
    /// video yet never reaches control ready (and never says control is
    /// unavailable) is bounded by this longer wait from the first picture.
    public static let controlReadyFallbackTimeout: Duration = .seconds(60)

    public private(set) var support: RemotePrivacySupport = .checking
    public private(set) var state: RemotePrivacyState?
    public private(set) var pending: RemotePrivacyRequest?
    /// No host state arrived within `firstStateTimeout` of control ready.
    public private(set) var stateOverdue = false
    private var lastSequence: UInt64 = 0

    public init() {}

    public mutating func reset() {
        support = .checking
        state = nil
        pending = nil
        stateOverdue = false
    }

    /// The first-state deadline passed. Ignored once a state exists.
    public mutating func markStateOverdue() {
        guard state == nil else { return }
        stateOverdue = true
    }

    /// A request may be sent: the host has reported state, or it advertised
    /// support but its first state is overdue (retry path).
    public var canRequest: Bool {
        state != nil || (support == .supported && stateOverdue)
    }

    public mutating func setSupport(hostFeatures: [String]?) {
        // A received state already proves support.
        guard state == nil else { return }
        support = RemotePrivacySupport.from(hostFeatures: hostFeatures)
    }

    public mutating func markChecking() {
        guard state == nil else { return }
        support = .checking
    }

    /// Whether the host is covering (or about to). Drives the toggle and
    /// the spinner direction; `settings.screen` may stay true after a local
    /// release, so it is not the source.
    public var isCovering: Bool {
        guard let state else { return false }
        return state.screen == .on || state.screen == .applying
    }

    public var pill: RemotePrivacyPill {
        if let pending, pending.settings.screen != isCovering {
            return pending.settings.screen ? .turningOn : .turningOff
        }
        guard let state else {
            switch support {
            case .unsupported: return .unsupported
            case .unknown: return .unknown
            case .supported: return stateOverdue ? .stateMissing : .awaiting
            case .checking: return .awaiting
            }
        }
        switch state.screen {
        case .on: return .on
        case .applying: return .turningOn
        case .failed: return .failed
        default: return .off
        }
    }

    /// Settings shown in the sheet: the in-flight request, else host truth.
    public var displayedSettings: RemotePrivacySettings {
        pending?.settings ?? state?.settings ?? .off
    }

    /// The sheet's 防窥 row: the in-flight request, else whether the host
    /// is actually covering (not the remembered setting).
    public var displayedScreen: Bool {
        pending?.settings.screen ?? isCovering
    }

    /// Settings the sheet sends when one row changes; the others keep
    /// their displayed values.
    public func settings(
        screen: Bool? = nil,
        mute: Bool? = nil,
        lockOnEnd: Bool? = nil
    ) -> RemotePrivacySettings {
        let base = displayedSettings
        return RemotePrivacySettings(
            screen: screen ?? displayedScreen,
            mute: mute ?? base.mute,
            lockOnEnd: lockOnEnd ?? base.lockOnEnd
        )
    }

    /// Settings a pill tap asks for, keeping mute / lock-on-end. Failed
    /// retries the cover. Nil until the host has reported a state.
    public func toggledScreenSettings() -> RemotePrivacySettings? {
        guard pending == nil else { return nil }
        guard state != nil else {
            // Nothing known: ask for the cover alone, never mute or lock.
            return canRequest
                ? RemotePrivacySettings(screen: true, mute: false, lockOnEnd: false) : nil
        }
        var settings = displayedSettings
        settings.screen = !isCovering
        return settings
    }

    /// Records a request about to be sent. Nil when no host state exists
    /// (support unproven) — optional frames never reach an unknown host.
    public mutating func beginRequest(_ settings: RemotePrivacySettings) -> UInt64? {
        guard canRequest else { return nil }
        lastSequence &+= 1
        pending = RemotePrivacyRequest(sequence: lastSequence, settings: settings)
        return lastSequence
    }

    /// The send failed or timed out; drop the spinner.
    @discardableResult
    public mutating func cancelRequest(sequence: UInt64) -> Bool {
        guard pending?.sequence == sequence else { return false }
        pending = nil
        return true
    }

    /// Applies a host state. Returns the notice to show, if any. A state
    /// answering an older request than the one in flight is stale and ignored.
    public mutating func apply(_ incoming: RemotePrivacyState) -> RemotePrivacyNotice? {
        if let requestId = incoming.requestId, let pending, requestId < pending.sequence {
            return nil
        }
        let previous = state
        state = incoming
        support = .supported
        var answered: RemotePrivacyRequest?
        if let requestId = incoming.requestId, requestId == pending?.sequence {
            answered = pending
            pending = nil
        }
        if let answered, !answered.settings.screen, incoming.screen == .off,
            let previous, previous.screen != .off {
            return RemotePrivacyNotice(.turnedOff)
        }
        guard answered != nil || incoming.reason != previous?.reason else { return nil }
        return RemotePrivacyNotice.forReason(incoming.reason)
    }
}
