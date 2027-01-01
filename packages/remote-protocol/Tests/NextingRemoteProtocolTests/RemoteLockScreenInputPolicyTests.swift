import Testing

@testable import NextingRemoteProtocol

@Test
func lockScreenUsesLoginwindowWhenSessionIsLocked() {
    #expect(
        RemoteLockScreenInputPolicy.isScreenLocked(
            ["CGSSessionScreenIsLocked": true]
        )
    )
    #expect(
        !RemoteLockScreenInputPolicy.isScreenLocked(
            ["CGSSessionScreenIsLocked": false]
        )
    )
    #expect(!RemoteLockScreenInputPolicy.isScreenLocked(nil))
}

@Test
func lockScreenFindsLoginwindowPid() {
    let pid = RemoteLockScreenInputPolicy.loginwindowProcessIdentifier(
        running: [
            (bundleIdentifier: "com.apple.finder", processIdentifier: 88),
            (bundleIdentifier: "com.apple.loginwindow", processIdentifier: 91),
        ]
    )
    #expect(pid == 91)
    #expect(
        RemoteLockScreenInputPolicy.loginwindowProcessIdentifier(
            running: [(bundleIdentifier: "com.apple.finder", processIdentifier: 88)]
        ) == nil
    )
}

@Test
func lockScreenPostsToLoginwindowInsteadOfSessionTap() {
    #expect(
        RemoteLockScreenInputPolicy.delivery(
            locked: true,
            loginwindowPid: 91
        ) == .loginwindow(91)
    )
    #expect(
        RemoteLockScreenInputPolicy.delivery(
            locked: false,
            loginwindowPid: 91
        ) == .hidTap
    )
    #expect(
        RemoteLockScreenInputPolicy.delivery(
            locked: true,
            loginwindowPid: nil
        ) == .hidTap
    )
}
