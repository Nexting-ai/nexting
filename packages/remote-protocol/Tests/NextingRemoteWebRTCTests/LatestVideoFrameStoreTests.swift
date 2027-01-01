import CoreVideo
import Foundation
@testable import NextingRemoteWebRTC
import Testing

@Test
func latestVideoFrameStoreReplacesInsteadOfQueueingDecodedFrames() throws {
    let store = LatestVideoFrameStore()
    let first = try pixelBuffer(width: 320, height: 180)
    let second = try pixelBuffer(width: 1_280, height: 720)

    store.store(first)
    store.store(second, markerToken: 42)

    let snapshot = store.snapshot()
    #expect(snapshot?.pixelBuffer === second)
    #expect(snapshot?.width == 1_280)
    #expect(snapshot?.height == 720)
    #expect(snapshot?.version == 2)
    #expect(snapshot?.markerToken == 42)
}

@Test
func latestVideoFrameStoreCanDiscardSensitiveScreenContent() throws {
    let store = LatestVideoFrameStore()
    store.store(try pixelBuffer(width: 640, height: 360))
    let contentVersion = store.currentVersion()

    store.clear()

    #expect(store.snapshot() == nil)
    #expect(store.currentVersion() == contentVersion + 1)
}

@Test
func renderInvalidationGateCoalescesUntilScheduledWorkBegins() {
    let gate = RenderInvalidationGate()
    var schedules = 0
    for _ in 0..<100 where gate.requestInvalidation() {
        schedules += 1
    }

    #expect(schedules == 1)
    gate.beginInvalidation()
    #expect(gate.requestInvalidation())
    #expect(!gate.requestInvalidation())
}

private func pixelBuffer(
    width: Int,
    height: Int
) throws -> CVPixelBuffer {
    var result: CVPixelBuffer?
    let status = CVPixelBufferCreate(
        kCFAllocatorDefault,
        width,
        height,
        kCVPixelFormatType_32BGRA,
        nil,
        &result
    )
    guard status == kCVReturnSuccess, let result else {
        throw NSError(
            domain: NSOSStatusErrorDomain,
            code: Int(status)
        )
    }
    return result
}

@Test
func storeObserverCanBeRemovedOnlyByItsOpaqueRegistrationToken() throws {
    let store = LatestVideoFrameStore()
    let firstCounter = Counter()
    let secondCounter = Counter()
    let firstToken = store.registerOnStore { firstCounter.increment() }
    let secondToken = store.registerOnStore { secondCounter.increment() }

    store.unregisterOnStore(firstToken)
    store.store(try pixelBuffer(width: 320, height: 180))

    #expect(firstCounter.value == 0)
    #expect(secondCounter.value == 1)

    store.unregisterOnStore(secondToken)
    store.clear()

    #expect(firstCounter.value == 0)
    #expect(secondCounter.value == 1)
}

private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0

    var value: Int { lock.withLock { count } }

    func increment() {
        lock.withLock { count += 1 }
    }
}

@Test
func overlayPresentationKeepsTheLastPictureAndStopsInvalidating() throws {
    let store = LatestVideoFrameStore()
    let first = try pixelBuffer(width: 1280, height: 720)
    let counter = Counter()
    _ = store.registerOnStore { counter.increment() }
    store.store(first)
    #expect(counter.value == 1)

    let pause = store.pauseUpdates()
    store.store(try pixelBuffer(width: 1920, height: 1080), markerToken: 7)
    #expect(store.snapshot()?.pixelBuffer === first)
    #expect(store.snapshot()?.markerToken == nil)
    #expect(counter.value == 1)

    pause.cancel()
    store.store(try pixelBuffer(width: 1920, height: 1080), markerToken: 8)
    #expect(store.snapshot()?.width == 1920)
    #expect(store.snapshot()?.markerToken == 8)
    #expect(counter.value == 2)
}

