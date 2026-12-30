import Foundation

/// Overlay observation and an explicit current-session copy share one Mac
/// query slot. Waiting for a cancelled overlay probe is not the probe itself.
public enum RemoteAgentResolutionPolicy {
    public static let overlayProbeBudget = Duration.milliseconds(250)
    /// An explicit copy can open a multi-GB live Cursor state store while the
    /// desktop is under load; 1.2s was measured to kill healthy reads. The iOS
    /// resolve wait includes a separate transport margin.
    public static let explicitCopyBudget = Duration.milliseconds(3000)
    public static let controllerBudget = Duration.milliseconds(4500)
    public static let catalogBudget = Duration.seconds(8)
    public static let retryCooldown = Duration.seconds(2)

    public static func canBeginProbe(elapsed: Duration, explicitCopy: Bool) -> Bool {
        elapsed <= (explicitCopy ? explicitCopyBudget : overlayProbeBudget)
    }

    /// How long a request arriving while no attempt is in flight waits before
    /// probing. A quick retry after a fast failure is paced, not rejected as
    /// `busy`: nothing is running, so "finishing the previous identification"
    /// would be false. The wait stays inside the request's own probe budget.
    public static func cooldownWait(sinceLastAttempt: Duration?, binding: Bool = false) -> Duration {
        guard let sinceLastAttempt else { return .zero }
        let cooldown = binding ? Duration.seconds(1) : retryCooldown
        return sinceLastAttempt >= cooldown ? .zero : cooldown - max(sinceLastAttempt, .zero)
    }

    public static func shouldRecordAttempt(beganProbe: Bool) -> Bool {
        beganProbe
    }
}

/// Which later remote input supersedes an in-flight picker identity request.
/// Only input that can change the frontmost window/conversation cancels it.
public enum RemoteAgentResolutionInputPolicy {
    /// The only kinds ever reported as `cancelInput` diagnostics.
    public static let reportedCancelKinds: [RemoteInputKind] = [
        .pointerMove, .pointerAbsolute, .button, .keyboard, .text, .scroll,
        .selectDisplay, .displayPresented, .clipboardMetadata,
    ]

    /// Pure pointer motion (no pressed button) and key-ups never cancel.
    /// A button release cancels only when it frees a button that was already
    /// held when the request was accepted: that release completes a click
    /// (controls fire on mouse-up) and can switch the conversation. Releasing
    /// nothing held (the picker's trailing `releasedState`) stays harmless.
    /// A press after the request already cancelled it, so no other release
    /// can be alive. Drags, presses, key downs, text, scrolls and display
    /// changes cancel; unknown kinds cancel (fail closed).
    public static func cancels(_ input: RemoteInputEvent, heldAtRequest: Set<RemotePointerButton>) -> Bool {
        switch input.kind {
        case .pointerMove, .pointerAbsolute: !input.pressedButtons.isEmpty
        case .button: input.isDown != false || input.button.map(heldAtRequest.contains) ?? !heldAtRequest.isEmpty
        case .keyboard: input.isDown != false
        case .releasedState: !heldAtRequest.isEmpty
        default: true
        }
    }

    /// Remote buttons held after `input`, tracked from the controller's stream.
    public static func heldButtons(_ held: Set<RemotePointerButton>, after input: RemoteInputEvent) -> Set<RemotePointerButton> {
        switch input.kind {
        case .button:
            guard let button = input.button, let down = input.isDown else { return held }
            return down ? held.union([button]) : held.subtracting([button])
        case .releasedState: return []
        default: return held
        }
    }

    public static func cancelInputLabel(_ kind: RemoteInputKind) -> String? {
        reportedCancelKinds.contains(kind) ? kind.rawValue : nil
    }
}

/// Why the host stopped an owned identity request before its resolver answered.
public enum RemoteAgentResolutionAbandonReason: String, CaseIterable, Sendable {
    case input, stopped, transportOutage, permissionSuspended, expired, generation, inputEpoch, display, superseded

