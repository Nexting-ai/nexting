#if os(macOS)
    import CoreGraphics
    import Foundation
    import NextingRemoteProtocol
    import Testing
    @testable import NextingRemoteMac

    // Exercise the real Quartz conversion without posting anything to the user's desktop.
    private final class DeleteRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var events: [String] = []

        func record(_ event: CGEvent, _: RemoteLockScreenInputDelivery) {
            let key = event.getIntegerValueField(.keyboardEventKeycode)
            let action = event.type == .keyUp ? "up" :
                event.getIntegerValueField(.keyboardEventAutorepeat) == 1 ? "repeat" : "down"
            lock.withLock { events.append("\(key):\(action)") }
        }

        var recorded: [String] { lock.withLock { events } }
    }

    @Test
    func heldBackspaceDeliversEachFreshDownAndOneRelease() async throws {
        let recorder = DeleteRecorder()
        let poster = CGEventPoster(delivery: { .hidTap }, deliver: recorder.record)
        let injector = HostInputInjector(poster: poster)
        let generation = RemoteConnectionGeneration(rawValue: "session")
        let cursor = await poster.pointerLocation()
        let display = HostDisplayGeometry(
            id: "test", framePoints: .init(x: cursor.x - 100000, y: cursor.y - 100000, width: 200000, height: 200000),
            pixelWidth: 1920, pixelHeight: 1080)
        await injector.begin(generation: generation, display: display)
        func delete(_ sequence: UInt64, down: Bool = true) -> RemoteInputEvent {
            .keyboard(sequence: sequence, keyCode: RemoteMacKeyCode.delete, isDown: down)
        }
        #expect(try await injector.apply(delete(1), generation: generation))
        #expect(try await injector.apply(delete(2), generation: generation))
        #expect(try await !injector.apply(delete(2), generation: generation))
        #expect(try await !injector.apply(delete(3), generation: .init(rawValue: "old")))
        #expect(try await injector.apply(delete(3), generation: generation))
        #expect(try await injector.apply(delete(4, down: false), generation: generation))
        #expect(try await !injector.apply(delete(3), generation: generation))
        #expect(recorder.recorded == ["51:down", "51:repeat", "51:repeat", "51:up"])

        _ = try await injector.apply(delete(5), generation: generation)
        _ = try await injector.apply(.releasedStateSnapshot(sequence: 6, generation: generation.rawValue), generation: generation)
        _ = try await injector.apply(delete(7, down: false), generation: generation)
        for sequence in 8...9 {
            _ = try await injector.apply(.keyboard(sequence: UInt64(sequence), keyCode: 51, modifiers: [.command], isDown: true), generation: generation)
        }
        await injector.stop()
        #expect(Array(recorder.recorded.dropFirst(4)) == ["51:down", "51:up", "51:down", "51:up"])
    }
#endif
