import Testing
@testable import NextingRemoteCaptureProbe

@Test
func parsesOwnedDeviceMeasurementConfiguration() throws {
    let configuration = try CaptureConfiguration.parse([
        "--width", "1920",
        "--height", "1080",
        "--fps", "60",
        "--codec", "h264",
        "--duration", "10",
    ])

    #expect(configuration.pixelCount == 2_073_600)
    #expect(configuration.frameBudget == 600)
    #expect(configuration.codec == .h264)
}

@Test(arguments: [
    ["--width", "0"],
    ["--height", "9000"],
    ["--fps", "-1"],
    ["--duration", "0"],
    ["--codec", "vp9"],
])
func rejectsUnsafeOrUnsupportedArguments(arguments: [String]) {
    #expect(throws: CaptureProbeError.self) {
        try CaptureConfiguration.parse(arguments)
    }
}

@Test
func rejectsFpsAboveDisplayRefreshUnlessExploratory() throws {
    let configuration = try CaptureConfiguration.parse([
        "--fps", "120",
    ])

    #expect(throws: CaptureProbeError.self) {
        try configuration.validate(displayRefreshHz: 60)
    }

    let exploratory = try CaptureConfiguration.parse([
        "--fps", "120",
        "--allow-exploratory",
    ])
    try exploratory.validate(displayRefreshHz: 60)
}