@Test func degradedPictureCannotReplaceTheClearFrameOrCompleteADisplaySwitch() throws {
    let store = LatestVideoFrameStore()
    store.setMinimumReadableDimension(1280)
    let clear = try pixelBuffer(width: 1920, height: 1080)
    store.store(clear)
    let original = store.currentVersion()
    store.store(try pixelBuffer(width: 320, height: 180), markerToken: 99)
    #expect(store.currentVersion() == original)
    #expect(store.snapshot()?.pixelBuffer === clear)
    #expect(store.snapshot()?.markerToken == nil)
    #expect(!store.accepts(width: 320, height: 180))
    store.store(clear, markerToken: 99)
    #expect(store.snapshot()?.markerToken == 99)
    store.clear()
    #expect(store.snapshot() == nil)
    store.setMinimumReadableDimension(640)
    store.store(try pixelBuffer(width: 640, height: 360))
    #expect(store.snapshot()?.width == 640)
}


@Test func presentationPreservesShortBurstsUntilDisplayTicks() throws {
    let clock = PresentationTestClock()
    let store = LatestVideoFrameStore(clock: { clock.now })
    let buffer = try pixelBuffer(width: 1280, height: 720)
    store.store(buffer, markerToken: 1)
    clock.now = 0.008
    store.store(buffer, markerToken: 2)
    clock.now = 0.0167
    let first = try #require(store.presentationSnapshot())
    #expect(first.markerToken == 1)
    store.markSubmitted(version: first.version)
    clock.now = 0.0334
    let second = try #require(store.presentationSnapshot())
    #expect(second.markerToken == 2)
    store.markSubmitted(version: second.version)
    #expect(store.snapshot()?.markerToken == 2)
}

@Test func presentationNeverReplaysAnExpiredBacklog() throws {
    let clock = PresentationTestClock()
    let store = LatestVideoFrameStore(clock: { clock.now })
    let buffer = try pixelBuffer(width: 1280, height: 720)
    for token in 1...20 { store.store(buffer, markerToken: UInt32(token)) }
    #expect(store.diagnosticFields()["presentationPending"] == "3")
    clock.now = 0.1
    #expect(store.presentationSnapshot()?.markerToken == 20)
    #expect(store.diagnosticFields()["presentationPending"] == "1")
}

@Test func unavailableDrawableDoesNotConsumeTheWaitingFrame() throws {
    let clock = PresentationTestClock()
    let store = LatestVideoFrameStore(clock: { clock.now })
    let buffer = try pixelBuffer(width: 1280, height: 720)
    store.store(buffer, markerToken: 1)
    let candidate = try #require(store.presentationSnapshot())
    clock.now = 0.008
    store.store(buffer, markerToken: 2)
    #expect(store.presentationSnapshot()?.version == candidate.version)
    store.markSubmitted(version: candidate.version)
    #expect(store.presentationSnapshot()?.markerToken == 2)
    store.markSubmitted(version: candidate.version) // late duplicate cannot consume frame 2
    #expect(store.presentationSnapshot()?.markerToken == 2)
    store.clear()
    #expect(store.presentationSnapshot() == nil)
}

@Test func overlayDiscardsQueuedMotionAndResumeDoesNotReplayIt() throws {
    let clock = PresentationTestClock()
    let store = LatestVideoFrameStore(clock: { clock.now })
    let buffer = try pixelBuffer(width: 1280, height: 720)
    store.store(buffer, markerToken: 1)
    store.store(buffer, markerToken: 2)
    let pause = store.pauseUpdates()
    #expect(store.diagnosticFields()["presentationPending"] == "0")
    store.store(buffer, markerToken: 3)
    #expect(store.presentationSnapshot()?.markerToken == 2)
    pause.cancel()
    store.store(buffer, markerToken: 4)
    #expect(store.presentationSnapshot()?.markerToken == 4)
}

