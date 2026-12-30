import Foundation

/// Scroll travels once on the unordered zero-retransmit `motion` channel.
/// Controllers may stamp `pointer.scroll` with `motionX`/`motionY`: the total
/// distance sent so far. A lost packet is then made up by the next one.
public enum RemoteScrollTotalCapability {
    /// Host feature. Controllers repeat the last total after scrolling pauses
    /// only for hosts announcing it; older hosts would post an empty wheel event.
    public static let v1 = "input.scroll-total.v1"
}

public struct RemoteScrollTotals: Sendable {
    private var last: (x: Double, y: Double)?

    public init() {}

    /// Distance to apply, or nil when a repeated total adds nothing. Without
    /// totals, or before the first total of an input epoch, the delta stands.
    public mutating func resolve(_ event: RemoteInputEvent) -> (dx: Double, dy: Double)? {
        guard let dx = event.deltaX, let dy = event.deltaY else { return nil }
        guard let x = event.motionX, let y = event.motionY else { return (dx, dy) }
        defer { last = (x, y) }
        let travel = last.map { (dx: x - $0.x, dy: y - $0.y) } ?? (dx: dx, dy: dy)
        return abs(travel.dx) < 0.001 && abs(travel.dy) < 0.001 ? nil : travel
    }

    public mutating func reset() { last = nil }
}
