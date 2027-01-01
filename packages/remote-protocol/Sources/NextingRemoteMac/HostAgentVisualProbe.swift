import CoreImage
import CoreVideo
import Foundation
import NextingRemoteProtocol
import Vision

/// The capture callback offers one frame only when armed. It never copies an
/// image, starts a Task, waits for recognition, or accumulates video buffers.
public final class HostAgentFrameMailbox: @unchecked Sendable {
    private let lock = NSLock()
    private var requestedDisplay: String?
    private var frame: HostCapturedFrame?

    public init() {}
    func arm(displayId: String) { lock.withLock { requestedDisplay = displayId; frame = nil } }
    public func offer(_ frame: HostCapturedFrame) {
        // Video must not wait even briefly behind the optional consumer.
        guard lock.try() else { return }
        defer { lock.unlock() }
        guard requestedDisplay == frame.display.id, frame.hasNewContent, self.frame == nil else { return }
        self.frame = frame
    }
    func take() -> HostCapturedFrame? {
        lock.withLock {
            defer { requestedDisplay = nil; frame = nil }
            return frame
        }
    }
    public func clear() { lock.withLock { requestedDisplay = nil; frame = nil } }
}

/// Called under the process-wide native probe admission, including the entire
/// non-cooperative Vision operation. A soft deadline never spawns a replacement.
enum HostAgentVisualProbe {
    nonisolated(unsafe) private static var lastStarted: ContinuousClock.Instant?

    static func read(frames: HostAgentFrameMailbox, displayId: String,
                     pane: CGRect, candidates: [RemoteAgentEngine]) async -> RemoteAgentEngine? {
        guard candidates.contains(.claude) || candidates.contains(.grok), !Task.isCancelled else { return nil }
        if let lastStarted {
            let remaining = ContinuousClock.now.duration(to: lastStarted.advanced(by: .seconds(5)))
            if remaining > .zero {
                // A fallback timer's small scheduling jitter must not alternate
                // between a logo and a chooser. Large/rapid focus bursts skip OCR.
                guard remaining <= .milliseconds(350) else { return nil }
                do { try await Task.sleep(for: remaining) } catch { return nil }
            }
        }
        let started = ContinuousClock.now
        lastStarted = started
        frames.arm(displayId: displayId)
        defer { frames.clear() }
        do { try await Task.sleep(for: .milliseconds(100)) } catch { return nil }
        guard let frame = frames.take(), !Task.isCancelled,
              let crop = cropRect(pane: pane, display: frame.display,
                                  width: CVPixelBufferGetWidth(frame.pixelBuffer),
                                  height: CVPixelBufferGetHeight(frame.pixelBuffer)) else { return nil }
        // Read terminal chrome at the bottom of the focused text area, not a
        // complete desktop/transcript. The output has a hard 1200 x 240 bound.
        let source = CIImage(cvPixelBuffer: frame.pixelBuffer).cropped(to: crop)
        let scale = min(1, 1200 / crop.width, 240 / crop.height)
        let resized = source.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        let context = CIContext(options: [.cacheIntermediates: false])
        guard let image = context.createCGImage(resized, from: resized.extent), !Task.isCancelled else { return nil }
        let engine = recognize(image: image, candidates: candidates)
        guard !Task.isCancelled, started.duration(to: .now) <= .seconds(1) else { return nil }
        return engine
    }

    static func recognize(image: CGImage, candidates: [RemoteAgentEngine]) -> RemoteAgentEngine? {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-US"]
        request.usesLanguageCorrection = false
        request.preferBackgroundProcessing = true
        do { try VNImageRequestHandler(cgImage: image).perform([request]) } catch { return nil }
        let observations = (request.results ?? []).filter { $0.boundingBox.midY < 0.6 }.prefix(32)
        // Vision splits one footer into several observations when text colors
        // change. Reassemble by baseline so a later shell prompt still rejects
        // a stale Agent footer in scrollback.
        let sorted = observations.sorted { $0.boundingBox.midY > $1.boundingBox.midY }
        var rows: [[VNRecognizedTextObservation]] = []
        for item in sorted {
            if let last = rows.last?.first,
               abs(last.boundingBox.midY - item.boundingBox.midY) < max(last.boundingBox.height, item.boundingBox.height) * 0.65 {
                rows[rows.count - 1].append(item)
            } else { rows.append([item]) }
        }
        let lines = rows.map { row in
            row.sorted { $0.boundingBox.minX < $1.boundingBox.minX }
                .compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
        }
        return engine(lines: lines, candidates: candidates)
    }

    static func cropRect(pane: CGRect, display: HostDisplayGeometry, width: Int, height: Int) -> CGRect? {
        let bounds = CGRect(x: display.framePoints.x, y: display.framePoints.y,
                            width: display.framePoints.width, height: display.framePoints.height)
        // A pane split across displays is ambiguous. AX uses top-left screen
        // coordinates; Core Image uses bottom-left image coordinates.
        guard width > 0, height > 0, bounds.width > 0, bounds.height > 0,
              pane.width > 0, pane.height > 0, bounds.contains(pane) else { return nil }
        let footerHeight = min(160, pane.height * 0.3)
        let sx = Double(width) / bounds.width, sy = Double(height) / bounds.height
        return CGRect(x: (pane.minX - bounds.minX) * sx,
                      y: (bounds.maxY - pane.maxY) * sy,
                      width: pane.width * sx, height: footerHeight * sy).integral
    }

    static func engine(lines: [String], candidates: [RemoteAgentEngine]) -> RemoteAgentEngine? {
        let text = (lines.last ?? "").lowercased()
            .replacingOccurrences(of: "dypass", with: "bypass")
            .replacingOccurrences(of: "pernissions", with: "permissions")
            .replacingOccurrences(of: "permessions", with: "permissions")
            .replacingOccurrences(of: "ctrltt", with: "ctrl+t")
            .replacingOccurrences(of: "ctrlte", with: "ctrl+e")
            .replacingOccurrences(of: "+ ror adents", with: "+ for agents")
            .replacingOccurrences(of: "esc co", with: "esc to")
        // Multiple independent footer controls, never a title or a mention of
        // "Claude" in output. Unknown UI versions safely retain the chooser.
        if candidates.contains(.claude), text.contains("bypass permissions"),
           text.contains("esc to interrupt"), text.contains("ctrl+t"), text.contains("tasks") { return .claude }
        if candidates.contains(.claude), text.contains("bypass permissions on"),
           text.contains("to cycle"), text.contains("+ for agents") { return .claude }
        // Grok's model/status row must sit immediately above its shortcut row.
        // Neither a brand mention in scrollback nor shortcuts alone identify it.
        let compact = text.filter { !$0.isWhitespace }
        if candidates.contains(.grok), lines.count >= 2,
           compact.contains("enter:expand"), compact.contains("ctrl+e:expandthinking"),
           compact.contains("ctrl+c:cancel"), compact.contains("shortcuts") {
            let status = lines[lines.count - 2].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if status.range(of: #"^grok [0-9]+(\.[0-9]+)* \([a-z]+\) [·•] [a-z][a-z-]*$"#,
                            options: .regularExpression) != nil { return .grok }
        }
        return nil
    }
}