    /// The definite reply for a still-owned request; nil = a newer request
    /// owns the slot and this one needs no reply.
    public var failure: RemoteAgentResolutionFailure? {
        switch self {
        case .input, .generation, .inputEpoch, .display: .targetChanged
        case .stopped, .transportOutage, .permissionSuspended: .unavailable
        case .expired: .timedOut
        case .superseded: nil
        }
    }
}

/// Fixed `agentResolution` diagnostic vocabulary (mirrors the Cloud allowlist).
public enum RemoteAgentResolutionDiagnostics {
    public static let steps: Set<String> = [
        "ineligible", "cancelled", "not_current", "foreground_not_codex", "foreground_pid_changed",
        "copy_route_unavailable", "unsupported_copy_route", "request_expired_before_shortcut_check",
        "shortcut_overridden_or_unreadable", "unsupported_keyboard_layout", "window_unavailable",
        "window_changed", "clipboard_unavailable", "request_expired_before_copy", "input_or_focus_changed",
        "shortcut_unavailable", "timeout_or_cancelled", "clipboard_reply_rejected", "cold_burst_retried",
        "resolved", "busy", "other",
    ]
    public static let outcomes: Set<String> = [
        "identified", "busy", "timedOut", "unavailable", "targetChanged", "unsupported",
        "unconfirmed", "sendFailed", "dropped",
    ]

    private static let numeric: Set<String> = ["elapsedMs", "resolutionAttempt", "replyMs"]
    private static let cancelKinds = Set(RemoteAgentResolutionInputPolicy.reportedCancelKinds.map(\.rawValue))

    public static func step(_ value: String) -> String {
        steps.contains(value) ? value : "other"
    }

    /// Unknown keys or values are dropped so one bad field cannot get the
    /// whole upload batch rejected.
    public static func sanitized(_ fields: [String: String]) -> [String: String] {
        fields.filter { key, value in
            switch key {
            case "engine": RemoteAgentEngine(rawValue: value) != nil
            case "resolutionOutcome": outcomes.contains(value)
            case "resolutionStep": steps.contains(value)
            case "abandonReason": RemoteAgentResolutionAbandonReason(rawValue: value) != nil
            case "cancelInput": cancelKinds.contains(value)
            default: numeric.contains(key) && Int64(value).map { $0 >= 0 } == true
            }
        }
    }
}

/// Codex current-session copy follows the window the picker already named.
/// A failed or unrelated 250ms frontmost probe must not skip Copy deeplink.
public enum RemoteCodexIdentityPolicy {
    public static let copyBudget = RemoteAgentResolutionPolicy.explicitCopyBudget

    public static func isDesktopSurface(_ surfaceId: String) -> Bool {
        RemoteAgentIdentityPolicy.isDesktopSurface(surfaceId)
    }

    public static func copyContext(
        requestedEngine: RemoteAgentEngine?,
        requestedSurfaceId: String?,
        sourceDeviceId: String,
        displayId: String,
        probed: RemoteAgentContext?
    ) -> RemoteAgentContext? {
        guard requestedEngine == nil || requestedEngine == .codex else { return nil }
        return RemoteAgentIdentityPolicy.explicitContext(
            requestedEngine: .codex,
            requestedSurfaceId: requestedSurfaceId,
            sourceDeviceId: sourceDeviceId,
            displayId: displayId,
            probed: probed)
    }
}

/// Explicit picker identity follows the surface the logo already named.
/// A failed or unrelated 250ms frontmost probe must not skip Cursor Glass,
/// Grok/Claude TTY, or Codex Copy deeplink.
public enum RemoteAgentIdentityPolicy {
    public static func acceptsFocusedTerminal(
        surfaceId: String, requestedSurfaceId: String, applicationPID: Int32
    ) -> Bool {
        if UUID(uuidString: requestedSurfaceId) != nil {
            return surfaceId.lowercased() == requestedSurfaceId.lowercased()
        }
        return applicationPID > 0 && requestedSurfaceId == "terminal-app-\(applicationPID)"
    }

