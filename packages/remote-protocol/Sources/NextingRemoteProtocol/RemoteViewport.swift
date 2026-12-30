import Foundation

public struct RemoteViewportSafeInsets: Equatable, Sendable {
    public var top: Double
    public var bottom: Double
    public var leading: Double
    public var trailing: Double

    public init(top: Double = 0, bottom: Double = 0, leading: Double = 0, trailing: Double = 0) {
        self.top = top
        self.bottom = bottom
        self.leading = leading
        self.trailing = trailing
    }

    func horizontal(in viewport: RemoteSize) -> ClosedRange<Double> {
        Self.visibleRange(length: viewport.width, start: leading, end: trailing)
    }

    func vertical(in viewport: RemoteSize) -> ClosedRange<Double> {
        Self.visibleRange(length: viewport.height, start: top, end: bottom)
    }

    private static func visibleRange(length: Double, start: Double, end: Double) -> ClosedRange<Double> {
        let length = length.isFinite ? max(0, length) : 0
        let lower = start.isFinite ? min(max(start, 0), length) : 0
        let upper = end.isFinite ? max(lower, length - max(0, end)) : length
        return lower...upper
    }
}

public struct RemoteViewportState: Equatable, Sendable {
    public static let snapToFitThreshold = 1.08
    public private(set) var scale: Double
    public private(set) var offset: RemotePoint

    public init(scale: Double = 1, offset: RemotePoint = .init(x: 0, y: 0)) {
        self.scale = Self.clampedScale(scale)
        self.offset = offset
    }

    public mutating func reset() {
        self = .init()
    }

    public mutating func snapToFit() {
        if scale <= Self.snapToFitThreshold { reset() }
    }

    public mutating func zoom(
        to requestedScale: Double,
        anchor: RemotePoint,
        viewport: RemoteSize,
        remotePixels: RemoteSize,
        safeInsets: RemoteViewportSafeInsets = .init(),
        translation: RemotePoint = .init(x: 0, y: 0)
    ) {
        guard Self.isValid(viewport), Self.isValid(remotePixels) else {
            reset()
            return
        }
        let previousScale = scale
        scale = Self.clampedScale(requestedScale)
        let ratio = scale / previousScale
        let center = Self.center(of: viewport)
        offset = .init(
            x: anchor.x - center.x - ratio * (anchor.x - center.x - offset.x) + translation.x,
            y: anchor.y - center.y - ratio * (anchor.y - center.y - offset.y) + translation.y
        )
        reconcile(viewport: viewport, remotePixels: remotePixels, safeInsets: safeInsets)
    }

    public mutating func pan(
        dx: Double,
        dy: Double,
        viewport: RemoteSize,
        remotePixels: RemoteSize,
        safeInsets: RemoteViewportSafeInsets = .init()
    ) {
        guard dx.isFinite, dy.isFinite else { return }
        offset = .init(x: offset.x + dx, y: offset.y + dy)
        reconcile(viewport: viewport, remotePixels: remotePixels, safeInsets: safeInsets)
    }

    /// Keeps the cursor tip inside the visible safe frame as far as the
    /// desktop edges permit, including at fit scale with a keyboard covering it.
    public mutating func panToReveal(
        _ point: RemotePoint,
        viewport: RemoteSize,
        remotePixels: RemoteSize,
        safeInsets: RemoteViewportSafeInsets = .init(),
        edgeInset: Double = 0
    ) {
        guard Self.isValid(viewport), Self.isValid(remotePixels),
            point.x.isFinite, point.y.isFinite, edgeInset.isFinite
        else { return }

        let drawn = drawnSize(viewport: viewport, remotePixels: remotePixels)
        let horizontal = safeInsets.horizontal(in: viewport)
        let vertical = safeInsets.vertical(in: viewport)
        func adjustment(_ coordinate: Double, drawn: Double, bounds: ClosedRange<Double>) -> Double {
            let length = bounds.upperBound - bounds.lowerBound
            guard drawn > length, length > 0 else { return 0 }
            let inset = Self.clamp(edgeInset, lower: 0, upper: length / 2)
            return Self.clamp(coordinate, lower: bounds.lowerBound + inset, upper: bounds.upperBound - inset)
                - coordinate
        }
        let dx = adjustment(point.x, drawn: drawn.width, bounds: horizontal)
        let dy = adjustment(point.y, drawn: drawn.height, bounds: vertical)
        let x = dx == 0 ? offset.x : Self.boundedOffset(
            offset.x + dx, canvas: viewport.width, drawn: drawn.width, visible: horizontal
        )
        let y = dy == 0 ? offset.y : Self.boundedOffset(
            offset.y + dy, canvas: viewport.height, drawn: drawn.height, visible: vertical
        )
        offset = .init(x: x, y: y)
    }

