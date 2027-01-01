import Foundation

private func jsonEscaped(_ value: String) -> String {
    value
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "\"", with: "\\\"")
        .replacingOccurrences(of: "\n", with: "\\n")
}

do {
    let configuration = try CaptureConfiguration.parse(
        Array(CommandLine.arguments.dropFirst())
    )
    let runner = CaptureProbeRunner(configuration: configuration)
    let report = try await runner.run()
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    FileHandle.standardOutput.write(try encoder.encode(report))
    FileHandle.standardOutput.write(Data([0x0A]))
} catch {
    let message = #"{"error":"\#(jsonEscaped(String(describing: error)))"}"# + "\n"
    FileHandle.standardError.write(Data(message.utf8))
    if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil {
        exit(1)
    }
}