    public static func isDesktopSurface(_ surfaceId: String) -> Bool {
        guard surfaceId.hasPrefix("app-"), surfaceId.utf8.count <= 32,
              let pid = Int32(surfaceId.dropFirst(4)), pid > 0 else { return false }
        return true
    }

    public static func isIdentitySurface(_ surfaceId: String, for engine: RemoteAgentEngine) -> Bool {
        switch engine {
        case .codex, .cursor, .computer:
            return isDesktopSurface(surfaceId)
        case .grok, .claude:
            if surfaceId.hasPrefix("/dev/"), (4...64).contains(surfaceId.utf8.count),
               !surfaceId.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) {
                return true
            }
            if UUID(uuidString: surfaceId) != nil { return true }
            guard surfaceId.hasPrefix("terminal-app-"), surfaceId.utf8.count <= 32,
                  let pid = Int32(surfaceId.dropFirst(13)), pid > 0 else { return false }
            return true
        }
    }

    public static func explicitContext(
        requestedEngine: RemoteAgentEngine,
        requestedSurfaceId: String?,
        sourceDeviceId: String,
        displayId: String,
        probed: RemoteAgentContext?
    ) -> RemoteAgentContext? {
        guard !sourceDeviceId.isEmpty, !displayId.isEmpty else { return nil }
        // A live binding already verified for this exact pane is stronger than
        // an optional TTY lookup (older Ghostty builds do not expose a TTY).
        if let probed, [.claude, .grok].contains(requestedEngine),
           probed.engine == requestedEngine, probed.sessionId != nil,
           probed.sourceDeviceId == sourceDeviceId, probed.displayId == displayId,
           probed.surfaceId == requestedSurfaceId, !probed.isTerminalCandidate {
            return probed
        }
        if let probed, probed.engine == requestedEngine, probed.sessionId == nil,
           probed.sourceDeviceId == sourceDeviceId, probed.displayId == displayId,
           (requestedSurfaceId == nil || probed.surfaceId == requestedSurfaceId),
           isIdentitySurface(probed.surfaceId, for: requestedEngine) {
            return .init(engine: requestedEngine, sourceDeviceId: sourceDeviceId,
                         displayId: displayId, surfaceId: probed.surfaceId)
        }
        guard let requestedSurfaceId,
              isIdentitySurface(requestedSurfaceId, for: requestedEngine) else { return nil }
        return .init(engine: requestedEngine, sourceDeviceId: sourceDeviceId,
                     displayId: displayId, surfaceId: requestedSurfaceId)
    }
}

public enum RemoteCurrentSessionMatch {
    public static func finished(_ result: RemoteAgentContext, target: RemoteAgentContext, requestId: String) -> Bool {
        !result.isTerminalCandidate && !target.isTerminalCandidate && result.resolutionId == requestId && result.engine == target.engine &&
            result.sourceDeviceId == target.sourceDeviceId && result.displayId == target.displayId &&
            result.surfaceId == target.surfaceId
    }

    public static func accepts(_ result: RemoteAgentContext, target: RemoteAgentContext, requestId: String) -> Bool {
        finished(result, target: target, requestId: requestId) && result.resolutionFailure == nil &&
            validSession(result.sessionId, engine: result.engine)
    }

    private static func validSession(_ id: String?, engine: RemoteAgentEngine) -> Bool {
        guard let id, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              id != "new", id.utf8.count <= 256,
              !id.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else { return false }
        return engine != .codex || UUID(uuidString: id) != nil
    }

    public static func matchesRow(key: String, sourceDeviceId: String?, context: RemoteAgentContext) -> Bool {
        guard sourceDeviceId == context.sourceDeviceId, context.resolutionFailure == nil,
              validSession(context.sessionId, engine: context.engine), let id = context.sessionId else { return false }
        return key == id
    }
}

