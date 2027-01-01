import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteMac

@Test func terminalBindingFencesDevicePaneAppAndProcessLifetimes() {
    var store = HostAgentTerminalBindings()
    let scope = HostAgentTerminalBindings.Scope(device: "mac-a", applicationPID: 10, applicationStartedAt: 100, surface: "pane-a")
    let process = HostAgentTerminalBindings.Process(pid: 20, startedAt: 200, tty: "/dev/ttys001", engine: .grok)
    store.bind(process, to: scope)
    #expect(store.resolve(scope, live: [process]) == process)
    for wrong in [
        HostAgentTerminalBindings.Scope(device: "mac-b", applicationPID: 10, applicationStartedAt: 100, surface: "pane-a"),
        .init(device: "mac-a", applicationPID: 10, applicationStartedAt: 101, surface: "pane-a"),
        .init(device: "mac-a", applicationPID: 10, applicationStartedAt: 100, surface: "pane-b")
    ] { #expect(store.resolve(wrong, live: [process]) == nil) }
    let reusedPID = HostAgentTerminalBindings.Process(pid: 20, startedAt: 201, tty: "/dev/ttys001", engine: .grok)
    #expect(store.resolve(scope, live: [reusedPID]) == nil)
    #expect(store.count == 0)
    store.bind(process, to: scope)
    #expect(store.resolve(scope, live: []) == nil)
    #expect(store.count == 0)
}

@Test func terminalBindingIsBoundedAndDoesNotReplayThePreviousSession() {
    var store = HostAgentTerminalBindings(capacity: 2)
    for index in 1...1000 {
        store.bind(.init(pid: Int32(index), startedAt: Double(index), tty: "/dev/ttys001", engine: .claude),
                   to: .init(device: "mac", applicationPID: 1, applicationStartedAt: 1, surface: "pane-\(index)"))
        #expect(store.count <= 2)
    }
    let scope = HostAgentTerminalBindings.Scope(device: "mac", applicationPID: 1, applicationStartedAt: 1, surface: "pane-1000")
    let process = HostAgentTerminalBindings.Process(pid: 1000, startedAt: 1000, tty: "/dev/ttys001", engine: .claude)
    #expect(store.resolve(scope, live: [process]) == process)
    // A /resume operation changes the registration while retaining this process.
    for session in ["first-session", "resumed-session"] {
        let match = RemoteTerminalAgentPolicy.resolve(surfaceId: scope.surface, terminalCount: 5, processes: [
            .init(engine: process.engine, surfaceId: scope.surface, sessionId: session,
                  belongsToApplication: true, isForeground: true)
        ])
        #expect(match?.sessionId == session)
        #expect(match?.candidateEngines == nil)
    }
    let other = HostAgentTerminalBindings.Scope(device: "mac", applicationPID: 1, applicationStartedAt: 1, surface: "another")
    store.bind(process, to: other)
    #expect(store.resolve(scope, live: [process]) == nil)
    #expect(store.resolve(other, live: [process]) == process)
}
