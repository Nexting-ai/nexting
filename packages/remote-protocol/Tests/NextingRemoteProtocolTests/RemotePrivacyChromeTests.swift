import Foundation
import Testing
@testable import NextingRemoteProtocol

private func hostState(
    screen: RemotePrivacyScreenStatus,
    settings: RemotePrivacySettings? = nil,
    reason: String? = nil,
    requestId: UInt64? = nil
) -> RemotePrivacyState {
    RemotePrivacyState(
        settings: settings ?? RemotePrivacySettings(
            screen: screen != .off, mute: false, lockOnEnd: false
        ),
        screen: screen,
        coveredDisplays: screen == .on ? 1 : 0,
        muted: false,
        reason: reason,
        requestId: requestId
    )
}

private func begin(
    _ model: inout RemotePrivacyControllerModel,
    _ settings: RemotePrivacySettings
) throws -> UInt64 {
    let sequence = model.beginRequest(settings)
    return try #require(sequence)
}

@Test
func privacyPillDerivesFromSupportBeforeFirstState() {
    var model = RemotePrivacyControllerModel()
    #expect(model.pill == .awaiting)
    #expect(!model.pill.isEnabled)
    model.setSupport(hostFeatures: ["other.v1"])
    #expect(model.pill == .unsupported)
    #expect(model.pill.style == .muted)
    model.setSupport(hostFeatures: nil)
    #expect(model.pill == .unknown)
    model.setSupport(hostFeatures: [RemotePrivacyCapability.v1])
    #expect(model.pill == .awaiting)
    #expect(model.toggledScreenSettings() == nil)
    let refused = model.beginRequest(.off)
    #expect(refused == nil)
}

@Test
func privacyStateProvesSupportAndDrivesPill() {
    var model = RemotePrivacyControllerModel()
    model.setSupport(hostFeatures: [])
    _ = model.apply(hostState(screen: .off))
    #expect(model.support == .supported)
    #expect(model.pill == .off)
    // Later lookups cannot demote a host that already answered.
    model.setSupport(hostFeatures: [])
    #expect(model.pill == .off)
    _ = model.apply(hostState(screen: .applying))
    #expect(model.pill == .turningOn)
    _ = model.apply(hostState(screen: .on))
    #expect(model.pill == .on)
    #expect(model.pill.systemImage == "eye.slash.fill")
    #expect(model.pill.style == .filled)
    _ = model.apply(hostState(screen: .failed, reason: RemotePrivacyReason.displayUncovered))
    #expect(model.pill == .failed)
    #expect(model.pill.style == .warning)
}

@Test
func privacyToggleKeepsOtherSettingsAndShowsDirection() throws {
    var model = RemotePrivacyControllerModel()
    let settings = RemotePrivacySettings(screen: false, mute: true, lockOnEnd: true)
    _ = model.apply(hostState(screen: .off, settings: settings))
    let request = try #require(model.toggledScreenSettings())
    #expect(request == RemotePrivacySettings(screen: true, mute: true, lockOnEnd: true))
    let sequence = try begin(&model, request)
    #expect(model.pill == .turningOn)
    #expect(model.toggledScreenSettings() == nil)
    #expect(model.displayedSettings == request)
    let notice = model.apply(hostState(screen: .on, settings: request, requestId: sequence))
    #expect(notice == nil)
    #expect(model.pending == nil)
    #expect(model.pill == .on)

    let off = try #require(model.toggledScreenSettings())
    #expect(off.screen == false && off.mute && off.lockOnEnd)
    let offSequence = try begin(&model, off)
    #expect(model.pill == .turningOff)
    let undo = model.apply(hostState(screen: .off, settings: off, requestId: offSequence))
    #expect(undo == RemotePrivacyNotice(.turnedOff))
    #expect(undo?.offersUndo == true)
    #expect(undo?.duration == .seconds(3))
}

@Test
func privacyFailedTapRetriesCover() {
    var model = RemotePrivacyControllerModel()
    _ = model.apply(hostState(screen: .failed, reason: RemotePrivacyReason.displayUncovered))
    #expect(model.toggledScreenSettings()?.screen == true)
}

@Test
func privacyLocalReleaseTurnsOnAgainDespiteRememberedSetting() {
    var model = RemotePrivacyControllerModel()
    let remembered = RemotePrivacySettings(screen: true, mute: false, lockOnEnd: false)
    _ = model.apply(hostState(screen: .on, settings: remembered))
    let notice = model.apply(hostState(
        screen: .off, settings: remembered, reason: RemotePrivacyReason.releasedLocally
    ))
    #expect(notice == RemotePrivacyNotice(.releasedLocally))
    #expect(model.pill == .off)
    #expect(model.toggledScreenSettings()?.screen == true)
    // The same reason repeated by an unrelated host update stays quiet.
    let repeated = model.apply(hostState(
        screen: .off, settings: remembered, reason: RemotePrivacyReason.releasedLocally
    ))
    #expect(repeated == nil)
}

@Test
func privacyIgnoresStaleAnswersAndKeepsLatestPending() throws {
    var model = RemotePrivacyControllerModel()
    _ = model.apply(hostState(screen: .off))
    let first = try begin(&model, RemotePrivacySettings(screen: true, mute: false, lockOnEnd: false))
    let cancelled = model.cancelRequest(sequence: first)
    #expect(cancelled)
    let second = try begin(&model, RemotePrivacySettings(screen: true, mute: true, lockOnEnd: false))
    #expect(second > first)
    let stale = model.apply(hostState(screen: .failed, requestId: first))
    #expect(stale == nil)
    #expect(model.state?.screen == .off)
    #expect(model.pending?.sequence == second)
    // Host-initiated updates are truth but do not clear the pending request.
    _ = model.apply(hostState(screen: .applying))
    #expect(model.pending?.sequence == second)
    _ = model.apply(hostState(screen: .on, requestId: second))
    #expect(model.pending == nil)
}

