import Foundation
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteWebRTC

@Test func replayDoesNotProveNewPictureOrResetItsAge() {
    var progress = RemoteSourceProgress()
    progress.submit(fresh: true, replay: false, now: 10)
    for _ in 0..<5 { progress.submit(fresh: false, replay: true, now: 11) }
    progress.submit(fresh: false, replay: false, now: 11)
    let fields = progress.fields(now: 12)
    #expect(fields["freshTotal"] == "1")
    #expect(fields["replayTotal"] == "5")
    #expect(fields["unconfirmedTotal"] == "1")
    #expect(fields["freshAgeMs"] == "2000.0")
}

@Test func rendererReceiptsIgnoreDuplicateRedrawsAndShowAStalledPresentation() {
    var progress = RemotePresentationProgress()
    #expect(progress.fields(now: 1)["presentedAgeMs"] == nil)
    progress.presented(version: 10, now: 2)
    progress.presented(version: 10, now: 3)
    progress.presented(version: 9, now: 4)
    #expect(progress.fields(now: 5)["presentedTotal"] == "1")
    #expect(progress.fields(now: 5)["presentedAgeMs"] == "3000.0")
    progress.presented(version: 15, now: 6)
    #expect(progress.fields(now: 7)["presentedTotal"] == "2")
    #expect(progress.fields(now: 7)["presentedVersion"] == "15")
}

@Test func startupTargetsThirtyFramesWithoutExpandingExplicitLowerProfiles() {
    let startup = WebRTCVideoStartupPolicy(enabled: true)
    #expect(startup.limitFramesPerSecond(30) == 30)
    #expect(startup.limitFramesPerSecond(60) == 60)
    #expect(startup.limitFramesPerSecond(15) == 15)
}

@Test func presentationTimingSeparatesMainQueueDrawAndDisplayWaits() {
    var progress = RemotePresentationProgress()
    let timing = RemoteFramePresentationTiming(acceptedAt: 1, drawStartedAt: 1.020,
        submittedAt: 1.024, callbackAt: 1.040)
    progress.presented(version: 1, now: 1.050, timing: timing)
    progress.presented(version: 1, now: 2, timing: timing)
    let fields = progress.takeTimingFields()
    #expect(fields["renderSamples"] == "1")
    #expect(abs(Double(fields["decodeToDrawMs"]!)! - 20) < 0.001)
    #expect(abs(Double(fields["drawSubmitMs"]!)! - 4) < 0.001)
    #expect(abs(Double(fields["submitToCallbackMs"]!)! - 16) < 0.001)
    #expect(abs(Double(fields["callbackToMainMs"]!)! - 10) < 0.001)
    #expect(progress.takeTimingFields().isEmpty)
    progress.presented(version: 2, now: 3, timing: .init(acceptedAt: .nan,
        drawStartedAt: 2, submittedAt: 2.1, callbackAt: 2.2))
    progress.presented(version: 3, now: 4, timing: .init(acceptedAt: 3.5,
        drawStartedAt: 3, submittedAt: 3.1, callbackAt: 3.2))
    #expect(progress.takeTimingFields().isEmpty)
    #expect(progress.fields(now: 4)["presentedTotal"] == "3")
}

@Test func metalPresentationClockRejectsDroppedAndImpossibleReceipts() {
    let converted = RemoteFramePresentationTiming.presentationUptime(hostTime: 100.040,
        callbackHostTime: 100.090, callbackUptime: 20.090, submittedAt: 20.030)
    #expect(abs((converted ?? 0) - 20.040) < 0.000001)
    for hostTime in [0, -1, .nan, .infinity, 100.100, 100.010] {
        #expect(RemoteFramePresentationTiming.presentationUptime(hostTime: hostTime,
            callbackHostTime: 100.090, callbackUptime: 20.090, submittedAt: 20.030) == nil)
    }
    #expect(RemoteFramePresentationTiming.presentationUptime(hostTime: 100,
        callbackHostTime: .nan, callbackUptime: 20, submittedAt: 19) == nil)
}

@Test func actualDisplayTimeSeparatesDelayedHandlerFromDisplayLatency() {
    var progress = RemotePresentationProgress()
    progress.presented(version: 1, now: 1.150, timing: .init(acceptedAt: 1,
        drawStartedAt: 1.020, submittedAt: 1.024, callbackAt: 1.140, presentedAt: 1.040))
    let fields = progress.takeTimingFields()
    #expect(fields["displaySamples"] == "1")
    #expect(abs(Double(fields["submitToDisplayMs"]!)! - 16) < 0.001)
    #expect(abs(Double(fields["displayToCallbackMs"]!)! - 100) < 0.001)
    #expect(abs(Double(progress.fields(now: 1.150)["presentedAgeMs"]!)! - 110) < 0.001)
    #expect(progress.takeTimingFields().isEmpty)
    progress.presented(version: 2, now: 2.150, timing: .init(acceptedAt: 2,
        drawStartedAt: 2.020, submittedAt: 2.024, callbackAt: 2.140, presentedAt: 2.200))
    #expect(progress.takeTimingFields()["displaySamples"] == nil)
}