private final class PresentationTestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Double = 0
    var now: Double {
        get { lock.withLock { value } }
        set { lock.withLock { value = newValue } }
    }
}

@Test func recordedDeliveryBurstGainsFramesWithoutAPlaybackBacklog() throws {
    // Relative arrival times only: the 82-frame contiguous phone trace.
    // Replay both policies against the same ideal 60 Hz ticks.
    let arrivals: [Double] = [
        0.0, 0.13192842, 0.14087588, 0.14865912, 0.16941233, 0.21079579, 0.24175325, 0.34919854,
        0.65620763, 0.66489846, 0.67306188, 0.68557213, 0.7178175, 0.84859242, 0.85695246, 0.86508846,
        0.88880787, 0.93243521, 0.95802888, 1.00173913, 1.07827588, 1.0853085, 1.18443225, 1.19705537,
        1.20557413, 1.21465854, 1.24759096, 1.26411387, 1.37858188, 1.39699442, 1.40506117, 1.42075533,
        1.43073712, 1.47201517, 1.49811904, 1.52937917, 1.56549262, 1.60894588, 1.748047, 1.76156775,
        1.76937196, 1.77897129, 1.79145371, 1.80648788, 2.41855842, 2.42490175, 2.42663304, 2.429294,
        2.43089637, 2.43280492, 2.43464242, 2.43704029, 2.43987408, 2.44159775, 2.4449765, 2.45401358,
        2.46311058, 2.472198, 2.48143221, 2.49008283, 2.49946825, 2.50790746, 2.68344438, 2.69207192,
        2.70049338, 2.70852225, 2.718228, 2.72587933, 2.73428308, 2.75314729, 2.76224271, 2.77041754,
        2.89802021, 2.90704888, 2.9486235, 2.95798238, 2.96617746, 2.97552508, 3.00091817, 3.03186654,
        3.070708, 3.10377383,
    ]
    let clock = PresentationTestClock()
    let store = LatestVideoFrameStore(clock: { clock.now })
    let buffer = try pixelBuffer(width: 1280, height: 720)
    var next = 0
    var lastLatest: UInt64 = 0
    var lastPresented: UInt64 = 0
    var latestCount = 0
    var pacedCount = 0
    for tick in 0...200 {
        let now = Double(tick) / 60
        while next < arrivals.count && arrivals[next] <= now {
            clock.now = arrivals[next]
            store.store(buffer, markerToken: UInt32(next))
            next += 1
        }
        clock.now = now
        if let latest = store.snapshot(), latest.version != lastLatest {
            latestCount += 1
            lastLatest = latest.version
        }
        if let frame = store.presentationSnapshot(), frame.version != lastPresented {
            #expect(frame.version > lastPresented)
            if frame.version != store.snapshot()?.version {
                #expect(now - frame.acceptedAt <= 1.0 / 30.0)
            }
            pacedCount += 1
            lastPresented = frame.version
            store.markSubmitted(version: frame.version)
        }
    }
    print("CADENCE_REPLAY accepted=\(arrivals.count) latest=\(latestCount) paced=\(pacedCount)")
    #expect(pacedCount > latestCount)
    #expect(lastPresented == UInt64(arrivals.count))
    #expect(store.diagnosticFields()["presentationPending"] == "0")
}

@Test func presentationDoesNotMixDisplayDimensions() throws {
    let store = LatestVideoFrameStore()
    store.store(try pixelBuffer(width: 1280, height: 720), markerToken: 1)
    store.store(try pixelBuffer(width: 1920, height: 1080), markerToken: 2)
    #expect(store.presentationSnapshot()?.markerToken == 2)
}


@Test func acknowledgementFromBeforeClearCannotConsumeANewSessionFrame() throws {
    let store = LatestVideoFrameStore()
    let buffer = try pixelBuffer(width: 1280, height: 720)
    store.store(buffer, markerToken: 1)
    let old = try #require(store.presentationSnapshot())
    store.clear()
    store.store(buffer, markerToken: 2)
    store.markSubmitted(version: old.version)
    #expect(store.presentationSnapshot()?.markerToken == 2)
}

