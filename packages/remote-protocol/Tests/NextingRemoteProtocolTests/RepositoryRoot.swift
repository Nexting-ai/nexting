import Foundation

/// The folder that holds `shared/remote-terminal`, wherever this package sits below it.
let repositoryRoot: URL = {
    var folder = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    while folder.path != "/",
        !FileManager.default.fileExists(atPath: folder.appendingPathComponent("shared/remote-terminal").path)
    {
        folder.deleteLastPathComponent()
    }
    return folder
}()
