#if os(macOS)
    import CoreGraphics
    import CryptoKit
    import Foundation
    import NextingRemoteProtocol

    // MARK: - Ports

    public enum HostAgentClaimResult: Equatable, Sendable {
        case claimed(source: AgentControlParty?, initiator: AgentControlInitiator?)
        /// Start failure code (`agent_token_mismatch`, `cloud_unreachable`, …).
        case failed(String)
    }

    public enum HostAgentReportResult: Equatable, Sendable {
        case ok
        case closed(String)
        case failed
    }

    /// Through the host's signed Cloud credential.
    public protocol HostAgentCloud: Sendable {
        func claim(sessionId: String, tokenSha256: String) async -> HostAgentClaimResult
        func report(sessionId: String, agentState: String, agentReason: String?, closeReason: String?) async -> HostAgentReportResult
    }

    public struct HostAgentDisplay: Equatable, Sendable {
        public let displayId: String
        public let width: Int
        public let height: Int
        public let main: Bool

        public init(displayId: String, width: Int, height: Int, main: Bool) {
            self.displayId = displayId
            self.width = width
            self.height = height
            self.main = main
        }
    }

    public protocol HostAgentFrameSource: Sendable {
        func displays() -> [HostAgentDisplay]
        func geometry(displayId: String) -> HostDisplayGeometry?
        func capture(
            displayId: String, epoch: UInt64, maxEdge: Int, blocked: [HostRect], secureInput: Bool, now: Int64
        ) throws -> HostAgentFrame
    }

    public protocol HostHumanInputMonitoring: Sendable {
        func start(onHuman: @escaping @Sendable () -> Void) -> Bool
        func stop()
    }

    extension HostHumanInputMonitor: HostHumanInputMonitoring {}

    /// Keeps the display awake for the session (never the session-end lock).
    public protocol HostAgentPowerHolding: Sendable {
        func hold() async
        func release() async
    }

    // MARK: - Coordinator

    /// The remote-host side of Agent screen control: one
    /// session at most, sharing the remote-desktop single-controller lock.
    /// Input only flows while `active`; every pause, resume or needs-human
    /// change bumps the input epoch, so no queued or stale input survives.
    public actor HostAgentControlCoordinator {
        public struct Dependencies: Sendable {
            public var cloud: any HostAgentCloud
            public var frames: any HostAgentFrameSource
            public var injector: any HostInputSession
            public var indicator: any HostAgentIndicatorPort
            public var monitor: any HostHumanInputMonitoring
            public var signals: any HostAgentSystemSignals
            public var power: any HostAgentPowerHolding
            public var permissions: @Sendable () -> HostPermissionSnapshot
            /// `ready` | `paused` | `off` | `needs_permission`.
            public var remoteAccess: @Sendable () async -> String
            /// A person's remote-desktop session on this host.
            public var humanSessionActive: @Sendable () async -> Bool
            public var clock: @Sendable () -> Int64
            /// Monotonic time: wall-clock corrections must never extend authorization.
            public var leaseClock: @Sendable () -> Int64
            /// Voice sessions: what the frontmost application offers, in global points.
            public var voiceScreen: @Sendable (HostDisplayGeometry) async -> HostVoiceScreen
            public var apps: any HostVoiceAppLaunching

            private static let leaseClockOrigin = ContinuousClock.now

            /// ContinuousClock advances across sleep, so waking cannot revive a lease.
            public static func monotonicLeaseTime() -> Int64 {
                let elapsed = leaseClockOrigin.duration(to: ContinuousClock.now).components
                return elapsed.seconds * 1_000 + elapsed.attoseconds / 1_000_000_000_000_000
            }

            public init(
                cloud: any HostAgentCloud, frames: any HostAgentFrameSource, injector: any HostInputSession,
                indicator: any HostAgentIndicatorPort, monitor: any HostHumanInputMonitoring,
                signals: any HostAgentSystemSignals, power: any HostAgentPowerHolding,
                permissions: @escaping @Sendable () -> HostPermissionSnapshot,
                remoteAccess: @escaping @Sendable () async -> String,
                humanSessionActive: @escaping @Sendable () async -> Bool,
                clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1_000) },
                leaseClock: @escaping @Sendable () -> Int64 = { Dependencies.monotonicLeaseTime() },
                voiceScreen: @escaping @Sendable (HostDisplayGeometry) async -> HostVoiceScreen = HostVoiceScreenReader.live,
                apps: any HostVoiceAppLaunching = HostLiveVoiceApps()
            ) {
                self.cloud = cloud
                self.frames = frames
                self.injector = injector
                self.indicator = indicator
                self.monitor = monitor
                self.signals = signals
                self.power = power
                self.permissions = permissions
                self.remoteAccess = remoteAccess
                self.humanSessionActive = humanSessionActive
                self.clock = clock
                self.leaseClock = leaseClock
                self.voiceScreen = voiceScreen
                self.apps = apps
            }
        }

        public static let cloudLeaseMs: Int64 = 60_000
        public static let captureIntervalMs: Int64 = 500
        public static let actWallClockMs: Int64 = 8_000
        public static let maxWaitForActiveMs = 45_000

        private let deps: Dependencies
        private let tickInterval: Duration?
        private let reportInterval: Duration?

        private var session: HostAgentControlSession?
        private var sessionId: String?
        private var cloudLeaseExpiresAt: Int64?
        private var localOwner: HostAgentConnectionWriter?
        private var reasonText = ""
        private var beginning = false
        private var mapper = HostAgentActionMapper()
        private var injectorGeneration: RemoteConnectionGeneration?
        private var injectorDisplayId: String?
        private var generationCounter: UInt64 = 0
        private var frames: [String: HostAgentFrame] = [:]
        private var frameOrder: [String] = []
        private var localFrame: (id: String, geometry: HostDisplayGeometry, expiresAt: Int64)?
        /// Opt-in local voice: the latest picture authorises input until the next one.
        private var voiceSession = false
        private var lastCaptureAt: Int64?
        private var subscribers: [(id: String, writer: HostAgentConnectionWriter)] = []
        private var loops: [Task<Void, Never>] = []
        private var actBusy = false
        private var actWaiters: [CheckedContinuation<Void, Never>] = []
        private var endWaiters: [CheckedContinuation<Void, Never>] = []
        private var sessionConnections: [ObjectIdentifier: HostAgentConnectionWriter] = [:]

        /// `tickInterval` / `reportInterval` nil = driven by tests through `tick()` / `reportNow()`.
        public init(
            dependencies: Dependencies,
            tickInterval: Duration? = .seconds(1),
            reportInterval: Duration? = .seconds(20)
        ) {
            deps = dependencies
            self.tickInterval = tickInterval
            self.reportInterval = reportInterval
        }

        // MARK: IPC entry

        public func handle(_ request: Data, writer: HostAgentConnectionWriter?) async -> Data? {
            guard let object = (try? JSONSerialization.jsonObject(with: request)) as? [String: Any] else {
                return Self.encode(["ok": false, "error": "bad_frame"])
            }
            guard (object["v"] as? NSNumber)?.intValue == 1, let id = object["id"] as? String, (1...64).contains(id.count),
                let op = object["op"] as? String
            else {
                return Self.encode(["v": 1, "id": (object["id"] as? String) ?? NSNull(), "ok": false, "error": "bad_request"])
            }
            // Local control belongs to the verified IPC connection that began it.
            // Other signed peers cannot acquire its frames or inject into it.
            if let localOwner, op != "hello", op != "begin", op != "begin_local",
                writer !== localOwner { return Self.reply(id, Self.failure("owner_mismatch")) }
            let fields: [String: Any]
            switch op {
            case "hello": fields = await hello(object)
            case "begin": fields = await begin(object, writer: writer)
            case "begin_local": fields = await begin(object, writer: writer, local: true)
            case "capture": fields = await capture(object)
            case "act": fields = await act(object)
            case "open": fields = await open(object)
            case "resume": fields = await resume(object)
            case "state": fields = await stateOp(object)
            case "end": fields = await endOp(object)
            case "subscribe":
                guard let writer else { return Self.reply(id, ["ok": false, "error": "bad_request"]) }
                return await subscribe(object, id: id, writer: writer)
            default: fields = ["ok": false, "error": "bad_request"]
            }
            if let writer, (object["sessionId"] as? String) == sessionId { track(writer) }
            return Self.reply(id, fields)
        }

        /// The harness keeps one connection open for the session; once every
        /// connection that spoke for it is gone the runtime has closed.
        private func track(_ writer: HostAgentConnectionWriter) {
            let key = ObjectIdentifier(writer)
            guard sessionConnections[key] == nil, let id = sessionId else { return }
            sessionConnections[key] = writer
            writer.onClose { [weak self] in
                Task { await self?.connectionClosed(key, sessionId: id) }
            }
        }

        private func connectionClosed(_ key: ObjectIdentifier, sessionId id: String) async {
            guard sessionId == id, sessionConnections.removeValue(forKey: key) != nil, sessionConnections.isEmpty,
                session != nil
            else { return }
            _ = await finish(.runtimeClosed)
        }

        /// A person's remote-desktop claim: the Agent always yields first.
        public func endForHumanClaim() async {
            await endAll(reason: .remoteAccessOff)
        }

        /// Remote access paused / off, sign-out, permission loss, process exit.
        public func endAll(reason: AgentControlReason) async {
            guard session != nil else { return }
            _ = await finish(reason)
        }

        public var activeSessionId: String? {
            get async {
                guard let session, await session.state.phase != .ended else { return nil }
                return sessionId
            }
        }

        // MARK: Ops

        /// The voice loop this host speaks. A harness names the same number in
        /// `hello` and `begin_local`; one that does not is an older build.
        static let voiceVersion = 2

        private static func speaksVoiceVersion(_ o: [String: Any]) -> Bool {
            guard let number = o["voiceVersion"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return false }
            return number.doubleValue == Double(voiceVersion)
        }

        private func hello(_ o: [String: Any]) async -> [String: Any] {
            let observed = session
            let active = await activeSessionId
            let access = await deps.remoteAccess()
            guard self.session === observed else { return Self.failure("state_changed") }
            return ["ok": true, "features": [AgentControlFeature.v1, "computer.use.local.v1", "computer.use.voice.v2"], "remoteAccess": access,
                    "activeSessionId": active ?? NSNull(), "starting": beginning,
                    "voiceVersion": Self.voiceVersion,
                    // The shipped voice harness sends no version and reads exactly this
                    // field: anything but `true` makes it ask for an update instead of
                    // starting a loop this host no longer speaks.
                    "excludesOpenSkydive": Self.speaksVoiceVersion(o)]
        }

        private func begin(_ o: [String: Any], writer: HostAgentConnectionWriter?, local: Bool = false) async -> [String: Any] {
            guard !local || writer?.isOpen == true else { return Self.failure("peer_required") }
            // An older voice harness expects replies this host no longer gives. Refuse
            // before anything is checked, shown or taken.
            if local, o["voice"] as? Bool == true, !Self.speaksVoiceVersion(o) { return Self.failure("update_required") }
            let token = o["token"] as? String ?? ""
            guard local || Self.isToken(token) else { return Self.failure("bad_request") }
            guard let id = o["sessionId"] as? String, (1...64).contains(id.count),
                let reason = o["reason"] as? String, (1...200).contains(reason.count),
                let sourceObject = o["source"] as? [String: Any], let sourceId = sourceObject["deviceId"] as? String,
                (1...128).contains(sourceId.count),
                let initiatorObject = o["initiator"] as? [String: Any],
                let kind = initiatorObject["kind"] as? String, let label = initiatorObject["label"] as? String,
                (1...32).contains(kind.count), (1...64).contains(label.count)
            else { return Self.failure("bad_request") }
            let maxSeconds = (o["maxSeconds"] as? NSNumber)?.intValue ?? 900
            var source = AgentControlParty(deviceId: sourceId, name: sourceObject["name"] as? String)
            var initiator = AgentControlInitiator(kind: kind, label: label)

            if let session, await session.state.phase != .ended { return Self.failure("session_busy") }
            guard !beginning else { return Self.failure("session_busy") }
            beginning = true
            defer { beginning = false }
            if await deps.humanSessionActive() { return Self.failure("session_busy") }
            switch await deps.remoteAccess() {
            case "ready": break
            case "needs_permission": return Self.failure("permission_missing")
            default: return Self.failure("remote_access_off")
            }
            guard deps.permissions().isReady else { return Self.failure("permission_missing") }
            guard !deps.signals.locked() else { return Self.failure("screen_locked") }

            let started = deps.monitor.start(onHuman: { [weak self] in
                Task { await self?.humanInput() }
            })
            guard started else {
                if !local {
                    _ = await deps.cloud.report(
                        sessionId: id, agentState: "closed", agentReason: nil,
                        closeReason: AgentControlReason.permissionLost.rawValue)
                }
                return Self.failure("human_monitor_unavailable")
            }
            let claimStartedAt = deps.leaseClock()
            if !local {
                switch await deps.cloud.claim(sessionId: id, tokenSha256: Self.sha256Hex(token)) {
                case .failed(let code):
                    deps.monitor.stop()
                    return Self.failure(code)
                case .claimed(let cloudSource, let cloudInitiator):
                    if let cloudSource {
                        guard cloudSource.deviceId == source.deviceId else {
                            deps.monitor.stop()
                            _ = await deps.cloud.report(
                                sessionId: id, agentState: "closed", agentReason: nil,
                                closeReason: AgentControlReason.stoppedByTarget.rawValue)
                            return Self.failure("agent_session_not_authorized")
                        }
                        source = AgentControlParty(deviceId: source.deviceId, name: cloudSource.name ?? source.name)
                    }
                    if let cloudInitiator { initiator = cloudInitiator }
                }
            }
            // The connection can disappear while readiness was being checked.
            guard !local || writer?.isOpen == true else { deps.monitor.stop(); return Self.failure("peer_required") }
            localOwner = local ? writer : nil
            voiceSession = local && o["voice"] as? Bool == true
            let session = HostAgentControlSession(
                sessionId: id, source: source, initiator: initiator, maxSeconds: maxSeconds, clock: deps.clock)
            self.session = session
            sessionId = id
            cloudLeaseExpiresAt = claimStartedAt + (local ? Int64(min(max(maxSeconds, 60), 3600)) * 1000 : Self.cloudLeaseMs)
            reasonText = reason
            mapper = HostAgentActionMapper()
            injectorGeneration = nil
            injectorDisplayId = nil
            frames = [:]
            localFrame = nil
            frameOrder = []
            lastCaptureAt = nil
            sessionConnections = [:]
            if let writer { track(writer) }
            await deps.power.hold()
            // The bar and orange edge are on screen before any input is admitted.
            let shown = await deps.indicator.show(
                state: await session.state, reason: reason,
                onResume: { [weak self] in Task { await self?.indicatorResume() } },
                onStop: { [weak self] in Task { await self?.indicatorStop() } })
            guard shown else {
                _ = await finish(.displayLost)
                return Self.failure(AgentControlReason.displayLost.rawValue)
            }
            guard await checkCloudLease() else { return Self.failure("access_lost") }
            await session.activate()
            let state = await session.state
            await deps.indicator.update(state: state)
            startLoops()
            HostDiag.log("agent control session started")
            let displays = deps.frames.displays().map {
                ["displayId": $0.displayId, "width": $0.width, "height": $0.height, "main": $0.main] as [String: Any]
            }
            var response: [String: Any] = ["ok": true, "state": Self.object(state), "displays": displays]
            if voiceSession {
                response["voice"] = true
                response["voiceVersion"] = Self.voiceVersion
                response["excludesOpenSkydive"] = true
            }
            return response
        }

        private func capture(_ o: [String: Any]) async -> [String: Any] {
            guard let session = await liveSession(o) else { return Self.failure("session_not_active") }
            let now = deps.clock()
            await session.noteRequest(at: now)
            let voice = voiceSession
            // Reading the controls takes no picture, so it is not paced like one.
            let picture = !(voice && o["picture"] as? Bool == false)
            if picture {
                if let last = lastCaptureAt, now - last < Self.captureIntervalMs {
                    return ["ok": false, "error": "capture_rate_limited", "retryAfterMs": Self.captureIntervalMs - (now - last)]
                }
                lastCaptureAt = now
            }
            await checkSignals()
            let wait = min(max((o["waitForActiveMs"] as? NSNumber)?.intValue ?? 0, 0), Self.maxWaitForActiveMs)
            if wait > 0 {
                let deadline = ContinuousClock.now + .milliseconds(wait)
                while ContinuousClock.now < deadline {
                    let phase = await session.state.phase
                    guard phase == .paused || phase == .needs_human else { break }
                    try? await Task.sleep(for: .milliseconds(100))
                    await checkSignals()
                }
            }
            let before = await session.state
            guard before.phase != .ending, before.phase != .ended, self.session === session else {
                return ["ok": false, "error": "session_not_active", "state": Self.object(before)]
            }
            if voice && before.phase != .active { return Self.failure("needs_human") }
            guard picture else { return await voiceElements(session, epoch: before.epoch) }
            let displayId = (o["displayId"] as? String)
                ?? deps.frames.displays().first(where: \.main)?.displayId ?? deps.frames.displays().first?.displayId ?? ""
            if voice && !deps.frames.displays().contains(where: { $0.main && $0.displayId == displayId }) {
                return Self.failure("display_changed")
            }
            let maxEdge = HostAgentFrameBudget.clampedMaxEdge((o["maxEdge"] as? NSNumber)?.intValue)
            let blocked = await deps.indicator.blockedRects()
            let secure = deps.signals.secureInput()
            if voice && (secure || deps.signals.needsHuman() != nil) { return Self.failure("needs_human") }
            let source = deps.frames
            let geometry = source.geometry(displayId: displayId)
            let capturedAt = deps.leaseClock()
            let clock = deps.clock
            let epoch = before.epoch
            let reader = deps.voiceScreen
            let reading = voice && o["elements"] as? Bool == true
                ? geometry.map { geometry in Task { await reader(geometry) } } : nil
            // Encoding takes real time; keep the actor free for human input.
            let result = await Task.detached { () -> Result<HostAgentFrame, Error> in
                Result {
                    try source.capture(
                        displayId: displayId, epoch: epoch, maxEdge: maxEdge, blocked: blocked, secureInput: secure,
                        now: clock())
                }
            }.value
            let screen = await reading?.value
            let state = await session.state
            let frame: HostAgentFrame
            switch result {
            case .success(let captured): frame = captured
            case .failure(let error):
                let code = (error as? HostAgentFrameError)?.rawValue ?? HostAgentFrameError.captureFailed.rawValue
                return ["ok": false, "error": code, "state": Self.object(state)]
            }
            guard self.session === session, state.phase != .ending, state.phase != .ended else {
                return ["ok": false, "error": "session_not_active", "state": Self.object(state)]
            }
            if localOwner != nil {
                guard let geometry, geometry == source.geometry(displayId: displayId) else {
                    return Self.failure("display_changed")
                }
                if voice {
                    guard state.phase == .active, state.epoch == epoch, deps.signals.needsHuman() == nil else {
                        return Self.failure("needs_human")
                    }
                }
                localFrame = (frame.frameId, geometry, capturedAt + 30_000)
            }
            await session.noteFrame()
            remember(frame.withoutPicture)
            var resultFrame = Self.object(frame)
            if let screen, let geometry {
                resultFrame.merge(Self.object(screen, frame: frame, display: geometry)) { _, new in new }
            }
            return ["ok": true, "frame": resultFrame, "state": Self.object(await session.state)]
        }

        /// The controls on screen now, placed in the picture the session already holds.
        /// Takes no picture and leaves that frame's authority as it was.
        private func voiceElements(_ session: HostAgentControlSession, epoch: UInt64) async -> [String: Any] {
            if deps.signals.secureInput() || deps.signals.needsHuman() != nil { return Self.failure("needs_human") }
            guard let evidence = localFrame, let frame = frames[evidence.id], frame.epoch == epoch,
                deps.leaseClock() < evidence.expiresAt
            else { return Self.failure("frame_stale") }
            guard deps.frames.displays().contains(where: { $0.main && $0.displayId == frame.displayId }),
                deps.frames.geometry(displayId: frame.displayId) == evidence.geometry
            else { return Self.failure("display_changed") }
            let screen = await deps.voiceScreen(evidence.geometry)
            let state = await session.state
            guard self.session === session, state.phase != .ending, state.phase != .ended else {
                return ["ok": false, "error": "session_not_active", "state": Self.object(state)]
            }
            guard state.phase == .active, state.epoch == epoch else { return Self.failure("needs_human") }
            var fields = Self.object(screen, frame: frame, display: evidence.geometry)
            fields["width"] = frame.width
            fields["height"] = frame.height
            return ["ok": true, "frame": fields, "state": Self.object(state)]
        }

        private func act(_ o: [String: Any]) async -> [String: Any] {
            guard let session = await liveSession(o) else { return Self.failure("session_not_active") }
            await session.noteRequest(at: deps.clock())
            guard let epoch = (o["epoch"] as? NSNumber)?.uint64Value, let frameId = o["frameId"] as? String,
                let raw = o["actions"], let data = try? JSONSerialization.data(withJSONObject: raw),
                let actions = try? JSONDecoder().decode([AgentControlAction].self, from: data)
            else { return await actFailure("invalid_action", applied: 0, session) }
            do {
                try AgentControlAction.validate(actions: actions)
            } catch AgentControlWireError.invalidAction("forbidden_shortcut") {
                return await actFailure("forbidden_shortcut", applied: 0, session)
            } catch {
                return await actFailure("invalid_action", applied: 0, session)
            }
            await acquireAct()
            defer { releaseAct() }
            guard let frame = frames[frameId] else { return await actFailure("frame_stale", applied: 0, session) }
            let voice = voiceSession
            // A lost local action receipt cannot be replayed. A voice frame instead stays
            // good for further acts until the next picture, pause or display change.
            if localOwner != nil, !voice { frames.removeValue(forKey: frameId) }
            if case .failure(let refusal) = await session.admitAct(epoch: epoch, frameEpoch: frame.epoch, at: deps.clock()) {
                return await actFailure(refusal.rawValue, applied: 0, session)
            }
            guard let display = deps.frames.geometry(displayId: frame.displayId) else {
                return await actFailure("outside_display", applied: 0, session)
            }
            if localOwner != nil {
                let evidence = localFrame
                if !voice { localFrame = nil }
                guard let evidence, evidence.id == frameId, deps.leaseClock() < evidence.expiresAt else {
                    return await actFailure("frame_stale", applied: 0, session)
                }
                guard evidence.geometry == display else {
                    return await actFailure("display_changed", applied: 0, session)
                }
            }
            // A local observation can follow a display-layout change without an ID change.
            if localOwner != nil || injectorGeneration == nil || injectorDisplayId != frame.displayId {
                generationCounter += 1
                let generation = RemoteConnectionGeneration(rawValue: "agent-\(generationCounter)")
                await deps.injector.begin(generation: generation, display: display)
                injectorGeneration = generation
                injectorDisplayId = frame.displayId
            }
            let deadline = ContinuousClock.now + .milliseconds(Self.actWallClockMs)
            var applied = 0
            for action in actions {
                if localOwner != nil, deps.frames.geometry(displayId: frame.displayId) != display {
                    return await actFailure("display_changed", applied: applied, session)
                }
                if voice, !deps.frames.displays().contains(where: { $0.main && $0.displayId == frame.displayId }) {
                    return await actFailure("display_changed", applied: applied, session)
                }
                if let code = await refusalBeforeAction(session, epoch: epoch) {
                    return await actFailure(code, applied: applied, session)
                }
                guard ContinuousClock.now <= deadline else { return await actFailure("act_timeout", applied: applied, session) }
                if case let .wait(ms) = action {
                    let until = ContinuousClock.now + .milliseconds(ms)
                    while ContinuousClock.now < until, await session.state.phase == .active {
                        try? await Task.sleep(for: min(.milliseconds(50), until - ContinuousClock.now))
                    }
                    applied += 1
                    continue
                }
                let events: [RemoteInputEvent]
                do {
                    events = try mapper.events(for: action, frame: frame, display: display)
                } catch let error as HostAgentActionError {
                    return await actFailure(error.rawValue, applied: applied, session)
                } catch {
                    return await actFailure("invalid_action", applied: applied, session)
                }
                guard let generation = injectorGeneration else {
                    return await actFailure(await stopCode(session, epoch: epoch), applied: applied, session)
                }
                for event in events {
                    // A password field can take focus in the middle of typing.
                    if event.kind == .text || event.kind == .keyboard, deps.signals.secureInput() {
                        await checkSignals()
                        return await actFailure("secure_input", applied: applied, session)
                    }
                    let delivered: Bool
                    do {
                        delivered = try await deps.injector.apply(event, generation: generation)
                    } catch {
                        return await actFailure("invalid_action", applied: applied, session)
                    }
                    // A pause or end replaced the generation: nothing more lands.
                    guard delivered, injectorGeneration == generation else {
                        return await actFailure(await stopCode(session, epoch: epoch), applied: applied, session)
                    }
                }
                applied += 1
                await session.noteActions(1)
            }
            return ["ok": true, "applied": applied, "state": Self.object(await session.state)]
        }

        /// Voice only: bring an installed application to the front by name.
        private func open(_ o: [String: Any]) async -> [String: Any] {
            guard let session = await liveSession(o) else { return Self.failure("session_not_active") }
            await session.noteRequest(at: deps.clock())
            guard voiceSession, let epoch = (o["epoch"] as? NSNumber)?.uint64Value,
                let name = (o["app"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                (1...HostVoiceApps.maximumName).contains(name.count)
            else { return await openFailure("invalid_action", session) }
            await acquireAct()
            defer { releaseAct() }
            if case .failure(let refusal) = await session.admitAct(epoch: epoch, frameEpoch: epoch, at: deps.clock()) {
                return await openFailure(refusal.rawValue, session)
            }
            if let code = await refusalBeforeAction(session, epoch: epoch) { return await openFailure(code, session) }
            guard let app = HostVoiceApps.resolve(name, in: await deps.apps.catalog()) else {
                return await openFailure("app_not_found", session)
            }
            // Reading the catalog yields: a pause in between must still win.
            if let code = await refusalBeforeAction(session, epoch: epoch) { return await openFailure(code, session) }
            guard case let .opened(opened, frontmost) = await deps.apps.open(app) else { return await openFailure("open_failed", session) }
            await session.noteActions(1)
            var response: [String: Any] = ["ok": true, "app": opened.object, "state": Self.object(await session.state)]
            if !frontmost { response["frontmost"] = false }
            return response
        }

        private func resume(_ o: [String: Any]) async -> [String: Any] {
            guard let session = await liveSession(o) else { return Self.failure("session_not_active") }
            let now = deps.clock()
            await session.noteRequest(at: now)
            let clear = deps.signals.needsHuman() == nil
            switch await session.resume(by: .source, at: now, signalsClear: clear) {
            case .failure(let refusal):
                return ["ok": false, "error": refusal.rawValue, "state": Self.object(await session.state)]
            case .success(let state):
                await stateChanged(state)
                return ["ok": true, "state": Self.object(state)]
            }
        }

        private func stateOp(_ o: [String: Any]) async -> [String: Any] {
            guard let session, (o["sessionId"] as? String) == sessionId else { return Self.failure("session_not_active") }
            _ = await checkCloudLease()
            await session.noteRequest(at: deps.clock())
            return ["ok": true, "state": Self.object(await session.state)]
        }

        private func endOp(_ o: [String: Any]) async -> [String: Any] {
            guard let raw = o["reason"] as? String, let reason = AgentControlReason(rawValue: raw),
                AgentControlReason.ipcEndReasons.contains(reason)
            else { return Self.failure("bad_request") }
            guard session != nil, (o["sessionId"] as? String) == sessionId else { return Self.failure("session_not_active") }
            let state = await finish(reason)
            return ["ok": true, "state": Self.object(state)]
        }

        private func subscribe(_ o: [String: Any], id: String, writer: HostAgentConnectionWriter) async -> Data? {
            guard let session, (o["sessionId"] as? String) == sessionId else {
                return Self.reply(id, Self.failure("session_not_active"))
            }
            _ = await checkCloudLease()
            let state = await session.state
            writer.send(Self.reply(id, ["ok": true, "state": Self.object(state)]))
            if state.phase != .ended { subscribers.append((id, writer)) }
            return nil
        }

        // MARK: Observations

        private func humanInput() async {
            guard let session else { return }
            let before = await session.state
            await session.observeLocalInput(at: deps.clock())
            let after = await session.state
            if before.phase == .active, after.phase == .paused { await pauseInput() }
            if after.phase != before.phase || after.reason != before.reason { await stateChanged(after) }
        }

        private func indicatorResume() async {
            guard let session, await checkCloudLease() else { return }
            let clear = deps.signals.needsHuman() == nil
            if case .success(let state) = await session.resume(by: .indicator, at: deps.clock(), signalsClear: clear) {
                await stateChanged(state)
            }
        }

        private func indicatorStop() async {
            guard session != nil else { return }
            _ = await finish(.stoppedByTarget)
        }

        /// Real signal check (lock, secure input, system prompt).
        private func checkSignals() async {
            guard let session, let reason = deps.signals.needsHuman() else { return }
            let before = await session.state
            await session.observeNeedsHuman(reason)
            let after = await session.state
            guard after.phase != before.phase || after.reason != before.reason else { return }
            if before.phase == .active { await pauseInput() }
            await stateChanged(after)
        }

        public func tick() async {
            guard let session else { return }
            let state = await session.state
            guard state.phase != .ending, state.phase != .ended else { return }
            guard await checkCloudLease() else { return }
            if let expired = await session.idleOrExpired(at: deps.clock()) {
                _ = await finish(expired)
                return
            }
            if !deps.permissions().isReady {
                _ = await finish(.permissionLost)
                return
            }
            await checkSignals()
        }

        public func reportNow() async {
            guard localOwner == nil, let session, let id = sessionId, await checkCloudLease() else { return }
            let state = await session.state
            guard let wire = Self.cloudState(state) else { return }
            let startedAt = deps.leaseClock()
            let result = await deps.cloud.report(
                sessionId: id, agentState: wire.state, agentReason: wire.reason, closeReason: nil)
            // A delayed reply cannot renew an expired lease or affect a replacement session.
            guard self.session === session, sessionId == id, await checkCloudLease() else { return }
            let currentPhase = await session.state.phase
            guard self.session === session, currentPhase != .ended, currentPhase != .ending else { return }
            switch result {
            case .ok:
                cloudLeaseExpiresAt = max(cloudLeaseExpiresAt ?? 0, startedAt + Self.cloudLeaseMs)
            case .closed(let raw):
                _ = await finish(AgentControlReason(rawValue: raw) ?? .linkDisabled, reportToCloud: false)
            case .failed:
                break
            }
        }

        /// Cloud routing expiry alone does not stop input. Enforce the same lease locally,
        /// without waiting for another network request, before admitting any work.
        private func checkCloudLease() async -> Bool {
            guard let session else { return false }
            let phase = await session.state.phase
            // Reading the session actor yields: do not expire a replacement session or
            // use a deadline that another successful heartbeat renewed in the meantime.
            guard self.session === session, phase != .ending, phase != .ended else { return false }
            if let localOwner {
                let access = await deps.remoteAccess()
                guard self.session === session, self.localOwner === localOwner else { return false }
                guard localOwner.isOpen, deps.leaseClock() < (cloudLeaseExpiresAt ?? 0), access == "ready" else {
                    _ = await finish(.accessLost, reportToCloud: false)
                    return false
                }
                return true
            }
            guard let deadline = cloudLeaseExpiresAt else { return false }
            guard deps.leaseClock() < deadline else {
                _ = await finish(.accessLost, reportToCloud: false)
                return false
            }
            return true
        }

        // MARK: Helpers

        private func liveSession(_ o: [String: Any]) async -> HostAgentControlSession? {
            guard let session, (o["sessionId"] as? String) == sessionId, await checkCloudLease() else { return nil }
            let phase = await session.state.phase
            return phase == .ending || phase == .ended || phase == .starting ? nil : session
        }

        /// Any needs-human signal stops all input (pointer too), not only typing.
        private func refusalBeforeAction(_ session: HostAgentControlSession, epoch: UInt64) async -> String? {
            guard self.session === session, await checkCloudLease() else { return AgentControlRefusal.notActive.rawValue }
            if let reason = deps.signals.needsHuman() {
                await checkSignals()
                return reason == .secureInput ? "secure_input" : "needs_human"
            }
            let state = await session.state
            guard state.phase == .active else { return await stopCode(session, epoch: epoch) }
            guard state.epoch == epoch else { return AgentControlRefusal.epochStale.rawValue }
            return nil
        }

        private func stopCode(_ session: HostAgentControlSession, epoch: UInt64) async -> String {
            let state = await session.state
            switch state.phase {
            case .paused: return AgentControlRefusal.pausedByPerson.rawValue
            case .needs_human: return state.reason == .secureInput ? "secure_input" : AgentControlRefusal.needsHuman.rawValue
            case .active: return AgentControlRefusal.epochStale.rawValue
            default: return AgentControlRefusal.notActive.rawValue
            }
        }

        private func openFailure(_ code: String, _ session: HostAgentControlSession) async -> [String: Any] {
            ["ok": false, "error": code, "state": Self.object(await session.state)]
        }

        private func actFailure(_ code: String, applied: Int, _ session: HostAgentControlSession) async -> [String: Any] {
            ["ok": false, "error": code, "applied": applied, "state": Self.object(await session.state)]
        }

        /// Releases held keys/buttons and retires the input generation.
        private func pauseInput() async {
            injectorGeneration = nil
            injectorDisplayId = nil
            await deps.injector.stop()
        }

        private func stateChanged(_ state: AgentControlState) async {
            if voiceSession, let reason = state.reason, state.phase == .paused || state.phase == .needs_human {
                HostDiag.log("voice control interrupted reason=\(reason.rawValue)")
            }
            await deps.indicator.update(state: state)
            broadcast(state)
            await reportNow()
        }

        private func broadcast(_ state: AgentControlState) {
            let payload = Self.object(state)
            subscribers = subscribers.filter { subscriber in
                subscriber.writer.send(Self.reply(subscriber.id, ["ok": true, "event": "state", "state": payload]))
            }
            if state.phase == .ended { subscribers = [] }
        }

        /// `ended` only after the indicator is gone, input released and the
        /// Cloud close sent (a failed send still counts; the row's lease expires).
        private func finish(_ reason: AgentControlReason, reportToCloud: Bool = true) async -> AgentControlState {
            guard let session else { return Self.emptyState }
            guard await session.beginEnding(reason) else {
                if await session.state.phase != .ended {
                    await withCheckedContinuation { endWaiters.append($0) }
                }
                return await session.state
            }
            broadcast(await session.state)
            loops.forEach { $0.cancel() }
            loops = []
            deps.monitor.stop()
            await pauseInput()
            await deps.indicator.hide()
            await deps.power.release()
            if reportToCloud, localOwner == nil, let id = sessionId {
                _ = await deps.cloud.report(
                    sessionId: id, agentState: "closed", agentReason: nil, closeReason: reason.cloudCloseReason)
            }
            await session.finish()
            voiceSession = false
            frames = [:]
            localFrame = nil
            frameOrder = []
            sessionConnections = [:]
            let state = await session.state
            broadcast(state)
            HostDiag.log("agent control session ended reason=\(reason.rawValue)")
            let waiters = endWaiters
            endWaiters = []
            waiters.forEach { $0.resume() }
            return state
        }

        private func startLoops() {
            loops.forEach { $0.cancel() }
            loops = []
            if let tickInterval {
                loops.append(Task { [weak self] in
                    while !Task.isCancelled {
                        try? await Task.sleep(for: tickInterval)
                        guard !Task.isCancelled else { return }
                        await self?.tick()
                    }
                })
            }
            if let reportInterval {
                loops.append(Task { [weak self] in
                    while !Task.isCancelled {
                        try? await Task.sleep(for: reportInterval)
                        guard !Task.isCancelled else { return }
                        await self?.reportNow()
                    }
                })
            }
        }

        private func remember(_ frame: HostAgentFrame) {
            frames[frame.frameId] = frame
            frameOrder.append(frame.frameId)
            while frameOrder.count > 8 { frames[frameOrder.removeFirst()] = nil }
        }

        private func acquireAct() async {
            if actBusy {
                await withCheckedContinuation { actWaiters.append($0) }
            }
            actBusy = true
        }

        private func releaseAct() {
            if actWaiters.isEmpty {
                actBusy = false
            } else {
                actWaiters.removeFirst().resume()
            }
        }

        // MARK: Encoding

        static func cloudState(_ state: AgentControlState) -> (state: String, reason: String?)? {
            switch state.phase {
            case .active: ("active", nil)
            case .paused: ("paused", AgentControlReason.person.rawValue)
            case .needs_human: ("needs_human", state.reason?.rawValue)
            default: nil
            }
        }

        static func isToken(_ token: String) -> Bool {
            token.utf8.count == 43 && token.utf8.allSatisfy {
                ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || ($0 >= 48 && $0 <= 57) || $0 == 45 || $0 == 95
            }
        }

        static func sha256Hex(_ token: String) -> String {
            SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined()
        }

        static let emptyState = AgentControlState(
            sessionId: "", phase: .ended, reason: nil, epoch: 0, startedAt: 0, lastRequestAt: 0, endsAt: 0,
            source: .init(deviceId: "", name: nil), initiator: .init(kind: "", label: ""), frames: 0, actions: 0)

        static func failure(_ code: String) -> [String: Any] { ["ok": false, "error": code] }

        static func object(_ state: AgentControlState) -> Any {
            guard let data = try? JSONEncoder().encode(state),
                let object = try? JSONSerialization.jsonObject(with: data)
            else { return NSNull() }
            return object
        }

        static func object(_ frame: HostAgentFrame) -> [String: Any] {
            [
                "frameId": frame.frameId, "epoch": frame.epoch, "displayId": frame.displayId,
                "capturedAt": frame.capturedAt, "width": frame.width, "height": frame.height,
                "pointsPerPixel": frame.pointsPerPixel, "jpegBase64": frame.jpeg.base64EncodedString(),
                "bytes": frame.jpeg.count,
                "cursor": frame.cursor.map { ["x": $0.x, "y": $0.y] as Any } ?? NSNull(),
                "blockedRects": frame.blockedRects.map { ["x": $0.x, "y": $0.y, "width": $0.width, "height": $0.height] },
                "secureInput": frame.secureInput,
            ]
        }

        static func object(_ screen: HostVoiceScreen, frame: HostAgentFrame, display: HostDisplayGeometry) -> [String: Any] {
            let elements = HostVoiceElements.project(
                screen.elements, display: display, pointsPerPixel: frame.pointsPerPixel, width: frame.width,
                height: frame.height, blocked: frame.blockedRects)
            return ["elements": elements.map(\.object), "app": (screen.app ?? HostVoiceApp(name: "", bundleId: "")).object]
        }

        static func reply(_ id: String, _ fields: [String: Any]) -> Data {
            var body = fields
            body["v"] = 1
            body["id"] = id
            return encode(body)
        }

        static func encode(_ object: [String: Any]) -> Data {
            (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]))
                ?? Data(#"{"ok":false,"error":"bad_frame"}"#.utf8)
        }
    }
#endif
