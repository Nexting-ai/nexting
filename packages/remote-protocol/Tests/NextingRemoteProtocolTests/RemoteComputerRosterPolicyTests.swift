import Foundation
import Testing

@testable import NextingRemoteProtocol

private func host(
    id: String,
    platform: String = "macos",
    online: Bool = false,
    reachable: Bool = false,
    availability: String? = nil,
    activeControllerDeviceId: String? = nil
) -> RemoteComputerRosterHost {
    RemoteComputerRosterHost(
        id: id,
        displayName: id,
        platform: platform,
        online: online,
        reachable: reachable,
        availabilityState: availability,
        activeControllerDeviceId: activeControllerDeviceId
    )
}

@Test
func rosterOmitsThisHost() {
    let rows = RemoteComputerRosterPolicy.others(
        hosts: [
            host(id: "a", online: true, reachable: true, availability: "ready"),
            host(id: "b", online: true, reachable: true, availability: "ready"),
        ],
        thisHostId: "a",
        thisControllerDeviceId: "computer-1"
    )
    #expect(rows.map(\.host.id) == ["b"])
    #expect(rows[0].kind == .ready)
    #expect(RemoteComputerRosterPolicy.canOpen(rows[0]))
}

@Test
func rosterIsFailClosedUntilThisHostIdIsKnown() {
    let rows = RemoteComputerRosterPolicy.others(
        hosts: [
            host(id: "b", online: true, reachable: true, availability: "ready")
        ],
        thisHostId: nil,
        thisControllerDeviceId: "computer-1"
    )
    #expect(rows.count == 1)
    #expect(rows[0].kind == .unknownUntilEnrolled)
    #expect(!RemoteComputerRosterPolicy.canOpen(rows[0]))
}

@Test
func rosterMarksPreparingWhenPresenceIsFreshButNotOnline() {
    let rows = RemoteComputerRosterPolicy.others(
        hosts: [
            host(
                id: "b",
                online: false,
                reachable: true,
                availability: "ready"
            )
        ],
        thisHostId: "a",
        thisControllerDeviceId: "computer-1"
    )
    #expect(rows[0].kind == .preparing)
    #expect(!RemoteComputerRosterPolicy.canOpen(rows[0]))
}

@Test
func rosterBlocksPermissionRestartAndOffline() {
    let permission = RemoteComputerRosterPolicy.others(
        hosts: [
            host(
                id: "b",
                reachable: true,
                availability: "needs_permission"
            )
        ],
        thisHostId: "a",
        thisControllerDeviceId: "computer-1"
    )
    #expect(permission[0].kind == .needsPermission)

    let restart = RemoteComputerRosterPolicy.others(
        hosts: [
            host(
                id: "b",
                reachable: true,
                availability: "restart_required"
            )
        ],
        thisHostId: "a",
        thisControllerDeviceId: "computer-1"
    )
    #expect(restart[0].kind == .restartRequired)

    let offline = RemoteComputerRosterPolicy.others(
        hosts: [host(id: "b")],
        thisHostId: "a",
        thisControllerDeviceId: "computer-1"
    )
    #expect(offline[0].kind == .offline)
    #expect(!RemoteComputerRosterPolicy.canOpen(permission[0]))
    #expect(!RemoteComputerRosterPolicy.canOpen(restart[0]))
    #expect(!RemoteComputerRosterPolicy.canOpen(offline[0]))
}

@Test
func rosterWindowsHostIsVisibleButNotAPicture() {
    let rows = RemoteComputerRosterPolicy.others(
        hosts: [
            host(
                id: "win",
                platform: "windows",
                online: true,
                reachable: true,
                availability: "ready"
            )
        ],
        thisHostId: "a",
        thisControllerDeviceId: "computer-1"
    )
    #expect(rows[0].kind == .pictureUnavailable)
    #expect(!RemoteComputerRosterPolicy.canOpen(rows[0]))
}

@Test
func rosterBusyHostCannotBeStolen() {
    let rows = RemoteComputerRosterPolicy.others(
        hosts: [
            host(
                id: "b",
                online: true,
                reachable: true,
                availability: "ready",
                activeControllerDeviceId: "iphone-9"
            )
        ],
        thisHostId: "a",
        thisControllerDeviceId: "computer-1"
    )
    #expect(rows[0].kind == .busy)
    #expect(!RemoteComputerRosterPolicy.canOpen(rows[0]))
}

@Test
func rosterOwnOutgoingSessionCanRejoin() {
    let rows = RemoteComputerRosterPolicy.others(
        hosts: [
            host(
                id: "b",
                online: true,
                reachable: true,
                availability: "ready",
                activeControllerDeviceId: "computer-1"
            )
        ],
        thisHostId: "a",
        thisControllerDeviceId: "computer-1"
    )
    #expect(rows[0].kind == .ownedSession)
    #expect(RemoteComputerRosterPolicy.canOpen(rows[0]))
}

@Test
func rosterBusyCopyDoesNotLookReady() {
    #expect(
        RemoteComputerRosterCopy.status(.busy, chinese: true) == "正在被控制"
    )
    #expect(
        RemoteComputerRosterCopy.status(.pictureUnavailable, chinese: false)
            == "Desktop viewing isn’t available yet"
    )
}

@Test
func rosterKeepsThisComputerOutOfOthersEvenWhenItIsAHost() {
    let rows = RemoteComputerRosterPolicy.others(
        hosts: [
            host(
                id: "a",
                online: true,
                reachable: true,
                availability: "ready",
                activeControllerDeviceId: "iphone-9"
            )
        ],
        thisHostId: "a",
        thisControllerDeviceId: "computer-1"
    )
    #expect(rows.isEmpty)
}
