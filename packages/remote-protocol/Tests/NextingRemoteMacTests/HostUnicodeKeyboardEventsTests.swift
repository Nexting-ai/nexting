#if os(macOS)
  import CoreGraphics
  import Testing

  @testable import NextingRemoteMac

  @Suite("HostUnicodeKeyboardEvents")
  struct HostUnicodeKeyboardEventsTests {
    @Test
    func shortTextIsOneChunk() {
      #expect(HostUnicodeKeyboardEvents.chunks("你好世界") == [Array("你好世界".utf16)])
      #expect(HostUnicodeKeyboardEvents.chunks("").isEmpty)
    }

    @Test
    func longTextSplitsWithinLimitAndRoundTrips() {
      let text = String(repeating: "豆包输入法远程控制", count: 7)
      let chunks = HostUnicodeKeyboardEvents.chunks(text)
      #expect(chunks.count > 1)
      #expect(chunks.allSatisfy { $0.count <= HostUnicodeKeyboardEvents.maxUTF16PerEvent })
      #expect(String(decoding: chunks.flatMap { $0 }, as: UTF16.self) == text)
    }

    @Test
    func chunksEndOnGraphemeBoundaries() {
      let text = String(repeating: "a😀", count: 10) + "👨‍👩‍👧"
      let chunks = HostUnicodeKeyboardEvents.chunks(text, maxUTF16: 3)
      let pieces = chunks.map { String(decoding: $0, as: UTF16.self) }
      // Every piece decodes cleanly and is made of whole graphemes.
      #expect(pieces.allSatisfy { !$0.unicodeScalars.contains("\u{FFFD}") })
      #expect(pieces.joined() == text)
      #expect(pieces.map(\.count).reduce(0, +) == text.count)
      #expect(pieces.last == "👨‍👩‍👧")
    }

    @Test
    func postEmitsOneDownUpPairPerChunk() throws {
      let text = String(repeating: "远", count: 45)
      var trace: [String] = []
      var events: [CGEvent] = []
      try HostUnicodeKeyboardEvents.post(
        text,
        source: nil,
        betweenChunks: { trace.append("pause") }
      ) { event in
        events.append(event)
        trace.append(event.type == .keyDown ? "down" : "up")
      }
      #expect(events.count == 6)
      #expect(trace == ["down", "up", "pause", "down", "up", "pause", "down", "up"])
      #expect(events.allSatisfy { $0.flags.isEmpty })

      let downText = events
        .filter { $0.type == .keyDown }
        .map { event -> String in
          var length = 0
          var buffer = [UniChar](repeating: 0, count: HostUnicodeKeyboardEvents.maxUTF16PerEvent + 4)
          event.keyboardGetUnicodeString(
            maxStringLength: buffer.count,
            actualStringLength: &length,
            unicodeString: &buffer
          )
          return String(utf16CodeUnits: buffer, count: length)
        }
        .joined()
      #expect(downText == text)
    }

    @Test
    func singleChunkIncursNoInterChunkPauseAndClearsInheritedFlags() throws {
      var pauses = 0
      var events: [CGEvent] = []
      let source = CGEventSource(stateID: .hidSystemState)
      try HostUnicodeKeyboardEvents.post(
        "你好世界",
        source: source,
        betweenChunks: { pauses += 1 }
      ) { events.append($0) }
      #expect(events.count == 2)
      #expect(pauses == 0)
      #expect(events.allSatisfy { $0.flags.isEmpty })
    }
  }
#endif
