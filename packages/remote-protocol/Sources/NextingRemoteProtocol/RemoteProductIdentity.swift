import Foundation

/// Everything that ties a build to one product: its service, its app identity and
/// the names it uses on a computer. These are placeholders: set your own values
/// here before you build an app. A product replaces this one file and keeps every
/// other file unchanged.
public enum RemoteProductIdentity {
    /// Control-plane origins in order of preference. The first is the primary.
    /// Each needs its own valid certificate. `.invalid` never resolves, so an
    /// unconfigured build reaches no server.
    public static let controlPlaneURLs = [
        URL(string: "https://control.selfhost.invalid")!
    ]
    /// Request header that names the calling platform.
    public static let platformHeader = "X-Selfhost-Platform"

    /// Bundle identifier of the desktop app on macOS.
    public static let desktopBundleIdentifier = "org.example.selfhost.desktop"
    /// Developer ID team that signs the desktop app. Local control peers must match it.
    public static let signingTeamIdentifier = "TEAMID0000"

    /// Folder in the user's home for settings and local sockets.
    public static let stateDirectoryName = ".nexting-selfhost"
    /// Folder in `~/Library/Application Support`.
    public static let applicationSupportName = "Nexting Selfhost"
    /// Folder that the login window agent and the user's session share.
    public static let sharedDirectoryPath = "/Users/Shared/Nexting Selfhost"
    /// `UserDefaults` key of the app language.
    public static let languagePreferenceKey = "selfhost_language"

    /// launchd labels of the host process and the login window agent.
    public static let hostLabel = "org.example.selfhost.remote-host"
    public static let lockAgentLabel = "org.example.selfhost.remote-lock"
    /// Prefix of the distributed notifications between the app and its host.
    public static let notificationPrefix = "org.example.selfhost"
    /// Prefix of the keychain services.
    public static let keychainPrefix = "org.example.selfhost"

    /// Virtual microphone driver.
    public static let microphoneName = "Nexting Selfhost Mic"
    public static let microphoneUID = "org.example.selfhost.mic.input"
    public static let microphoneFeederUID = "org.example.selfhost.mic.feeder"
}
