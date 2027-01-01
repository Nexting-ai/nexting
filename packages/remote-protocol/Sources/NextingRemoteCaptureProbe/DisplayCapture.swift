import Foundation
import CoreGraphics
import CoreMedia
import CoreVideo
import Darwin
import ScreenCaptureKit

private final class CaptureAccumulator: @unchecked Sendable {
    private let lock = NSLock()
    private var value = CaptureMetrics()

    func recordCapture(durationMs: Double) {
        lock.withLock {
            value.capturedFrames += 1
            value.captureDurationsMs.append(durationMs)
        }
    }

    func recordEncoded(_ frame: HardwareEncoder.EncodedFrame) {
        lock.withLock {
            value.encodedFrames += 1
            value.encodedBytes += frame.byteCount
            value.encodeDurationsMs.append(frame.encodeDurationMs)
        }
    }

    func recordDrop() {
        lock.withLock {
            value.droppedFrames += 1
        }
    }

    func snapshot() -> CaptureMetrics {
        lock.withLock { value }
    }
}

private final class DisplayStreamOutput: NSObject, SCStreamOutput,
    @unchecked Sendable
{
    private let encoder: HardwareEncoder
    private let accumulator: CaptureAccumulator

    init(encoder: HardwareEncoder, accumulator: CaptureAccumulator) {
        self.encoder = encoder
        self.accumulator = accumulator
    }

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of outputType: SCStreamOutputType
    ) {
        guard outputType == .screen,
              sampleBuffer.isValid,
              let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer)
        else {
            accumulator.recordDrop()
            return
        }

        let presentationTime = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        let latencySeconds = CMTimeGetSeconds(
            CMTimeSubtract(now, presentationTime)
        )
        accumulator.recordCapture(
            durationMs: max(0, latencySeconds * 1_000)
        )
        do {
            try encoder.encode(pixelBuffer, presentationTime: presentationTime)
        } catch {
            accumulator.recordDrop()
        }
    }
}

struct CaptureProbeRunner {
    let configuration: CaptureConfiguration

    func run() async throws -> CaptureReport {
        guard CGPreflightScreenCaptureAccess() else {
            if !configuration.dryRun {
                _ = CGRequestScreenCaptureAccess()
            }
            throw CaptureProbeError.permissionDenied
        }

        let shareable = try await SCShareableContent.excludingDesktopWindows(
            false,
            onScreenWindowsOnly: true
        )
        let selectedDisplayID = configuration.displayID ?? CGMainDisplayID()
        guard let display = shareable.displays.first(where: {
            $0.displayID == selectedDisplayID
        }) else {
            throw CaptureProbeError.displayUnavailable
        }
        let refreshHz = try displayRefreshRate(displayID: display.displayID)
        try configuration.validate(displayRefreshHz: refreshHz)

        let accumulator = CaptureAccumulator()
        let encoder = try HardwareEncoder(configuration: configuration) {
            accumulator.recordEncoded($0)
        }
        let environment = try captureEnvironment(
            display: display,
            refreshHz: refreshHz,
            capability: encoder.capability
        )
        if configuration.dryRun {
            return try CaptureReport.make(
                configuration: configuration,
                environment: environment,
                metrics: accumulator.snapshot()
            )
        }

        let output = DisplayStreamOutput(
            encoder: encoder,
            accumulator: accumulator
        )
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let streamConfiguration = SCStreamConfiguration()
        streamConfiguration.width = configuration.width
        streamConfiguration.height = configuration.height
        streamConfiguration.minimumFrameInterval = CMTime(
            value: 1,
            timescale: CMTimeScale(configuration.fps)
        )
        streamConfiguration.queueDepth = 6
        streamConfiguration.pixelFormat =
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        streamConfiguration.capturesAudio = false
        streamConfiguration.showsCursor = true

        let stream = SCStream(
            filter: filter,
            configuration: streamConfiguration,
            delegate: nil
        )
        let captureQueue = DispatchQueue(
            label: "ai.nexting.remote.capture",
            qos: .userInteractive
        )
        try stream.addStreamOutput(
            output,
            type: .screen,
            sampleHandlerQueue: captureQueue
        )
        do {
            try await stream.startCapture()
            try await Task.sleep(
                for: .seconds(configuration.durationSeconds)
            )
            try await stream.stopCapture()
            try encoder.finish()
        } catch {
            try? await stream.stopCapture()
            throw CaptureProbeError.captureFailed(String(describing: error))
        }

        return try CaptureReport.make(
            configuration: configuration,
            environment: environment,
            metrics: accumulator.snapshot()
        )
    }

    private func captureEnvironment(
        display: SCDisplay,
        refreshHz: Double,
        capability: HardwareEncoder.Capability
    ) throws -> CaptureEnvironment {
        let gitSHA = ProcessInfo.processInfo.environment["NEXTING_GIT_SHA"]
            ?? resolveGitSHA()
        return CaptureEnvironment(
            gitSHA: gitSHA,
            appBuild: "capture-probe-1",
            hostModel: hardwareModel(),
            operatingSystem: ProcessInfo.processInfo.operatingSystemVersionString,
            displayID: display.displayID,
            displayName: "Display \(display.displayID)",
            displayWidth: display.width,
            displayHeight: display.height,
            displayRefreshHz: refreshHz,
            encoderName: capability.name,
            hardwareAccelerated: capability.hardwareAccelerated,
            thermalState: thermalState()
        )
    }

    private func displayRefreshRate(displayID: CGDirectDisplayID) throws -> Double {
        if let mode = CGDisplayCopyDisplayMode(displayID), mode.refreshRate > 0 {
            return mode.refreshRate
        }
        var link: CVDisplayLink?
        guard CVDisplayLinkCreateWithCGDisplay(displayID, &link) == kCVReturnSuccess,
              let link
        else {
            throw CaptureProbeError.missingEvidence("display refresh")
        }
        let period = CVDisplayLinkGetNominalOutputVideoRefreshPeriod(link)
        if period.timeValue > 0,
           period.timeScale > 0,
           (period.flags & Int32(CVTimeFlags.isIndefinite.rawValue)) == 0
        {
            return Double(period.timeScale) / Double(period.timeValue)
        }
        let actualPeriod = CVDisplayLinkGetActualOutputVideoRefreshPeriod(link)
        guard actualPeriod > 0 else {
            throw CaptureProbeError.missingEvidence("display refresh")
        }
        return 1 / actualPeriod
    }

    private func resolveGitSHA() -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = ["rev-parse", "HEAD"]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            process.waitUntilExit()
            guard process.terminationStatus == 0 else { return "0000000" }
            let data = output.fileHandleForReading.readDataToEndOfFile()
            let value = String(decoding: data, as: UTF8.self)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return value.isEmpty ? "0000000" : value
        } catch {
            return "0000000"
        }
    }

    private func hardwareModel() -> String {
        var size = 0
        guard sysctlbyname("hw.model", nil, &size, nil, 0) == 0, size > 0
        else {
            return "unknown-mac"
        }
        var bytes = [CChar](repeating: 0, count: size)
        guard sysctlbyname("hw.model", &bytes, &size, nil, 0) == 0 else {
            return "unknown-mac"
        }
        let terminated = bytes.prefix { $0 != 0 }
        return String(decoding: terminated.map(UInt8.init(bitPattern:)), as: UTF8.self)
    }

    private func thermalState() -> String {
        switch ProcessInfo.processInfo.thermalState {
        case .nominal:
            "nominal"
        case .fair:
            "fair"
        case .serious:
            "serious"
        case .critical:
            "critical"
        @unknown default:
            "unknown"
        }
    }
}
