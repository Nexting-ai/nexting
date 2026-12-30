import Foundation
import CoreFoundation

public enum TerminalWireError: Error, Sendable { case invalidFrame, invalidHeader, duplicateKey, nativeOnly, contextMismatch, backpressure, closed }

/// Value representation has no Any/NSNumber bridging across actor boundaries.
public indirect enum TerminalJSON: Codable, Sendable, Equatable {
    case object([String: TerminalJSON]), array([TerminalJSON]), string(String), number(Double), bool(Bool), null
    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let x = try? c.decode(Bool.self) { self = .bool(x) }
        else if let x = try? c.decode(String.self) { self = .string(x) }
        else if let x = try? c.decode(Double.self) { self = .number(x) }
        else if let x = try? c.decode([String: TerminalJSON].self) { self = .object(x) }
        else { self = .array(try c.decode([TerminalJSON].self)) }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .object(let x): try c.encode(x)
        case .array(let x): try c.encode(x)
        case .string(let x): try c.encode(x)
        case .number(let x): try c.encode(x)
        case .bool(let x): try c.encode(x)
        case .null: try c.encodeNil()
        }
    }
    public var string: String? { if case .string(let x) = self { return x }; return nil }
    public var object: [String: TerminalJSON]? { if case .object(let x) = self { return x }; return nil }
}

public struct TerminalFrame: Sendable, Equatable {
    public var header: [String: TerminalJSON]
    public var payload: Data
    public var type: String { header["type"]?.string ?? "" }
    public init(header: [String: TerminalJSON], payload: Data = Data()) { self.header = header; self.payload = payload }
}

