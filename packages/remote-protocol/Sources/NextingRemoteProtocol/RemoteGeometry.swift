import Foundation

public struct RemoteSize: Equatable, Sendable {
    public let width: Double
    public let height: Double

    public init(width: Double, height: Double) {
        self.width = width
        self.height = height
    }
}

public struct RemotePoint: Equatable, Sendable {
    public let x: Double
    public let y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }

    public func normalized(in remotePixels: RemoteSize) -> Self {
        guard x.isFinite,
            y.isFinite,
            remotePixels.width.isFinite,
            remotePixels.height.isFinite,
            remotePixels.width > 0,
            remotePixels.height > 0
        else {
            return .init(x: 0, y: 0)
        }
        return .init(
            x: min(max(x / remotePixels.width, 0), 1),
            y: min(max(y / remotePixels.height, 0), 1)
        )
    }
}

public struct RemoteRect: Equatable, Sendable {
    public let origin: RemotePoint
    public let size: RemoteSize

    public init(origin: RemotePoint, size: RemoteSize) {
        self.origin = origin
        self.size = size
    }

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.origin = RemotePoint(x: x, y: y)
        self.size = RemoteSize(width: width, height: height)
    }
}

public struct RemoteContentMode: RawRepresentable, Equatable, Sendable {
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let fit = Self(rawValue: "fit")
    public static let fill = Self(rawValue: "fill")
}

public struct RemoteDisplayRotation: RawRepresentable, Equatable, Sendable {
    public let rawValue: Int

    public init(rawValue: Int) {
        self.rawValue = rawValue
    }

    public static let degrees0 = Self(rawValue: 0)
    public static let degrees90 = Self(rawValue: 90)
    public static let degrees180 = Self(rawValue: 180)
    public static let degrees270 = Self(rawValue: 270)
}

public struct RemoteDisplayTransform: Equatable, Sendable {
    public let remotePixels: RemoteSize
    public let viewportPoints: RemoteSize
    public let contentMode: RemoteContentMode
    public let rotation: RemoteDisplayRotation

    public init(
        remotePixels: RemoteSize,
        viewportPoints: RemoteSize,
        contentMode: RemoteContentMode,
        rotation: RemoteDisplayRotation = .degrees0
    ) {
        self.remotePixels = remotePixels
        self.viewportPoints = viewportPoints
        self.contentMode = contentMode
        self.rotation = rotation
    }

    public func remotePoint(for viewportPoint: RemotePoint) -> RemotePoint {
        guard remotePixels.width > 0,
              remotePixels.height > 0,
              viewportPoints.width > 0,
              viewportPoints.height > 0
        else {
            return .init(x: 0, y: 0)
        }

        let swapsAxes = rotation == .degrees90 || rotation == .degrees270
        let orientedSize = swapsAxes
            ? RemoteSize(width: remotePixels.height, height: remotePixels.width)
            : remotePixels
        let widthScale = viewportPoints.width / orientedSize.width
        let heightScale = viewportPoints.height / orientedSize.height
        let scale = contentMode == .fill
            ? max(widthScale, heightScale)
            : min(widthScale, heightScale)
        let renderedWidth = orientedSize.width * scale
        let renderedHeight = orientedSize.height * scale
        let offsetX = (viewportPoints.width - renderedWidth) / 2
        let offsetY = (viewportPoints.height - renderedHeight) / 2
        let orientedX = clamp(
            (viewportPoint.x - offsetX) / scale,
            lower: 0,
            upper: orientedSize.width
        )
        let orientedY = clamp(
            (viewportPoint.y - offsetY) / scale,
            lower: 0,
            upper: orientedSize.height
        )

        switch rotation.rawValue {
        case 90:
            return .init(
                x: orientedY,
                y: remotePixels.height - orientedX
            )
        case 180:
            return .init(
                x: remotePixels.width - orientedX,
                y: remotePixels.height - orientedY
            )
        case 270:
            return .init(
                x: remotePixels.width - orientedY,
                y: orientedX
            )
        default:
            return .init(x: orientedX, y: orientedY)
        }
    }

    private func clamp(_ value: Double, lower: Double, upper: Double) -> Double {
        min(max(value, lower), upper)
    }
}
