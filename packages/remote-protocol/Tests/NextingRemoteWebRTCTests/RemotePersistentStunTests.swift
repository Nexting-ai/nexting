import Foundation
import Testing

@testable import NextingRemoteWebRTC

@Test
func persistentStunBindsBeforeASessionStarts() async throws {
    await RemotePersistentStun.shared.start()
    try await Task.sleep(for: .milliseconds(300))
    let socket = await RemotePersistentStun.shared.borrowSocket()
    #expect(socket != nil)
    #expect(socket?.localPort ?? 0 > 0)
}
