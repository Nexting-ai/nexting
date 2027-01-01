import AVFoundation
import Foundation
import XCTest
@testable import NextingMacKit

@MainActor
private final class FakeSpeech: OpenDiveRecognition {
    var done = false, cancelled = false
    var input = Data()
    let emit: @MainActor (String?, Bool) -> Void
    init(_ emit: @escaping @MainActor (String?, Bool) -> Void) { self.emit = emit }
    func feed(_ pcm: Data) { input.append(pcm) }
    func finish() { done = true }
    func cancel() { cancelled = true }
}

@MainActor
private final class VoiceFixture {
    var streams = [FakeSpeech]()
    var events = [(state: String, revision: Int, text: String)]()
    var states: [String] { events.map(\.state) }
    var finals: [String] { events.filter { $0.state == "final" }.map { $0.text } }
    var drafts: [String] { events.filter { $0.state == "draft" }.map { $0.text } }
    lazy var speech = OpenDiveSpeech(create: { [unowned self] emit in
        let recognizer = FakeSpeech(emit)
        streams.append(recognizer)
        return recognizer
    }, publish: { [unowned self] in events.append(($0, $1, $2)) })
    func talking(_ frames: Int = 30) { speech.feed(Data(repeating: 7, count: frames * 320)) }
    func silence(_ frames: Int) { speech.feed(Data(count: frames * 320)) }
}

