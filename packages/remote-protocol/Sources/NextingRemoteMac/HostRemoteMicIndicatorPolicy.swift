#if os(macOS)
    import CoreGraphics
    import Foundation
    import NextingRemoteProtocol

    public struct HostRemoteMicIndicatorState: Equatable, Sendable {
        public let mode: HostRemoteMicIndicatorPolicy.SessionMode
        public let gateState: RemoteMicGateState
        public let controllerName: String
        public let isConnected: Bool
        public let defaultInputNotice: HostRemoteMicIndicatorPolicy.DefaultInputNotice

        public init(
            mode: HostRemoteMicIndicatorPolicy.SessionMode,
            gateState: RemoteMicGateState,
            controllerName: String,
            isConnected: Bool,
            defaultInputNotice: HostRemoteMicIndicatorPolicy.DefaultInputNotice = .none
        ) {
            self.mode = mode
            self.gateState = gateState
            self.controllerName = controllerName
            self.isConnected = isConnected
            self.defaultInputNotice = defaultInputNotice
        }
    }

    /// Pure visibility, copy, and geometry policy for the macOS native
    /// Remote Virtual Microphone floating indicator (`HostRemoteMicIndicator`).
    public enum HostRemoteMicIndicatorPolicy {
        public enum SessionMode: Equatable, Sendable {
            case screen
            case micOnly
        }

        public enum DefaultInputNotice: Equatable, Sendable {
            /// No default-input warning or restore action required.
            case none
            /// Nexting temporarily switched macOS system default input to
            /// `Nexting Mic` (auto-restores when released/muted, or on
            /// manual restore / disconnect when pinned).
            case temporarySwitched
            /// Driver is ready, system default input is not `Nexting Mic`, and
            /// no macOS app is actively consuming `Nexting Mic`.
            case notSystemInput
        }

        public enum Tint: Equatable, Sendable {
            case standby
            case live
        }

        public enum Action: Equatable, Sendable {
            case switchDefaultInput
            case restoreDefaultInput
            case openSoundSettings
            case mute
            case disconnect
        }

        public struct Copy: Equatable, Sendable {
            public let title: String
            public let detail: String
            public let tint: Tint
            public let actions: [Action]

            public init(title: String, detail: String, tint: Tint, actions: [Action]) {
                self.title = title
                self.detail = detail
                self.tint = tint
                self.actions = actions
            }
        }

        public static let barHeight: CGFloat = 36
        public static let barMaxWidth: CGFloat = 460
        public static let barExpandedMaxWidth: CGFloat = 680

        /// AppKit coordinates: centred, just under the menu bar.
        public static func barFrame(screen: CGRect, visible: CGRect) -> CGRect {
            barFrame(screen: screen, visible: visible, maxWidth: barMaxWidth)
        }

        /// Adapts pill width when default-input notice text or extra action
        /// buttons are shown so labels never clip.
        public static func barFrame(screen: CGRect, visible: CGRect, for copy: Copy) -> CGRect {
            let hasDefaultInputAction = copy.actions.contains { action in
                switch action {
                case .switchDefaultInput, .restoreDefaultInput, .openSoundSettings:
                    return true
                case .mute, .disconnect:
                    return false
                }
            }
            let maxWidth = (hasDefaultInputAction || copy.actions.count > 2) ? barExpandedMaxWidth : barMaxWidth
            return barFrame(screen: screen, visible: visible, maxWidth: maxWidth)
        }

        private static func barFrame(screen: CGRect, visible: CGRect, maxWidth: CGFloat) -> CGRect {
            let width = min(maxWidth, max(240, screen.width - 48))
            return CGRect(
                x: screen.midX - width / 2,
                y: visible.maxY - 8 - barHeight,
                width: width,
                height: barHeight
            )
        }

        /// Returns `nil` when the indicator should be hidden:
        /// - Any disconnected / ended session
        /// - A screen remote session while muted and no temporary input switch is active
        public static func copy(
            for state: HostRemoteMicIndicatorState,
            locale: String
        ) -> Copy? {
            guard state.isConnected else { return nil }
            let trimmedName = state.controllerName.trimmingCharacters(in: .whitespacesAndNewlines)
            let controller =
                trimmedName.isEmpty
                ? RemoteMacL10n.text(.indicatorOtherComputer, locale: locale)
                : trimmedName

            let detail: String
            let noticeActions: [Action]
            switch state.defaultInputNotice {
            case .none:
                detail = controller
                noticeActions = []
            case .temporarySwitched:
                detail = text("tempSwitchedDetail", locale: locale)
                noticeActions = [.restoreDefaultInput]
            case .notSystemInput:
                detail = text("notSystemInputDetail", locale: locale)
                noticeActions = [.switchDefaultInput, .openSoundSettings]
            }

            switch (state.mode, state.gateState) {
            case (.screen, .muted):
                guard state.defaultInputNotice == .temporarySwitched else {
                    return nil
                }
                return Copy(
                    title: text("standbyTitle", locale: locale),
                    detail: detail,
                    tint: .standby,
                    actions: [.restoreDefaultInput]
                )
            case (.screen, .streaming):
                return Copy(
                    title: text("liveTitle", locale: locale),
                    detail: detail,
                    tint: .live,
                    actions: noticeActions + [.mute]
                )
            case (.micOnly, .muted):
                return Copy(
                    title: text("standbyTitle", locale: locale),
                    detail: detail,
                    tint: .standby,
                    actions: noticeActions + [.disconnect]
                )
            case (.micOnly, .streaming):
                return Copy(
                    title: text("liveTitle", locale: locale),
                    detail: detail,
                    tint: .live,
                    actions: noticeActions + [.mute, .disconnect]
                )
            }
        }

        public static func buttonTitle(_ action: Action, locale: String) -> String {
            switch action {
            case .switchDefaultInput:
                return text("switchDefaultInput", locale: locale)
            case .restoreDefaultInput:
                return text("restoreDefaultInput", locale: locale)
            case .openSoundSettings:
                return text("openSoundSettings", locale: locale)
            case .mute:
                return text("mute", locale: locale)
            case .disconnect:
                return text("disconnect", locale: locale)
            }
        }

        private static func text(_ key: String, locale: String) -> String {
            catalog.text(key, locale: locale, params: [:])
        }

        private static let catalog = NextingStringCatalog([
            "en": [
                "liveTitle": "Nexting Mic · Live",
                "standbyTitle": "Nexting Mic · Connected",
                "tempSwitchedDetail": "Temporarily set as input (auto-restores when muted)",
                "notSystemInputDetail": "Not set as system input",
                "switchDefaultInput": "Switch Temporarily",
                "restoreDefaultInput": "Restore Mic",
                "openSoundSettings": "Sound Settings",
                "mute": "Mute",
                "disconnect": "Disconnect",
            ],
            "zh-Hans": [
                "liveTitle": "Nexting Mic · 收音中",
                "standbyTitle": "Nexting Mic · 已连接",
                "tempSwitchedDetail": "已临时设为输入（松开/闭麦自动恢复）",
                "notSystemInputDetail": "未设为系统输入",
                "switchDefaultInput": "临时切换",
                "restoreDefaultInput": "恢复原麦",
                "openSoundSettings": "声音设置",
                "mute": "静音",
                "disconnect": "断开",
            ],
            "zh-Hant": [
                "liveTitle": "Nexting Mic · 收音中",
                "standbyTitle": "Nexting Mic · 已連線",
                "tempSwitchedDetail": "已暫時設為輸入（放開/靜音自動恢復）",
                "notSystemInputDetail": "未設為系統輸入",
                "switchDefaultInput": "暫時切換",
                "restoreDefaultInput": "恢復原麥",
                "openSoundSettings": "聲音設定",
                "mute": "靜音",
                "disconnect": "中斷連線",
            ],
            "de": [
                "liveTitle": "Nexting Mic · Live",
                "standbyTitle": "Nexting Mic · Verbunden",
                "tempSwitchedDetail": "Temporär als Eingabe (stellt bei Stumm wieder her)",
                "notSystemInputDetail": "Nicht als Systemeingabe gewählt",
                "switchDefaultInput": "Temporär wechseln",
                "restoreDefaultInput": "Wiederherstellen",
                "openSoundSettings": "Toneinstellungen",
                "mute": "Stumm",
                "disconnect": "Trennen",
            ],
            "fr": [
                "liveTitle": "Nexting Mic · En direct",
                "standbyTitle": "Nexting Mic · Connecté",
                "tempSwitchedDetail": "Entrée temporaire (restaurée dès la coupure)",
                "notSystemInputDetail": "Non définie comme entrée système",
                "switchDefaultInput": "Basculer",
                "restoreDefaultInput": "Restaurer",
                "openSoundSettings": "Réglages Son",
                "mute": "Couper",
                "disconnect": "Déconnecter",
            ],
            "es": [
                "liveTitle": "Nexting Mic · En vivo",
                "standbyTitle": "Nexting Mic · Conectado",
                "tempSwitchedDetail": "Entrada temporal (se restaura al silenciar)",
                "notSystemInputDetail": "No configurada como entrada del sistema",
                "switchDefaultInput": "Cambiar ahora",
                "restoreDefaultInput": "Restaurar",
                "openSoundSettings": "Ajustes de sonido",
                "mute": "Silenciar",
                "disconnect": "Desconectar",
            ],
            "ru": [
                "liveTitle": "Nexting Mic · В эфире",
                "standbyTitle": "Nexting Mic · Подключено",
                "tempSwitchedDetail": "Временный вход (вернётся при выкл. микрофона)",
                "notSystemInputDetail": "Не выбрано системным входом",
                "switchDefaultInput": "Переключить",
                "restoreDefaultInput": "Восстановить",
                "openSoundSettings": "Настройки звука",
                "mute": "Выкл. звук",
                "disconnect": "Отключить",
            ],
            "ja": [
                "liveTitle": "Nexting Mic · 収音中",
                "standbyTitle": "Nexting Mic · 接続済み",
                "tempSwitchedDetail": "一時的に入力に設定中（ミュート時に自動復元）",
                "notSystemInputDetail": "システム入力に未設定",
                "switchDefaultInput": "一時切替",
                "restoreDefaultInput": "元に戻す",
                "openSoundSettings": "サウンド設定",
                "mute": "ミュート",
                "disconnect": "切断",
            ],
            "ko": [
                "liveTitle": "Nexting Mic · 수음 중",
                "standbyTitle": "Nexting Mic · 연결됨",
                "tempSwitchedDetail": "임시 입력으로 설정됨 (음소거 시 자동 복원)",
                "notSystemInputDetail": "시스템 입력으로 미설정",
                "switchDefaultInput": "임시 전환",
                "restoreDefaultInput": "원래 마이크",
                "openSoundSettings": "사운드 설정",
                "mute": "음소거",
                "disconnect": "연결 해제",
            ],
        ])
    }
#endif
