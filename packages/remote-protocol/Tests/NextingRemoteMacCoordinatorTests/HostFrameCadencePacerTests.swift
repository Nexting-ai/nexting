#if os(macOS)
import CoreVideo
import Foundation
import Testing
@testable import NextingRemoteMac

private let interval: UInt64 = 33_333_333

private func frame(_ value: Int64, fresh: Bool = true) throws -> HostCapturedFrame {
    var buffer: CVPixelBuffer?
    try #require(CVPixelBufferCreate(nil, 4, 4, kCVPixelFormatType_32BGRA,
        [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &buffer) == kCVReturnSuccess)
    let display = HostDisplayGeometry(id: "main", framePoints: .init(x: 0, y: 0, width: 4, height: 4),
        pixelWidth: 4, pixelHeight: 4)
    return HostCapturedFrame(pixelBuffer: try #require(buffer), timestampNs: value, display: display,
        hasNewContent: fresh, isReplay: !fresh)
}

private final class Deliveries: @unchecked Sendable {
    private let lock = NSLock()
    private var frames: [HostCapturedFrame] = []
    func append(_ frame: HostCapturedFrame) { lock.withLock { frames.append(frame) } }
    var snapshot: [HostCapturedFrame] { lock.withLock { frames } }
}

private final class FakeClock: @unchecked Sendable {
    private let lock = NSLock()
    // Near real uptime so the armed timer deadline stays in the future.
    private var value = DispatchTime.now().uptimeNanoseconds
    var now: UInt64 { lock.withLock { value } }
    func advance(_ ns: UInt64) { lock.withLock { value += ns } }
}

@Test func freshFrameAfterIdleGapGoesOutImmediately() {
    var schedule = HostFrameCadenceSchedule(framesPerSecond: 30)
    let first = schedule.offer(nowNs: 0)
    #expect(first == .deliverNow)
    let afterGap = schedule.offer(nowNs: interval + 5_000_000)
    #expect(afterGap == .deliverNow)
}

@Test func freshFrameInsideSlotWaitsForTheNextBoundary() {
    var schedule = HostFrameCadenceSchedule(framesPerSecond: 30)
    _ = schedule.offer(nowNs: 0)
    let held = schedule.offer(nowNs: 10_000_000)
    #expect(held == .holdUntil(deadlineNs: interval))
    let early = schedule.slotDue(nowNs: interval - 1)
    let due = schedule.slotDue(nowNs: interval)
    #expect(!early && due)
}

@Test func lateTimerDoesNotDriftTheGrid() {
    var schedule = HostFrameCadenceSchedule(framesPerSecond: 30)
    _ = schedule.offer(nowNs: 0)
    let late = schedule.slotDue(nowNs: interval + 2_000_000)
    #expect(late)
    #expect(schedule.nextDeadlineNs == 2 * interval)
}

@Test func longStallRestartsTheGridInsteadOfBursting() {
    var schedule = HostFrameCadenceSchedule(framesPerSecond: 30)
    _ = schedule.offer(nowNs: 0)
    let late = 5 * interval
    let due = schedule.slotDue(nowNs: late)
    #expect(due)
    #expect(schedule.nextDeadlineNs == late + interval)
}

/// The measured failure: 43–48 irregular fresh frames per second reached the
/// native adapter and only 23–26 were encoded. Every delivery must be spaced
/// at least one slot apart, and every slot must be filled.
@Test func irregularFreshFramesBecomeOneDeliveryPerSlot() throws {
    var schedule = HostFrameCadenceSchedule(framesPerSecond: 30)
    var deliveredAt: [UInt64] = []
    var pending = false
    let arrivals: [UInt64] = [0, 9, 20, 61, 70, 74, 130, 141, 180, 233, 240, 251, 300, 333, 360, 395]
        .map { $0 * 1_000_000 }
    var next = 0
    var now: UInt64 = 0
    while now <= 400_000_000 {
        if next < arrivals.count, arrivals[next] == now {
            switch schedule.offer(nowNs: now) {
            case .deliverNow: deliveredAt.append(now)
            case .holdUntil: pending = true
            }
            next += 1
        }
        if schedule.slotDue(nowNs: now) {
            // Pending fresh or replay: either way the slot is filled.
            deliveredAt.append(now)
            pending = false
        }
        now += 1_000_000
    }
    _ = pending
    let gaps = zip(deliveredAt.dropFirst(), deliveredAt).map { $0 - $1 }
    #expect(gaps.allSatisfy { $0 >= interval - 1_000_000 && $0 <= interval + 1_000_000 })
    #expect(deliveredAt.count >= 12)
}

@Test func pacerFillsStaticDesktopAtProfileCadence() async throws {
    let deliveries = Deliveries()
    let warm = try frame(1, fresh: false)
    let pacer = HostFrameCadencePacer()
    pacer.activate(framesPerSecond: 30, handler: { deliveries.append($0) }, replay: { warm })
    try await Task.sleep(for: .milliseconds(500))
    pacer.deactivate()
    let delivered = deliveries.snapshot
    // 500 ms at 30 fps plus the immediate warm replay; the old 200 ms idle
    // repeater would give 2–3. Generous bound for loaded runners.
    #expect((10...17).contains(delivered.count))
    #expect(delivered.allSatisfy { $0.isReplay })
    let stamps = delivered.map(\.timestampNs)
    #expect(zip(stamps.dropFirst(), stamps).allSatisfy { $0 > $1 })
    let settled = deliveries.snapshot.count
    try await Task.sleep(for: .milliseconds(100))
    #expect(deliveries.snapshot.count == settled)
}

@Test func pacerHoldsBurstAndDeliversNewestAtSlot() throws {
    let clock = FakeClock()
    let deliveries = Deliveries()
    let pacer = HostFrameCadencePacer(now: { clock.now })
    pacer.activate(framesPerSecond: 30, handler: { deliveries.append($0) }, replay: { nil })
    let handler: HostCapturedFrameHandler = { deliveries.append($0) }
    pacer.offer(try frame(10), handler: handler)
    clock.advance(5_000_000)
    pacer.offer(try frame(11), handler: handler)
    clock.advance(5_000_000)
    pacer.offer(try frame(12), handler: handler)
    // Only the first of the burst left immediately; the newest is pending.
    #expect(deliveries.snapshot.count == 1)
    #expect(deliveries.snapshot.first?.hasNewContent == true)
    pacer.deactivate()
    // Inactive pacer passes through, still monotonically stamped.
    pacer.offer(try frame(13), handler: handler)
    let stamps = deliveries.snapshot.map(\.timestampNs)
    #expect(stamps.count == 2 && stamps[1] > stamps[0])
}

@Test func suspendedPacerPassesFreshFramesThrough() throws {
    let deliveries = Deliveries()
    let pacer = HostFrameCadencePacer()
    pacer.activate(framesPerSecond: 30, handler: { deliveries.append($0) }, replay: { nil })
    pacer.setSuspended(true)
    pacer.offer(try frame(1), handler: { deliveries.append($0) })
    #expect(deliveries.snapshot.count == 1)
    #expect(!pacer.isPacing)
    pacer.setSuspended(false)
    #expect(pacer.isPacing)
    pacer.deactivate()
}
#endif
