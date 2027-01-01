import Foundation
import Testing
@testable import NextingRemoteCaptureProbe

@Test
func percentileUsesNearestRankWithoutInventingSamples() {
    let samples = [9.0, 1.0, 5.0, 3.0, 7.0]

    #expect(CaptureMetrics.percentile(samples, percentile: 0.50) == 5.0)
    #expect(CaptureMetrics.percentile(samples, percentile: 0.95) == 9.0)
    #expect(CaptureMetrics.percentile([], percentile: 0.95) == nil)
}

@Test
func resultReportContainsReproducibilityAndStageMetrics() throws {
    var metrics = CaptureMetrics()
    metrics.captureDurationsMs = [1, 3, 2]
    metrics.encodeDurationsMs = [4, 6, 5]
    metrics.encodedBytes = 2_000
    metrics.capturedFrames = 3
    metrics.encodedFrames = 3
    metrics.droppedFrames = 1

    let report = try CaptureReport.make(
        configuration: .init(
            width: 1920,
            height: 1080,
            fps: 60,
            codec: .h264,
            durationSeconds: 10,
            bitrateMbps: 20,
            displayID: nil,
            dryRun: false,
            allowExploratory: false
        ),
        environment: .init(
            gitSHA: "abcdef0",
            appBuild: "capture-probe-1",
            hostModel: "Mac15,7",
            operatingSystem: "macOS 15.0",
            displayID: 1,
            displayName: "Studio Display",
            displayWidth: 5120,
            displayHeight: 2880,
            displayRefreshHz: 60,
            encoderName: "VideoToolbox H.264 hardware",
            hardwareAccelerated: true,
            thermalState: "nominal"
        ),
        metrics: metrics
    )
    let encoded = try JSONEncoder().encode(report)
    let object = try #require(
        JSONSerialization.jsonObject(with: encoded) as? [String: Any]
    )
    let metricObject = try #require(object["metrics"] as? [String: Any])

    #expect(object["kind"] as? String == "result")
    #expect(object["appBuild"] as? String == "capture-probe-1")
    #expect(object["host"] != nil)
    #expect(object["display"] != nil)
    #expect(object["media"] != nil)
    #expect(metricObject["captureP95Ms"] as? Double == 3)
    #expect(metricObject["encodeP95Ms"] as? Double == 6)
    #expect(metricObject["droppedFrames"] as? Int == 1)
    #expect(metricObject["thermalState"] as? String == "nominal")
}

@Test
func frameBudgetAllowsOnlyCaptureStartupTolerance() throws {
    var metrics = CaptureMetrics()
    metrics.captureDurationsMs = [1]
    metrics.encodeDurationsMs = [2]
    metrics.capturedFrames = 588
    metrics.encodedFrames = 588

    let report = try CaptureReport.make(
        configuration: .init(
            width: 1920,
            height: 1080,
            fps: 60,
            codec: .h264,
            durationSeconds: 10,
            bitrateMbps: 20,
            displayID: nil,
            dryRun: false,
            allowExploratory: false
        ),
        environment: .init(
            gitSHA: "abcdef0",
            appBuild: "capture-probe-1",
            hostModel: "Mac15,7",
            operatingSystem: "macOS 15.0",
            displayID: 1,
            displayName: "Studio Display",
            displayWidth: 5120,
            displayHeight: 2880,
            displayRefreshHz: 60,
            encoderName: "VideoToolbox H.264 hardware",
            hardwareAccelerated: true,
            thermalState: "nominal"
        ),
        metrics: metrics
    )

    #expect(report.gateResults.frameBudgetMet)
}

@Test
func reportFailsClosedWhenRequiredEvidenceIsMissing() {
    #expect(throws: CaptureProbeError.self) {
        try CaptureReport.make(
            configuration: .default,
            environment: .init(
                gitSHA: "",
                appBuild: "",
                hostModel: "",
                operatingSystem: "",
                displayID: 0,
                displayName: "",
                displayWidth: 0,
                displayHeight: 0,
                displayRefreshHz: 0,
                encoderName: "",
                hardwareAccelerated: false,
                thermalState: ""
            ),
            metrics: .init()
        )
    }
}
