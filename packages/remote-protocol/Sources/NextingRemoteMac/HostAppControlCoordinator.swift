#if os(macOS)
import CryptoKit
import Foundation

public struct HostAppControlError: Error {
    public let code: String
    public init(_ code: String) { self.code = code }
}

@MainActor
public protocol HostAppControlTarget: AnyObject {
    var id: String { get }
    var metadata: [String: Any] { get }
}

extension HostAppControlTarget {
    /// The process whose surfaces pause together when a person uses it.
    public var processIdentifier: Int32? { (metadata["pid"] as? NSNumber)?.int32Value }
}

@MainActor
public class HostAppControlObservation {
    public let fields: [String: Any]
    public init(fields: [String: Any]) { self.fields = fields }
}

/// Target-side postcondition, read from machine values (never from a model's transcription).
public struct HostAppExpect: Equatable, Sendable {
    public enum Field: String, Sendable { case value, title, selected, exists }
    public enum Match: Equatable, Sendable { case equals(String), contains(String), absent }
    public let elementId: String?
    public let query: String?
    public let field: Field
    public let match: Match
    public let waitMs: Int

    public init(elementId: String?, query: String?, field: Field, match: Match, waitMs: Int) {
        self.elementId = elementId; self.query = query; self.field = field; self.match = match; self.waitMs = waitMs
    }

    /// nil when absent; throws `invalid_expect` for any malformed or ambiguous shape.
    static func parse(_ raw: Any?) throws -> HostAppExpect? {
        guard let raw else { return nil }
        let bad = HostAppControlError("invalid_expect")
        guard let body = raw as? [String: Any], let field = (body["field"] as? String).flatMap(Field.init(rawValue:)) else { throw bad }
        let elementId = body["elementId"] as? String, query = body["query"] as? String
        guard (elementId == nil) != (query == nil), (elementId?.count ?? 1) <= 200, (1...120).contains(query?.count ?? 1) else { throw bad }
        let equals = body["equals"] as? String, contains = body["contains"] as? String, absent = body["absent"] as? Bool
        guard [equals != nil, contains != nil, absent != nil].filter({ $0 }).count == 1 else { throw bad }
        let match: Match
        if let equals { guard equals.count <= 2000 else { throw bad }; match = .equals(equals) }
        else if let contains { guard (1...2000).contains(contains.count), field == .value || field == .title else { throw bad }; match = .contains(contains) }
        else { guard absent == true else { throw bad }; match = .absent }
        if field == .exists || field == .selected, case .equals(let flag) = match, !["true", "false"].contains(flag) { throw bad }
        let wait = body["waitMs"] ?? 1000
        guard let waitMs = wait as? Int, (0...5000).contains(waitMs) else { throw bad }
        return HostAppExpect(elementId: elementId, query: query, field: field, match: match, waitMs: waitMs)
    }
}

public enum HostAppExpectReading: String, Sendable { case met, notMet = "not_met", unknown }

@MainActor
public protocol HostAppControlBackend {
    func targets(app filter: String?) throws -> [any HostAppControlTarget]
    func validate(_ target: any HostAppControlTarget) -> Bool
    func observe(_ target: any HostAppControlTarget, screenshot: Bool, maxEdge: Int, query: String?) throws -> HostAppControlObservation
    func apply(_ action: [String: Any], target: any HostAppControlTarget, observation: HostAppControlObservation) throws -> [String: Any]
    /// Reads current AX values only. `unknown` when the value cannot be read (secure, gone target).
    func evaluate(_ expect: HostAppExpect, target: any HostAppControlTarget, observation: HostAppControlObservation) -> HostAppExpectReading
}

/// Where human-priority signals come from. The live source never prompts for a permission.
@MainActor
public protocol HostAppHumanSignalSource: AnyObject {
    /// `"hid"` when a listen-only HID tap runs, otherwise `"activation_only"`.
    var humanSignal: String { get }
    func frontmostProcess() -> Int32?
    func start(onHuman: @escaping @MainActor (Int32) -> Void)
    func stop()
}

