import AVFoundation
import Foundation

struct NativeFailure: Error, Equatable, Sendable {
    let code: String
    init(_ code: String) { self.code = code }
}

/// One foreground process owns exactly one take, including the microphone.
/// It has no network, accounts, shared preferences or global hotkeys.
@MainActor
final class LocalTake {
    struct Reply: Encodable {
        let state: String
        var text: String?
    }
    let microphone = OpenDiveMicrophone()
    var stream: (any OpenDiveRecognition)?
    var stopped = false
    var done = false

    func emit(_ state: String, _ text: String? = nil) {
        guard !done else { return }
        do {
            let reply = Reply(state: state, text: text)
            try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(reply) + Data([10]))
        } catch { done = true }
    }
    func end(_ state: String, _ text: String? = nil) {
        guard !done else { return }
        emit(state, text)
        done = true
        microphone.stop()
        stream?.cancel()
        stream = nil
    }
    func finish() {
        guard !done, !stopped else { return }
        stopped = true
        microphone.stop()
        guard let stream else { end("cancelled"); return }
        stream.finish()
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(10))
            self?.end("timeout")
        }
    }
    func start(language: String) async {
        guard await OpenDiveSpeech.installed(language) != nil else { end("unavailable"); return }
        guard !done, !stopped else { return }
        let allowed = await AVCaptureDevice.requestAccess(for: .audio)
        guard allowed else { end("permission"); return }
        guard !done, !stopped else { return }
        let decoder = await OpenDiveSpeech.makePreview(language) { [weak self] text, finished in
            guard let self, !self.done else { return }
            guard let text else { self.end("error"); return }
            if finished { self.end(text.isEmpty ? "empty" : "final", text) }
            else { self.emit("partial", text) }
        }
        guard !done, !stopped else { decoder?.cancel(); return }
        guard let decoder else { end("unavailable"); return }
        stream = decoder
        do {
            try microphone.prepare { [weak self] pcm, _ in
                Task { @MainActor in
                    guard let self, !self.stopped, !self.done else { return }
                    guard !pcm.isEmpty else { self.end("error"); return }
                    do { try self.stream?.feed(pcm) } catch { self.end("error") }
                }
            }
            try microphone.start()
            emit("recording")
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(60))
                self?.finish()
            }
        } catch { end("microphone") }
    }
}

@main struct CommunityMac {
    @MainActor static func main() async {
        let args = Array(CommandLine.arguments.dropFirst())
        let take = LocalTake()
        guard args.count == 2, ["--probe", "--dictate"].contains(args[0]),
              args[1].range(of: #"^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,2}$"#, options: .regularExpression) != nil
        else { take.end("invalid"); return }
        if args[0] == "--probe" {
            take.end(await OpenDiveSpeech.installed(args[1]) == nil ? "unavailable" : "available")
            return
        }
        Task.detached {
            if readLine() == "finish" { await take.finish() }
            else { await take.end("cancelled") }
        }
        await take.start(language: args[1])
        while !take.done { try? await Task.sleep(for: .milliseconds(30)) }
    }
}
