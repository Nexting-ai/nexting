import Foundation
import Testing
@testable import NextingRemoteProtocol

struct RemoteCurrentSessionTests {
    let id = "019ef7f4-7978-7d51-9e5a-b54e6c6081cc"
    @Test func exactIdentityAndSourceAreRequired() {
        let target = RemoteAgentContext(engine: .codex, sourceDeviceId: "mac", displayId: "1", surfaceId: "app-12", sessionId: id)
        #expect(RemoteCurrentSessionMatch.matchesRow(key: id, sourceDeviceId: "mac", context: target))
        #expect(!RemoteCurrentSessionMatch.matchesRow(key: "codex:\(id)", sourceDeviceId: "mac", context: target))
        #expect(!RemoteCurrentSessionMatch.matchesRow(key: "cc:\(id)", sourceDeviceId: "mac", context: target))
        #expect(!RemoteCurrentSessionMatch.matchesRow(key: id, sourceDeviceId: "other", context: target))
        #expect(!RemoteCurrentSessionMatch.matchesRow(key: id, sourceDeviceId: nil, context: target))
        let request = UUID().uuidString
        let result = RemoteAgentContext(engine: .codex, sourceDeviceId: "mac", displayId: "1", surfaceId: "app-12", sessionId: id, resolutionId: request)
        #expect(RemoteCurrentSessionMatch.accepts(result, target: target, requestId: request))
        #expect(!RemoteCurrentSessionMatch.accepts(result, target: target, requestId: UUID().uuidString))
        for otherResult in [
            RemoteAgentContext(engine: .codex, sourceDeviceId: "other", displayId: "1", surfaceId: "app-12", sessionId: id, resolutionId: request),
            RemoteAgentContext(engine: .codex, sourceDeviceId: "mac", displayId: "2", surfaceId: "app-12", sessionId: id, resolutionId: request),
            RemoteAgentContext(engine: .codex, sourceDeviceId: "mac", displayId: "1", surfaceId: "app-13", sessionId: id, resolutionId: request),
            RemoteAgentContext(engine: .codex, sourceDeviceId: "mac", displayId: "1", surfaceId: "app-12", resolutionId: request)
        ] { #expect(!RemoteCurrentSessionMatch.accepts(otherResult, target: target, requestId: request)) }
        let other = RemoteAgentContext(engine: .claude, sourceDeviceId: "mac", displayId: "1", surfaceId: "app-12", sessionId: id)
        #expect(!RemoteCurrentSessionMatch.accepts(result, target: other, requestId: request))
    }
    @Test func negativeReceiptsAndMalformedCodexIDsCannotBecomeMatches() throws {
        let request = UUID().uuidString
        let target = RemoteAgentContext(engine: .codex, sourceDeviceId: "mac", displayId: "1", surfaceId: "app-12")
        for invalid in ["", " ", "new", "title", "codex://threads/" + id] {
            let result = RemoteAgentContext(engine: .codex, sourceDeviceId: "mac", displayId: "1", surfaceId: "app-12", sessionId: invalid, resolutionId: request)
            #expect(!RemoteCurrentSessionMatch.accepts(result, target: target, requestId: request))
            #expect(!RemoteCurrentSessionMatch.matchesRow(key: invalid, sourceDeviceId: "mac", context: result))
        }
        for reason in [RemoteAgentResolutionFailure.busy, .timedOut, .targetChanged, .unsupported] {
            let result = RemoteAgentContext(engine: .codex, sourceDeviceId: "mac", displayId: "1", surfaceId: "app-12", resolutionId: request, resolutionFailure: reason)
            #expect(RemoteCurrentSessionMatch.finished(result, target: target, requestId: request))
            #expect(!RemoteCurrentSessionMatch.accepts(result, target: target, requestId: request))
            #expect(try JSONDecoder().decode(RemoteAgentContext.self, from: JSONEncoder().encode(result)) == result)
            try result.validate()
        }
        let conflict = RemoteAgentContext(engine: .codex, sourceDeviceId: "mac", displayId: "1", surfaceId: "app-12", sessionId: id, resolutionFailure: .busy)
        #expect(throws: (any Error).self) { try conflict.validate() }
        #expect(RemoteAgentResolutionPolicy.explicitCopyBudget < RemoteAgentResolutionPolicy.controllerBudget)
        #expect(RemoteAgentResolutionPolicy.controllerBudget < RemoteAgentResolutionPolicy.catalogBudget)
    }

    @Test func oldHostAndOldPhoneRemainCompatible() throws {
        let target = RemoteAgentContext(engine: .codex, sourceDeviceId: "mac", displayId: "1", surfaceId: "app-12")
        let request = UUID().uuidString
        let oldJSON = "{\"engine\":\"codex\",\"sourceDeviceId\":\"mac\",\"displayId\":\"1\",\"surfaceId\":\"app-12\",\"sessionId\":\"\(id)\",\"resolutionId\":\"\(request)\"}"
        let oldResult = try JSONDecoder().decode(RemoteAgentContext.self, from: Data(oldJSON.utf8))
        #expect(oldResult.resolutionFailure == nil)
        #expect(RemoteCurrentSessionMatch.accepts(oldResult, target: target, requestId: request))
        struct OldPhone: Decodable { let resolutionId: String?; let sessionId: String? }
        let negative = RemoteAgentContext(engine: .codex, sourceDeviceId: "mac", displayId: "1", surfaceId: "app-12", resolutionId: request, resolutionFailure: .timedOut)
        let legacy = try JSONDecoder().decode(OldPhone.self, from: JSONEncoder().encode(negative))
        #expect(legacy.resolutionId == request && legacy.sessionId == nil)
    }

    @Test func requestCodecRequiresCorrelationAndDisplay() throws {
        func request(_ text: String?, display: String?) -> RemoteInputEvent {
            .init(kind: .agentResolve, sequence: 0, generation: "generation", deltaX: nil, deltaY: nil,
                  positionX: nil, positionY: nil, button: nil, isDown: nil, pressedKeys: [], pressedButtons: [],
                  text: text, displayId: display, inputEpoch: 2)
        }
        let input = request(UUID().uuidString, display: "1")
        let encoded = try RemoteInputCodec.encode(input)
        #expect(try RemoteInputCodec.decode(encoded) == input)
        #expect(throws: (any Error).self) { try RemoteInputCodec.encode(request(nil, display: "1")) }
        #expect(throws: (any Error).self) { try RemoteInputCodec.encode(request("not-a-request", display: "1")) }
        #expect(throws: (any Error).self) { try RemoteInputCodec.encode(request(UUID().uuidString, display: nil)) }
    }

    @Test func explicitCopyCanWaitOutOverlayDrain() {
        #expect(RemoteAgentResolutionPolicy.canBeginProbe(elapsed: .milliseconds(250), explicitCopy: false))
        #expect(!RemoteAgentResolutionPolicy.canBeginProbe(elapsed: .milliseconds(251), explicitCopy: false))
        #expect(RemoteAgentResolutionPolicy.canBeginProbe(elapsed: .milliseconds(400), explicitCopy: true))
        #expect(RemoteAgentResolutionPolicy.canBeginProbe(elapsed: .milliseconds(3000), explicitCopy: true))
        #expect(!RemoteAgentResolutionPolicy.canBeginProbe(elapsed: .milliseconds(3001), explicitCopy: true))
        #expect(RemoteAgentResolutionPolicy.cooldownWait(sinceLastAttempt: nil) == .zero)
        #expect(RemoteAgentResolutionPolicy.cooldownWait(sinceLastAttempt: .seconds(1)) == .seconds(1))
        #expect(RemoteAgentResolutionPolicy.cooldownWait(sinceLastAttempt: .seconds(2)) == .zero)
        // The longest pace still leaves the probe part of its explicit budget.
        #expect(RemoteAgentResolutionPolicy.cooldownWait(sinceLastAttempt: .zero)
            < RemoteAgentResolutionPolicy.explicitCopyBudget)
        #expect(!RemoteAgentResolutionPolicy.shouldRecordAttempt(beganProbe: false))
        #expect(RemoteAgentResolutionPolicy.shouldRecordAttempt(beganProbe: true))
        #expect(RemoteCodexIdentityPolicy.copyBudget == RemoteAgentResolutionPolicy.explicitCopyBudget)
    }

