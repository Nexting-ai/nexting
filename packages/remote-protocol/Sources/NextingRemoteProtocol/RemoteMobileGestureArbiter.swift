import Foundation

public struct RemoteTapClickTracker: Sendable {
    public static let window: TimeInterval = 0.30
    public static let maxTravel = 32.0

    private var lastTap: (time: TimeInterval, point: RemotePoint, count: UInt8)?

    public init() {}

    public mutating func registerTap(at time: TimeInterval, point: RemotePoint) -> UInt8 {
        var count: UInt8 = 1
        if let lastTap, lastTap.count < 3,
            time >= lastTap.time, time - lastTap.time <= Self.window,
            hypot(point.x - lastTap.point.x, point.y - lastTap.point.y) <= Self.maxTravel
        {
            count = lastTap.count + 1
        }
        lastTap = (time, point, count)
        return count
    }

    public mutating func reset() { lastTap = nil }
}

public struct RemoteMobileGestureArbiter: Sendable {
    public enum Intent: Equatable, Sendable {
        case undecided
        case pinchZoomAndPan
        case twoFingerSlide
    }

    public enum Motion: Equatable, Sendable {
        case none
        case pinch(anchor: RemotePoint, scaleFactor: Double, translation: RemotePointerDelta)
        case scroll(RemotePointerDelta)
        case pan(RemotePointerDelta)
    }

    public enum Completion: Equatable, Sendable {
        case none
        case snapToFit
        case secondaryTap
    }

    public static let singleFingerCooldown: TimeInterval = 0.08
    public static let secondaryTapWindow: TimeInterval = 0.26

    private struct Sample: Sendable {
        let center: RemotePoint
        let span: Double
    }

    public private(set) var intent: Intent = .undecided
    private var start: Sample?
    private var previous: Sample?
    private var startedAt: TimeInterval = 0
    private var endedAt: TimeInterval?
    private var slideRole: RemoteTwoFingerPanRole = .remoteScroll

    public init() {}

    public mutating func begin(
        center: RemotePoint, span: Double, time: TimeInterval,
        scale: Double, trackpad: Bool, paused: Bool
    ) {
        let sample = Sample(center: center, span: span)
        start = sample
        previous = sample
        startedAt = time
        intent = .undecided
        slideRole = paused ? .viewportPan : .init(scaleAtBegan: scale, trackpad: trackpad)
    }

    public mutating func move(center: RemotePoint, span: Double) -> Motion {
        guard let start, let previous else { return .none }
        if intent == .undecided {
            let spanDelta = abs(span - start.span)
            let centerDelta = hypot(center.x - start.center.x, center.y - start.center.y)
            if spanDelta >= 10 && spanDelta >= centerDelta * 0.65 {
                intent = .pinchZoomAndPan
            } else if centerDelta >= 12 && spanDelta < 8 {
                intent = .twoFingerSlide
            } else {
                return .none
            }
        }

        self.previous = Sample(center: center, span: span)
        let translation = RemotePointerDelta(dx: center.x - previous.center.x, dy: center.y - previous.center.y)
        switch intent {
        case .undecided:
            return .none
        case .pinchZoomAndPan:
            let factor = max(span, 1) / max(previous.span, 1)
            return .pinch(anchor: previous.center, scaleFactor: factor, translation: translation)
        case .twoFingerSlide:
            return slideRole == .viewportPan ? .pan(translation) : .scroll(translation)
        }
    }

    public mutating func end(at time: TimeInterval, cancelled: Bool = false) -> Completion {
        guard start != nil else { return .none }
        defer {
            start = nil
            previous = nil
            endedAt = time
            intent = .undecided
        }
        guard !cancelled else { return .none }
        if intent == .pinchZoomAndPan { return .snapToFit }
        return intent == .undecided && time - startedAt < Self.secondaryTapWindow ? .secondaryTap : .none
    }

    public func allowsSingleFinger(at time: TimeInterval) -> Bool {
        start == nil && (endedAt.map { time - $0 >= Self.singleFingerCooldown } ?? true)
    }
}
