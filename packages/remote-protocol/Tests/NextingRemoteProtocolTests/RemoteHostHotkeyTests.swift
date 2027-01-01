import Testing
@testable import NextingRemoteProtocol

@Suite("RemoteHostHotkey")
struct RemoteHostHotkeyTests {
    @Test
    func showDesktopSendsF11AsAFunctionKey() {
        let chord = RemoteHostHotkey.showDesktop
        #expect(chord.keyCode == RemoteMacKeyCode.f11)
        #expect(chord.modifiers.contains(.function))
    }

    @Test
    func missionControlSendsF3AsAFunctionKey() {
        let chord = RemoteHostHotkey.missionControl
        #expect(chord.keyCode == RemoteMacKeyCode.f3)
        #expect(chord.modifiers.contains(.function))
    }

    @Test
    func linuxUsesSuperForOverviewAndSuperDForDesktop() {
        #expect(RemoteHostHotkey.missionControl(for: .linux) == RemoteHostHotkey(keyCode: RemoteMacKeyCode.command, modifiers: []))
        #expect(RemoteHostHotkey.showDesktop(for: .linux) == RemoteHostHotkey(keyCode: RemoteMacKeyCode.d, modifiers: [.command]))
    }

    @Test
    func platformResolvedSystemActionsMatchMacAndWindows() {
        let macMission = RemoteHostHotkey.missionControl(for: .macOS)
        #expect(macMission.keyCode == RemoteMacKeyCode.upArrow)
        #expect(macMission.modifiers == [.control, .function])

        let winMission = RemoteHostHotkey.missionControl(for: .windows)
        #expect(winMission.keyCode == RemoteMacKeyCode.tab)
        #expect(winMission.modifiers == [.command])

        let macDesktop = RemoteHostHotkey.showDesktop(for: .macOS)
        #expect(macDesktop == RemoteHostHotkey.showDesktop)

        let winDesktop = RemoteHostHotkey.showDesktop(for: .windows)
        #expect(winDesktop.keyCode == RemoteMacKeyCode.d)
        #expect(winDesktop.modifiers == [.command])
    }
}