    @Test func onlyTargetChangingInputCancelsIdentification() {
        typealias Policy = RemoteAgentResolutionInputPolicy
        let none: Set<RemotePointerButton> = []
        // Trailing input from the tap that opened the picker must not cancel.
        #expect(!Policy.cancels(.pointerMove(sequence: 1, dx: 3, dy: 4), heldAtRequest: none))
        #expect(!Policy.cancels(.pointerAbsolute(sequence: 2, x: 10, y: 20), heldAtRequest: none))
        #expect(!Policy.cancels(.button(sequence: 3, button: .left, isDown: false), heldAtRequest: none))
        #expect(!Policy.cancels(.keyboard(sequence: 4, keyCode: RemoteMacKeyCode.command, isDown: false), heldAtRequest: [.left]))
        #expect(!Policy.cancels(.releasedStateSnapshot(sequence: 5, generation: "g"), heldAtRequest: none))
        // A release that frees a button held at acceptance completes a click.
        #expect(Policy.cancels(.button(sequence: 30, button: .left, isDown: false), heldAtRequest: [.left]))
        #expect(!Policy.cancels(.button(sequence: 31, button: .right, isDown: false), heldAtRequest: [.left]))
        #expect(Policy.cancels(.releasedStateSnapshot(sequence: 32, generation: "g"), heldAtRequest: [.right]))
        // Anything that can change the frontmost window/conversation cancels.
        #expect(Policy.cancels(.pointerMove(sequence: 6, dx: 3, dy: 4, pressedButtons: [.left]), heldAtRequest: none))
        #expect(Policy.cancels(.pointerAbsolute(sequence: 7, x: 1, y: 1, pressedButtons: [.right]), heldAtRequest: none))
        #expect(Policy.cancels(.button(sequence: 8, button: .left, isDown: true), heldAtRequest: none))
        #expect(Policy.cancels(.keyboard(sequence: 9, keyCode: RemoteMacKeyCode.tab, isDown: true), heldAtRequest: none))
        #expect(Policy.cancels(.text(sequence: 10, text: "a"), heldAtRequest: none))
        #expect(Policy.cancels(.scroll(sequence: 11, dx: 0, dy: 1), heldAtRequest: none))
        #expect(Policy.cancels(.selectDisplay(sequence: 12, displayId: "2"), heldAtRequest: none))
        #expect(Policy.cancels(.displayPresented(sequence: 13, frameMarkerToken: 1), heldAtRequest: none))
        let unknown = RemoteInputEvent(kind: .init(rawValue: "future.kind"), sequence: 14, generation: nil,
            deltaX: nil, deltaY: nil, positionX: nil, positionY: nil, button: nil, isDown: nil,
            pressedKeys: [], pressedButtons: [])
        #expect(Policy.cancels(unknown, heldAtRequest: none))
        #expect(Policy.cancelInputLabel(.button) == "pointer.button")
        #expect(Policy.cancelInputLabel(.init(rawValue: "future.kind")) == nil)
        #expect(Policy.cancelInputLabel(.releasedState) == nil)
    }

