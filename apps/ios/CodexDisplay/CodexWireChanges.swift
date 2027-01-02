import Foundation

/// A command the Codex app-server parsed out of a shell call (read, list,
/// search). Display only.
struct CodexCommandAction: Codable, Equatable {
    let type: String
    let command: String
    let name: String?
    let path: String?
    let query: String?

    enum CodingKeys: String, CodingKey {
        case type, command, cmd, name, path, query
    }

    init(type: String, command: String, name: String? = nil, path: String? = nil, query: String? = nil) {
        self.type = type
        self.command = command
        self.name = name
        self.path = path
        self.query = query
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        command = (try? c.decode(String.self, forKey: .command))
            ?? (try? c.decode(String.self, forKey: .cmd))
            ?? ""
        name = try? c.decode(String.self, forKey: .name)
        path = try? c.decodeIfPresent(String.self, forKey: .path)
        query = try? c.decodeIfPresent(String.self, forKey: .query)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        try c.encode(command, forKey: .command)
        try c.encodeIfPresent(name, forKey: .name)
        try c.encodeIfPresent(path, forKey: .path)
        try c.encodeIfPresent(query, forKey: .query)
    }
}

/// One file of a Codex patch: path, add/delete/update (with rename target)
/// and its unified diff.
struct CodexFileUpdateChange: Codable, Equatable {
    let path: String
    let kindType: String
    let movePath: String?
    let diff: String

    enum CodingKeys: String, CodingKey { case path, kind, diff }
    enum KindCodingKeys: String, CodingKey {
        case type
        case movePath = "move_path"
    }

    init(path: String, kindType: String, movePath: String? = nil, diff: String) {
        self.path = path
        self.kindType = kindType
        self.movePath = movePath
        self.diff = diff
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        path = (try? c.decode(String.self, forKey: .path)) ?? ""
        diff = (try? c.decode(String.self, forKey: .diff)) ?? ""
        if let kind = try? c.nestedContainer(keyedBy: KindCodingKeys.self, forKey: .kind) {
            kindType = (try? kind.decode(String.self, forKey: .type)) ?? "update"
            movePath = try? kind.decodeIfPresent(String.self, forKey: .movePath)
        } else {
            kindType = (try? c.decode(String.self, forKey: .kind)) ?? "update"
            movePath = nil
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(path, forKey: .path)
        try c.encode(diff, forKey: .diff)
        var kind = c.nestedContainer(keyedBy: KindCodingKeys.self, forKey: .kind)
        try kind.encode(kindType, forKey: .type)
        try kind.encodeIfPresent(movePath, forKey: .movePath)
    }
}
