#if os(macOS)
import AppKit
import NextingRemoteMac

struct Command: Decodable {
    let op: String
    let frameID: UUID?
    let x: Int?
    let y: Int?
}
func reply(_ data: [String: Any]) throws {
    try FileHandle.standardOutput.write(contentsOf: JSONSerialization.data(withJSONObject: data) + Data([10]))
}

@MainActor func run() async throws {
    let args = CommandLine.arguments
    if args.dropFirst() == ["--help"] {
        print("""
        NextingRealtime PID WINDOW_ID
        Local window only. Use an authorized, visible window. Keyboard input or pointer
        activity inside the window ends control. The session expires in 120 seconds.
        Send one JSON command per line. A posted click is not proof of success.
        {"op":"observe"}
        {"op":"click","frameID":"<returned UUID>","x":10,"y":20}
        {"op":"stop"}
        """)
        return
    }
    guard args.count == 3, let pid = Int32(args[1]), let window = UInt32(args[2]) else {
        throw RealtimeWindowError.targetChanged
    }
    let host = try await HostRealtimeWindow.open(pid: pid, windowID: window)
    do {
        try reply(["ready": true])
        while let line = await Task.detached(operation: { readLine() }).value {
            let c = try JSONDecoder().decode(Command.self, from: Data(line.utf8))
            if c.op == "stop" { break }
            if c.op == "observe" {
                let frame = try await host.observe()
                try reply(["frameID":frame.id.uuidString,"width":frame.width,"height":frame.height,
                           "captureNs":frame.captureNs,"jpeg":frame.jpeg.base64EncodedString()])
            } else if c.op == "click", let id = c.frameID, let x = c.x, let y = c.y {
                try host.click(frameID: id, x: x, y: y)
                try reply(["posted":true])
            } else { throw RealtimeWindowError.invalidPoint }
        }
    } catch {
        await host.close()
        throw error
    }
    await host.close()
}
Task { @MainActor in
    do { try await run(); exit(0) }
    catch {
        try? reply(["error":String(describing:error)])
        exit(1)
    }
}
RunLoop.main.run()
#endif
