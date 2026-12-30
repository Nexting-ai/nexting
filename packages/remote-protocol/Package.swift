// swift-tools-version: 6.0
import PackageDescription
let package = Package(
    name: "NextingRemoteProtocol",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [.library(name: "NextingRemoteProtocol", targets: ["NextingRemoteProtocol"])],
    targets: [
        .target(name: "NextingRemoteProtocol"),
        .testTarget(name: "NextingRemoteProtocolTests", dependencies: ["NextingRemoteProtocol"],
                    resources: [.process("Fixtures")])
    ]
)