@MainActor
final class OpenDiveSpeechTests: XCTestCase {
    func testDictationPreviewKeepsThePrefixAndStopsAfterTheOpeningSeconds() async throws {
        var stream: FakeSpeech?
        var drafts = [String]()
        let preview = DictationPreview(language: "zh-CN", make: { language, emit in
            XCTAssertEqual(language, "zh-CN")
            let decoder = FakeSpeech(emit)
            stream = decoder
            return decoder
        }, publish: { drafts.append($0) })
        let first = Data(repeating: 7, count: 3200)
        preview.feed(first)
        for _ in 0..<20 where stream == nil { await Task.yield() }
        let decoder = try XCTUnwrap(stream)
        XCTAssertEqual(decoder.input.suffix(first.count), first)
        decoder.emit("明天", false)
        XCTAssertEqual(drafts, ["明天"])
        preview.feed(Data(count: 3 * 32_000))
        XCTAssertTrue(decoder.cancelled)
        decoder.emit("过期", false)
        XCTAssertEqual(drafts, ["明天"])
    }
    func testDictationPreviewCannotRestartAfterReleaseDuringModelLookup() async throws {
        var resume: CheckedContinuation<Void, Never>?
        var stream: FakeSpeech?
        let preview = DictationPreview(language: "zh-CN", make: { _, emit in
            let decoder = FakeSpeech(emit)
            stream = decoder
            await withCheckedContinuation { resume = $0 }
            return decoder
        }, publish: { _ in XCTFail("released preview") })
        for _ in 0..<20 where resume == nil { await Task.yield() }
        let ready = try XCTUnwrap(resume)
        let decoder = try XCTUnwrap(stream)
        preview.cancel()
        ready.resume()
        for _ in 0..<20 where !decoder.cancelled { await Task.yield() }
        XCTAssertTrue(decoder.cancelled)
        XCTAssertTrue(decoder.input.isEmpty)
    }
    #if compiler(>=6.2)
    @available(macOS 26.0, *)
    func testHardwareBufferWrapAndOverflow() async throws {
        let buffer = OpenDiveInputBuffer(capacity: 480)
        let input = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let output = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: false))
        let converter = try XCTUnwrap(AVAudioConverter(from: input, to: output))
        let samples = [Float](repeating: 0.25, count: 320)
        XCTAssertNil(try buffer.drain(converter))
        for _ in 0..<3 {
            samples.withUnsafeBufferPointer { buffer.push($0.baseAddress!, count: $0.count) }
            let result = try XCTUnwrap(buffer.drain(converter))
            XCTAssertEqual(result.count, 640)
            XCTAssertTrue(result.withUnsafeBytes { $0.bindMemory(to: Int16.self).allSatisfy { (8190...8194).contains($0) } })
        }
        for _ in 0..<2 { samples.withUnsafeBufferPointer { buffer.push($0.baseAddress!, count: $0.count) } }
        XCTAssertThrowsError(try buffer.drain(converter))
    }
    #endif

    func testEndpointTimingConstants() {
        XCTAssertEqual(OpenDiveSpeech.endpointSilenceMs, 150)
        XCTAssertEqual(OpenDiveSpeech.transcriptStableMs, 150)
    }

    func testQuickFollowupHasSameLookbackWithoutReusingPreviousSpeech() async {
        let f = VoiceFixture()
        f.silence(100)
        f.talking()
        let first = f.streams[0].input
        f.silence(15)
        f.streams[0].emit("打开备忘录", true)
        f.silence(12)
        f.talking()
        XCTAssertEqual(f.streams[1].input, first)
        XCTAssertEqual(f.events.filter { $0.state == "onset" }.map(\.revision), [1, 2])
        f.speech.cancel()
    }

    func testEveryPartialIsForwardedInOrderWithoutDuplicates() async {
        let f = VoiceFixture()
        f.silence(100)
        XCTAssertTrue(f.streams.isEmpty)
        f.talking()
        XCTAssertEqual(f.states, ["onset"])
        let long = String(repeating: "打开备忘录然后", count: 40)
        for text in ["", "打开", "打开", "打开备忘", "打开", "打开", long, long] { f.streams[0].emit(text, false) }
        // "打开" after "打开备忘" would step back to a prefix; it is not a new wording.
        XCTAssertEqual(f.drafts, ["打开", "打开备忘", long])
        XCTAssertEqual(f.states, ["onset", "draft", "draft", "draft"])
        XCTAssertTrue(f.events.allSatisfy { $0.revision == 1 })
        XCTAssertFalse(f.streams[0].done)
        f.speech.cancel()
    }

    func testOversizedPartialFailsClosed() async {
        let f = VoiceFixture()
        f.talking()
        f.streams[0].emit(String(repeating: "a", count: 1000), false)
        XCTAssertEqual(f.events.last?.state, "draft")
        f.streams[0].emit(String(repeating: "a", count: 1001), false)
        XCTAssertEqual(f.events.last?.state, "error")
        XCTAssertTrue(f.streams[0].cancelled)
    }

    func testStableTranscriptEndsAfterShortSilenceForAnySentence() async {
        for value in ["勾选提醒。", "不对，改成月报", "点击提交", "Check mail, no, change it to news.", "在名字输入甲然后点击提交"] {
            let f = VoiceFixture()
            f.talking()
            f.streams[0].emit(value, false)
            f.silence(14)
            XCTAssertFalse(f.streams[0].done, value)
            XCTAssertEqual(f.states, ["onset", "draft"], value)
            f.silence(1)
            XCTAssertTrue(f.streams[0].done, value)
            XCTAssertEqual(f.states, ["onset", "draft", "seal"], value)
            // Silence alone never commits: only the decoder's final text does.
            f.silence(100)
            XCTAssertTrue(f.finals.isEmpty, value)
            f.streams[0].emit(" \(value)\n", true)
            XCTAssertEqual(f.states, ["onset", "draft", "seal", "decoded", "final"], value)
            XCTAssertEqual(f.finals, [value])
            XCTAssertTrue(f.streams[0].cancelled)
            f.streams[0].emit("旧结果", true)
            f.silence(100)
            XCTAssertEqual(f.finals, [value])
        }
    }

    func testFinalArrivingRightAfterSealNeedsNoFurtherSilence() async {
        let f = VoiceFixture()
        f.talking()
        f.silence(15)
        f.streams[0].emit("打开备忘录", true)
        XCTAssertEqual(f.states, ["onset", "seal", "decoded", "final"])
    }

    func testChangingTranscriptDelaysTheEndpointUntilItIsStable() async {
        let f = VoiceFixture()
        f.talking()
        f.silence(10)
        f.streams[0].emit("打开", false)
        f.silence(5)
        XCTAssertFalse(f.streams[0].done)
        f.silence(5)
        f.streams[0].emit("打开备忘录", false)
        f.silence(14)
        XCTAssertFalse(f.streams[0].done)
        XCTAssertFalse(f.states.contains("seal"))
        f.silence(1)
        XCTAssertTrue(f.streams[0].done)
        XCTAssertEqual(f.states, ["onset", "draft", "draft", "seal"])
        f.speech.cancel()
    }

    func testRepeatedIdenticalPartialDoesNotDelayTheEndpoint() async {
        let f = VoiceFixture()
        f.talking()
        f.streams[0].emit("打开", false)
        f.silence(10)
        f.streams[0].emit("打开", false)
        f.silence(5)
        XCTAssertTrue(f.streams[0].done)
        f.speech.cancel()
    }

    func testRecognizerEndpointFinalizesImmediately() async {
        let f = VoiceFixture()
        f.talking()
        f.streams[0].emit("打开备忘录", false)
        f.streams[0].emit("打开备忘录。", true)
        XCTAssertEqual(f.states, ["onset", "draft", "seal", "decoded", "final"])
        XCTAssertEqual(f.finals, ["打开备忘录。"])
        XCTAssertFalse(f.streams[0].done)
        XCTAssertTrue(f.streams[0].cancelled)
        f.talking()
        XCTAssertEqual(f.events.last?.state, "onset")
        XCTAssertEqual(f.events.last?.revision, 2)
        XCTAssertEqual(f.streams.count, 2)
        f.speech.cancel()
    }

    func testPauseShorterThanTheEndpointKeepsOneDecoder() async {
        let f = VoiceFixture()
        f.talking()
        f.silence(14)
        f.talking()
        f.silence(14)
        XCTAssertEqual(f.streams.count, 1)
        XCTAssertFalse(f.streams[0].done)
        XCTAssertEqual(f.streams[0].input.count, (60 + 27 + 14 + 30 + 14) * 320)
        XCTAssertEqual(f.states, ["onset"])
        f.speech.cancel()
    }

    func testSpeechResumingBeforeDecoderFinalReplaysWholeUtteranceAndFencesStaleDecoder() async {
        let f = VoiceFixture()
        f.talking()
        f.silence(15)
        XCTAssertTrue(f.streams[0].done)
        f.silence(60)
        f.talking()
        XCTAssertTrue(f.streams[0].cancelled)
        XCTAssertTrue(f.streams[1].input.starts(with: f.streams[0].input))
        f.streams[0].emit("旧目标", true)
        XCTAssertTrue(f.finals.isEmpty)
        f.silence(15)
        f.streams[1].emit("新目标", true)
        XCTAssertEqual(f.finals, ["新目标"])
        XCTAssertEqual(f.events.filter { $0.state == "onset" }.map(\.revision), [1])
        XCTAssertEqual(f.events.last?.revision, 1)
    }

    func testRedecodeAfterResumedSpeechNeverStepsBackToAPrefix() async {
        let f = VoiceFixture()
        f.talking()
        for text in ["open", "open Google"] { f.streams[0].emit(text, false) }
        f.silence(15)
        XCTAssertTrue(f.streams[0].done)
        XCTAssertEqual(f.states, ["onset", "draft", "draft", "seal"])
        // Speech resumes before the final: the whole phrase is decoded again.
        f.talking()
        XCTAssertEqual(f.streams.count, 2)
        XCTAssertTrue(f.streams[0].cancelled)
        for text in ["", "open", " open ", "open Goo", "open Google", "open Google ", "open Google and", "open Google and search"] {
            f.streams[1].emit(text, false)
        }
        XCTAssertEqual(f.drafts, ["open", "open Google", "open Google ", "open Google and", "open Google and search"])
        for (earlier, later) in zip(f.drafts, f.drafts.dropFirst()) {
            let now = later.trimmingCharacters(in: .whitespaces), sent = earlier.trimmingCharacters(in: .whitespaces)
            XCTAssertFalse(sent.count > now.count && sent.hasPrefix(now), "\(earlier) -> \(later)")
        }
        // The skipped partials still count as the decoder working: no early endpoint.
        f.silence(14)
        XCTAssertFalse(f.streams[1].done)
        f.silence(1)
        XCTAssertTrue(f.streams[1].done)
        // The final is the decoder's word, even when it is shorter than a draft.
        f.streams[1].emit("open Google", true)
        XCTAssertEqual(f.finals, ["open Google"])
        XCTAssertEqual(f.events.last?.state, "final")
        XCTAssertTrue(f.events.allSatisfy { $0.revision == 1 })
    }

    func testDifferentWordingIsStillARevisionAndTheFinalAlwaysArrives() async {
        let f = VoiceFixture()
        f.talking()
        for text in ["open", "open Google", "open", "open Goggle", "open Gog", "open Goggle maps"] { f.streams[0].emit(text, false) }
        XCTAssertEqual(f.drafts, ["open", "open Google", "open Goggle", "open Goggle maps"])
        f.silence(15)
        f.talking()
        // After a re-decode too: a prefix of the last sent text is dropped, another wording is not.
        for text in ["open", "open Goggle", "open Google maps"] { f.streams[1].emit(text, false) }
        XCTAssertEqual(f.drafts, ["open", "open Google", "open Goggle", "open Goggle maps", "open Google maps"])
        f.silence(15)
        f.streams[1].emit("open", true)
        XCTAssertEqual(f.finals, ["open"])
        XCTAssertEqual(f.states.suffix(3), ["seal", "decoded", "final"])
    }

    func testNewUtteranceStartsWithNoMemoryOfTheLastOne() async {
        let f = VoiceFixture()
        f.talking()
        f.streams[0].emit("open Google", false)
        f.silence(15)
        f.streams[0].emit("open Google", true)
        XCTAssertEqual(f.finals, ["open Google"])
        f.silence(12)
        f.talking()
        XCTAssertEqual(f.events.last?.state, "onset")
        XCTAssertEqual(f.events.last?.revision, 2)
        // The same opening words belong to a new sentence now.
        for text in ["open", "open Google", "open"] { f.streams[1].emit(text, false) }
        XCTAssertEqual(f.events.filter { $0.revision == 2 && $0.state == "draft" }.map(\.text), ["open", "open Google"])
        f.speech.cancel()
    }

    func testEmptyUtteranceReportsEmptyInsteadOfFinal() async {
        let f = VoiceFixture()
        f.talking()
        f.silence(15)
        f.streams[0].emit(" \n", true)
        XCTAssertEqual(f.states, ["onset", "seal", "decoded", "empty"])
        XCTAssertEqual(f.events.last?.text, "")
        f.talking()
        XCTAssertEqual(f.events.last?.revision, 2)
        f.speech.cancel()
    }

    func testLateResultAfterStopCannotAct() async {
        let f = VoiceFixture()
        f.talking()
        f.streams[0].emit("打开", false)
        f.silence(15)
        f.speech.cancel()
        let before = f.events.count
        f.streams[0].emit("打开备忘录", false)
        f.streams[0].emit("打开备忘录", true)
        f.talking()
        XCTAssertEqual(f.events.count, before)
        XCTAssertEqual(f.streams.count, 1)
        XCTAssertTrue(f.streams[0].cancelled)
    }

    func testLongRequestUsesOneDecoderAndNeverCommitsAnIncompleteTail() async {
        let f = VoiceFixture()
        f.talking(3200)
        f.silence(42)
        f.streams[0].emit("这是一个很长的完整请求", true)
        XCTAssertEqual(f.finals, ["这是一个很长的完整请求"])
        f.talking(6300)
        XCTAssertEqual(f.events.last?.state, "tooLong")
        XCTAssertTrue(f.streams[1].cancelled)
        f.streams[1].emit("旧目标", true)
        f.silence(41)
        f.talking(80)
        XCTAssertEqual(f.streams.count, 2)
        f.silence(42)
        f.talking()
        f.silence(42)
        f.streams[2].emit("新请求", true)
        XCTAssertEqual(f.finals, ["这是一个很长的完整请求", "新请求"])
        XCTAssertEqual(f.events.last?.revision, 3)
    }

    func testBadAudioAndDecoderErrorFailClosed() async {
        for bad in [true, false] {
            let f = VoiceFixture()
            f.talking()
            f.silence(10)
            if bad { f.speech.feed(Data([1])) } else { f.streams[0].emit(nil, true) }
            XCTAssertEqual(f.events.last?.state, "error")
            f.streams[0].emit("目标", true)
            XCTAssertTrue(f.finals.isEmpty)
        }
    }
}