    @Test func heldButtonsFollowTheControllerStream() {
        typealias Policy = RemoteAgentResolutionInputPolicy
        var held = Policy.heldButtons([], after: .button(sequence: 1, button: .left, isDown: true))
        #expect(held == [.left])
        held = Policy.heldButtons(held, after: .button(sequence: 2, button: .right, isDown: true))
        held = Policy.heldButtons(held, after: .pointerMove(sequence: 3, dx: 1, dy: 1, pressedButtons: [.left]))
        #expect(held == [.left, .right])
        held = Policy.heldButtons(held, after: .button(sequence: 4, button: .left, isDown: false))
        #expect(held == [.right])
        #expect(Policy.heldButtons(held, after: .releasedStateSnapshot(sequence: 5, generation: "g")).isEmpty)
    }

    @Test func abandonedOwnedRequestsAlwaysGetADefiniteFailure() {
        typealias Reason = RemoteAgentResolutionAbandonReason
        for reason in [Reason.input, .generation, .inputEpoch, .display] { #expect(reason.failure == .targetChanged) }
        for reason in [Reason.stopped, .transportOutage, .permissionSuspended] { #expect(reason.failure == .unavailable) }
        #expect(Reason.expired.failure == .timedOut)
        #expect(Reason.superseded.failure == nil)
        #expect(Set(Reason.allCases.map(\.rawValue)) == [
            "input", "stopped", "transportOutage", "permissionSuspended", "expired",
            "generation", "inputEpoch", "display", "superseded",
        ])
    }

