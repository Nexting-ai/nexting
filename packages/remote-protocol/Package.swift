// swift-tools-version: 6.0

import PackageDescription
import Foundation

// Explicit local diagnostic framework; normal builds retain the pinned release.
let diagnosticFramework = ProcessInfo.processInfo.environment["NEXTING_DIAGNOSTIC_WEBRTC_FRAMEWORK"]
// SwiftPM binary targets require a package-relative path, even when a build
// receipt supplies an absolute artifact path outside the source checkout.
func binaryTargetPath(_ path: String) -> String {
    guard path.hasPrefix("/") else { return path }
    let base = URL(fileURLWithPath: #filePath).deletingLastPathComponent().standardized.pathComponents
    let target = URL(fileURLWithPath: path).standardized.pathComponents
    let common = zip(base, target).prefix(while: { $0 == $1 }).count
    return (Array(repeating: "..", count: base.count - common) + target.dropFirst(common)).joined(separator: "/")
}
let rtcDependency: Target.Dependency = diagnosticFramework == nil
    ? .product(name: "LiveKitWebRTC", package: "webrtc-xcframework") : "LiveKitWebRTC"

let package = Package(
    name: "NextingRemote",
    platforms: [
        .macOS(.v14),
        .iOS(.v17),
    ],
    products: [
        .executable(name: "NextingRealtime", targets: ["NextingRealtime"]),
        .library(
            name: "NextingRemoteProtocol",
            targets: ["NextingRemoteProtocol"]
        ),
        .library(
            name: "NextingRemoteWebRTC",
            targets: ["NextingRemoteWebRTC"]
        ),
        .library(
            name: "NextingRemoteMac",
            targets: ["NextingRemoteMac"]
        ),
        .library(
            name: "NextingNetwork",
            targets: ["NextingNetwork"]
        ),
        .executable(
            name: "NextingRemoteCaptureProbe",
            targets: ["NextingRemoteCaptureProbe"]
        ),
    ],
    dependencies: diagnosticFramework == nil ? [
        .package(
            url: "https://github.com/livekit/webrtc-xcframework.git",
            exact: "144.7559.11"
        )
    ] : [],
    targets: (diagnosticFramework.map { [Target.binaryTarget(name: "LiveKitWebRTC", path: binaryTargetPath($0))] } ?? []) + [
        .executableTarget(name: "NextingRealtime", dependencies: ["NextingRemoteMac"]),
        .target(
            name: "NextingRemoteProtocol"
        ),
        .target(
            name: "NextingRemoteWebRTC",
            dependencies: [
                "NextingRemoteProtocol",
                rtcDependency,
            ]
        ),
        .target(
            name: "NextingRemoteMac",
            dependencies: [
                "NextingRemoteProtocol",
                "NextingRemoteWebRTC",
            ]
        ),
        // Nexting Network peer-to-peer data channel (macOS network agent).
        .target(
            name: "NextingNetwork",
            dependencies: [
                "NextingRemoteProtocol",
                "NextingRemoteWebRTC",
            ]
        ),
        .executableTarget(
            name: "NextingRemoteCaptureProbe"
        ),
        .testTarget(
            name: "NextingRemoteProtocolTests",
            dependencies: ["NextingRemoteProtocol"],
            resources: [.process("Fixtures")]
        ),
        .testTarget(
            name: "NextingRemoteCaptureProbeTests",
            dependencies: ["NextingRemoteCaptureProbe"]
        ),
        .testTarget(
            name: "NextingRemoteWebRTCTests",
            dependencies: [
                "NextingRemoteProtocol",
                "NextingRemoteWebRTC",
            ]
        ),
        .testTarget(
            name: "NextingNetworkTests",
            dependencies: [
                "NextingNetwork",
                "NextingRemoteProtocol",
                "NextingRemoteWebRTC",
            ]
        ),
        .testTarget(
            name: "NextingRemoteMacTests",
            dependencies: [
                "NextingRemoteMac",
                "NextingRemoteWebRTC",
                "NextingRemoteProtocol",
            ]
        ),
        // Privacy cover/mute/lock policy with fakes; kept out of
        // NextingRemoteMacTests for the same stack-allocator reason below.
        .testTarget(
            name: "NextingRemoteMacPrivacyTests",
            dependencies: [
                "NextingRemoteMac",
                "NextingRemoteProtocol",
            ]
        ),
        // Agent screen control (IPC, session, frames, input, indicator) with
        // fakes; kept out of NextingRemoteMacTests for the same reason below.
        .testTarget(
            name: "NextingRemoteMacAgentControlTests",
            dependencies: [
                "NextingRemoteMac",
                "NextingRemoteProtocol",
            ]
        ),
        // Keep coalescing tests out of NextingRemoteMacTests. Extra tests in
        // that module crash selectDisplay (Swift stack allocator).
        .testTarget(
            name: "NextingRemoteMacCoordinatorTests",
            dependencies: [
                "NextingRemoteMac",
                "NextingRemoteProtocol",
            ]
        ),
    ]
)
