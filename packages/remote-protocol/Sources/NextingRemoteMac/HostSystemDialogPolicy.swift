#if os(macOS)
    import Carbon.HIToolbox
    import CoreGraphics
    import Foundation
    import NextingRemoteProtocol

    /// Real system signals that need a person (E17). The Agent never types
    /// a password and never unlocks the screen.
    public enum HostSystemDialogPolicy {
        /// Owners of credential / authorization prompts (keychain, admin
        /// password, Touch ID). Secure input still blocks typing if a new
        /// macOS renames one of these.
        public static let ownerNames: Set<String> = ["SecurityAgent", "coreautha"]

        public static func needsHuman(locked: Bool, secureInput: Bool, windows: [[String: Any]]) -> AgentControlReason? {
            if locked { return .screenLocked }
            if secureInput { return .secureInput }
            let modal = Int(CGWindowLevelForKey(.modalPanelWindow))
            let prompt = windows.contains { window in
                guard let owner = window[kCGWindowOwnerName as String] as? String, ownerNames.contains(owner) else {
                    return false
                }
                let layer = (window[kCGWindowLayer as String] as? NSNumber)?.intValue
                    ?? (window[kCGWindowLayer as String] as? Int) ?? Int.min
                return layer >= modal
            }
            return prompt ? .systemDialog : nil
        }
    }

    public protocol HostAgentSystemSignals: Sendable {
        func locked() -> Bool
        func secureInput() -> Bool
        func needsHuman() -> AgentControlReason?
    }

    public struct HostLiveSystemSignals: HostAgentSystemSignals {
        public init() {}

        public func locked() -> Bool { HostScreenLockMonitor.isLocked() }
        public func secureInput() -> Bool { IsSecureEventInputEnabled() }

        public func needsHuman() -> AgentControlReason? {
            let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
            return HostSystemDialogPolicy.needsHuman(locked: locked(), secureInput: secureInput(), windows: windows)
        }
    }
#endif
