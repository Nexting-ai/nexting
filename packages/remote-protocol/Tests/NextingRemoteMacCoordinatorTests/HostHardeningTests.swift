#if os(macOS)
    import Foundation
    import Testing
    import NextingRemoteProtocol
    @testable import NextingRemoteMac

    private actor SequenceUnlocker: HostLoginWindowUnlocking {
        private var responses: [HostAutoUnlockAttempt]
        private(set) var callCount = 0

        init(_ responses: [HostAutoUnlockAttempt]) { self.responses = responses }

        func attempt(secret: Data) async -> HostAutoUnlockAttempt {
            callCount += 1
            if responses.count > 1 { return responses.removeFirst() }
            return responses.first ?? .timedOut
        }
    }

    private actor InMemoryAutoUnlockKeychain: HostKeychain {
        var value: Data?
        func data(account: String) async throws -> Data? { value }
        func setData(_ data: Data, account: String, accessibility: HostKeychainAccessibility) async throws {
            value = data
        }
        func delete(account: String) async throws { value = nil }
    }

    private final class MutableClock: @unchecked Sendable {
        private let lock = NSLock()
        private var current: Date
        init(_ date: Date = Date(timeIntervalSince1970: 1_700_000_000)) { self.current = date }
        func now() -> Date { lock.withLock { current } }
        func advance(by seconds: TimeInterval) { lock.withLock { current = current.addingTimeInterval(seconds) } }
    }

    @Test
    func autoUnlockLocksOutAfterTwoConsecutiveFailuresAndHonorsWindowLimit() async throws {
        let keychain = InMemoryAutoUnlockKeychain()
        let store = SystemAutoUnlockSecretStore(keychain: keychain)
        let context = AutoUnlockCredentialContext(
            accountHash: String(repeating: "a", count: 64),
            machineId: String(repeating: "b", count: 64)
        )
        try await store.enroll(secret: Data("passphrase".utf8), context: context)
        let clock = MutableClock()
        let unlocker = SequenceUnlocker([.credentialRejected, .credentialRejected, .unlocked])
        let coordinator = HostAutoUnlockCoordinator(
            store: store,
            unlocker: unlocker,
            isLocked: { true },
            now: { clock.now() },
            maxAttemptsPerWindow: 3,
            windowDuration: 600,
            maxConsecutiveFailures: 2,
            lockoutDuration: 600
        )

        #expect(await coordinator.attempt(requestId: 1, context: context) == .credentialRejected)
        #expect(await coordinator.attempt(requestId: 2, context: context) == .credentialRejected)
        // Third immediate attempt must be rejected by consecutive-failure lockout without invoking unlocker.
        #expect(await coordinator.attempt(requestId: 3, context: context) == .unavailable)
        #expect(await unlocker.callCount == 2)

        // Resetting clears lockout and window state.
        await coordinator.resetRateLimit()
        #expect(await coordinator.attempt(requestId: 4, context: context) == .unlocked)
        #expect(await unlocker.callCount == 3)
    }

    @Test
    func autoUnlockEnforcesThreeAttemptsPerTenMinuteWindow() async throws {
        let keychain = InMemoryAutoUnlockKeychain()
        let store = SystemAutoUnlockSecretStore(keychain: keychain)
        let context = AutoUnlockCredentialContext(
            accountHash: String(repeating: "c", count: 64),
            machineId: String(repeating: "d", count: 64)
        )
        try await store.enroll(secret: Data("passphrase".utf8), context: context)
        let clock = MutableClock()
        let unlocker = SequenceUnlocker([.unlocked])
        let coordinator = HostAutoUnlockCoordinator(
            store: store,
            unlocker: unlocker,
            isLocked: { true },
            now: { clock.now() }
        )

        #expect(await coordinator.attempt(requestId: 1, context: context) == .unlocked)
        #expect(await coordinator.attempt(requestId: 2, context: context) == .unlocked)
        #expect(await coordinator.attempt(requestId: 3, context: context) == .unlocked)
        // 4th attempt inside 10-minute window is blocked.
        #expect(await coordinator.attempt(requestId: 4, context: context) == .unavailable)
        #expect(await unlocker.callCount == 3)

        // After window expires, attempts resume.
        clock.advance(by: 601)
        #expect(await coordinator.attempt(requestId: 5, context: context) == .unlocked)
        #expect(await unlocker.callCount == 4)
    }

    @Test
    func credentialUnlockReturnsRateLimitedAndSharesBudget() async {
        let clock = MutableClock()
        let unlocker = SequenceUnlocker([.credentialRejected, .credentialRejected, .unlocked])
        let coordinator = HostAutoUnlockCoordinator(
            store: SystemAutoUnlockSecretStore(keychain: InMemoryAutoUnlockKeychain()),
            unlocker: unlocker,
            isLocked: { true },
            now: { clock.now() }
        )

        #expect(await !coordinator.isRateLimited())
        #expect(
            await coordinator.attemptWithCredential(requestId: 1, secret: Data("wrong".utf8)) == .credentialRejected
        )
        #expect(
            await coordinator.attemptWithCredential(requestId: 2, secret: Data("wrong".utf8)) == .credentialRejected
        )
        #expect(await coordinator.isRateLimited())
        #expect(await coordinator.attemptWithCredential(requestId: 3, secret: Data("right".utf8)) == .rateLimited)
        #expect(await unlocker.callCount == 2)

        clock.advance(by: 601)
        #expect(await !coordinator.isRateLimited())
        #expect(await coordinator.attemptWithCredential(requestId: 4, secret: Data("right".utf8)) == .unlocked)
        #expect(await unlocker.callCount == 3)
    }

    @Test
    func loginWindowUnlockerPreVerifiesBeforeTouchingLoginWindow() async {
        final class Counter: @unchecked Sendable {
            private let lock = NSLock()
            var axCalls = 0
            var fallbackCalls = 0
            var returnCalls = 0
            var wakeCalls = 0
            func incAX() { lock.withLock { axCalls += 1 } }
            func incFallback() { lock.withLock { fallbackCalls += 1 } }
            func incReturn() { lock.withLock { returnCalls += 1 } }
            func incWake() { lock.withLock { wakeCalls += 1 } }
        }
        let counter = Counter()
        let unlocker = CGLoginWindowUnlocker(
            verifyPassword: { _ in .invalid },
            injectByAX: { _, _ in
                counter.incAX()
                return true
            },
            fallbackKeyboard: { _, _ in counter.incFallback() },
            postReturnKey: { _ in counter.incReturn() },
            wakeDisplay: { counter.incWake() },
            isLocked: { true },
            readLoginWindowPid: { 123 }
        )

        let result = await unlocker.attempt(secret: Data("wrong".utf8))
        #expect(result == .credentialRejected)
        #expect(counter.axCalls == 0)
        #expect(counter.fallbackCalls == 0)
        #expect(counter.returnCalls == 0)
        #expect(counter.wakeCalls == 0)
    }

    @Test
    func loginWindowUnlockerPrefersAXAndFallsBackToKeyboardWhenAXDeclines() async {
        final class Harness: @unchecked Sendable {
            private let lock = NSLock()
            var locked = true
            var axCalls = 0
            var fallbackCalls = 0
            var returnCalls = 0
            var focusWakeCalls = 0
            func setUnlocked() { lock.withLock { locked = false } }
            func isLocked() -> Bool { lock.withLock { locked } }
            func noteAX() { lock.withLock { axCalls += 1 } }
            func noteFallback() { lock.withLock { fallbackCalls += 1 } }
            func noteReturn() { lock.withLock { returnCalls += 1 } }
            func noteFocusWake() { lock.withLock { focusWakeCalls += 1 } }
        }

        // Case 1: AX direct write succeeds → skips fallback keyboard, posts Return, confirms unlock.
        let axHarness = Harness()
        let axUnlocker = CGLoginWindowUnlocker(
            verifyPassword: { _ in .success },
            injectByAX: { _, pw in
                #expect(pw == "s3cret!")
                axHarness.noteAX()
                return true
            },
            fallbackKeyboard: { _, _ in axHarness.noteFallback() },
            postReturnKey: { _ in
                axHarness.noteReturn()
                axHarness.setUnlocked()
            },
            wakeFocus: { _ in axHarness.noteFocusWake() },
            isLocked: { axHarness.isLocked() },
            readLoginWindowPid: { 456 }
        )
        #expect(await axUnlocker.attempt(secret: Data("s3cret!".utf8)) == .unlocked)
        #expect(axHarness.axCalls == 1)
        #expect(axHarness.fallbackCalls == 0)
        #expect(axHarness.returnCalls == 1)

        // Case 2: AX declines even after focus wake → falls back to keyboard + Return.
        let fbHarness = Harness()
        let fbUnlocker = CGLoginWindowUnlocker(
            verifyPassword: { _ in .success },
            injectByAX: { _, _ in
                fbHarness.noteAX()
                return false
            },
            fallbackKeyboard: { _, pw in
                #expect(pw == "s3cret!")
                fbHarness.noteFallback()
            },
            postReturnKey: { _ in
                fbHarness.noteReturn()
                fbHarness.setUnlocked()
            },
            wakeFocus: { _ in fbHarness.noteFocusWake() },
            isLocked: { fbHarness.isLocked() },
            readLoginWindowPid: { 456 }
        )
        #expect(await fbUnlocker.attempt(secret: Data("s3cret!".utf8)) == .unlocked)
        #expect(fbHarness.focusWakeCalls == 1)
        #expect(fbHarness.fallbackCalls == 1)
        #expect(fbHarness.returnCalls == 1)
    }

    @Test
    func hostAuditLogWrites0600JsonlAndPrunesExpiredEntries() throws {
        let temp = FileManager.default.temporaryDirectory
            .appendingPathComponent("nexting-audit-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: temp) }

        let fileURL = temp.appendingPathComponent("host-audit.jsonl")
        let nowMs: Int64 = 1_800_000_000_000
        let oldMs: Int64 = nowMs - (31 * 86_400_000)
        let audit = HostFileTransferAuditLog(fileURL: fileURL, retentionDays: 30, nowMs: { nowMs })

        audit.record(.init(timestampMs: oldMs, action: .upload, outcome: .ok, path: "/tmp/old.txt", byteCount: 10))
        audit.record(.init(timestampMs: nowMs - 1_000, action: .delete, outcome: .denied, path: "/Users/me/.zshrc", reason: "forbidden"))
        audit.prune()

        let attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
        let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue
        #expect(perms == 0o600)

        let events = audit.recentEvents()
        #expect(events.count == 1)
        #expect(events.first?.action == .delete)
        #expect(events.first?.outcome == .denied)
    }

    @Test
    @MainActor
    func singleDropTargetsItsActualFolderAndFallsBackOnlyOnRejection() {
        let parent = URL(fileURLWithPath: "/Users/test/Downloads/接收 目录", isDirectory: true)
        let file = parent.appendingPathComponent("截屏 (2).png")
        var requests: [[URL]] = []
        for accepted in [true, false] {
            HostUploadSelection.reveal([file], selectFile: { path, directory in
                #expect(path == file.path)
                #expect(directory == parent.path)
                return accepted
            }, selectBatch: { requests.append($0) })
            #expect(requests == (accepted ? [] : [[file]]))
        }
        let batch = [file, parent.appendingPathComponent("截屏 (3).png")]
        HostUploadSelection.reveal(batch, selectFile: { _, _ in
            Issue.record("A batch must keep all selections")
            return false
        }, selectBatch: { requests.append($0) })
        #expect(requests == [[file], batch])
    }

    @Test(.timeLimit(.minutes(1)))
    @MainActor
    func fileSelectionGroupsAdjacentSavesInOneFinderRequest() async {
        let urls = ["Shot.png", "Shot (2).png"].map { URL(fileURLWithPath: "/tmp/" + $0) }
        let batch: [URL] = await withCheckedContinuation { continuation in
            let selection = HostUploadSelection { continuation.resume(returning: $0) }
            for url in urls { selection.enqueue(url) }
        }
        #expect(batch == urls)
    }

    @Test
    func hostActivityCoordinatorNotifiesWithoutTaskEndAndDeduplicatesWhenTaskEndArrives() async throws {
        final class Collector: @unchecked Sendable {
            private let lock = NSLock()
            var items: [HostFileTransferTaskFinished] = []
            func append(_ item: HostFileTransferTaskFinished) { lock.withLock { items.append(item) } }
            func all() -> [HostFileTransferTaskFinished] { lock.withLock { items } }
        }
        let collector = Collector()
        let coordinator = HostFileTransferActivityCoordinator(
            fallbackDelay: .milliseconds(60),
            receiveDirectory: { URL(fileURLWithPath: "/tmp/Nexting", isDirectory: true) },
            onTaskFinished: { collector.append($0) }
        )

        // Case 1: Controller omits taskEnd after upload -> host notifies autonomously.
        let silentTask = UUID()
        coordinator.handleHostAudit(.init(action: .upload, outcome: .ok, path: "/tmp/Nexting/secret.pdf", byteCount: 42, taskID: silentTask))
        try await Task.sleep(for: .milliseconds(150))
        #expect(collector.all().count == 1)
        #expect(collector.all().first?.task == silentTask)
        #expect(collector.all().first?.action == .upload)

        // Case 2: Controller DOES send taskEnd -> delivered once, not twice.
        let normalTask = UUID()
        coordinator.handleHostAudit(.init(action: .download, outcome: .ok, path: "/tmp/report.pdf", byteCount: 99, taskID: normalTask))
        coordinator.handleControllerTaskEnd(.init(
            task: normalTask, direction: .fromHost, ok: 1, failed: 0, name: "report.pdf", count: 1, dir: "/tmp"
        ))
        try await Task.sleep(for: .milliseconds(150))
        #expect(collector.all().filter { $0.task == normalTask }.count == 1)
    }
#endif
