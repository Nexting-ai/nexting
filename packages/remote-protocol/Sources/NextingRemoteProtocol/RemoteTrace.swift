import Foundation

public struct RemoteTraceError: Error, Equatable, Sendable {
    public let code: String

    public static let noSamples = Self(code: "no_metric_samples")
    public static let nonFiniteSample = Self(code: "non_finite_metric_sample")
}

public struct RemoteMetricSummary: Codable, Equatable, Sendable {
    public let count: Int
    public let p50: Double
    public let p95: Double
    public let p99: Double
    public let maximum: Double

    public init(samples: [Double]) throws {
        guard !samples.isEmpty else {
            throw RemoteTraceError.noSamples
        }
        guard samples.allSatisfy(\.isFinite) else {
            throw RemoteTraceError.nonFiniteSample
        }

        let sorted = samples.sorted()
        count = sorted.count
        p50 = Self.nearestRank(0.50, in: sorted)
        p95 = Self.nearestRank(0.95, in: sorted)
        p99 = Self.nearestRank(0.99, in: sorted)
        maximum = sorted[sorted.count - 1]
    }

    private static func nearestRank(_ percentile: Double, in sorted: [Double]) -> Double {
        let rank = max(1, Int(ceil(percentile * Double(sorted.count))))
        return sorted[min(sorted.count - 1, rank - 1)]
    }
}

public struct RemoteTraceStage: RawRepresentable, Codable, Equatable, Hashable, Sendable {
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let capturedFrame = Self(rawValue: "frame.captured")
    public static let encodedFrame = Self(rawValue: "frame.encoded")
    public static let decodedFrame = Self(rawValue: "frame.decoded")
    public static let presentedFrame = Self(rawValue: "frame.presented")
    public static let inputSent = Self(rawValue: "input.sent")
    public static let inputInjected = Self(rawValue: "input.injected")

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        rawValue = try container.decode(String.self)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct RemoteTraceEvent: Codable, Equatable, Sendable {
    public let traceId: String
    public let sequence: UInt64
    public let stage: RemoteTraceStage
    public let monotonicNs: UInt64
    public let frameId: UInt64?
    public let inputSequence: UInt64?
    public let attributes: [String: String]

    public init(
        traceId: String,
        sequence: UInt64,
        stage: RemoteTraceStage,
        monotonicNs: UInt64,
        frameId: UInt64?,
        inputSequence: UInt64?,
        attributes: [String: String]
    ) {
        self.traceId = traceId
        self.sequence = sequence
        self.stage = stage
        self.monotonicNs = monotonicNs
        self.frameId = frameId
        self.inputSequence = inputSequence
        self.attributes = attributes
    }
}
