import Foundation

public enum RemoteCursorCapability {
    public static let localV1 = "cursor.local.v1"
    public static let videoV1 = "cursor.video.v1"
    public static let spriteV1 = "cursor.sprite.v1"
}

public struct RemoteCursorKind: RawRepresentable, Equatable, Sendable {
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let arrow = Self(rawValue: "arrow")
    public static let ibeam = Self(rawValue: "ibeam")
    public static let pointingHand = Self(rawValue: "pointingHand")
    public static let openHand = Self(rawValue: "openHand")
    public static let closedHand = Self(rawValue: "closedHand")
    public static let resizeHorizontal = Self(rawValue: "resizeHorizontal")
    public static let resizeVertical = Self(rawValue: "resizeVertical")
    public static let resizeDiagonal = Self(rawValue: "resizeDiagonal")
    public static let crosshair = Self(rawValue: "crosshair")
    public static let notAllowed = Self(rawValue: "notAllowed")
}

/// Historical compact overlay. Drawing uses `RemoteCursorOverlayLayout`
/// so the tip tracks the picture instead of staying 6×9 at every zoom.
public enum RemoteCursorOverlayMetrics {
    public static let width: Double = 6
    public static let height: Double = 9
}

/// Holds Mac cursor echoes while the phone is driving the pointer locally.
/// Applying those late packets during a swipe rubber-bands the overlay.
/// Applying them after lift replays the same swipe a second time.
public struct RemoteCursorEchoGate: Sendable {
    public static let settleDistancePoints: Double = 24

    private enum Phase: Equatable, Sendable {
        case idle
        case driving
        case settling
    }

    private var phase: Phase = .idle
    private var predicted: RemoteCursorState?

    public init() {}

    public mutating func beginLocalMotion() {
        phase = .driving
        predicted = nil
    }

    public mutating func receiveInbound(
        _ cursor: RemoteCursorState
    ) -> RemoteCursorState? {
        switch phase {
        case .idle:
            return cursor
        case .driving:
            return nil
        case .settling:
            guard let predicted, Self.isClose(cursor, to: predicted) else {
                return nil
            }
            phase = .idle
            self.predicted = nil
            return cursor
        }
    }

    public mutating func endLocalMotion(predicted: RemoteCursorState?) {
        if let predicted {
            phase = .settling
            self.predicted = predicted
        } else {
            phase = .idle
            self.predicted = nil
        }
    }

    public mutating func reset() {
        phase = .idle
        predicted = nil
    }

    public static func isClose(
        _ cursor: RemoteCursorState,
        to predicted: RemoteCursorState
    ) -> Bool {
        let width = max(predicted.logicalWidth, 1)
        let height = max(predicted.logicalHeight, 1)
        let dx = (cursor.normalizedX - predicted.normalizedX) * width
        let dy = (cursor.normalizedY - predicted.normalizedY) * height
        return hypot(dx, dy) <= settleDistancePoints
    }
}

/// Local overlay prediction. When the real Mac cursor sits on another
/// monitor the inbound packet is `isVisible=false` and the phone hides
/// the sprite. Trackpad motion still injects on the viewed display
/// (Mac warps to that display's center), so seed the overlay there
/// instead of leaving it blank for the rest of the swipe.
public enum RemoteCursorLocalPrediction {
    public static func takeover(
        current: RemoteCursorState?,
        displayId: String,
        logicalWidth: Double,
        logicalHeight: Double
    ) -> RemoteCursorState? {
        if let current, current.isVisible { return nil }
        let id = resolvedDisplayId(current: current, fallback: displayId)
        let width = positiveSize(current?.logicalWidth) ?? logicalWidth
        let height = positiveSize(current?.logicalHeight) ?? logicalHeight
        guard !id.isEmpty,
            positiveSize(width) != nil,
            positiveSize(height) != nil
        else {
            return nil
        }
        return RemoteCursorState(
            sequence: current?.sequence ?? 1,
            displayId: id,
            normalizedX: 0.5,
            normalizedY: 0.5,
            logicalWidth: width,
            logicalHeight: height,
            isVisible: true,
            kind: RemoteCursorKind.arrow.rawValue
        )
    }

    public static func predictRelative(
        current: RemoteCursorState?,
        dx: Double,
        dy: Double,
        displayId: String,
        remotePixels: RemoteSize
    ) -> RemoteCursorState? {
        guard dx.isFinite,
            dy.isFinite,
            remotePixels.width > 0,
            remotePixels.height > 0
        else {
            return nil
        }
        let origin: RemoteCursorState
        if let current, current.isVisible {
            origin = current
        } else if let seeded = takeover(
            current: current,
            displayId: displayId,
            logicalWidth: remotePixels.width,
            logicalHeight: remotePixels.height
        ) {
            origin = seeded
        } else {
            return nil
        }
        return RemoteCursorState(
            sequence: origin.sequence,
            displayId: origin.displayId,
            normalizedX: min(
                max(origin.normalizedX + dx / remotePixels.width, 0),
                1
            ),
            normalizedY: min(
                max(origin.normalizedY + dy / remotePixels.height, 0),
                1
            ),
            logicalWidth: origin.logicalWidth,
            logicalHeight: origin.logicalHeight,
            isVisible: true,
            kind: origin.kind
        )
    }