/// Target-bound local control. Deliberately has no desktop injector or activation API.
///
/// Legacy mode (`multiSession: false`, the Remote Access host socket) keeps the original
/// one-session-per-connection protocol byte for byte. Multi-session mode (the app-control
/// socket) keeps the same single ops and adds `app_capture_many`, `app_act_many` and
/// `app_receipts`, per-pid human priority and per-session epochs. AX calls are bounded and
/// synchronous; only settle/postcondition waits yield the main actor.
@MainActor
public final class HostAppControlCoordinator {
    public static let maxSessionsPerConnection = 32
    public static let maxSessionsPerHost = 64
    public static let maxBatchItems = 12
    public static let maxReceiptsPerSession = 1024
    static let batchDeadline: TimeInterval = 10
    static let resumeQuietSeconds: TimeInterval = 2
    static let compactControls = 60
    static let compactTextCharacters = 2000
    static let compactControlBytes = 5200
    static let compactTextBytes = 2400

    enum Phase: String { case active, pausedHuman = "paused_human", needsHuman = "needs_human" }
    private struct Frame {
        let id: String
        let epoch: Int
        let expires: TimeInterval
        let observation: HostAppControlObservation
    }
    private struct Receipt {
        let digest: String
        var answer: [String: Any]?
    }
    private struct Session {
        let id: String
        let target: any HostAppControlTarget
        let pid: Int32?
        let expires: TimeInterval
        let order: Int
        var phase: Phase = .active
        var epoch = 1
        var frame: Frame?
        var lastCompact: [String: String] = [:]
        var receipts: [String: Receipt] = [:]
    }
    private struct Connection {
        let writer: HostAgentConnectionWriter
        var targets: [String: any HostAppControlTarget] = [:]
        var listedAt: TimeInterval = -.infinity
        var sessions: [String: Session] = [:]
    }
    private let backend: any HostAppControlBackend
    private let clock: () -> TimeInterval
    private let sleep: (TimeInterval) async -> Void
    private let multiSession: Bool
    private let signals: (any HostAppHumanSignalSource)?
    private var signalsRunning = false
    private var connections: [ObjectIdentifier: Connection] = [:]
    private var lastHuman: [Int32: TimeInterval] = [:]
    private var nextOrder = 0

    public init(
        backend: any HostAppControlBackend,
        clock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        multiSession: Bool = false,
        signals: (any HostAppHumanSignalSource)? = nil,
        sleep: @escaping (TimeInterval) async -> Void = { try? await Task.sleep(for: .seconds($0)) }
    ) {
        self.backend = backend; self.clock = clock; self.multiSession = multiSession
        self.signals = multiSession ? signals : nil; self.sleep = sleep
    }

    public nonisolated static func recognizes(_ data: Data) -> Bool {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let op = object["op"] as? String else { return false }
        return op.hasPrefix("app_")
    }

