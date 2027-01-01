import Foundation
import NextingRemoteProtocol
import Testing
@testable import NextingRemoteMac

private actor StateReportGate {
    struct Report: Equatable, Sendable {
        let state: String?
        let path: String?
        let reason: String?
    }

    private(set) var reports: [Report] = []
    private var release: CheckedContinuation<Void, Never>?
    private var started: [CheckedContinuation<Void, Never>] = []

    func write(_ state: String?, _ path: String?, _ reason: String?) async {
        reports.append(.init(state: state, path: path, reason: reason))
        guard reports.count == 1 else { return }
        await withCheckedContinuation { continuation in
            release = continuation
            started.forEach { $0.resume() }
            started.removeAll()
        }
    }

    func waitForFirstWrite() async {
        guard release == nil else { return }
        await withCheckedContinuation { started.append($0) }
    }

    func unblock() {
        release?.resume()
        release = nil
    }
}

@Test
func localDiagnosticCloseSurvivesWhileCloudWriterIsStalled() async {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let url = directory.appendingPathComponent("history.json")
    let journal = HostSessionDiagnosticJournal(url: url)
    let sessionId = UUID().uuidString
    let hostId = UUID().uuidString
    let generation = RemoteConnectionGeneration(rawValue: sessionId)
    let gate = StateReportGate()
    let reporter = HostSessionStateReporter(
        generation: generation,
        diagnostic: { state, path, reason in
            journal.record(sessionId: sessionId, hostId: hostId, state: state, pathType: path, closeReason: reason)
        },
        write: { await gate.write($0, $1, $2) }
    )
    await reporter.enqueue(generation: generation, state: "streaming")
    await gate.waitForFirstWrite()
    await reporter.enqueue(generation: generation, state: "closed", closeReason: "controller_closed")
    await journal.flush()
    #expect(HostSessionDiagnosticJournal(url: url).snapshot().last?.state == "closed")
    #expect(await gate.reports.count == 1)
    await gate.unblock()
    #expect(await reporter.flush(timeout: .seconds(1)))
}

@Test
func sessionStateReportsDoNotBlockMediaAndKeepTerminalPath() async {
    let generation = RemoteConnectionGeneration(rawValue: "session-a")
    let gate = StateReportGate()
    let reporter = HostSessionStateReporter(generation: generation) {
        await gate.write($0, $1, $2)
    }
    await reporter.enqueue(generation: generation, state: "streaming")
    await gate.waitForFirstWrite()

    // The HTTP writer is deliberately suspended: path and terminal enqueue
    // must return so video, controlReady, and input release can proceed.
    await reporter.enqueue(generation: generation, pathType: "lan")
    await reporter.enqueue(generation: generation, pathType: "p2p")
    await reporter.enqueue(
        generation: generation, state: "closed", closeReason: "controller_closed"
    )
    await reporter.enqueue(generation: generation, pathType: "relay")
    #expect(await gate.reports.count == 1)

    await gate.unblock()
    #expect(await reporter.flush(timeout: .seconds(1)))
    #expect(await gate.reports == [
        .init(state: "streaming", path: nil, reason: nil),
        .init(state: nil, path: "p2p", reason: nil),
        .init(state: "closed", path: "p2p", reason: "controller_closed"),
    ])
}

@Test
func sessionReportFlushIsBoundedWithoutDroppingThePendingClose() async {
    let generation = RemoteConnectionGeneration(rawValue: "session-a")
    let gate = StateReportGate()
    let reporter = HostSessionStateReporter(generation: generation) {
        await gate.write($0, $1, $2)
    }
    await reporter.enqueue(generation: generation, state: "streaming")
    await gate.waitForFirstWrite()
    await reporter.enqueue(generation: generation, state: "closed")
    #expect(await !reporter.flush(timeout: .milliseconds(10)))

    await gate.unblock()
    #expect(await reporter.flush(timeout: .seconds(1)))
    #expect(await gate.reports.last?.state == "closed")
}

@Test
func sessionReporterRejectsAnotherSessionGeneration() async {
    let generation = RemoteConnectionGeneration(rawValue: "session-a")
    let gate = StateReportGate()
    let reporter = HostSessionStateReporter(generation: generation) {
        await gate.write($0, $1, $2)
    }
    await reporter.enqueue(
        generation: .init(rawValue: "session-b"), state: "closed", pathType: "relay"
    )
    #expect(await reporter.flush(timeout: .seconds(1)))
    #expect(await gate.reports.isEmpty)
}

@Test
func cancelledSessionFlushReturnsWithoutCancellingTheWriter() async {
    let generation = RemoteConnectionGeneration(rawValue: "session-a")
    let gate = StateReportGate()
    let reporter = HostSessionStateReporter(generation: generation) {
        await gate.write($0, $1, $2)
    }
    await reporter.enqueue(generation: generation, state: "closed")
    await gate.waitForFirstWrite()
    let waiting = Task { await reporter.flush(timeout: .seconds(60)) }
    waiting.cancel()
    #expect(await !waiting.value)
    await gate.unblock()
    #expect(await reporter.flush(timeout: .seconds(1)))
}