    private static func resolvedDisplayId(
        current: RemoteCursorState?,
        fallback: String
    ) -> String {
        if let current, !current.displayId.isEmpty { return current.displayId }
        return fallback
    }

    private static func positiveSize(_ value: Double?) -> Double? {
        guard let value, value.isFinite, value > 0 else { return nil }
        return value
    }
}

public struct RemoteCursorState: Codable, Equatable, Sendable {
    public let sequence: UInt64
    public let displayId: String
    public let normalizedX: Double
    public let normalizedY: Double
    public let logicalWidth: Double
    public let logicalHeight: Double
    public let isVisible: Bool
    public let kind: String
    public let inputReceipt: RemoteInputReceipt?

    public init(
        sequence: UInt64,
        displayId: String,
        normalizedX: Double,
        normalizedY: Double,
        logicalWidth: Double,
        logicalHeight: Double,
        isVisible: Bool,
        kind: String = RemoteCursorKind.arrow.rawValue,
        inputReceipt: RemoteInputReceipt? = nil
    ) {
        self.sequence = sequence
        self.displayId = displayId
        self.normalizedX = normalizedX
        self.normalizedY = normalizedY
        self.logicalWidth = logicalWidth
        self.logicalHeight = logicalHeight
        self.isVisible = isVisible
        self.kind = kind.isEmpty ? RemoteCursorKind.arrow.rawValue : kind
        self.inputReceipt = inputReceipt
    }

    public func withKind(_ kind: String) -> RemoteCursorState {
        RemoteCursorState(
            sequence: sequence,
            displayId: displayId,
            normalizedX: normalizedX,
            normalizedY: normalizedY,
            logicalWidth: logicalWidth,
            logicalHeight: logicalHeight,
            isVisible: isVisible,
            kind: kind,
            inputReceipt: inputReceipt
        )
    }

    public func acknowledging(_ receipt: RemoteInputReceipt) -> Self {
        .init(sequence: sequence, displayId: displayId,
              normalizedX: normalizedX, normalizedY: normalizedY,
              logicalWidth: logicalWidth, logicalHeight: logicalHeight,
              isVisible: isVisible, kind: kind, inputReceipt: receipt)
    }

    /// Denormalized position in remote pixel space. This is the single
    /// convention shared by the cursor overlay and edge-pan logic when
    /// placing the cursor on screen.
    public func remotePoint(remotePixels: RemoteSize) -> RemotePoint {
        .init(
            x: normalizedX * remotePixels.width,
            y: normalizedY * remotePixels.height
        )
    }

    public func validate() throws {
        guard sequence > 0,
            inputReceipt.map({ $0.sequence > 0 }) ?? true,
            !displayId.isEmpty,
            displayId.utf8.count <= 64,
            normalizedX.isFinite,
            normalizedY.isFinite,
            (0...1).contains(normalizedX),
            (0...1).contains(normalizedY),
            logicalWidth.isFinite,
            logicalHeight.isFinite,
            logicalWidth > 0,
            logicalHeight > 0,
            logicalWidth <= 16_384,
            logicalHeight <= 16_384
        else {
            throw RemoteWireError.invalidValue
        }
    }

    private enum CodingKeys: String, CodingKey {
        case sequence
        case displayId
        case normalizedX
        case normalizedY
        case logicalWidth
        case logicalHeight
        case isVisible
        case kind
        case inputReceipt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(
            sequence: container.decode(UInt64.self, forKey: .sequence),
            displayId: container.decode(String.self, forKey: .displayId),
            normalizedX: container.decode(Double.self, forKey: .normalizedX),
            normalizedY: container.decode(Double.self, forKey: .normalizedY),
            logicalWidth: container.decode(Double.self, forKey: .logicalWidth),
            logicalHeight: container.decode(Double.self, forKey: .logicalHeight),
            isVisible: container.decode(Bool.self, forKey: .isVisible),
            kind: container.decodeIfPresent(String.self, forKey: .kind)
                ?? RemoteCursorKind.arrow.rawValue,
            inputReceipt: container.decodeIfPresent(RemoteInputReceipt.self, forKey: .inputReceipt)
        )
    }
}

/// Reconciles cursor updates from an unordered channel with reliable display
/// activation. A cursor for the pending display is held until that display is
/// acknowledged; unrelated-display packets cannot advance the sequence fence.
public struct RemoteCursorReconciler: Sendable {
    private var lastSequence: UInt64 = 0
    private var deferred: RemoteCursorState?

    public init() {}

    public mutating func receive(
        _ cursor: RemoteCursorState,
        activeDisplayId: String?,
        pendingDisplayId: String?
    ) throws -> RemoteCursorState? {
        try cursor.validate()
        guard cursor.sequence > lastSequence else { return nil }
        if let pendingDisplayId {
            guard cursor.displayId == pendingDisplayId else { return nil }
            lastSequence = cursor.sequence
            deferred = cursor
            return nil
        }
        if activeDisplayId == nil || cursor.displayId == activeDisplayId {
            lastSequence = cursor.sequence
            deferred = nil
            return cursor
        }
        return nil
    }

    public mutating func beginDisplaySwitch() {
        deferred = nil
    }

    public mutating func activate(
        displayId: String
    ) -> RemoteCursorState? {
        defer { deferred = nil }
        guard deferred?.displayId == displayId else { return nil }
        return deferred
    }

    public mutating func reset() {
        lastSequence = 0
        deferred = nil
    }
}
