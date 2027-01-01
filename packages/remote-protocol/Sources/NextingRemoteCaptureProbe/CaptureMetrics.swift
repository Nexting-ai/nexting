import Foundation

enum CaptureCodec: String, Codable, Sendable {
    case h264
    case hevc
}

enum CaptureProbeError: Error, Equatable, CustomStringConvertible {
    case invalidArgument(String)
    case unsupportedConfiguration(String)
    case missingEvidence(String)
    case permissionDenied
    case displayUnavailable
    case encoderUnavailable(String)
    case captureFailed(String)

    var description: String {
        switch self {
        case .invalidArgument(let detail):
            "invalid_argument: \(detail)"
        case .unsupportedConfiguration(let detail):
            "unsupported_configuration: \(detail)"
        case .missingEvidence(let detail):
            "missing_evidence: \(detail)"
        case .permissionDenied:
            "screen_recording_permission_denied"
        case .displayUnavailable:
            "display_unavailable"
        case .encoderUnavailable(let detail):
            "encoder_unavailable: \(detail)"
        case .captureFailed(let detail):
            "capture_failed: \(detail)"
        }
    }
}

struct CaptureConfiguration: Equatable, Sendable {
    var width: Int
    var height: Int
    var fps: Int
    var codec: CaptureCodec
    var durationSeconds: Int
    var bitrateMbps: Int
    var displayID: UInt32?
    var dryRun: Bool
    var allowExploratory: Bool

    static let `default` = CaptureConfiguration(
        width: 1_920,
        height: 1_080,
        fps: 60,
        codec: .h264,
        durationSeconds: 10,
        bitrateMbps: 20,
        displayID: nil,
        dryRun: false,
        allowExploratory: false
    )

    var pixelCount: Int { width * height }
    var frameBudget: Int { fps * durationSeconds }

    static func parse(_ arguments: [String]) throws -> CaptureConfiguration {
        var configuration = CaptureConfiguration.default
        var index = 0

        func value(after flag: String) throws -> String {
            let valueIndex = index + 1
            guard arguments.indices.contains(valueIndex) else {
                throw CaptureProbeError.invalidArgument("\(flag) requires a value")
            }
            index = valueIndex
            return arguments[valueIndex]
        }

        while index < arguments.count {
            let flag = arguments[index]
            switch flag {
            case "--width":
                configuration.width = try integer(value(after: flag), flag: flag)
            case "--height":
                configuration.height = try integer(value(after: flag), flag: flag)
            case "--fps":
                configuration.fps = try integer(value(after: flag), flag: flag)
            case "--duration":
                configuration.durationSeconds = try integer(
                    value(after: flag),
                    flag: flag
                )
            case "--bitrate-mbps":
                configuration.bitrateMbps = try integer(
                    value(after: flag),
                    flag: flag
                )
            case "--display-id":
                let raw = try value(after: flag)
                guard let displayID = UInt32(raw) else {
                    throw CaptureProbeError.invalidArgument("\(flag)=\(raw)")
                }
                configuration.displayID = displayID
            case "--codec":
                let raw = try value(after: flag)
                guard let codec = CaptureCodec(rawValue: raw) else {
                    throw CaptureProbeError.invalidArgument("\(flag)=\(raw)")
                }
                configuration.codec = codec
            case "--dry-run":
                configuration.dryRun = true
            case "--allow-exploratory":
                configuration.allowExploratory = true
            default:
                throw CaptureProbeError.invalidArgument("unknown flag \(flag)")
            }
            index += 1
        }

        try configuration.validateBasicRanges()
        return configuration
    }

    func validate(displayRefreshHz: Double) throws {
        try validateBasicRanges()
        if displayRefreshHz > 0,
           Double(fps) > displayRefreshHz + 0.5,
           !allowExploratory
        {
            throw CaptureProbeError.unsupportedConfiguration(
                "requested \(fps) fps exceeds display refresh \(displayRefreshHz)"
            )
        }
    }

    private func validateBasicRanges() throws {
        guard (320...7_680).contains(width) else {
            throw CaptureProbeError.unsupportedConfiguration("width \(width)")
        }
        guard (240...4_320).contains(height) else {
            throw CaptureProbeError.unsupportedConfiguration("height \(height)")
        }
        guard (1...240).contains(fps) else {
            throw CaptureProbeError.unsupportedConfiguration("fps \(fps)")
        }
        guard (1...3_600).contains(durationSeconds) else {
            throw CaptureProbeError.unsupportedConfiguration(
                "duration \(durationSeconds)"
            )
        }
        guard (1...200).contains(bitrateMbps) else {
            throw CaptureProbeError.unsupportedConfiguration(
                "bitrate \(bitrateMbps)"
            )
        }
    }

    private static func integer(_ raw: String, flag: String) throws -> Int {
        guard let value = Int(raw) else {
            throw CaptureProbeError.invalidArgument("\(flag)=\(raw)")
        }
        return value
    }
}

struct CaptureMetrics: Sendable {
    var captureDurationsMs: [Double] = []
    var encodeDurationsMs: [Double] = []
    var encodedBytes = 0
    var capturedFrames = 0
    var encodedFrames = 0
    var droppedFrames = 0

    static func percentile(
        _ samples: [Double],
        percentile: Double
    ) -> Double? {
        guard !samples.isEmpty else { return nil }
        let sorted = samples.sorted()
        let rank = max(
            0,
            min(sorted.count - 1, Int(ceil(percentile * Double(sorted.count))) - 1)
        )
        return sorted[rank]
    }
}

