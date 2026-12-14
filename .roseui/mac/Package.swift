// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "RoseApp",
    platforms: [.macOS(.v11)],
    products: [.executable(name: "RoseApp", targets: ["RoseApp"])],
    targets: [
        .executableTarget(name: "RoseApp", path: "Sources/RoseApp"),
    ]
)
