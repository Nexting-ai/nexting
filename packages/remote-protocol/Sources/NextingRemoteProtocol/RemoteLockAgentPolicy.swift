import Foundation

/// UU Remote loads an agent into the LoginWindow session so capture and
/// input still work at the login/lock screen. Nexting uses the same
/// session type, as a second process of the same signed binary.
public enum RemoteLockAgentPolicy {
    public static let argument = "--remote-agent"
    public static let label = "ai.nexting.remote-lock"
    public static let plistName = "ai.nexting.remote-lock.plist"

    public static func isAgentProcess(arguments: [String]) -> Bool {
        arguments.contains(argument)
    }

    public static func shouldYieldToGui(
        isAgent: Bool,
        guiRunning: Bool
    ) -> Bool {
        isAgent && guiRunning
    }

    public static func shouldServe(guiRunning: Bool) -> Bool {
        !guiRunning
    }

    public static func shouldIgnoreProcess(
        isCurrentAgent: Bool,
        otherIsAgent: Bool
    ) -> Bool {
        !isCurrentAgent && otherIsAgent
    }
}
