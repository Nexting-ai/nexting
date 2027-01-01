#if os(macOS)
    import Foundation
    import NextingRemoteProtocol
    import Testing
    @testable import NextingRemoteWebRTC

    @Test
    func queuedMotionPreservesDragEndpointsAndDoesNotBlockDisplaySelection() async throws {
        let relay = NativeEventRelay()
        let generation = RemoteConnectionGeneration(rawValue: "current")
        let (pause, gate) = AsyncStream<Void>.makeStream()
        let (received, results) = AsyncStream<UInt64>.makeStream()
        relay.setHandler { event in
            switch event {
            case .disconnected:
                for await _ in pause {}
            case .receivedInput(_, let data, _):
                if let input = try? RemoteInputCodec.decode(data) { results.yield(input.sequence) }
            case .reconnected:
                results.finish()
            default:
                break
            }
        }
        func send(_ input: RemoteInputEvent, epoch: UInt64 = 1) throws {
            relay.emit(.receivedInput(generation: generation, data: try RemoteInputCodec.encode(input.stamped(inputEpoch: epoch)),
                                      channel: input.isReliable ? WebRTCPeer.controlChannelLabel : WebRTCPeer.motionChannelLabel))
        }
        // Hold the consumer while the native data channel keeps delivering input.
        relay.emit(.disconnected(generation: generation))
        for sequence in UInt64(1)...500 {
            try send(.pointerAbsolute(sequence: sequence, x: Double(sequence), y: 1))
        }
        try send(.pointerAbsolute(sequence: 499, x: 499, y: 1))
        try send(.button(sequence: 501, button: .left, isDown: true))
        try send(.pointerAbsolute(sequence: 502, x: 100, y: 1, pressedButtons: [.left]))
        for sequence in UInt64(503)...1000 {
            try send(.pointerAbsolute(sequence: sequence, x: Double(sequence), y: 1, pressedButtons: [.left]))
        }
        try send(.button(sequence: 1001, button: .left, isDown: false))
        try send(.pointerAbsolute(sequence: 1002, x: 100, y: 1))
        try send(.pointerAbsolute(sequence: 1003, x: 110, y: 1), epoch: 2)
        try send(.selectDisplay(sequence: 1004, displayId: "second"), epoch: 2)
        try send(.pointerAbsolute(sequence: 1005, x: 120, y: 1), epoch: 2)
        relay.emit(.reconnected(generation: generation))
        gate.finish()
        var delivered: [UInt64] = []
        for await sequence in received { delivered.append(sequence) }
        #expect(delivered.count == 9)
        #expect(Array(delivered.suffix(9)) == [500, 501, 502, 1000, 1001, 1002, 1003, 1004, 1005])
        withExtendedLifetime(relay) {}
    }
#endif