/// A conversation is current only after the user binds this pane by hand.
public enum RemoteAgentSessionIdentity {
    public static func sessionId(explicitBind: String?, stored: String?, live: Set<String>) -> String? {
        if let explicitBind { return live.contains(explicitBind) ? explicitBind : nil }
        if let stored, live.contains(stored) { return stored }
        return nil
    }
}

/// Account-device evidence used to explain a remote picker whose Agent Bridge
/// is serving another computer. This is intentionally a narrow UI diagnostic:
/// it never chooses a different target or changes the saved work computer.
public struct RemoteBridgeDeviceEvidence: Equatable, Sendable {
    public let deviceId: String
    public let isComputer: Bool
    public let bridgeOnline: Bool

    public init(deviceId: String, isComputer: Bool, bridgeOnline: Bool) {
        self.deviceId = deviceId
        self.isComputer = isComputer
        self.bridgeOnline = bridgeOnline
    }
}

public enum RemoteBridgeMismatchPolicy {
    /// A mismatch is proven only when the selected remote computer is known,
    /// its engine Bridge is not online, and that same engine is online on a
    /// different computer in this account. Never infer a target from recency.
    public static func isMismatch(
        targetDeviceId: String,
        devices: [RemoteBridgeDeviceEvidence]
    ) -> Bool {
        guard let target = devices.first(where: { $0.deviceId == targetDeviceId && $0.isComputer }),
              !target.bridgeOnline else { return false }
        return devices.contains {
            $0.isComputer && $0.deviceId != targetDeviceId && $0.bridgeOnline
        }
    }
}

public enum RemoteCurrentSessionCardPolicy {
    public static let autoOpens = false

    public enum Presentation: Equatable, Sendable {
        case resolving
        case unmatched
        case matched
    }

    /// Remote pickers keep the current-session slot even when identity is
    /// unknown. A match is never implied while a resolve is still in flight.
    public static func presentation(uniqueMatch: Bool, isResolving: Bool) -> Presentation {
        if isResolving { return .resolving }
        return uniqueMatch ? .matched : .unmatched
    }
}

/// Catalog-only in-flight work cannot stand in for an identity query.
public enum RemoteAgentPickerRefreshPolicy {
    public static func shouldAwaitThenIdentify(
        resolveIdentity: Bool, identityRefreshInFlight: Bool
    ) -> Bool {
        resolveIdentity && !identityRefreshInFlight
    }
}

public struct RemoteAgentPaneBindingRecord: Codable, Equatable, Sendable {
    public let sourceDeviceId: String
    public let surfaceId: String
    public let engine: RemoteAgentEngine
    public let sessionId: String

    public init(sourceDeviceId: String, surfaceId: String, engine: RemoteAgentEngine, sessionId: String) {
        self.sourceDeviceId = sourceDeviceId
        self.surfaceId = surfaceId
        self.engine = engine
        self.sessionId = sessionId
    }
}

public enum RemoteAgentPaneBindingStore {
    public static let capacity = 128

    public static func lookup(
        sourceDeviceId: String, surfaceId: String, engine: RemoteAgentEngine? = nil,
        in records: [RemoteAgentPaneBindingRecord]
    ) -> RemoteAgentPaneBindingRecord? {
        records.last {
            $0.sourceDeviceId == sourceDeviceId && $0.surfaceId == surfaceId &&
                (engine == nil || $0.engine == engine)
        }
    }

    public static func upsert(
        _ record: RemoteAgentPaneBindingRecord,
        into records: [RemoteAgentPaneBindingRecord]
    ) -> [RemoteAgentPaneBindingRecord] {
        var next = records.filter {
            !($0.sourceDeviceId == record.sourceDeviceId && $0.surfaceId == record.surfaceId)
        }
        next.append(record)
        if next.count > capacity {
            next.removeFirst(next.count - capacity)
        }
        return next
    }
}

/// Additive negative receipt; older hosts omit this and remain an unconfirmed result.
public enum RemoteAgentResolutionFailure: String, Codable, Error, Sendable {
    case busy, timedOut, unavailable, targetChanged, unsupported, unconfirmed, sendFailed
}