    @Test func resolutionDiagnosticsKeepOnlyAllowlistedFields() {
        typealias D = RemoteAgentResolutionDiagnostics
        #expect(D.step("foreground_not_codex") == "foreground_not_codex")
        #expect(D.step("busy") == "busy")
        #expect(D.step("foreground_changed") == "other")
        for failure in [RemoteAgentResolutionFailure.busy, .timedOut, .unavailable, .targetChanged,
                        .unsupported, .unconfirmed, .sendFailed] {
            #expect(D.outcomes.contains(failure.rawValue))
        }
        let fields = D.sanitized([
            "engine": "codex", "resolutionOutcome": "targetChanged", "resolutionStep": "cancelled",
            "abandonReason": "input", "cancelInput": "pointer.button", "elapsedMs": "35",
            "resolutionAttempt": "1", "replyMs": "40",
            "sessionId": "secret", "cancelInputBogus": "x", "engineX": "codex",
        ])
        #expect(fields.count == 8)
        #expect(D.sanitized(["engine": "safari", "cancelInput": "input.releasedState", "elapsedMs": "-1",
                             "replyMs": "fast", "resolutionOutcome": "maybe"]).isEmpty)
    }

    @Test func codexCopyUsesTheObservedWindowWhenASecondProbeIsEmpty() {
        let probed = RemoteAgentContext(
            engine: .codex, sourceDeviceId: "mac", displayId: "1", surfaceId: "app-99")
        let fromProbe = RemoteCodexIdentityPolicy.copyContext(
            requestedEngine: .codex, requestedSurfaceId: "app-2313",
            sourceDeviceId: "mac", displayId: "1", probed: probed)
        #expect(fromProbe?.surfaceId == "app-2313")
        let fromRequest = RemoteCodexIdentityPolicy.copyContext(
            requestedEngine: .codex, requestedSurfaceId: "app-2313",
            sourceDeviceId: "mac", displayId: "1", probed: nil)
        #expect(fromRequest?.engine == .codex)
        #expect(fromRequest?.surfaceId == "app-2313")
        #expect(fromRequest?.sourceDeviceId == "mac")
        #expect(fromRequest?.displayId == "1")
        #expect(fromRequest?.sessionId == nil)
        #expect(RemoteCodexIdentityPolicy.copyContext(
            requestedEngine: .codex, requestedSurfaceId: "app-0",
            sourceDeviceId: "mac", displayId: "1", probed: nil) == nil)
        #expect(RemoteCodexIdentityPolicy.copyContext(
            requestedEngine: .cursor, requestedSurfaceId: "app-2313",
            sourceDeviceId: "mac", displayId: "1", probed: nil) == nil)
        let ghostty = RemoteAgentContext(
            engine: .claude, sourceDeviceId: "mac", displayId: "1",
            surfaceId: UUID().uuidString)
        let afterWrongProbe = RemoteCodexIdentityPolicy.copyContext(
            requestedEngine: .codex, requestedSurfaceId: "app-2313",
            sourceDeviceId: "mac", displayId: "1", probed: ghostty)
        #expect(afterWrongProbe?.surfaceId == "app-2313")
    }

    @Test func cursorGrokAndClaudeUseTheObservedSurfaceWhenASecondProbeIsEmpty() {
        let cursor = RemoteAgentIdentityPolicy.explicitContext(
            requestedEngine: .cursor, requestedSurfaceId: "app-4400",
            sourceDeviceId: "mac", displayId: "1", probed: nil)
        #expect(cursor?.engine == .cursor)
        #expect(cursor?.surfaceId == "app-4400")
        let pane = "E78A4CEB-832B-44AE-9B5E-A8390AE05C15"
        let grok = RemoteAgentIdentityPolicy.explicitContext(
            requestedEngine: .grok, requestedSurfaceId: pane,
            sourceDeviceId: "mac", displayId: "1", probed: nil)
        #expect(grok?.engine == .grok)
        #expect(grok?.surfaceId == pane)
        let claude = RemoteAgentIdentityPolicy.explicitContext(
            requestedEngine: .claude, requestedSurfaceId: "/dev/ttys012",
            sourceDeviceId: "mac", displayId: "1", probed: nil)
        #expect(claude?.engine == .claude)
        #expect(claude?.surfaceId == "/dev/ttys012")
        let probedCodex = RemoteAgentContext(
            engine: .codex, sourceDeviceId: "mac", displayId: "1", surfaceId: "app-99")
        let stillGrok = RemoteAgentIdentityPolicy.explicitContext(
            requestedEngine: .grok, requestedSurfaceId: pane,
            sourceDeviceId: "mac", displayId: "1", probed: probedCodex)
        #expect(stillGrok?.engine == .grok)
        #expect(stillGrok?.surfaceId == pane)
        #expect(RemoteAgentIdentityPolicy.explicitContext(
            requestedEngine: .grok, requestedSurfaceId: "app-4400",
            sourceDeviceId: "mac", displayId: "1", probed: nil) == nil)
    }

    @Test func focusedTTYMustBelongToTheRequestedGhosttyPane() {
        let pane = UUID().uuidString
        #expect(RemoteAgentIdentityPolicy.acceptsFocusedTerminal(
            surfaceId: pane.lowercased(), requestedSurfaceId: pane, applicationPID: 12))
        #expect(!RemoteAgentIdentityPolicy.acceptsFocusedTerminal(
            surfaceId: UUID().uuidString, requestedSurfaceId: pane, applicationPID: 12))
        #expect(RemoteAgentIdentityPolicy.acceptsFocusedTerminal(
            surfaceId: pane, requestedSurfaceId: "terminal-app-12", applicationPID: 12))
        #expect(!RemoteAgentIdentityPolicy.acceptsFocusedTerminal(
            surfaceId: pane, requestedSurfaceId: "terminal-app-13", applicationPID: 12))
        for engine in [RemoteAgentEngine.claude, .grok] {
            let otherPane = RemoteAgentContext(engine: engine, sourceDeviceId: "mac", displayId: "1",
                                               surfaceId: UUID().uuidString)
            let result = RemoteAgentIdentityPolicy.explicitContext(
                requestedEngine: engine, requestedSurfaceId: pane,
                sourceDeviceId: "mac", displayId: "1", probed: otherPane)
            #expect(result?.surfaceId == pane)
        }
    }

    @Test func explicitTerminalIdentityPreservesOnlyTheObservedLiveBinding() {
        let pane = UUID().uuidString
        for engine in [RemoteAgentEngine.claude, .grok] {
            let bound = RemoteAgentContext(engine: engine, sourceDeviceId: "mac", displayId: "1",
                                          surfaceId: pane, sessionId: id, canBindSession: true)
            let result = RemoteAgentIdentityPolicy.explicitContext(
                requestedEngine: engine, requestedSurfaceId: pane,
                sourceDeviceId: "mac", displayId: "1", probed: bound)
            #expect(result?.sessionId == id)
            for other in [UUID().uuidString, "terminal-app-12"] {
                #expect(RemoteAgentIdentityPolicy.explicitContext(
                    requestedEngine: engine, requestedSurfaceId: other,
                    sourceDeviceId: "mac", displayId: "1", probed: bound)?.sessionId == nil)
            }
            #expect(RemoteAgentIdentityPolicy.explicitContext(
                requestedEngine: engine, requestedSurfaceId: pane,
                sourceDeviceId: "other", displayId: "1", probed: bound)?.sessionId == nil)
        }
    }

    @Test func sessionIdentityComesOnlyFromAnExplicitLiveBinding() {
        #expect(RemoteAgentSessionIdentity.sessionId(explicitBind: nil, stored: nil, live: ["g1"]) == nil)
        #expect(RemoteAgentSessionIdentity.sessionId(explicitBind: nil, stored: "g1", live: ["g1"]) == "g1")
        #expect(RemoteAgentSessionIdentity.sessionId(explicitBind: nil, stored: "g1", live: ["g2"]) == nil)
        #expect(RemoteAgentSessionIdentity.sessionId(explicitBind: "g3", stored: "g1", live: ["g1", "g3"]) == "g3")
        #expect(RemoteAgentSessionIdentity.sessionId(explicitBind: "g3", stored: "g1", live: ["g1"]) == nil)
    }

    @Test func remotePickerKeepsTheCurrentSessionSlotAndNeverAutoOpens() {
        #expect(RemoteCurrentSessionCardPolicy.presentation(
            uniqueMatch: false, isResolving: true) == .resolving)
        #expect(RemoteCurrentSessionCardPolicy.presentation(
            uniqueMatch: false, isResolving: false) == .unmatched)
        #expect(RemoteCurrentSessionCardPolicy.presentation(
            uniqueMatch: true, isResolving: false) == .matched)
        #expect(RemoteCurrentSessionCardPolicy.presentation(
            uniqueMatch: true, isResolving: true) == .resolving)
        #expect(!RemoteCurrentSessionCardPolicy.autoOpens)
    }

    @Test func identityRefreshMustNotAdoptACatalogOnlyInFlightResult() {
        #expect(RemoteAgentPickerRefreshPolicy.shouldAwaitThenIdentify(
            resolveIdentity: true, identityRefreshInFlight: false))
        #expect(!RemoteAgentPickerRefreshPolicy.shouldAwaitThenIdentify(
            resolveIdentity: true, identityRefreshInFlight: true))
        #expect(!RemoteAgentPickerRefreshPolicy.shouldAwaitThenIdentify(
            resolveIdentity: false, identityRefreshInFlight: false))
        #expect(!RemoteAgentPickerRefreshPolicy.shouldAwaitThenIdentify(
            resolveIdentity: false, identityRefreshInFlight: true))
    }

    @Test func paneBindingStoreReplacesTheSameSurfaceAndStaysBounded() {
        let surface = "E78A4CEB-832B-44AE-9B5E-A8390AE05C15"
        let first = RemoteAgentPaneBindingRecord(
            sourceDeviceId: "mac", surfaceId: surface, engine: .claude, sessionId: "s1")
        let second = RemoteAgentPaneBindingRecord(
            sourceDeviceId: "mac", surfaceId: surface, engine: .claude, sessionId: "s2")
        var records = RemoteAgentPaneBindingStore.upsert(first, into: [])
        #expect(RemoteAgentPaneBindingStore.lookup(
            sourceDeviceId: "mac", surfaceId: surface, engine: .claude, in: records) == first)
        records = RemoteAgentPaneBindingStore.upsert(second, into: records)
        #expect(records.count == 1)
        #expect(RemoteAgentPaneBindingStore.lookup(
            sourceDeviceId: "mac", surfaceId: surface, engine: .claude, in: records) == second)
        #expect(RemoteAgentPaneBindingStore.lookup(
            sourceDeviceId: "mac", surfaceId: surface, engine: .grok, in: records) == nil)
        for index in 1...200 {
            records = RemoteAgentPaneBindingStore.upsert(
                .init(sourceDeviceId: "mac", surfaceId: "pane-\(index)", engine: .grok, sessionId: "g-\(index)"),
                into: records)
        }
        #expect(records.count == RemoteAgentPaneBindingStore.capacity)
        #expect(RemoteAgentPaneBindingStore.lookup(
            sourceDeviceId: "mac", surfaceId: "pane-200", engine: .grok, in: records)?.sessionId == "g-200")
    }

    @Test func aFinishedResolveWithoutSessionIdStopsTheWaitWithoutInventingAMatch() {
        let request = UUID().uuidString
        let target = RemoteAgentContext(engine: .claude, sourceDeviceId: "mac", displayId: "1", surfaceId: id)
        let empty = RemoteAgentContext(
            engine: .claude, sourceDeviceId: "mac", displayId: "1", surfaceId: id, resolutionId: request)
        #expect(RemoteCurrentSessionMatch.finished(empty, target: target, requestId: request))
        #expect(!RemoteCurrentSessionMatch.accepts(empty, target: target, requestId: request))
    }

    @Test
    func bridgeMismatchRequiresAnotherComputerWithTheSameOnlineBridge() {
        let mismatch = RemoteBridgeMismatchPolicy.isMismatch(
            targetDeviceId: "mac-mini",
            devices: [
                .init(deviceId: "mac-mini", isComputer: true, bridgeOnline: false),
                .init(deviceId: "mac-book", isComputer: true, bridgeOnline: true),
            ])
        #expect(mismatch)

        #expect(!RemoteBridgeMismatchPolicy.isMismatch(
            targetDeviceId: "mac-mini",
            devices: [
                .init(deviceId: "mac-mini", isComputer: true, bridgeOnline: false),
                .init(deviceId: "mac-book", isComputer: true, bridgeOnline: false),
            ]))
        #expect(!RemoteBridgeMismatchPolicy.isMismatch(
            targetDeviceId: "mac-mini",
            devices: [
                .init(deviceId: "mac-mini", isComputer: true, bridgeOnline: true),
                .init(deviceId: "mac-book", isComputer: true, bridgeOnline: true),
            ]))
        #expect(!RemoteBridgeMismatchPolicy.isMismatch(
            targetDeviceId: "mac-mini",
            devices: [
                .init(deviceId: "mac-mini", isComputer: true, bridgeOnline: false),
                .init(deviceId: "iphone", isComputer: false, bridgeOnline: true),
            ]))
        #expect(!RemoteBridgeMismatchPolicy.isMismatch(
            targetDeviceId: "missing",
            devices: [
                .init(deviceId: "mac-book", isComputer: true, bridgeOnline: true),
            ]))
    }

}