public enum TerminalWireCodec {
    public static let control = "terminal-control-v1"
    public static let output = "terminal-output-v1"
    public static let capabilities = ["terminal.pty.v1", "session.terminalOnly.v1", "terminal.snapshot.xterm.v1", "terminal.lockedAccess.osPassword.v1"]
    private static let schemas = try! JSONDecoder().decode(TerminalJSON.self, from: Data(TerminalWireSchema.application.utf8))
    private static let admission = try! JSONDecoder().decode(TerminalJSON.self, from: Data(TerminalWireSchema.admission.utf8))
    public static func channel(for type: String) -> String {
        ["snapshotBegin", "snapshotChunk", "snapshotEnd", "output"].contains(type) ? output : control
    }
    public static func decode(_ data: Data, channel: String, native: Bool = false) throws -> TerminalFrame {
        let limit = channel == control ? 8192 : channel == output ? 16384 : 0
        guard data.count >= 8, data.count <= limit else { throw TerminalWireError.invalidFrame }
        let bytes = [UInt8](data)
        func u32(_ i: Int) -> Int { (0..<4).reduce(0) { ($0 << 8) | Int(bytes[i+$1]) } }
        let size = u32(4)
        guard u32(0) == data.count-4, size >= 2, size <= 8192, size <= data.count-8 else { throw TerminalWireError.invalidFrame }
        let json = Data(bytes[8..<8+size])
        guard let header = try strictJSON(json).object else { throw TerminalWireError.invalidHeader }
        let frame = TerminalFrame(header: header, payload: Data(bytes[(8+size)...]))
        try validate(frame, native: native)
        guard self.channel(for: frame.type) == channel else { throw TerminalWireError.invalidFrame }
        return frame
    }
    public static func encode(_ frame: TerminalFrame, native: Bool = false) throws -> Data {
        try validate(frame, native: native)
        let header = try JSONEncoder().encode(TerminalJSON.object(frame.header))
        let total = 8 + header.count + frame.payload.count
        guard header.count <= 8192, total <= (channel(for: frame.type) == control ? 8192 : 16384) else { throw TerminalWireError.invalidFrame }
        var data = Data()
        for value in [total-4, header.count] { var n = UInt32(value).bigEndian; withUnsafeBytes(of: &n) { data.append(contentsOf: $0) } }
        data.append(header); data.append(frame.payload); return data
    }
    public static func assertDirection(_ frame: TerminalFrame, senderIsController: Bool) throws {
        if ["hello", "error"].contains(frame.type) { return }
        let commands = ["list", "create", "attach", "takeover", "input", "resize", "snapshotApplied", "outputAck", "detach", "rename", "terminate", "status", "authRequest", "nativeAuthSubmit", "authCancel", "terminalAdmission"]
        guard commands.contains(frame.type) == senderIsController else { throw TerminalWireError.invalidHeader }
    }
    public static func validate(_ frame: TerminalFrame, native: Bool = false) throws {
        let type = frame.type
        if ["terminalAdmission", "nativeAuthSubmit", "authSubmit"].contains(type) && !native { throw TerminalWireError.nativeOnly }
        // Local nativeSecretRef is never a network authority, including on native endpoints.
        guard type != "authSubmit" else { throw TerminalWireError.nativeOnly }
        let schema: TerminalJSON?
        if type == "terminalAdmission" { schema = admission }
        else if case .array(let all) = schemas.object?["oneOf"] { schema = all.first { $0.object?["properties"]?.object?["type"]?.object?["const"] == .string(type) } }
        else { schema = nil }
        guard let schema, matches(.object(frame.header), schema) else { throw TerminalWireError.invalidHeader }
        if ["authRequest", "authChallenge"].contains(type) {
            let takeover = frame.header["purpose"] == .string("takeover")
            let pty = frame.header["ptyId"] != nil, epoch = frame.header["expectedAttachEpoch"] != nil
            guard takeover ? (pty && epoch) : (!pty && !epoch) else { throw TerminalWireError.invalidHeader }
        }
        switch type {
        case "input", "nativeAuthSubmit":
            guard (1...4096).contains(frame.payload.count) else { throw TerminalWireError.invalidFrame }
            if type == "nativeAuthSubmit", String(data: frame.payload, encoding: .utf8) == nil { throw TerminalWireError.invalidFrame }
        case "output", "snapshotChunk": guard !frame.payload.isEmpty else { throw TerminalWireError.invalidFrame }
        default: guard frame.payload.isEmpty else { throw TerminalWireError.invalidFrame }
        }
    }
    /// JSONDecoder accepts duplicate keys. Reject them, including escaped aliases, before schema validation.
    public static func strictJSON(_ data: Data) throws -> TerminalJSON {
        guard let text = String(data: data, encoding: .utf8) else { throw TerminalWireError.invalidHeader }
        let result = try JSONDecoder().decode(TerminalJSON.self, from: data)
        let regex = try NSRegularExpression(pattern: #"\"(?:\\.|[^\"\\])*\"|[{}\[\]:,]"#)
        var stack: [(object: Bool, key: Bool, keys: Set<String>)] = []
        for match in regex.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            let token = String(text[Range(match.range, in: text)!])
            if token == "{" || token == "[" { stack.append((token == "{", true, [])) }
            else if token == "}" || token == "]" { guard !stack.isEmpty else { throw TerminalWireError.invalidHeader }; stack.removeLast() }
            else if !stack.isEmpty && stack[stack.count-1].object {
                let i = stack.count-1
                if token == "," { stack[i].key = true }
                else if token.hasPrefix("\"") && stack[i].key {
                    let key = try JSONDecoder().decode(String.self, from: Data(token.utf8))
                    guard stack[i].keys.insert(key).inserted else { throw TerminalWireError.duplicateKey }
                    stack[i].key = false
                }
            }
        }
        return result
    }
    private static func matches(_ value: TerminalJSON, _ schema: TerminalJSON) -> Bool {
        guard let s = schema.object else { return false }
        if let c = s["const"], c != value { return false }
        if case .array(let choices) = s["enum"], !choices.contains(value) { return false }
        if let type = s["type"] {
            let types: [TerminalJSON]; if case .array(let a) = type { types = a } else { types = [type] }
            guard types.contains(where: {
                switch (value, $0.string) {
                case (.null, "null"), (.string, "string"), (.object, "object"), (.array, "array"), (.bool, "boolean"): return true
                case (.number(let n), "integer"): return n.isFinite && n.rounded() == n && abs(n) <= 9007199254740991
                default: return false
                }
            }) else { return false }
        }
        func number(_ key: String) -> Double? { if case .number(let n) = s[key] { return n }; return nil }
        switch value {
        case .string(let text):
            let count = Double(text.unicodeScalars.count)
            if let min = number("minLength"), count < min { return false }
            if let max = number("maxLength"), count > max { return false }
            if let pattern = s["pattern"]?.string {
                guard let regex = try? NSRegularExpression(pattern: pattern), let m = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)), m.range == NSRange(text.startIndex..., in: text) else { return false }
            }
        case .number(let n):
            if let min = number("minimum"), n < min { return false }
            if let max = number("maximum"), n > max { return false }
        case .array(let a):
            if let max = number("maxItems"), Double(a.count) > max { return false }
            if let item = s["items"], !a.allSatisfy({ matches($0, item) }) { return false }
        case .object(let o):
            guard let properties = s["properties"]?.object else { return false }
            if case .array(let required) = s["required"], required.contains(where: { o[$0.string ?? ""] == nil }) { return false }
            guard o.allSatisfy({ key, v in properties[key].map { matches(v, $0) } ?? false }) else { return false }
        default: break
        }
        return true
    }
}
