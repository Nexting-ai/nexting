import Foundation
import NextingRemoteProtocol

/// Survives remote-host recycle. A pane is current only after an explicit bind.
enum HostAgentPaneBindingFile {
    static var url: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(RemoteProductIdentity.stateDirectoryName + "/remote-agent-pane-bindings.json")
    }

    static func load(from url: URL = url) -> [RemoteAgentPaneBindingRecord] {
        guard let data = try? Data(contentsOf: url), data.count <= 65_536,
              let records = try? JSONDecoder().decode([RemoteAgentPaneBindingRecord].self, from: data)
        else { return [] }
        return records
    }

    static func save(_ records: [RemoteAgentPaneBindingRecord], to url: URL = url) {
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard let data = try? JSONEncoder().encode(records), data.count <= 65_536 else { return }
        try? data.write(to: url, options: .atomic)
    }
}