    public func handle(_ data: Data, writer: HostAgentConnectionWriter?) async -> Data {
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        var answer: [String: Any]
        do {
            guard object["v"] as? Int == 1, let id = object["id"] as? String, (1...64).contains(id.count), let op = object["op"] as? String else { throw HostAppControlError("bad_request") }
            guard let writer, writer.isOpen else { throw HostAppControlError("peer_required") }
            let key = ObjectIdentifier(writer)
            if connections[key] == nil {
                guard connections.count < 8 else { throw HostAppControlError("capacity") }
                connections[key] = Connection(writer: writer)
                writer.onClose { [weak self] in Task { @MainActor in self?.connectionClosed(key) } }
            }
            answer = try await execute(op, object, key)
        } catch let error as HostAppControlError { answer = ["ok": false, "error": error.code] }
        catch { answer = ["ok": false, "error": "app_control_unavailable"] }
        answer["v"] = 1; answer["id"] = object["id"] ?? NSNull()
        return (try? JSONSerialization.data(withJSONObject: answer)) ?? Data(#"{"ok":false,"error":"encoding"}"#.utf8)
    }

    /// Ends every session (sign-out, endpoint stop). Connections stay until they close.
    public func endAll() {
        for key in connections.keys { connections[key]?.sessions.removeAll() }
        lastHuman.removeAll()
        updateSignals()
    }

    var sessionCount: Int { connections.values.reduce(0) { $0 + $1.sessions.count } }

    // MARK: Human priority (App-wide pause)

    /// A person activated or touched `pid`: every active surface of that pid pauses (new epoch,
    /// frames invalidated). Surfaces of other pids continue. `needs_human` is never touched.
    func humanTouched(_ pid: Int32) {
        lastHuman[pid] = clock()
        for key in connections.keys {
            for id in connections[key]!.sessions.keys where connections[key]!.sessions[id]!.pid == pid {
                guard connections[key]!.sessions[id]!.phase == .active else { continue }
                connections[key]!.sessions[id]!.phase = .pausedHuman
                connections[key]!.sessions[id]!.epoch += 1
                connections[key]!.sessions[id]!.frame = nil
            }
        }
    }

    /// Only an observation resumes, and only after the app left the front and ≥ 2 s were quiet.
    private func resumeIfQuiet(_ key: ObjectIdentifier, _ id: String) {
        guard let session = connections[key]?.sessions[id], session.phase == .pausedHuman, let pid = session.pid else { return }
        guard signals?.frontmostProcess() != pid, clock() - (lastHuman[pid] ?? -.infinity) >= Self.resumeQuietSeconds else { return }
        connections[key]!.sessions[id]!.phase = .active
        connections[key]!.sessions[id]!.epoch += 1
        connections[key]!.sessions[id]!.frame = nil
    }

    private func updateSignals() {
        guard let signals else { return }
        let wanted = sessionCount > 0
        if wanted && !signalsRunning {
            signalsRunning = true
            signals.start { [weak self] pid in self?.humanTouched(pid) }
        } else if !wanted && signalsRunning {
            signalsRunning = false
            signals.stop()
        }
    }

    private func connectionClosed(_ key: ObjectIdentifier) {
        connections.removeValue(forKey: key)
        updateSignals()
    }

    // MARK: Requests

    private func pruneExpired(_ key: ObjectIdentifier) {
        let now = clock()
        guard let sessions = connections[key]?.sessions else { return }
        for (id, session) in sessions where now >= session.expires { connections[key]?.sessions.removeValue(forKey: id) }
        updateSignals()
    }

    private func state(_ session: Session) -> [String: Any] {
        var state: [String: Any] = ["phase": session.phase.rawValue, "epoch": session.epoch]
        if multiSession { state["humanSignal"] = signals?.humanSignal ?? "none" }
        return state
    }

    private func execute(_ op: String, _ body: [String: Any], _ key: ObjectIdentifier) async throws -> [String: Any] {
        guard connections[key] != nil else { throw HostAppControlError("peer_required") }
        pruneExpired(key)
        let sessions = connections[key]!.sessions
        switch op {
        case "app_hello":
            let latest = sessions.values.max { $0.order < $1.order }
            var answer: [String: Any] = ["ok": true, "starting": false, "activeSessionId": latest?.id as Any? ?? NSNull()]
            if multiSession {
                answer["multi"] = 1
                answer["humanSignal"] = signals?.humanSignal ?? "none"
                answer["sessions"] = sessions.values.sorted { $0.order < $1.order }.map { session -> [String: Any] in
                    var entry = state(session)
                    entry["sessionId"] = session.id
                    entry["pid"] = session.pid.map { Int($0) as Any } ?? NSNull()
                    return entry
                }
                answer["limits"] = ["sessionsPerConnection": Self.maxSessionsPerConnection, "sessionsPerHost": Self.maxSessionsPerHost, "batchItems": Self.maxBatchItems]
            }
            return answer
        case "app_targets":
            let targets = try backend.targets(app: body["app"] as? String)
            connections[key]!.targets = Dictionary(uniqueKeysWithValues: targets.prefix(256).map { ($0.id, $0) })
            connections[key]!.listedAt = clock()
            return ["ok": true, "targets": targets.prefix(256).map(\.metadata), "backgroundInput": "accessibility_only", "limitation": "Only running applications and browser tabs exposed by accessibility are listed. No foreground or desktop fallback."]
        case "app_capture_many": return try captureMany(body, key)
        case "app_act_many": return try await actMany(body, key)
        case "app_receipts": return try receipts(body, key)
        default: break
        }
        guard let id = body["sessionId"] as? String, (1...200).contains(id.count) else { throw HostAppControlError("session_id_required") }
        if op == "app_begin" { return try begin(id, body, key) }
        guard connections[key]!.sessions[id] != nil else { throw HostAppControlError("owner_mismatch") }
        if op == "app_end" {
            connections[key]!.sessions.removeValue(forKey: id)
            updateSignals()
            return ["ok": true, "state": ["phase": "ended"]]
        }
        guard backend.validate(connections[key]!.sessions[id]!.target) else { connections[key]!.sessions[id]!.frame = nil; throw HostAppControlError("target_changed") }
        if op == "app_capture" {
            connections[key]!.sessions[id]!.frame = nil
            let maxEdge = body["maxEdge"] as? Int ?? 1440
            guard (800...1600).contains(maxEdge) else { throw HostAppControlError("invalid_capture") }
            let query = body["query"] as? String
            guard (query?.count ?? 0) <= 120 else { throw HostAppControlError("invalid_query") }
            resumeIfQuiet(key, id)
            let frame = try observe(key, id, detail: "full", screenshot: body["screenshot"] as? Bool == true, maxEdge: maxEdge, query: query)
            let session = connections[key]!.sessions[id]!
            return ["ok": true, "target": session.target.metadata, "frame": frame, "state": state(session)]
        }
        let session = connections[key]!.sessions[id]!
        guard session.phase != .needsHuman else { throw HostAppControlError("application_changed_focus") }
        guard op == "app_act" else { throw HostAppControlError("bad_request") }
        guard let actions = body["actions"] as? [[String: Any]], actions.count == 1, Self.isBackgroundAction(actions[0]) else { throw HostAppControlError("background_action_required") }
        guard session.phase == .active else { throw HostAppControlError("human_active") }
        guard let frame = session.frame, body["frameId"] as? String == frame.id, body["epoch"] as? Int == session.epoch, clock() <= frame.expires else { throw HostAppControlError("frame_stale") }
        connections[key]!.sessions[id]!.frame = nil // Consume even if AX delivery becomes uncertain.
        let result = try backend.apply(actions[0], target: session.target, observation: frame.observation)
        if result["focusChanged"] as? Bool == true { connections[key]?.sessions[id]?.phase = .needsHuman }
        let after = connections[key]?.sessions[id] ?? session
        return result.merging(["ok": true, "state": state(after)]) { _, new in new }
    }

    private static func isBackgroundAction(_ action: [String: Any]) -> Bool {
        guard let kind = action["kind"] as? String, ["press", "set_value"].contains(kind), action["elementId"] is String else { return false }
        return true
    }

    private func begin(_ id: String, _ body: [String: Any], _ key: ObjectIdentifier) throws -> [String: Any] {
        let connection = connections[key]!
        if multiSession {
            guard connection.sessions[id] == nil else { throw HostAppControlError("session_busy") }
            guard connection.sessions.count < Self.maxSessionsPerConnection, sessionCount < Self.maxSessionsPerHost else { throw HostAppControlError("surface_capacity") }
        } else {
            guard connection.sessions.isEmpty else { throw HostAppControlError("session_busy") }
        }
        guard let targetId = body["targetId"] as? String, let target = connection.targets[targetId], clock() - connection.listedAt <= 60 else { throw HostAppControlError("target_not_listed") }
        guard backend.validate(target) else { throw HostAppControlError("target_changed") }
        let seconds = body["maxSeconds"] as? Int ?? 900
        guard (60...3600).contains(seconds) else { throw HostAppControlError("invalid_duration") }
        nextOrder += 1
        var session = Session(id: id, target: target, pid: multiSession ? target.processIdentifier : nil, expires: clock() + Double(seconds), order: nextOrder)
        connections[key]!.sessions[id] = session
        updateSignals()
        // A window of the frontmost app begins read-only.
        if let pid = session.pid, signals?.frontmostProcess() == pid {
            lastHuman[pid] = clock()
            session.phase = .pausedHuman
            connections[key]!.sessions[id]!.phase = .pausedHuman
        }
        return ["ok": true, "target": target.metadata, "state": state(session)]
    }

    /// Observes one bound session and issues its next single-use frame.
    private func observe(_ key: ObjectIdentifier, _ id: String, detail: String, screenshot: Bool, maxEdge: Int, query: String?) throws -> [String: Any] {
        let session = connections[key]!.sessions[id]!
        let observation = try backend.observe(session.target, screenshot: screenshot, maxEdge: maxEdge, query: query)
        // A human signal cannot arrive during the synchronous observe; re-read anyway.
        guard let current = connections[key]?.sessions[id] else { throw HostAppControlError("session_not_active") }
        let frameId = UUID().uuidString
        connections[key]!.sessions[id]!.frame = Frame(id: frameId, epoch: current.epoch, expires: clock() + 30, observation: observation)
        var frame: [String: Any]
        if detail == "compact" {
            let (compact, memory) = Self.compact(observation.fields, previous: current.lastCompact)
            connections[key]!.sessions[id]!.lastCompact = memory
            frame = compact
        } else {
            frame = observation.fields
        }
        frame["frameId"] = frameId; frame["epoch"] = current.epoch
        if multiSession { frame["detail"] = detail }
        return frame
    }

    // MARK: Compact observation (text first)

    static func compact(_ fields: [String: Any], previous: [String: String]) -> ([String: Any], [String: String]) {
        let nodes = fields["elements"] as? [[String: Any]] ?? []
        var controls: [[String: Any]] = [], memory: [String: String] = [:], seen: [String: Int] = [:]
        var text = "", actionable = 0, bytes = 0, truncated = fields["truncated"] as? Bool == true
        for node in nodes {
            let role = node["role"] as? String ?? ""
            let title = node["title"] as? String ?? "", description = node["description"] as? String ?? ""
            let value = node["value"] as? String ?? ""
            let actions = node["actions"] as? [String] ?? []
            let settable = node["settable"] as? Bool == true
            guard !actions.isEmpty || settable else {
                if ["AXStaticText", "AXHeading"].contains(role) {
                    let line = (value.isEmpty ? title : value).trimmingCharacters(in: .whitespacesAndNewlines)
                    if !line.isEmpty, text.count < compactTextCharacters {
                        text += (text.isEmpty ? "" : "\n") + line
                        if text.count > compactTextCharacters { text = String(text.prefix(compactTextCharacters)); truncated = true }
                    } else if !line.isEmpty { truncated = true }
                }
                continue
            }
            actionable += 1
            let label = String((title.isEmpty ? description : title).prefix(80))
            let occurrence = seen["\(role)|\(label)", default: 0]
            seen["\(role)|\(label)"] = occurrence + 1
            let memoryKey = "\(role)|\(label)#\(occurrence)"
            let shownValue = String(value.prefix(120))
            memory[memoryKey] = value
            guard controls.count < compactControls else { truncated = true; continue }
            var control: [String: Any] = ["elementId": node["elementId"] ?? "", "role": role, "label": label, "actions": actions]
            if !shownValue.isEmpty { control["value"] = shownValue }
            if value.count > 120 { control["valueTruncated"] = true }
            if settable { control["settable"] = true }
            if node["enabled"] as? Bool == false { control["enabled"] = false }
            if !previous.isEmpty {
                if let old = previous[memoryKey] { if old != value { control["changed"] = true } } else { control["new"] = true }
            }
            let size = (try? JSONSerialization.data(withJSONObject: control).count) ?? 256
            guard bytes + size <= compactControlBytes else { truncated = true; continue }
            bytes += size
            controls.append(control)
        }
        // A compact observation stays ≤ 8 KiB; CJK text is three bytes per character.
        while text.utf8.count > compactTextBytes { text.removeLast(max(1, (text.utf8.count - compactTextBytes) / 3)); truncated = true }
        var result: [String: Any] = ["controls": controls, "text": text, "controlCount": actionable, "truncated": truncated, "backgroundInput": "accessibility_only"]
        for name in ["capturedAt", "jpegBase64", "width", "height", "imageScope", "screenshotUnavailable"] { if let value = fields[name] { result[name] = value } }
        return (result, memory)
    }

    // MARK: Batches

    private func captureMany(_ body: [String: Any], _ key: ObjectIdentifier) throws -> [String: Any] {
        guard multiSession else { throw HostAppControlError("bad_request") }
        guard let items = body["items"] as? [[String: Any]], (1...Self.maxBatchItems).contains(items.count) else { throw HostAppControlError("invalid_batch") }
        let ids = items.compactMap { $0["sessionId"] as? String }
        guard ids.count == items.count, Set(ids).count == ids.count, ids.allSatisfy({ (1...200).contains($0.count) }) else { throw HostAppControlError("invalid_batch") }
        guard items.filter({ $0["detail"] as? String == "full" }).count <= 1, items.filter({ $0["screenshot"] as? Bool == true }).count <= 4 else { throw HostAppControlError("invalid_batch") }
        let deadline = clock() + Self.batchDeadline
        var results: [[String: Any]] = []
        for (item, id) in zip(items, ids) {
            var result: [String: Any] = ["sessionId": id]
            do {
                guard connections[key]?.sessions[id] != nil else { throw HostAppControlError("owner_mismatch") }
                guard clock() < deadline else { throw HostAppControlError("batch_deadline") }
                let detail = item["detail"] as? String ?? "compact"
                let maxEdge = item["maxEdge"] as? Int ?? 1440
                let query = item["query"] as? String
                guard ["compact", "full"].contains(detail), (800...1600).contains(maxEdge), (query?.count ?? 0) <= 120 else { throw HostAppControlError("invalid_capture") }
                connections[key]!.sessions[id]!.frame = nil
                guard backend.validate(connections[key]!.sessions[id]!.target) else { throw HostAppControlError("target_changed") }
                resumeIfQuiet(key, id)
                result["frame"] = try observe(key, id, detail: detail, screenshot: item["screenshot"] as? Bool == true, maxEdge: maxEdge, query: query)
                if detail == "full" { result["target"] = connections[key]!.sessions[id]!.target.metadata }
                result["ok"] = true
            } catch {
                result["ok"] = false
                result["error"] = (error as? HostAppControlError)?.code ?? "capture_failed"
            }
            if let session = connections[key]?.sessions[id] { result["state"] = state(session) }
            results.append(result)
        }
        return ["ok": true, "results": results, "humanSignal": signals?.humanSignal ?? "none"]
    }

    private struct ActItem {
        let itemKey: String
        let sessionId: String
        let epoch: Int?
        let frameId: String?
        let action: [String: Any]?
        let expect: Result<HostAppExpect?, HostAppControlError>
        let settle: TimeInterval?
        let observe: Bool?
        let digest: String
    }

    private static func digest(_ item: [String: Any]) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: item, options: [.sortedKeys])) ?? Data()
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private func actMany(_ body: [String: Any], _ key: ObjectIdentifier) async throws -> [String: Any] {
        guard multiSession else { throw HostAppControlError("bad_request") }
        guard let raw = body["items"] as? [[String: Any]], (1...Self.maxBatchItems).contains(raw.count) else { throw HostAppControlError("invalid_batch") }
        let items: [ActItem] = try raw.map { item in
            guard let itemKey = item["itemKey"] as? String, (1...128).contains(itemKey.count),
                  let sessionId = item["sessionId"] as? String, (1...200).contains(sessionId.count) else { throw HostAppControlError("invalid_batch") }
            let settleMs = item["settleMs"] ?? 300, observe = item["observe"] as? String ?? "compact"
            return ActItem(
                itemKey: itemKey, sessionId: sessionId, epoch: item["epoch"] as? Int, frameId: item["frameId"] as? String,
                action: item["action"] as? [String: Any],
                expect: Result { try HostAppExpect.parse(item["expect"]) }.mapError { $0 as? HostAppControlError ?? HostAppControlError("invalid_expect") },
                settle: (settleMs as? Int).flatMap { (0...2000).contains($0) ? Double($0) / 1000 : nil },
                observe: ["compact", "none"].contains(observe) ? observe == "compact" : nil,
                digest: Self.digest(item))
        }
        guard Set(items.map(\.itemKey)).count == items.count, Set(items.map(\.sessionId)).count == items.count else { throw HostAppControlError("invalid_batch") }
        let deadline = clock() + Self.batchDeadline
        var results = items.map { ["itemKey": $0.itemKey, "sessionId": $0.sessionId] as [String: Any] }
        var delivered: [(index: Int, observation: HostAppControlObservation, expect: HostAppExpect?)] = []
        var finalized = Set<Int>()

        func reject(_ index: Int, _ code: String) { results[index]["result"] = "rejected"; results[index]["code"] = code }

        // 1. Deliver, one semantic action per bound frame. Pre-input refusals record no receipt.
        for (index, item) in items.enumerated() {
            guard let session = connections[key]?.sessions[item.sessionId] else { reject(index, "owner_mismatch"); finalized.insert(index); continue }
            if let receipt = session.receipts[item.itemKey] {
                if receipt.digest == item.digest {
                    results[index] = (receipt.answer ?? ["itemKey": item.itemKey, "sessionId": item.sessionId, "result": "pending"]).merging(["duplicate": true]) { _, new in new }
                } else { reject(index, "operation_conflict") }
                finalized.insert(index); continue
            }
            guard let action = item.action, Self.isBackgroundAction(action) else { reject(index, "background_action_required"); continue }
            guard case .success(let expect) = item.expect else { reject(index, "invalid_expect"); continue }
            guard item.settle != nil, item.observe != nil else { reject(index, "invalid_item"); continue }
            guard session.phase != .needsHuman else { reject(index, "application_changed_focus"); continue }
            guard session.phase == .active else { reject(index, "human_active"); continue }
            guard clock() < deadline else { reject(index, "batch_deadline"); continue }
            guard backend.validate(session.target) else { connections[key]!.sessions[item.sessionId]!.frame = nil; reject(index, "target_changed"); continue }
            guard let frame = session.frame, item.frameId == frame.id, item.epoch == session.epoch, frame.epoch == session.epoch, clock() <= frame.expires else { reject(index, "frame_stale"); continue }
            if let expect, backend.evaluate(expect, target: session.target, observation: frame.observation) == .met { reject(index, "verify_not_discriminative"); continue }
            guard session.receipts.count < Self.maxReceiptsPerSession else { reject(index, "receipt_capacity"); continue }
            // Journal intent and consume the frame before delivery; a duplicate now reads `pending`.
            connections[key]!.sessions[item.sessionId]!.receipts[item.itemKey] = Receipt(digest: item.digest, answer: nil)
            connections[key]!.sessions[item.sessionId]!.frame = nil
            do {
                let applied = try backend.apply(action, target: session.target, observation: frame.observation)
                let focus = applied["focusChanged"] as? Bool == true
                results[index]["result"] = "applied"
                results[index]["delivery"] = applied["delivery"] ?? "accessibility"
                results[index]["focusChanged"] = focus
                if focus { connections[key]!.sessions[item.sessionId]!.phase = .needsHuman }
                delivered.append((index, frame.observation, expect))
            } catch {
                let code = (error as? HostAppControlError)?.code ?? "result_unknown"
                results[index]["result"] = code == "result_unknown" ? "unknown" : "rejected"
                results[index]["code"] = code
                if code == "result_unknown", expect != nil { results[index]["postcondition"] = "unknown" }
            }
        }

        // 2. One shared settle, yielding the main actor (other requests and human signals run).
        let settle = delivered.map { items[$0.index].settle ?? 0.3 }.max() ?? 0
        if settle > 0 { await sleep(min(settle, max(0, deadline - clock()))) }

        // 3. Postconditions from machine-read values, polled until met, waitMs or the batch deadline.
        let settledAt = clock()
        var waiting = delivered.filter { $0.expect != nil }
        while !waiting.isEmpty {
            waiting = waiting.filter { entry in
                let item = items[entry.index]
                guard let session = connections[key]?.sessions[item.sessionId] else { results[entry.index]["postcondition"] = "unknown"; return false }
                let reading = backend.evaluate(entry.expect!, target: session.target, observation: entry.observation)
                if reading == .met { results[entry.index]["postcondition"] = "met"; return false }
                if clock() - settledAt >= Double(entry.expect!.waitMs) / 1000 { results[entry.index]["postcondition"] = reading.rawValue; return false }
                if clock() >= deadline { results[entry.index]["postcondition"] = "unknown"; return false }
                return true
            }
            if !waiting.isEmpty { await sleep(0.1) }
        }

        // 4. Next compact observation per item (a new single-use frame), and final receipts.
        for (index, item) in items.enumerated() where !finalized.contains(index) {
            if item.observe == true, connections[key]?.sessions[item.sessionId]?.phase == .active {
                if clock() >= deadline { results[index]["observeSkipped"] = "batch_deadline" }
                else if !backend.validate(connections[key]!.sessions[item.sessionId]!.target) { results[index]["observeSkipped"] = "target_changed" }
                else {
                    do { results[index]["frame"] = try observe(key, item.sessionId, detail: "compact", screenshot: false, maxEdge: 1440, query: nil) }
                    catch { results[index]["observeSkipped"] = (error as? HostAppControlError)?.code ?? "capture_failed" }
                }
            }
            if let session = connections[key]?.sessions[item.sessionId] {
                results[index]["state"] = state(session)
                if session.receipts[item.itemKey]?.answer == nil, session.receipts[item.itemKey] != nil {
                    var receipt = results[index]
                    receipt.removeValue(forKey: "frame"); receipt.removeValue(forKey: "observeSkipped")
                    connections[key]!.sessions[item.sessionId]!.receipts[item.itemKey]!.answer = receipt
                }
            }
        }
        return ["ok": true, "results": results, "humanSignal": signals?.humanSignal ?? "none"]
    }

    /// Lost-reply recovery without resubmitting: the stored receipt, `pending`, or `found:false`
    /// (never received, so nothing was delivered for that key).
    private func receipts(_ body: [String: Any], _ key: ObjectIdentifier) throws -> [String: Any] {
        guard multiSession else { throw HostAppControlError("bad_request") }
        guard let items = body["items"] as? [[String: Any]], (1...Self.maxBatchItems).contains(items.count) else { throw HostAppControlError("invalid_batch") }
        let results: [[String: Any]] = try items.map { item in
            guard let id = item["sessionId"] as? String, let itemKey = item["itemKey"] as? String else { throw HostAppControlError("invalid_batch") }
            guard let session = connections[key]?.sessions[id] else { return ["itemKey": itemKey, "sessionId": id, "result": "rejected", "code": "owner_mismatch"] }
            guard let receipt = session.receipts[itemKey] else { return ["itemKey": itemKey, "sessionId": id, "found": false, "state": state(session)] }
            return (receipt.answer ?? ["itemKey": itemKey, "sessionId": id, "result": "pending"]).merging(["found": true, "state": state(session)]) { _, new in new }
        }
        return ["ok": true, "results": results]
    }
}
#endif
