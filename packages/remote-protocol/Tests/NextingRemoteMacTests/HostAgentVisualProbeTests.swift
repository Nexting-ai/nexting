import CoreGraphics
import CoreImage
import Foundation
import CoreVideo
import Testing
import NextingRemoteProtocol
@testable import NextingRemoteMac

@Test func idleClaudeAndGrokFootersIdentifyOnlyLiveForegroundCandidates() {
    let idle = "bypass permissions on (shift+tab to cycle) · + for agents"
    let grok = ["Grok 4.6 (xhigh) · always-approve", "Enter: expand | Ctrl+E: expand thinking | Ctrl+C: cancel | Ctrl+/: shortcuts"]
    #expect(HostAgentVisualProbe.engine(lines: [idle], candidates: [.claude, .grok]) == .claude)
    #expect(HostAgentVisualProbe.engine(lines: grok, candidates: [.claude, .grok]) == .grok)
    #expect(HostAgentVisualProbe.engine(lines: [idle], candidates: [.grok]) == nil)
    #expect(HostAgentVisualProbe.engine(lines: grok, candidates: [.claude]) == nil)
    #expect(HostAgentVisualProbe.engine(lines: [idle, "user@mac %"], candidates: [.claude]) == nil)
    #expect(HostAgentVisualProbe.engine(lines: grok + ["user@mac %"], candidates: [.grok]) == nil)
    #expect(HostAgentVisualProbe.engine(lines: [grok[1]], candidates: [.grok]) == nil)
    #expect(HostAgentVisualProbe.engine(lines: ["Discuss Grok 4.6", grok[1]], candidates: [.grok]) == nil)
    #expect(HostAgentVisualProbe.engine(lines: [grok[0], "some transcript", grok[1]], candidates: [.grok]) == nil)
    #expect(HostAgentVisualProbe.engine(lines: ["bypass permissions on"], candidates: [.claude]) == nil)
    // Actual on-device Vision readings of the supplied small remote frames.
    #expect(HostAgentVisualProbe.engine(lines: ["P Dypass permessions on Snire-raD to cycle • + ror adents"], candidates: [.claude, .grok]) == .claude)
    #expect(HostAgentVisualProbe.engine(lines: [grok[0], "Enter:expand Ctrlte:expand thinking Ctrl+c:cancel Ctrl+.: shortcuts"], candidates: [.claude, .grok]) == .grok)
}

@Test func visualEvidenceRequiresCurrentAgentControlsAndLiveCandidates() {
    #expect(HostAgentVisualProbe.engine(lines: ["bypass permissions on · esc to interrupt · ctrl+t to hide tasks", "user@mac %"], candidates: [.claude]) == nil)
    #expect(HostAgentVisualProbe.engine(lines: ["Dypass pernissions on · esc to interrupt · ctrltt to nide tasks"], candidates: [.claude]) == .claude)
    #expect(HostAgentVisualProbe.engine(lines: ["Discuss Claude Code and Grok", "esc to interrupt"], candidates: [.claude, .grok]) == nil)
    #expect(HostAgentVisualProbe.engine(lines: ["bypass permissions on · esc to interrupt · ctrl+t to hide tasks"], candidates: [.claude]) == .claude)
    #expect(HostAgentVisualProbe.engine(lines: ["bypass permissions on · esc to interrupt · ctrl+t to hide tasks"], candidates: [.grok]) == nil)
}

@Test func visualCropUsesFocusedPaneAndDisplayCoordinates() {
    let display = HostDisplayGeometry(id: "2", framePoints: .init(x: -1000, y: 100, width: 1000, height: 800), pixelWidth: 2000, pixelHeight: 1600)
    #expect(HostAgentVisualProbe.cropRect(pane: CGRect(x: -900, y: 200, width: 500, height: 400), display: display, width: 2000, height: 1600)
        == CGRect(x: 200, y: 600, width: 1000, height: 240))
    #expect(HostAgentVisualProbe.cropRect(pane: CGRect(x: -1100, y: 200, width: 500, height: 400), display: display, width: 2000, height: 1600) == nil)
}

@Test func frameIngressRetainsOnlyOneRequestedFrameAndClearsOnStop() throws {
    let mailbox = HostAgentFrameMailbox()
    let display = HostDisplayGeometry(id: "1", framePoints: .init(x: 0, y: 0, width: 100, height: 100), pixelWidth: 100, pixelHeight: 100)
    var buffer: CVPixelBuffer?
    #expect(CVPixelBufferCreate(nil, 100, 100, kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess)
    let pixelBuffer = try #require(buffer)
    let frame = HostCapturedFrame(pixelBuffer: pixelBuffer, timestampNs: 1, display: display)
    mailbox.offer(frame)
    #expect(mailbox.take() == nil)
    mailbox.arm(displayId: "2")
    mailbox.offer(frame)
    #expect(mailbox.take() == nil)
    mailbox.arm(displayId: "1")
    mailbox.offer(.init(pixelBuffer: pixelBuffer, timestampNs: 0, display: display, hasNewContent: false))
    #expect(mailbox.take() == nil, "replayed frames cannot identify a newly focused pane")
    mailbox.arm(displayId: "1")
    for timestamp in 1...1000 {
        mailbox.offer(.init(pixelBuffer: pixelBuffer, timestampNs: Int64(timestamp), display: display))
    }
    #expect(mailbox.take()?.timestampNs == 1)
    #expect(mailbox.take() == nil)
    mailbox.arm(displayId: "1")
    mailbox.offer(frame)
    mailbox.clear()
    #expect(mailbox.take() == nil)
}

// Local incident evidence only. The user's screenshot/transcript is never
// copied into the repository or required on CI.
@Test func incidentScreenshotRecognizesClaudeFooterWhenProvided() throws {
    guard let path = ProcessInfo.processInfo.environment["NEXTING_AGENT_SCREENSHOT"] else { return }
    let source = try #require(CIImage(contentsOf: URL(fileURLWithPath: path)))
    let crop = source.cropped(to: CGRect(x: 176, y: 1137, width: 1010, height: 150))
    let image = try #require(CIContext().createCGImage(crop, from: crop.extent))
    let started = ContinuousClock.now
    #expect(HostAgentVisualProbe.recognize(image: image, candidates: [.claude, .grok]) == .claude)
    print("Incident footer OCR: \(started.duration(to: .now)) (local cropped fixture; no remote FPS claim)")
}

@Test func idleClaudeAndGrokIncidentScreenshotsWhenProvided() throws {
    let fixtures: [(String, CGRect, RemoteAgentEngine)] = [
        ("NEXTING_GROK_SCREENSHOT", CGRect(x: 10, y: 1150, width: 1090, height: 150), .grok),
        ("NEXTING_IDLE_CLAUDE_SCREENSHOT", CGRect(x: 255, y: 1125, width: 1000, height: 150), .claude)
    ]
    for (key, rect, expected) in fixtures {
        guard let path = ProcessInfo.processInfo.environment[key] else { continue }
        let source = try #require(CIImage(contentsOf: URL(fileURLWithPath: path)))
        let crop = source.cropped(to: rect)
        let image = try #require(CIContext().createCGImage(crop, from: crop.extent))
        let started = ContinuousClock.now
        #expect(HostAgentVisualProbe.recognize(image: image, candidates: [.claude, .grok]) == expected)
        print("Incident \(expected.rawValue) footer OCR: \(started.duration(to: .now))")
    }
}