    public mutating func reconcile(
        viewport: RemoteSize,
        remotePixels: RemoteSize,
        safeInsets: RemoteViewportSafeInsets = .init()
    ) {
        guard Self.isValid(viewport), Self.isValid(remotePixels) else {
            offset = .init(x: 0, y: 0)
            return
        }
        let drawn = drawnSize(viewport: viewport, remotePixels: remotePixels)
        let keepCenteredFit = scale == 1 && viewport.height > viewport.width
        offset = .init(
            x: Self.boundedOffset(offset.x, canvas: viewport.width, drawn: drawn.width,
                visible: safeInsets.horizontal(in: viewport), keepCenteredFit: keepCenteredFit),
            y: Self.boundedOffset(offset.y, canvas: viewport.height, drawn: drawn.height,
                visible: safeInsets.vertical(in: viewport), keepCenteredFit: keepCenteredFit)
        )
    }

    /// The keyboard policy stores the actual picture offset so a visible cursor
    /// can stay in place even when the keyboard changes the safe frame.
    public func displayedViewport(
        viewport: RemoteSize,
        remotePixels: RemoteSize,
        safeInsets: RemoteViewportSafeInsets = .init(),
        keyboardLiftApplied: Bool = false
    ) -> Self {
        guard !keyboardLiftApplied else { return self }
        var state = self
        state.reconcile(viewport: viewport, remotePixels: remotePixels, safeInsets: safeInsets)
        return state
    }

    public func centered(
        on remotePoint: RemotePoint,
        viewport: RemoteSize,
        remotePixels: RemoteSize,
        safeInsets: RemoteViewportSafeInsets
    ) -> Self {
        let base = Self(scale: scale).viewportPoint(for: remotePoint, viewport: viewport, remotePixels: remotePixels)
        return Self(scale: scale, offset: .init(x: viewport.width / 2 - base.x, y: viewport.height / 2 - base.y))
            .displayedViewport(viewport: viewport, remotePixels: remotePixels, safeInsets: safeInsets)
    }

    func drawnSize(viewport: RemoteSize, remotePixels: RemoteSize) -> RemoteSize {
        let combined = Self.fitScale(viewport, remotePixels) * scale
        return .init(width: remotePixels.width * combined, height: remotePixels.height * combined)
    }

    private static func boundedOffset(
        _ offset: Double, canvas: Double, drawn: Double, visible: ClosedRange<Double>,
        keepCenteredFit: Bool = false
    ) -> Double {
        let start = visible.lowerBound + drawn / 2 - canvas / 2
        let end = visible.upperBound - drawn / 2 - canvas / 2
        if start <= end {
            return keepCenteredFit && (start...end).contains(0) ? 0 : (start + end) / 2
        }
        return clamp(offset.isFinite ? offset : 0, lower: end, upper: start)
    }

    public func untransformedPoint(
        _ point: RemotePoint,
        viewport: RemoteSize
    ) -> RemotePoint {
        guard Self.isValid(viewport) else {
            return .init(x: 0, y: 0)
        }
        let center = Self.center(of: viewport)
        return .init(
            x: center.x + (point.x - center.x - offset.x) / scale,
            y: center.y + (point.y - center.y - offset.y) / scale
        )
    }

