// Connection and settings text. The host supplies the available modes and their actions.

extension L10n.Settings {
    static var textSize: String { L10n.isZh ? "聊天字号" : "Chat Text Size" }
    static var appearance: String { L10n.isZh ? "外观" : "Appearance" }
    static var appearanceSystem: String { L10n.isZh ? "跟随系统" : "Follow System" }
    static var appearanceLight: String { L10n.isZh ? "浅色" : "Light" }
    static var appearanceDark: String { L10n.isZh ? "暗色" : "Dark" }
    static var textSizeSmall: String { L10n.isZh ? "小" : "Small" }
    static var textSizeStandard: String { L10n.isZh ? "标准" : "Standard" }
    static var textSizeLarge: String { L10n.isZh ? "大" : "Large" }
    static var textSizeExtraLarge: String { L10n.isZh ? "超大" : "Extra Large" }
    static var textSizePreview: String { L10n.isZh ? "字号预览" : "Preview" }
}

extension L10n.Connection {
    static var retry: String { L10n.isZh ? "重试" : "Retry" }
}

extension L10n.ConnectionMode {
    static var title: String { L10n.isZh ? "连接模式" : "Connection Mode" }

    struct AgentList {
        static var manage: String { L10n.isZh ? "管理" : "Manage" }
        static var done: String { L10n.isZh ? "完成" : "Done" }
        static var order: String { L10n.isZh ? "Agent 显示顺序" : "Agent display order" }
        static var hidden: String { L10n.isZh ? "已隐藏" : "Hidden" }
        static var active: String { L10n.isZh ? "当前连接模式" : "Current connection mode" }
        static var empty: String { L10n.isZh ? "列表为空，可以从下方添加 Agent。" : "The list is empty. Add an Agent from below." }
        static func visibility(_ name: String, hidden: Bool) -> String {
            if hidden { return L10n.isZh ? "显示 \(name)" : "Show \(name)" }
            return L10n.isZh ? "隐藏 \(name)" : "Hide \(name)"
        }
        static func remove(_ name: String) -> String { L10n.isZh ? "移除 \(name)" : "Remove \(name)" }
        static func add(_ name: String) -> String { L10n.isZh ? "添加 \(name)" : "Add \(name)" }
        static func currentMode(_ name: String, removed: Bool) -> String {
            let detail = removed ? (L10n.isZh ? "已从列表移除" : "Removed from the list") : hidden
            return L10n.isZh ? "当前模式 · \(name)（\(detail)）" : "Current mode · \(name) (\(detail))"
        }
    }
}
