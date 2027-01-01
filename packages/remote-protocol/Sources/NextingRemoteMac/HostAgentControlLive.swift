#if os(macOS)
    import CoreGraphics
    import Foundation
    import NextingRemoteProtocol

    /// Over the host's signed control-plane credential.
    public struct HostControlPlaneAgentCloud: HostAgentCloud {
        private let plane: HostControlPlaneCoordinator

        public init(plane: HostControlPlaneCoordinator) {
            self.plane = plane
        }

        public func claim(sessionId: String, tokenSha256: String) async -> HostAgentClaimResult {
            do {
                let claimed = try await plane.claimAgentSession(sessionId: sessionId, tokenSha256: tokenSha256)
                return .claimed(source: claimed.source, initiator: claimed.initiator)
            } catch let error as HostControlPlaneError where HostControlPlaneClient.agentClaimErrors.contains(error.code) {
                return .failed(error.code)
            } catch {
                return .failed("cloud_unreachable")
            }
        }

        public func report(sessionId: String, agentState: String, agentReason: String?, closeReason: String?) async -> HostAgentReportResult {
            do {
                let closed = try await plane.reportAgentState(
                    sessionId: sessionId, agentState: agentState, agentReason: agentReason, closeReason: closeReason)
                return closed.map { .closed($0) } ?? .ok
            } catch let error as HostControlPlaneError where error.code == "agent_session_not_found" {
                // The row (and with it the single-controller lock) is gone.
                return .closed(AgentControlReason.accessLost.rawValue)
            } catch {
                // The row keeps its 60 s lease; never guess that it is gone.
                HostDiag.log("agent control state report failed")
                return .failed
            }
        }
    }

    public struct HostLiveAgentFrameSource: HostAgentFrameSource {
        private let encoder: HostAgentFrameEncoder

        public init(encoder: HostAgentFrameEncoder = HostAgentFrameEncoder()) {
            self.encoder = encoder
        }

        public func displays() -> [HostAgentDisplay] {
            var count: UInt32 = 0
            guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
            var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
            guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
            let main = CGMainDisplayID()
            return ids.prefix(Int(count)).compactMap { id in
                encoder.displayGeometry(id).map {
                    HostAgentDisplay(
                        displayId: $0.id, width: Int($0.framePoints.width), height: Int($0.framePoints.height),
                        main: id == main)
                }
            }
        }

        public func geometry(displayId: String) -> HostDisplayGeometry? {
            UInt32(displayId).flatMap { encoder.displayGeometry($0) }
        }

        public func capture(
            displayId: String, epoch: UInt64, maxEdge: Int, blocked: [HostRect], secureInput: Bool, now: Int64
        ) throws -> HostAgentFrame {
            guard let id = UInt32(displayId) else { throw HostAgentFrameError.displayLost }
            return try encoder.capture(
                displayId: id, epoch: epoch, maxEdge: maxEdge, blocked: blocked, secureInput: secureInput, now: now)
        }
    }

    /// Wakes the display and keeps it awake for the Agent session only. It
    /// never touches the remote-desktop session-end lock.
    @MainActor
    public final class HostAgentDisplayWake: HostAgentPowerHolding {
        private let backend: any HostPowerAssertionBackend
        private var assertion: UInt32?

        public init(backend: any HostPowerAssertionBackend) {
            self.backend = backend
        }

        public func hold() async {
            backend.declareUserActivity(name: "Nexting Agent screen control")
            guard assertion == nil else { return }
            assertion = backend.create(.preventIdleDisplaySleep, name: "Nexting Agent screen control")
        }

        public func release() async {
            guard let assertion else { return }
            backend.release(assertion)
            self.assertion = nil
        }
    }

    extension HostInputInjector {
        /// Injector whose every event carries the Agent mark.
        public static func agentControl() -> HostInputInjector {
            HostInputInjector(poster: CGEventPoster(userDataMark: HostAgentInputMark))
        }
    }
#endif
