import Foundation

/// Emits a new encoder size only when the captured frame geometry changes.
/// Switching a 3-monitor Mac between displays must request a keyframe-sized
/// output format; repeating the same size must not reset the encoder.
public struct RemoteVideoAdaptGate: Sendable {
    public typealias Size = (width: Int, height: Int, fps: Int)

    private var last: Size?

    public init() {}

    public mutating func consume(
        width: Int,
        height: Int,
        fps: Int
    ) -> Size? {
        guard width > 0, height > 0, fps > 0 else { return nil }
        let next = (width: width, height: height, fps: fps)
        if last?.width == next.width,
            last?.height == next.height,
            last?.fps == next.fps
        {
            return nil
        }
        last = next
        return next
    }
}