@Test
func privacyResetKeepsSequencesMonotonic() throws {
    var model = RemotePrivacyControllerModel()
    _ = model.apply(hostState(screen: .off))
    let before = try begin(&model, .off)
    model.reset()
    #expect(model.state == nil && model.pending == nil && model.support == .checking)
    _ = model.apply(hostState(screen: .off))
    let after = try begin(&model, .off)
    #expect(after > before)
}

@Test
func privacyAnsweredFailureRepeatsItsReason() throws {
    var model = RemotePrivacyControllerModel()
    _ = model.apply(hostState(screen: .failed, reason: RemotePrivacyReason.captureExclusionUnavailable))
    let retry = try #require(model.toggledScreenSettings())
    let sequence = try begin(&model, retry)
    let notice = model.apply(hostState(
        screen: .failed, reason: RemotePrivacyReason.captureExclusionUnavailable, requestId: sequence
    ))
    #expect(notice == RemotePrivacyNotice(.captureExclusionUnavailable))
}

@Test
func privacyReasonCopyMapsEveryHostReason() {
    #expect(RemotePrivacyNotice.forReason(RemotePrivacyReason.releasedLocally)?.text(chinese: true) == "电脑本地已解除防窥")
    #expect(RemotePrivacyNotice.forReason(RemotePrivacyReason.captureExclusionUnavailable)?.text(chinese: true)
        == "这台电脑当前无法防窥（画面采集不支持遮挡）")
    #expect(RemotePrivacyNotice.forReason(RemotePrivacyReason.displayUncovered)?.text(chinese: true) == "有显示器未被遮挡，点按重试")
    #expect(RemotePrivacyNotice.forReason(RemotePrivacyReason.muteUnavailable)?.text(chinese: true) == "电脑无法静音")
    #expect(RemotePrivacyNotice.forReason(RemotePrivacyReason.screenLocked) == nil)
    #expect(RemotePrivacyNotice.forReason(nil) == nil)
    #expect(RemotePrivacyNotice.forReason("future_reason") == nil)
    #expect(RemotePrivacyNotice(.turnedOff).text(chinese: true) == "已关闭防窥，电脑屏幕已亮")
    #expect(RemotePrivacyNotice(.updateRequired).text(chinese: true, platform: "macos") == "Mac 上的 Nexting 需要更新后才能防窥")
}

@Test
func privacyPillTitlesMatchSpec() {
    #expect(RemotePrivacyPill.unsupported.title(chinese: true) == "防窥")
    #expect(RemotePrivacyPill.turningOn.title(chinese: true) == "开启中")
    #expect(RemotePrivacyPill.turningOff.title(chinese: true) == "关闭中")
    #expect(RemotePrivacyPill.on.title(chinese: true) == "防窥中")
    #expect(RemotePrivacyPill.off.title(chinese: true) == "防窥")
    #expect(RemotePrivacyPill.failed.title(chinese: true) == "防窥失效")
    #expect(RemotePrivacyPill.off.systemImage == "eye")
}

@Test
func privacySheetRowsReflectCoverNotRememberedSetting() {
    var model = RemotePrivacyControllerModel()
    let remembered = RemotePrivacySettings(screen: true, mute: true, lockOnEnd: false)
    _ = model.apply(hostState(
        screen: .off, settings: remembered, reason: RemotePrivacyReason.releasedLocally
    ))
    #expect(model.displayedScreen == false)
    #expect(model.settings(lockOnEnd: true)
        == RemotePrivacySettings(screen: false, mute: true, lockOnEnd: true))
    #expect(model.settings(screen: true).screen)
}

@Test
func privacyOverdueFirstStateBecomesTappableRetry() throws {
    var model = RemotePrivacyControllerModel()
    // Unproven support never unlocks a request, even when overdue.
    model.markStateOverdue()
    #expect(model.pill == .awaiting)
    #expect(!model.canRequest)
    model.setSupport(hostFeatures: [RemotePrivacyCapability.v1])
    #expect(model.pill == .stateMissing)
    #expect(model.pill.isEnabled && !model.pill.showsProgress)
    let retry = try #require(model.toggledScreenSettings())
    #expect(retry == RemotePrivacySettings(screen: true, mute: false, lockOnEnd: false))
    let sequence = try begin(&model, retry)
    #expect(model.pill == .turningOn)
    // A timed-out retry returns to the tappable state, not a spinner.
    model.cancelRequest(sequence: sequence)
    #expect(model.pill == .stateMissing)
    _ = model.apply(hostState(screen: .on, requestId: nil))
    #expect(model.pill == .on)
    model.reset()
    #expect(!model.stateOverdue)
    #expect(model.pill == .awaiting)
}

@Test
func privacyFirstPictureFallbackOutlastsControlReadyWindow() {
    // Viewing without control must not reach 「未收到 Mac 状态」 on the
    // control-ready window; the fallback only bounds a host that never
    // becomes ready.
    #expect(
        RemotePrivacyControllerModel.controlReadyFallbackTimeout
            > RemotePrivacyControllerModel.firstStateTimeout * 3
    )
}

@Test func unconfirmedLockReportsThatPrivacyCoverRemains() {
    let notice = RemotePrivacyNotice.forReason(RemotePrivacyReason.lockOnEndUnconfirmed)
    #expect(notice?.kind == .lockOnEndUnconfirmed)
    #expect(notice?.offersUndo == false)
    #expect(notice?.text(chinese: false) == "Screen lock was not confirmed. The computer screen remains covered.")
}
