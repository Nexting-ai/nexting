import Foundation
import Testing

@testable import NextingRemoteMac

@Test
func ungrantedShareableContentQueryIsBlockedBeforeFirstAttempt() {
    #expect(
        !HostScreenCapturePromptPolicy.shouldQueryShareableContent(
            preflightGranted: false
        )
    )
}

@Test
func grantedPreflightAlwaysAllowsAnotherShareableContentQuery() {
    #expect(
        HostScreenCapturePromptPolicy.shouldQueryShareableContent(
            preflightGranted: true
        )
    )
}

@Test
func startErrorMapsScreenCaptureDenialAndIgnoresForeignDomains() {
    #expect(
        HostScreenCapturePromptPolicy.startFailureCode(
            isScreenCaptureDomain: true,
            code: -3801
        ) == "remote_screen_recording_denied"
    )
    #expect(
        HostScreenCapturePromptPolicy.startFailureCode(
            isScreenCaptureDomain: false,
            code: -3801
        ) == "remote_host_capture_stopped"
    )
}

@Test
func earlyCaptureDenialFinishesTheSession() {
    #expect(
        HostEarlyCaptureFailurePolicy.shouldFinishSession(
            code: "remote_screen_recording_denied"
        )
    )
    #expect(
        HostEarlyCaptureFailurePolicy.shouldFinishSession(
            code: "remote_capture_entitlement_missing"
        )
    )
    #expect(
        HostEarlyCaptureFailurePolicy.shouldFinishSession(
            code: "remote_screen_recording_stopped_by_user"
        )
    )
    #expect(
        !HostEarlyCaptureFailurePolicy.shouldFinishSession(
            code: "remote_host_session_failed"
        )
    )
}

private actor WarmResourceLoadCounter {
    private var count = 0

    func load(value: Int) async -> Int {
        count += 1
        return value
    }

    func loadNext() -> Int {
        count += 1
        return count
    }

    func snapshot() -> Int {
        count
    }
}

private actor WarmResourceLoadGate {
    private var entered = false
    private var released = false
    private var entryWaiters: [CheckedContinuation<Void, Never>] = []
    private var releaseWaiters: [CheckedContinuation<Void, Never>] = []

    func hold() async {
        entered = true
        entryWaiters.forEach { $0.resume() }
        entryWaiters.removeAll()
        guard !released else { return }
        await withCheckedContinuation { continuation in
            if released {
                continuation.resume()
            } else {
                releaseWaiters.append(continuation)
            }
        }
    }

    func waitUntilEntered() async {
        guard !entered else { return }
        await withCheckedContinuation { continuation in
            if entered {
                continuation.resume()
            } else {
                entryWaiters.append(continuation)
            }
        }
    }

    func release() {
        released = true
        releaseWaiters.forEach { $0.resume() }
        releaseWaiters.removeAll()
    }
}

@Test
func processWarmResourceIsReusedUntilDisplayTopologyInvalidatesIt() async throws {
    let counter = WarmResourceLoadCounter()
    let cache = HostWarmResourceCache<Int>()

    let prewarmed = try await cache.value {
        await counter.load(value: 41)
    }
    let sessionValue = try await cache.value {
        await counter.load(value: 42)
    }

    #expect(prewarmed == 41)
    #expect(sessionValue == 41)
    #expect(await counter.snapshot() == 1)

    await cache.invalidate()
    let refreshed = try await cache.value {
        await counter.load(value: 43)
    }

    #expect(refreshed == 43)
    #expect(await counter.snapshot() == 2)
}

@Test
func concurrentProcessWarmupsShareOneSystemQuery() async throws {
    let counter = WarmResourceLoadCounter()
    let gate = WarmResourceLoadGate()
    let cache = HostWarmResourceCache<Int>()

    let first = Task {
        try await cache.value {
            await gate.hold()
            return await counter.load(value: 7)
        }
    }
    await gate.waitUntilEntered()
    let second = Task {
        try await cache.value {
            await counter.load(value: 8)
        }
    }
    await Task.yield()
    await gate.release()

    #expect(try await first.value == 7)
    #expect(try await second.value == 7)
    #expect(await counter.snapshot() == 1)
}

@Test
func forcedRefreshReplacesTheWarmProcessValue() async throws {
    let counter = WarmResourceLoadCounter()
    let cache = HostWarmResourceCache<Int>()

    _ = try await cache.value {
        await counter.load(value: 1)
    }
    let refreshed = try await cache.value(forceRefresh: true) {
        await counter.load(value: 2)
    }

    #expect(refreshed == 2)
    #expect(await counter.snapshot() == 2)
}

@Test
func normalReadJoinsAForcedRefreshInsteadOfReturningStaleContent() async throws {
    let counter = WarmResourceLoadCounter()
    let gate = WarmResourceLoadGate()
    let cache = HostWarmResourceCache<Int>()
    _ = try await cache.value {
        await counter.load(value: 1)
    }

    let refresh = Task {
        try await cache.value(forceRefresh: true) {
            await gate.hold()
            return await counter.load(value: 2)
        }
    }
    await gate.waitUntilEntered()
    let sessionValue = Task {
        try await cache.value {
            await counter.load(value: 3)
        }
    }
    await Task.yield()
    await gate.release()

    #expect(try await refresh.value == 2)
    #expect(try await sessionValue.value == 2)
    #expect(await counter.snapshot() == 2)
}

@Test
func displayInvalidationDuringAQueryForcesTheNextReadToReload() async throws {
    let counter = WarmResourceLoadCounter()
    let gate = WarmResourceLoadGate()
    let cache = HostWarmResourceCache<Int>()

    let staleLoad = Task {
        try await cache.value {
            await gate.hold()
            return await counter.loadNext()
        }
    }
    await gate.waitUntilEntered()
    await cache.invalidate()
    await gate.release()
    let refreshedAfterInvalidation = try await staleLoad.value
    let current = try await cache.value {
        await counter.loadNext()
    }

    #expect(refreshedAfterInvalidation == 2)
    #expect(current == 2)
    #expect(await counter.snapshot() == 2)
}