@Test func frameRejectionTraceDistinguishesOverlayFromUnreadablePicture() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let trace = try #require(RemotePathTrace(sessionID: UUID().uuidString, role: "controller", directory: directory))
    let store = LatestVideoFrameStore()
    let buffer = try pixelBuffer(width: 320, height: 180)
    let pause = store.pauseUpdates()
    store.store(buffer, trace: trace)
    pause.cancel()
    store.setMinimumReadableDimension(1280)
    store.store(buffer, trace: trace)
    trace.stop()
    trace.flushForTesting()
    let chunks = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        .map { try JSONDecoder().decode(RemotePathChunk.self, from: Data(contentsOf: $0)) }
    let reasons = chunks.flatMap(\.events).filter { $0.stage == "storeRejected" }.compactMap { $0.values["result"] }
    #expect(reasons == [1, 2])
}

@Test func drawableWaitReselectsWithoutPinningTheAdmissionPicture() throws {
    let clock = PresentationTestClock()
    let store = LatestVideoFrameStore(clock: { clock.now })
    let buffer = try pixelBuffer(width: 1280, height: 720)
    store.store(buffer, markerToken: 1)
    let admitted = try #require(store.snapshot())
    // The renderer only peeks on the display tick; drawable acquisition blocks.
    clock.now = 0.010
    store.store(buffer, markerToken: 2)
    clock.now = 0.100
    store.store(buffer, markerToken: 3)
    clock.now = 0.108
    let selected = try #require(store.presentationSnapshot())
    #expect(admitted.markerToken == 1)
    #expect(selected.markerToken == 3)
    #expect(store.diagnosticFields()["presentationDroppedTotal"] == "2")
    store.markSubmitted(version: selected.version)
    #expect(store.diagnosticFields()["presentationPending"] == "0")
}

@Test func abandonedOverlayReleasesItsVideoPauseWithoutDismissal() throws {
    let store = LatestVideoFrameStore()
    let buffer = try pixelBuffer(width: 1280, height: 720)
    store.store(buffer, markerToken: 1)
    do {
        let pause = store.pauseUpdates()
        withExtendedLifetime(pause) {
            store.store(buffer, markerToken: 2)
            #expect(store.snapshot()?.markerToken == 1)
        }
    } // No explicit cancel: the presenter was destroyed without onDismiss.
    store.store(buffer, markerToken: 3)
    #expect(store.snapshot()?.markerToken == 3)
}

@Test func oldOverlayCannotResumeReplacementOverlay() throws {
    let store = LatestVideoFrameStore()
    let buffer = try pixelBuffer(width: 1280, height: 720)
    store.store(buffer, markerToken: 1)
    let old = store.pauseUpdates()
    let replacement = store.pauseUpdates()
    old.cancel()
    old.cancel() // Late duplicate dismissal is harmless.
    store.store(buffer, markerToken: 2)
    #expect(store.snapshot()?.markerToken == 1)
    replacement.cancel()
    store.store(buffer, markerToken: 3)
    #expect(store.snapshot()?.markerToken == 3)
}

@Test func clearedSessionDoesNotLetOldPauseReleaseNewSessionPause() throws {
    let store = LatestVideoFrameStore()
    let buffer = try pixelBuffer(width: 1280, height: 720)
    let old = store.pauseUpdates()
    store.clear()
    store.store(buffer, markerToken: 1)
    let replacement = store.pauseUpdates()
    old.cancel()
    store.store(buffer, markerToken: 2)
    #expect(store.snapshot()?.markerToken == 1)
    replacement.cancel()
    store.store(buffer, markerToken: 3)
    #expect(store.snapshot()?.markerToken == 3)
}
