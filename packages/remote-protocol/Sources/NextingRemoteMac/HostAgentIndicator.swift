#if os(macOS)
    import AppKit
    import CoreGraphics
    import Foundation
    import NextingRemoteProtocol
    import QuartzCore

    /// Copy and geometry of the on-screen "being controlled" bar (pure).
    public enum HostAgentIndicatorPolicy {
        public enum Tint: Equatable, Sendable { case dark, amber }
        public enum Action: Equatable, Sendable { case resume, stop }

        public struct Copy: Equatable, Sendable {
            public let title: String
            public let detail: String
            public let tint: Tint
            public let actions: [Action]
        }

        public static let barHeight: CGFloat = 40
        public static let barMaxWidth: CGFloat = 560

        /// AppKit coordinates: centred, just under the menu bar.
        public static func barFrame(screen: CGRect, visible: CGRect) -> CGRect {
            let width = min(barMaxWidth, screen.width - 48)
            return CGRect(x: screen.midX - width / 2, y: visible.maxY - 8 - barHeight, width: width, height: barHeight)
        }

        public static func copy(state: AgentControlState, reason: String, locale: String) -> Copy {
            let label = state.initiator.label
            let source = state.source.name ?? RemoteMacL10n.text(.indicatorOtherComputer, locale: locale)
            switch (state.phase, state.reason) {
            case (.paused, _):
                return Copy(
                    title: RemoteMacL10n.text(.indicatorPaused, locale: locale),
                    detail: "", tint: .amber, actions: [.resume, .stop])
            case (.needs_human, .some(.screenLocked)):
                // While locked the shield hides the bar; after unlocking the person continues here.
                return Copy(
                    title: RemoteMacL10n.text(.indicatorLocked, locale: locale),
                    detail: RemoteMacL10n.text(.indicatorUnlock, locale: locale), tint: .amber, actions: [.resume, .stop])
            case (.needs_human, _):
                return Copy(
                    title: RemoteMacL10n.text(.indicatorPassword, locale: locale),
                    detail: RemoteMacL10n.text(.indicatorNoPasswords, locale: locale),
                    tint: .amber, actions: [.resume, .stop])
            case (.ending, _), (.ended, _):
                return Copy(
                    title: RemoteMacL10n.text(.indicatorStopped, locale: locale, params: ["agent": label]),
                    detail: "", tint: .dark, actions: [])
            default:
                let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
                let from = RemoteMacL10n.text(.indicatorSource, locale: locale, params: ["source": source])
                return Copy(
                    title: RemoteMacL10n.text(.indicatorActive, locale: locale, params: ["agent": label]),
                    detail: trimmed.isEmpty ? from : "\(from) · \(trimmed)", tint: .dark, actions: [.stop])
            }
        }

        public static func copy(state: AgentControlState, reason: String, zh: Bool) -> Copy {
            copy(state: state, reason: reason, locale: NextingLocale.legacyLanguage(chinese: zh))
        }

        public static func buttonTitle(_ action: Action, locale: String) -> String {
            switch action {
            case .resume: RemoteMacL10n.text(.indicatorResume, locale: locale)
            case .stop: RemoteMacL10n.text(.indicatorStop, locale: locale)
            }
        }

        public static func buttonTitle(_ action: Action, zh: Bool) -> String {
            buttonTitle(action, locale: NextingLocale.legacyLanguage(chinese: zh))
        }

        /// AppKit (bottom-left of the primary screen) → CoreGraphics global
        /// points (top-left), the space the frame encoder blocks in.
        public static func globalRect(_ appKit: CGRect, primaryHeight: CGFloat) -> HostRect {
            HostRect(
                x: appKit.minX, y: primaryHeight - appKit.maxY, width: appKit.width, height: appKit.height)
        }
    }

    /// What the coordinator needs from the indicator; lets tests fake AppKit.
    public protocol HostAgentIndicatorPort: Sendable {
        /// false = nothing could be drawn; the session must not start.
        func show(
            state: AgentControlState, reason: String,
            onResume: @escaping @Sendable () -> Void, onStop: @escaping @Sendable () -> Void) async -> Bool
        func update(state: AgentControlState) async
        /// Returns only after the bar and border are gone.
        func hide() async
        /// Areas the Agent may not click, CoreGraphics global points.
        func blockedRects() async -> [HostRect]
    }

    /// Floating bar + orange edge, drawn in the remote-host process and
    /// excluded from every capture (the Agent never sees or clicks it).
    @MainActor
    public final class HostAgentIndicator: HostAgentIndicatorPort {
        static let amber = NSColor(srgbRed: 1, green: 159 / 255, blue: 10 / 255, alpha: 1)
        static let dark = NSColor(srgbRed: 28 / 255, green: 28 / 255, blue: 30 / 255, alpha: 0.92)

        private var bar: NSPanel?
        private var barView: HostAgentBarView?
        private var borders: [NSWindow] = []
        private var reason = ""
        private var onResume: (@Sendable () -> Void)?
        private var onStop: (@Sendable () -> Void)?
        private let preferredLocale: String?

        public init(locale: String? = nil) {
            preferredLocale = locale
        }

        public convenience init(zh: Bool) {
            self.init(locale: NextingLocale.legacyLanguage(chinese: zh))
        }

        private var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
        private var locale: String { preferredLocale ?? HostPrivacyCoverCopy.currentLocale() }

        public func show(
            state: AgentControlState, reason: String,
            onResume: @escaping @Sendable () -> Void, onStop: @escaping @Sendable () -> Void
        ) async -> Bool {
            self.reason = reason
            self.onResume = onResume
            self.onStop = onStop
            guard let screen = NSScreen.screens.first else { return false }
            guard bar == nil else {
                await update(state: state)
                return true
            }
            let target = HostAgentIndicatorPolicy.barFrame(screen: screen.frame, visible: screen.visibleFrame)
            let panel = HostAgentBarPanel(
                contentRect: target, styleMask: [.nonactivatingPanel, .borderless], backing: .buffered, defer: false)
            panel.level = .statusBar
            panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
            panel.hidesOnDeactivate = false
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.hasShadow = true
            panel.isMovable = false
            panel.becomesKeyOnlyIfNeeded = true
            let view = HostAgentBarView(frame: NSRect(origin: .zero, size: target.size))
            view.onAction = { [weak self] action in self?.perform(action) }
            panel.contentView = view
            let locale = self.locale
            let copy = HostAgentIndicatorPolicy.copy(state: state, reason: reason, locale: locale)
            view.apply(copy, locale: locale, animated: false, reduceMotion: reduceMotion)
            bar = panel
            barView = view

            borders = NSScreen.screens.map { Self.makeBorder(screen: $0) }
            for border in borders {
                border.alphaValue = 0
                border.orderFrontRegardless()
            }
            let start = reduceMotion ? target : target.offsetBy(dx: 0, dy: target.height + 16)
            panel.setFrame(start, display: false)
            panel.alphaValue = 0
            panel.orderFrontRegardless()
            registerExclusions()
            await animate(duration: reduceMotion ? 0.2 : 0.4) {
                panel.animator().setFrame(target, display: true)
                panel.animator().alphaValue = 1
            }
            await animate(duration: 0.3) {
                for border in self.borders { border.animator().alphaValue = 1 }
            }
            return true
        }

        public func update(state: AgentControlState) async {
            let locale = self.locale
            let copy = HostAgentIndicatorPolicy.copy(state: state, reason: reason, locale: locale)
            barView?.apply(copy, locale: locale, animated: true, reduceMotion: reduceMotion)
            let alpha: CGFloat = copy.tint == .amber ? 0.8 : 1
            await animate(duration: 0.2) {
                for border in self.borders { border.animator().alphaValue = alpha }
            }
        }

        public func hide() async {
            guard let panel = bar else { return }
            let frame = panel.frame
            await animate(duration: reduceMotion ? 0.2 : 0.4) {
                if !self.reduceMotion { panel.animator().setFrame(frame.offsetBy(dx: 0, dy: frame.height + 16), display: true) }
                panel.animator().alphaValue = 0
                for border in self.borders { border.animator().alphaValue = 0 }
            }
            panel.orderOut(nil)
            borders.forEach { $0.orderOut(nil) }
            borders = []
            bar = nil
            barView = nil
            onResume = nil
            onStop = nil
            HostCaptureExclusionRegistry.shared.set([], for: HostCaptureExclusionRegistry.agentIndicatorOwner)
        }

        public func blockedRects() async -> [HostRect] {
            guard let bar, let primary = NSScreen.screens.first else { return [] }
            return [HostAgentIndicatorPolicy.globalRect(bar.frame.insetBy(dx: -4, dy: -4), primaryHeight: primary.frame.height)]
        }

        private func perform(_ action: HostAgentIndicatorPolicy.Action) {
            // Only a person's click counts; an Agent-injected one is ignored.
            if let event = NSApp.currentEvent?.cgEvent,
                event.getIntegerValueField(.eventSourceUserData) == HostAgentInputMark
            {
                return
            }
            switch action {
            case .resume: onResume?()
            case .stop: onStop?()
            }
        }

        private func registerExclusions() {
            let windows = ([bar].compactMap { $0 } as [NSWindow]) + borders
            let ids = Set(windows.compactMap { $0.windowNumber > 0 ? UInt32($0.windowNumber) : nil })
            HostCaptureExclusionRegistry.shared.set(ids, for: HostCaptureExclusionRegistry.agentIndicatorOwner)
        }

        private func animate(duration: TimeInterval, _ changes: @escaping @MainActor () -> Void) async {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = duration
                    context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                    MainActor.assumeIsolated { changes() }
                } completionHandler: {
                    continuation.resume()
                }
            }
        }

        private static func makeBorder(screen: NSScreen) -> NSWindow {
            let window = NSWindow(contentRect: screen.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.level = NSWindow.Level(rawValue: Int(CGShieldingWindowLevel()) - 2)
            window.ignoresMouseEvents = true
            window.isOpaque = false
            window.backgroundColor = .clear
            window.hasShadow = false
            window.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
            let view = NSView(frame: NSRect(origin: .zero, size: screen.frame.size))
            view.wantsLayer = true
            view.layer?.borderColor = amber.cgColor
            view.layer?.borderWidth = 3
            window.contentView = view
            window.setFrame(screen.frame, display: false)
            return window
        }
    }

    final class HostAgentBarPanel: NSPanel {
        override var canBecomeKey: Bool { false }
        override var canBecomeMain: Bool { false }
    }

    @MainActor
    final class HostAgentBarView: NSView {
        var onAction: ((HostAgentIndicatorPolicy.Action) -> Void)?
        private var buttonLocale: String?
        private let dot = NSView()
        private let title = NSTextField(labelWithString: "")
        private let detail = NSTextField(labelWithString: "")
        private let buttons = NSStackView()
        private var tint: HostAgentIndicatorPolicy.Tint?

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            wantsLayer = true
            layer?.cornerRadius = 12
            layer?.masksToBounds = true
            dot.wantsLayer = true
            dot.layer?.cornerRadius = 4
            title.font = .systemFont(ofSize: 13, weight: .semibold)
            title.lineBreakMode = .byTruncatingTail
            detail.font = .systemFont(ofSize: 12)
            detail.lineBreakMode = .byTruncatingTail
            title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            detail.setContentCompressionResistancePriority(.defaultLow - 1, for: .horizontal)
            buttons.orientation = .horizontal
            buttons.spacing = 6
            let row = NSStackView(views: [dot, title, detail, NSView(), buttons])
            row.orientation = .horizontal
            row.alignment = .centerY
            row.spacing = 8
            row.edgeInsets = NSEdgeInsets(top: 0, left: 14, bottom: 0, right: 8)
            row.translatesAutoresizingMaskIntoConstraints = false
            addSubview(row)
            NSLayoutConstraint.activate([
                row.leadingAnchor.constraint(equalTo: leadingAnchor),
                row.trailingAnchor.constraint(equalTo: trailingAnchor),
                row.topAnchor.constraint(equalTo: topAnchor),
                row.bottomAnchor.constraint(equalTo: bottomAnchor),
                dot.widthAnchor.constraint(equalToConstant: 8),
                dot.heightAnchor.constraint(equalToConstant: 8),
            ])
        }

        required init?(coder: NSCoder) { nil }

        func apply(_ copy: HostAgentIndicatorPolicy.Copy, locale: String, animated: Bool, reduceMotion: Bool) {
            title.stringValue = copy.title
            detail.stringValue = copy.detail
            detail.isHidden = copy.detail.isEmpty
            let amber = copy.tint == .amber
            let ink: NSColor = amber ? NSColor(white: 0.08, alpha: 1) : .white
            title.textColor = ink
            detail.textColor = ink.withAlphaComponent(0.72)
            CATransaction.begin()
            CATransaction.setAnimationDuration(animated ? 0.2 : 0)
            layer?.backgroundColor = (amber ? HostAgentIndicator.amber : HostAgentIndicator.dark).cgColor
            dot.layer?.backgroundColor = (amber ? NSColor(white: 0.08, alpha: 1) : HostAgentIndicator.amber).cgColor
            CATransaction.commit()
            dot.layer?.removeAnimation(forKey: "breathe")
            if !amber, !reduceMotion, copy.actions.contains(.stop) {
                let breathe = CABasicAnimation(keyPath: "opacity")
                breathe.fromValue = 1
                breathe.toValue = 0.35
                breathe.duration = 1.2
                breathe.autoreverses = true
                breathe.repeatCount = .infinity
                dot.layer?.add(breathe, forKey: "breathe")
            }
            if tint != copy.tint || buttonLocale != locale || buttons.arrangedSubviews.count != copy.actions.count {
                buttons.arrangedSubviews.forEach { $0.removeFromSuperview() }
                for action in copy.actions {
                    let button = HostIndicatorButton(
                        title: HostAgentIndicatorPolicy.buttonTitle(action, locale: locale), onAmber: amber)
                    button.onPress = { [weak self] in self?.onAction?(action) }
                    buttons.addArrangedSubview(button)
                }
            }
            tint = copy.tint
            buttonLocale = locale
        }
    }

    /// Hand cursor, hover fill and pressed feedback (desktop pointer contract).
    @MainActor
    final class HostIndicatorButton: NSButton {
        var onPress: (() -> Void)?
        private let onAmber: Bool
        private var hovering = false
        private var pressing = false

        init(title: String, onAmber: Bool) {
            self.onAmber = onAmber
            super.init(frame: .zero)
            isBordered = false
            wantsLayer = true
            layer?.cornerRadius = 7
            let ink: NSColor = onAmber ? NSColor(white: 0.08, alpha: 1) : .white
            attributedTitle = NSAttributedString(
                string: title, attributes: [.foregroundColor: ink, .font: NSFont.systemFont(ofSize: 12, weight: .semibold)])
            target = self
            action = #selector(pressed)
            translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                heightAnchor.constraint(equalToConstant: 28),
                widthAnchor.constraint(greaterThanOrEqualToConstant: 56),
            ])
            refresh()
        }

        required init?(coder: NSCoder) { nil }

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            trackingAreas.forEach(removeTrackingArea)
            addTrackingArea(NSTrackingArea(
                rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect, .cursorUpdate],
                owner: self))
        }

        override func resetCursorRects() {
            guard isEnabled else { return }
            addCursorRect(bounds, cursor: .pointingHand)
        }

        override func cursorUpdate(with event: NSEvent) {
            if isEnabled { NSCursor.pointingHand.set() } else { super.cursorUpdate(with: event) }
        }

        override func mouseEntered(with event: NSEvent) {
            hovering = isEnabled
            refresh()
        }

        override func mouseExited(with event: NSEvent) {
            hovering = false
            pressing = false
            refresh()
        }

        override func mouseDown(with event: NSEvent) {
            guard isEnabled else { return }
            pressing = true
            refresh()
            super.mouseDown(with: event)
            pressing = false
            refresh()
        }

        override var isEnabled: Bool {
            didSet {
                if !isEnabled { hovering = false; pressing = false }
                window?.invalidateCursorRects(for: self)
                refresh()
            }
        }

        @objc private func pressed() { onPress?() }

        private func refresh() {
            let base: CGFloat = onAmber ? 0.10 : 0.14
            let level = pressing ? base * 2.6 : hovering ? base * 1.8 : base
            layer?.backgroundColor = (onAmber ? NSColor.black : NSColor.white).withAlphaComponent(level).cgColor
            layer?.borderWidth = hovering ? 1 : 0
            layer?.borderColor = (onAmber ? NSColor.black : NSColor.white).withAlphaComponent(0.25).cgColor
        }
    }
#endif
