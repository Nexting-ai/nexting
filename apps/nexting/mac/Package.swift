// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "NextingCommunityMac",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "CommunityMac", targets: ["NextingMacKit"])],
    targets: [
        .executableTarget(name: "NextingMacKit"),
        .testTarget(name: "NextingNativeTests", dependencies: ["NextingMacKit"])
    ]
)
