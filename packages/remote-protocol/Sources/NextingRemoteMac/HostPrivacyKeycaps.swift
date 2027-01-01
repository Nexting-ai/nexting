#if os(macOS)
    import AppKit
    import NextingRemoteProtocol
    import SwiftUI

    /// One physical key of a privacy chord, in Apple menu order ⌃⌥⇧⌘ then
    /// the key. The id doubles as the "is held" key for live feedback.
    public struct HostPrivacyKeycap: Equatable, Sendable, Identifiable {
        public let id: String
        public let symbol: String
        /// The word printed on a Mac keycap ("control"); nil for the letter key.
        public let name: String?
    }

    extension HostPrivacyHotkey {
        public var keycaps: [HostPrivacyKeycap] {
            var caps: [HostPrivacyKeycap] = []
            if modifiers.contains(.control) { caps.append(.init(id: "control", symbol: "⌃", name: "control")) }
            if modifiers.contains(.option) { caps.append(.init(id: "option", symbol: "⌥", name: "option")) }
            if modifiers.contains(.shift) { caps.append(.init(id: "shift", symbol: "⇧", name: "shift")) }
            if modifiers.contains(.command) { caps.append(.init(id: "command", symbol: "⌘", name: "command")) }
            caps.append(.init(id: "key", symbol: HostPrivacyKeyNames.name(for: keyCode) ?? "?", name: nil))
            return caps
        }

        /// Keycap ids lit by the keys currently held.
        public static func heldKeycapIDs(modifiers: RemoteKeyModifiers, keyDown: Bool) -> Set<String> {
            var ids = Set<String>()
            if modifiers.contains(.control) { ids.insert("control") }
            if modifiers.contains(.option) { ids.insert("option") }
            if modifiers.contains(.shift) { ids.insert("shift") }
            if modifiers.contains(.command) { ids.insert("command") }
            if keyDown { ids.insert("key") }
            return ids
        }
    }

    extension HostPrivacyHotkey {
        /// A release chord must be acceptable and must not be the ⌃⌥L that enters the mode.
        public var isAcceptableRelease: Bool {
            isAcceptable && self != HostLocalPrivacyEnterHotkey.hotkey
        }

        public static func releaseRejection(locale: String) -> String {
            RemoteMacL10n.text(.privacyInvalidShortcut, locale: locale)
        }

        public static func releaseRejection(chinese: Bool) -> String {
            releaseRejection(locale: NextingLocale.legacyLanguage(chinese: chinese))
        }
    }

    /// Live keycap feedback while the confirmation is open: which caps are
    /// held, and whether a key-down is the chord (confirm) or the chord's
    /// key with the wrong modifiers (say so instead of doing nothing).
    public struct HostPrivacyChordPractice: Sendable {
        public enum Outcome: Equatable, Sendable {
            case none
            case confirm
            case wrongModifiers
        }

        public private(set) var lit: Set<String> = []
        private var keyHeld = false

        public init() {}

        public mutating func reset() {
            keyHeld = false
            lit = []
        }

        public mutating func flagsChanged(_ modifiers: RemoteKeyModifiers, hotkey: HostPrivacyHotkey) {
            light(modifiers, hotkey: hotkey)
        }

        public mutating func keyDown(
            _ keyCode: UInt16, modifiers: RemoteKeyModifiers, isRepeat: Bool, hotkey: HostPrivacyHotkey
        ) -> Outcome {
            if keyCode == hotkey.keyCode { keyHeld = true }
            light(modifiers, hotkey: hotkey)
            guard keyCode == hotkey.keyCode, !isRepeat else { return .none }
            if hotkey.matches(keyCode: keyCode, modifiers: modifiers) { return .confirm }
            return modifiers.isEmpty ? .none : .wrongModifiers
        }

        public mutating func keyUp(_ keyCode: UInt16, modifiers: RemoteKeyModifiers, hotkey: HostPrivacyHotkey) {
            if keyCode == hotkey.keyCode { keyHeld = false }
            light(modifiers, hotkey: hotkey)
        }

        private mutating func light(_ modifiers: RemoteKeyModifiers, hotkey: HostPrivacyHotkey) {
            lit = HostPrivacyHotkey.heldKeycapIDs(modifiers: modifiers, keyDown: keyHeld)
                .intersection(Set(hotkey.keycaps.map(\.id)))
        }
    }

    /// Big keycaps joined by "+". `.light` for windows, `.dark` for the
    /// black privacy cover.
    public struct HostPrivacyKeycapsView: View {
        public enum Style: Sendable { case light, dark }

        let caps: [HostPrivacyKeycap]
        let lit: Set<String>
        let style: Style
        let size: CGFloat

        public init(caps: [HostPrivacyKeycap], lit: Set<String> = [], style: Style, size: CGFloat = 64) {
            self.caps = caps
            self.lit = lit
            self.style = style
            self.size = size
        }

        public var body: some View {
            HStack(spacing: size * 0.16) {
                ForEach(Array(caps.enumerated()), id: \.element.id) { index, cap in
                    if index > 0 {
                        Text("+")
                            .font(.system(size: size * 0.3, weight: .light))
                            .foregroundStyle(style == .dark ? Color.white.opacity(0.5) : Color.secondary)
                    }
                    keycap(cap, pressed: lit.contains(cap.id))
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(caps.map { $0.name ?? $0.symbol }.joined(separator: " + "))
        }

        private func keycap(_ cap: HostPrivacyKeycap, pressed: Bool) -> some View {
            let shape = RoundedRectangle(cornerRadius: size * 0.16, style: .continuous)
            let depth = size * 0.07
            return VStack(spacing: size * 0.02) {
                Text(cap.symbol)
                    .font(.system(size: cap.name == nil ? size * 0.42 : size * 0.36, weight: .medium, design: .rounded))
                if let name = cap.name {
                    Text(name)
                        .font(.system(size: size * 0.15, weight: .medium))
                        .opacity(0.75)
                }
            }
            .foregroundStyle(foreground(pressed: pressed))
            .frame(minWidth: size, minHeight: size)
            .padding(.horizontal, cap.name == nil ? 0 : size * 0.08)
            .background(shape.fill(face(pressed: pressed)))
            .overlay(shape.strokeBorder(border(pressed: pressed), lineWidth: style == .dark ? 1.5 : 1))
            // The key's side: visible at rest, gone when pressed down.
            .background(shape.fill(side).offset(y: pressed ? 0 : depth))
            .offset(y: pressed ? depth : 0)
            .padding(.bottom, depth)
            .animation(.easeOut(duration: 0.09), value: pressed)
        }

        private func foreground(pressed: Bool) -> Color {
            switch style {
            case .light: pressed ? .white : .primary
            case .dark: pressed ? .black : .white
            }
        }

        private func face(pressed: Bool) -> Color {
            switch style {
            case .light: pressed ? .accentColor : Color(nsColor: .controlBackgroundColor)
            case .dark: pressed ? .white : Color(white: 0.09)
            }
        }

        private func border(pressed: Bool) -> Color {
            switch style {
            case .light: pressed ? .accentColor : Color.primary.opacity(0.18)
            case .dark: Color.white.opacity(pressed ? 1 : 0.7)
            }
        }

        private var side: Color {
            style == .dark ? Color(white: 0.32) : Color.primary.opacity(0.16)
        }
    }

    /// Shown centered on every cover when privacy mode starts: the release
    /// chord and a countdown to `end`, when the shield fades it out; the
    /// screen then stays black. One clock (the end date) drives both.
    struct HostLocalPrivacyIntroView: View {
        let hotkey: HostPrivacyHotkey
        let locale: String
        let seconds: Int
        let end: Date

        static func remaining(until end: Date, now: Date, seconds: Int) -> Int {
            min(seconds, max(1, Int(ceil(end.timeIntervalSince(now)))))
        }

        var body: some View {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let remaining = Self.remaining(until: end, now: context.date, seconds: seconds)
                VStack(spacing: 28) {
                    HostPrivacyKeycapsView(caps: hotkey.keycaps, style: .dark, size: 76)
                    Text(RemoteMacL10n.text(.privacyPressKeys, locale: locale))
                        .font(.system(size: 20, weight: .medium))
                        .foregroundStyle(.white)
                    ZStack {
                        Circle().stroke(Color.white.opacity(0.18), lineWidth: 3)
                        Circle()
                            .trim(from: 0, to: CGFloat(remaining) / CGFloat(max(seconds, 1)))
                            .stroke(Color.white, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                            .rotationEffect(.degrees(-90))
                            .animation(.linear(duration: 1), value: remaining)
                        Text("\(remaining)")
                            .font(.system(size: 22, weight: .semibold, design: .rounded).monospacedDigit())
                            .foregroundStyle(.white)
                    }
                    .frame(width: 56, height: 56)
                    Text(RemoteMacL10n.text(.privacyCountdown, locale: locale, params: ["seconds": String(remaining)]))
                        .font(.system(size: 13))
                        .foregroundStyle(Color.white.opacity(0.55))
                }
                .padding(40)
            }
        }
    }

    /// 「键盘鼠标已锁定 · 可在手机上的 Nexting 解除防窥」: shown briefly when
    /// someone types or clicks at a covered Mac. Never names the chord.
    struct HostLocalPrivacyLockedNoticeView: View {
        let title: String
        let detail: String

        var body: some View {
            VStack(spacing: 10) {
                Image(systemName: "lock.fill")
                    .font(.system(size: 26))
                    .foregroundStyle(.white)
                Text(title)
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(.white)
                Text(detail)
                    .font(.system(size: 15))
                    .foregroundStyle(Color.white.opacity(0.7))
            }
            .padding(36)
        }
    }
#endif