    /// View-point finger delta → encoded video pixels. Same transform as the
    /// picture, so the overlay and the Mac cursor travel with the image.
    public func remoteDelta(
        viewDx: Double,
        viewDy: Double,
        viewport: RemoteSize,
        remotePixels: RemoteSize
    ) -> RemotePointerDelta {
        guard
            Self.isValid(viewport),
            Self.isValid(remotePixels),
            scale > 0
        else {
            return .zero
        }
        let combined = Self.fitScale(viewport, remotePixels) * scale
        guard combined > 0 else { return .zero }
        return .init(dx: viewDx / combined, dy: viewDy / combined)
    }

    public func remotePoint(
        for point: RemotePoint,
        viewport: RemoteSize,
        remotePixels: RemoteSize
    ) -> RemotePoint {
        let basePoint = untransformedPoint(point, viewport: viewport)
        return RemoteDisplayTransform(
            remotePixels: remotePixels,
            viewportPoints: viewport,
            contentMode: .fit
        ).remotePoint(for: basePoint)
    }

    public func viewportPoint(
        for remotePoint: RemotePoint,
        viewport: RemoteSize,
        remotePixels: RemoteSize
    ) -> RemotePoint {
        guard Self.isValid(viewport), Self.isValid(remotePixels) else {
            return .init(x: 0, y: 0)
        }
        let fitScale = Self.fitScale(viewport, remotePixels)
        let fittedWidth = remotePixels.width * fitScale
        let fittedHeight = remotePixels.height * fitScale
        let base = RemotePoint(
            x: (viewport.width - fittedWidth) / 2
                + Self.clamp(
                    remotePoint.x,
                    lower: 0,
                    upper: remotePixels.width
                ) * fitScale,
            y: (viewport.height - fittedHeight) / 2
                + Self.clamp(
                    remotePoint.y,
                    lower: 0,
                    upper: remotePixels.height
                ) * fitScale
        )
        let center = Self.center(of: viewport)
        return .init(
            x: center.x + scale * (base.x - center.x) + offset.x,
            y: center.y + scale * (base.y - center.y) + offset.y
        )
    }

    public func offsetLimit(
        viewport: RemoteSize,
        remotePixels: RemoteSize
    ) -> RemotePoint {
        guard Self.isValid(viewport), Self.isValid(remotePixels) else {
            return .init(x: 0, y: 0)
        }
        let fitScale = Self.fitScale(viewport, remotePixels)
        let fittedWidth = remotePixels.width * fitScale
        let fittedHeight = remotePixels.height * fitScale
        return .init(
            x: max(0, (fittedWidth * scale - viewport.width) / 2),
            y: max(0, (fittedHeight * scale - viewport.height) / 2)
        )
    }

    private static func center(of size: RemoteSize) -> RemotePoint {
        .init(x: size.width / 2, y: size.height / 2)
    }

    private static func fitScale(_ viewport: RemoteSize, _ remotePixels: RemoteSize) -> Double {
        min(viewport.width / remotePixels.width, viewport.height / remotePixels.height)
    }

    private static func clampedScale(_ value: Double) -> Double {
        guard value.isFinite else { return 1 }
        return clamp(value, lower: 1, upper: 5)
    }

    private static func clamp(
        _ value: Double,
        lower: Double,
        upper: Double
    ) -> Double {
        min(max(value, lower), upper)
    }

    private static func isValid(_ size: RemoteSize) -> Bool {
        size.width.isFinite && size.height.isFinite
            && size.width > 0 && size.height > 0
    }
}

public enum RemoteTwoFingerPanRole: Equatable, Sendable {
    case remoteScroll
    case viewportPan

    /// Trackpad mode always scrolls the remote, zoomed or not: the zoomed view
    /// follows the cursor and moves with a pinch. Direct touch has no cursor to
    /// follow, so a zoomed two-finger slide still moves the local view.
    public init(scaleAtBegan: Double, trackpad: Bool) {
        self = !trackpad && scaleAtBegan > 1 ? .viewportPan : .remoteScroll
    }
}
