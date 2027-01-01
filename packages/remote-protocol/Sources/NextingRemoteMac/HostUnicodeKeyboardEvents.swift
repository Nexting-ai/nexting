#if os(macOS)
    import CoreGraphics
    import Darwin

    /// Posts text as unicode keyboard events. A single
    /// `keyboardSetUnicodeString` is only read reliably up to 20 UTF-16 units,
    /// so longer text (IME commits, dictation, unlock secrets) goes out in
    /// pieces that end on grapheme boundaries; emoji and combined marks are
    /// never torn apart.
    enum HostUnicodeKeyboardEvents {
        static let maxUTF16PerEvent = 20
        /// Brief pause between consecutive 20-UTF-16 chunks so Electron, terminal,
        /// and IME-backed apps drain each synthetic Unicode key pair without
        /// dropping trailing chunks. Single-chunk text incurs zero delay.
        static let interChunkDelayMicroseconds: UInt32 = 2_000

        static func chunks(
            _ text: String,
            maxUTF16: Int = maxUTF16PerEvent
        ) -> [[UInt16]] {
            var result: [[UInt16]] = []
            var current: [UInt16] = []
            for character in text {
                let units = character.utf16
                if !current.isEmpty, current.count + units.count > maxUTF16 {
                    result.append(current)
                    current = []
                }
                // A grapheme longer than the limit (rare ZWJ sequences) is
                // still posted whole rather than split mid-cluster.
                current.append(contentsOf: units)
            }
            if !current.isEmpty { result.append(current) }
            return result
        }

        static func post(
            _ text: String,
            source: CGEventSource?,
            betweenChunks: () -> Void = { Darwin.usleep(interChunkDelayMicroseconds) },
            deliver: (CGEvent) -> Void
        ) throws {
            let chunks = chunks(text)
            guard !chunks.isEmpty else { throw HostInputError.invalidEvent }
            for (index, chunk) in chunks.enumerated() {
                if index > 0 { betweenChunks() }
                for isDown in [true, false] {
                    guard
                        let event = CGEvent(
                            keyboardEventSource: source,
                            virtualKey: 0,
                            keyDown: isDown
                        )
                    else { throw HostInputError.invalidEvent }
                    // Clear inherited live HID modifier flags so synthetic Unicode
                    // chunks are never swallowed as host shortcuts.
                    event.flags = []
                    event.keyboardSetUnicodeString(
                        stringLength: chunk.count,
                        unicodeString: chunk
                    )
                    deliver(event)
                }
            }
        }
    }
#endif