struct CaptureEnvironment: Sendable {
    let gitSHA: String
    let appBuild: String
    let hostModel: String
    let operatingSystem: String
    let displayID: UInt32
    let displayName: String
    let displayWidth: Int
    let displayHeight: Int
    let displayRefreshHz: Double
    let encoderName: String
    let hardwareAccelerated: Bool
    let thermalState: String
}

struct CaptureReport: Codable, Sendable {
    struct Host: Codable, Sendable {
        let model: String
        let operatingSystem: String
    }

    struct Controller: Codable, Sendable {
        let kind: String
    }

    struct Display: Codable, Sendable {
        let id: UInt32
        let name: String
        let nativeWidth: Int
        let nativeHeight: Int
        let refreshHz: Double
    }

    struct Media: Codable, Sendable {
        let width: Int
        let height: Int
        let fps: Int
        let codec: String
        let bitrateMbps: Int
        let encoder: String
        let hardwareAccelerated: Bool
    }

    struct Network: Codable, Sendable {
        let path: String
    }

    struct Metrics: Codable, Sendable {
        let measurementStatus: String
        let captureP50Ms: Double?
        let captureP95Ms: Double?
        let encodeP50Ms: Double?
        let encodeP95Ms: Double?
        let capturedFrames: Int
        let encodedFrames: Int
        let droppedFrames: Int
        let encodedBytes: Int
        let thermalState: String
    }

    struct GateResults: Codable, Sendable {
        let captureOperational: Bool
        let hardwareEncoderAvailable: Bool
        let frameBudgetMet: Bool
    }

    let kind: String
    let schemaVersion: Int
    let scenarioId: String
    let run: Int
    let gitSha: String
    let appBuild: String
    let host: Host
    let controller: Controller
    let display: Display
    let media: Media
    let network: Network
    let metrics: Metrics
    let gateResults: GateResults
    let artifactHashes: [String: String]

    static func make(
        configuration: CaptureConfiguration,
        environment: CaptureEnvironment,
        metrics source: CaptureMetrics
    ) throws -> CaptureReport {
        guard environment.gitSHA.range(
            of: #"^[a-f0-9]{7,64}$"#,
            options: .regularExpression
        ) != nil else {
            throw CaptureProbeError.missingEvidence("git SHA")
        }
        let requiredStrings = [
            environment.appBuild,
            environment.hostModel,
            environment.operatingSystem,
            environment.displayName,
            environment.encoderName,
            environment.thermalState,
        ]
        guard requiredStrings.allSatisfy({ !$0.isEmpty }),
              environment.displayID > 0,
              environment.displayWidth > 0,
              environment.displayHeight > 0,
              environment.displayRefreshHz > 0
        else {
            throw CaptureProbeError.missingEvidence("build/device/display/encoder")
        }
        if !configuration.dryRun {
            guard source.capturedFrames > 0,
                  !source.captureDurationsMs.isEmpty,
                  !source.encodeDurationsMs.isEmpty
            else {
                throw CaptureProbeError.missingEvidence("capture/encode samples")
            }
        }

        let frameBudgetMet = configuration.dryRun
            ? false
            : source.capturedFrames
                >= Int(ceil(Double(configuration.frameBudget) * 0.98))

        return CaptureReport(
            kind: "result",
            schemaVersion: 1,
            scenarioId: configuration.dryRun
                ? "mac-capture-encode-dry-run"
                : "mac-capture-encode",
            run: 1,
            gitSha: environment.gitSHA,
            appBuild: environment.appBuild,
            host: .init(
                model: environment.hostModel,
                operatingSystem: environment.operatingSystem
            ),
            controller: .init(kind: "local-probe"),
            display: .init(
                id: environment.displayID,
                name: environment.displayName,
                nativeWidth: environment.displayWidth,
                nativeHeight: environment.displayHeight,
                refreshHz: environment.displayRefreshHz
            ),
            media: .init(
                width: configuration.width,
                height: configuration.height,
                fps: configuration.fps,
                codec: configuration.codec.rawValue,
                bitrateMbps: configuration.bitrateMbps,
                encoder: environment.encoderName,
                hardwareAccelerated: environment.hardwareAccelerated
            ),
            network: .init(path: "local"),
            metrics: .init(
                measurementStatus: configuration.dryRun
                    ? "capability_only"
                    : "measured",
                captureP50Ms: CaptureMetrics.percentile(
                    source.captureDurationsMs,
                    percentile: 0.50
                ),
                captureP95Ms: CaptureMetrics.percentile(
                    source.captureDurationsMs,
                    percentile: 0.95
                ),
                encodeP50Ms: CaptureMetrics.percentile(
                    source.encodeDurationsMs,
                    percentile: 0.50
                ),
                encodeP95Ms: CaptureMetrics.percentile(
                    source.encodeDurationsMs,
                    percentile: 0.95
                ),
                capturedFrames: source.capturedFrames,
                encodedFrames: source.encodedFrames,
                droppedFrames: source.droppedFrames,
                encodedBytes: source.encodedBytes,
                thermalState: environment.thermalState
            ),
            gateResults: .init(
                captureOperational: source.capturedFrames > 0,
                hardwareEncoderAvailable: environment.hardwareAccelerated,
                frameBudgetMet: frameBudgetMet
            ),
            artifactHashes: [:]
        )
    }
}
