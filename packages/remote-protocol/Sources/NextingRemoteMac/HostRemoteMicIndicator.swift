#if os(macOS)
    import AppKit
    import CoreGraphics
    import Foundation
    import NextingRemoteProtocol
    import QuartzCore

    /// Action callbacks routed from `HostRemoteMicIndicator` buttons.
    public struct HostRemoteMicIndicatorHandlers: Sendable {
        public let onMute: @Sendable () -> Void
        public let onDisconnect: @Sendable () -> Void
        public let onSwitchDefaultInput: @Sendable () -> Void
        public let onRestoreDefaultInput: @Sendable () -> Void
        public let onOpenSoundSettings: @Sendable () -> Void

        public init(
            onMute: @escaping @Sendable () -> Void = {},
            onDisconnect: @escaping @Sendable () -> Void = {},
            onSwitchDefaultInput: @escaping @Sendable () -> Void = {},
            onRestoreDefaultInput: @escaping @Sendable () -> Void = {},
            onOpenSoundSettings: @escaping @Sendable () -> Void = {}
        ) {
            self.onMute = onMute
            self.onDisconnect = onDisconnect
            self.onSwitchDefaultInput = onSwitchDefaultInput
            self.onRestoreDefaultInput = onRestoreDefaultInput
            self.onOpenSoundSettings = onOpenSoundSettings
        }
    }

    /// Port implemented by `HostRemoteMicIndicator` so tests can verify
    /// session wiring headlessly without AppKit windows.
    public protocol HostRemoteMicIndicatorPort: Sendable {
        func sync(
            state: HostRemoteMicIndicatorState,
            handlers: HostRemoteMicIndicatorHandlers
        ) async
        func hide() async
    }

    /// Non-activating native macOS floating pill indicating active remote
    /// microphone connection/recording on all Spaces and full-screen apps.
    /// Never steals keyboard focus from the active dictation target and is
    /// excluded from screen capture (`sharingType = .none` + capture exclusion).
    @MainActor
    public final class HostRemoteMicIndicator: HostRemoteMicIndicatorPort {
        static let liveRed = NSColor(srgbRed: 0.82, green: 0.14, blue: 0.18, alpha: 0.96)
        static let standbyDark = NSColor(srgbRed: 28 / 255, green: 28 / 255, blue: 30 / 255, alpha: 0.90)
        static let standbyDot = NSColor(srgbRed: 48 / 255, green: 209 / 255, blue: 88 / 255, alpha: 1)

        private var panel: NSPanel?
        private var barView: HostRemoteMicBarView?
        private var handlers: HostRemoteMicIndicatorHandlers?
        private let preferredLocale: String?

        nonisolated public init(locale: String? = nil) {
            preferredLocale = locale
        }

        private var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
        private var locale: String { preferredLocale ?? HostPrivacyCoverCopy.currentLocale() }

        public func sync(
            state: HostRemoteMicIndicatorState,
            handlers: HostRemoteMicIndicatorHandlers
        ) async {
            let currentLocale = self.locale
            guard let copy = HostRemoteMicIndicatorPolicy.copy(for: state, locale: currentLocale) else {
                await hide()
                return
            }
            self.handlers = handlers

            guard NSApp != nil, let screen = NSScreen.screens.first else {
                return
            }

            let target = HostRemoteMicIndicatorPolicy.barFrame(
                screen: screen.frame,
                visible: screen.visibleFrame,
                for: copy
            )

            if let existingView = barView, let existingPanel = panel {
                existingView.apply(copy, locale: currentLocale, animated: true, reduceMotion: reduceMotion)
                existingPanel.setFrame(target, display: true)
                existingPanel.orderFrontRegardless()
                registerExclusion(for: existingPanel)
                return
            }

            let createdPanel = HostRemoteMicBarPanel(
                contentRect: target,
                styleMask: [.nonactivatingPanel, .borderless],
                backing: .buffered,
                defer: false
            )
            createdPanel.level = .statusBar
            createdPanel.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
            createdPanel.hidesOnDeactivate = false
            createdPanel.isOpaque = false
            createdPanel.backgroundColor = .clear
            createdPanel.hasShadow = true
            createdPanel.isMovable = false
            createdPanel.becomesKeyOnlyIfNeeded = true
            createdPanel.sharingType = .none

            let view = HostRemoteMicBarView(frame: NSRect(origin: .zero, size: target.size))
            view.onAction = { [weak self] action in self?.perform(action) }
            view.apply(copy, locale: currentLocale, animated: false, reduceMotion: reduceMotion)
            createdPanel.contentView = view
            panel = createdPanel
            barView = view

            createdPanel.setFrame(target, display: false)
            createdPanel.alphaValue = 1
            createdPanel.orderFrontRegardless()
            registerExclusion(for: createdPanel)
        }

        public func hide() async {
            if let existingPanel = panel {
                existingPanel.orderOut(nil)
            }
            panel = nil
            barView = nil
            handlers = nil
            HostCaptureExclusionRegistry.shared.set(
                [],
                for: HostCaptureExclusionRegistry.remoteMicIndicatorOwner
            )
        }

        private func perform(_ action: HostRemoteMicIndicatorPolicy.Action) {
            if let event = NSApp.currentEvent?.cgEvent,
                event.getIntegerValueField(.eventSourceUserData) == HostAgentInputMark
            {
                return
            }
            switch action {
            case .switchDefaultInput:
                handlers?.onSwitchDefaultInput()
            case .restoreDefaultInput:
                handlers?.onRestoreDefaultInput()
            case .openSoundSettings:
                handlers?.onOpenSoundSettings()
            case .mute:
                handlers?.onMute()
            case .disconnect:
                handlers?.onDisconnect()
            }
        }

        private func registerExclusion(for panel: NSPanel) {
            let ids: Set<UInt32> = panel.windowNumber > 0 ? [UInt32(panel.windowNumber)] : []
            HostCaptureExclusionRegistry.shared.set(
                ids,
                for: HostCaptureExclusionRegistry.remoteMicIndicatorOwner
            )
        }
    }

    final class HostRemoteMicBarPanel: NSPanel {
        override var canBecomeKey: Bool { false }
        override var canBecomeMain: Bool { false }
    }

    @MainActor
    final class HostRemoteMicBarView: NSView {
        var onAction: ((HostRemoteMicIndicatorPolicy.Action) -> Void)?
        private var currentTint: HostRemoteMicIndicatorPolicy.Tint?
        private var currentLocale: String?
        private var currentActions: [HostRemoteMicIndicatorPolicy.Action] = []
        private let dot = NSView()
        private let title = NSTextField(labelWithString: "")
        private let detail = NSTextField(labelWithString: "")
        private let buttons = NSStackView()

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            wantsLayer = true
            layer?.cornerRadius = 11
            layer?.masksToBounds = true
            dot.wantsLayer = true
            dot.layer?.cornerRadius = 4
            title.font = .systemFont(ofSize: 12.5, weight: .semibold)
            title.lineBreakMode = .byTruncatingTail
            detail.font = .systemFont(ofSize: 12)
            detail.lineBreakMode = .byTruncatingTail
            title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            detail.setContentCompressionResistancePriority(.defaultLow - 1, for: .horizontal)
            buttons.orientation = .horizontal
            buttons.spacing = 6
            buttons.setContentHuggingPriority(.required, for: .horizontal)
            buttons.setContentCompressionResistancePriority(.required, for: .horizontal)

            let row = NSStackView(views: [dot, title, detail, NSView(), buttons])
            row.orientation = .horizontal
            row.alignment = .centerY
            row.spacing = 8
            row.edgeInsets = NSEdgeInsets(top: 0, left: 12, bottom: 0, right: 8)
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

        func apply(
            _ copy: HostRemoteMicIndicatorPolicy.Copy,
            locale: String,
            animated: Bool,
            reduceMotion: Bool
        ) {
            title.stringValue = copy.title
            detail.stringValue = copy.detail
            detail.isHidden = copy.detail.isEmpty
            title.textColor = .white
            detail.textColor = NSColor.white.withAlphaComponent(0.78)

            let isLive = copy.tint == .live
            CATransaction.begin()
            CATransaction.setAnimationDuration(animated ? 0.18 : 0)
            layer?.backgroundColor =
                (isLive ? HostRemoteMicIndicator.liveRed : HostRemoteMicIndicator.standbyDark).cgColor
            dot.layer?.backgroundColor = (isLive ? NSColor.white : HostRemoteMicIndicator.standbyDot).cgColor
            CATransaction.commit()

            dot.layer?.removeAnimation(forKey: "pulse")
            if isLive, !reduceMotion {
                let pulse = CABasicAnimation(keyPath: "opacity")
                pulse.fromValue = 1.0
                pulse.toValue = 0.25
                pulse.duration = 0.9
                pulse.autoreverses = true
                pulse.repeatCount = .infinity
                dot.layer?.add(pulse, forKey: "pulse")
            }

            if currentTint != copy.tint || currentLocale != locale || currentActions != copy.actions {
                buttons.arrangedSubviews.forEach { $0.removeFromSuperview() }
                for action in copy.actions {
                    let button = HostIndicatorButton(
                        title: HostRemoteMicIndicatorPolicy.buttonTitle(action, locale: locale),
                        onAmber: false
                    )
                    button.setContentHuggingPriority(.required, for: .horizontal)
                    button.setContentCompressionResistancePriority(.required, for: .horizontal)
                    let minWidth = max(56, ceil(button.attributedTitle.size().width) + 18)
                    button.widthAnchor.constraint(greaterThanOrEqualToConstant: minWidth).isActive = true
                    button.onPress = { [weak self] in self?.onAction?(action) }
                    buttons.addArrangedSubview(button)
                }
            }
            currentTint = copy.tint
            currentLocale = locale
            currentActions = copy.actions
        }
    }
#endif
