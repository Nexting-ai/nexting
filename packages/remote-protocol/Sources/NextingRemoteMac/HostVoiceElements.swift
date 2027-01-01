#if os(macOS)
    import AppKit
    import ApplicationServices
    import Foundation
    import NextingRemoteProtocol

    /// One accessibility node as read from the system, in global display points
    /// (top-left origin). Never carries the value of a text input.
    public struct HostVoiceRawElement: Equatable, Sendable {
        public var role: String
        public var subrole: String
        public var title: String
        public var description: String
        public var placeholder: String
        public var help: String
        /// Read for buttons, links and menu items only.
        public var value: String
        public var frame: HostRect
        public var enabled: Bool
        public var focused: Bool
        public var protected: Bool
        public var inTabGroup: Bool
        public var hasPress: Bool

        public init(
            role: String, subrole: String = "", title: String = "", description: String = "", placeholder: String = "",
            help: String = "", value: String = "", frame: HostRect, enabled: Bool = true, focused: Bool = false,
            protected: Bool = false, inTabGroup: Bool = false, hasPress: Bool = false
        ) {
            self.role = role
            self.subrole = subrole
            self.title = title
            self.description = description
            self.placeholder = placeholder
            self.help = help
            self.value = value
            self.frame = frame
            self.enabled = enabled
            self.focused = focused
            self.protected = protected
            self.inTabGroup = inTabGroup
            self.hasPress = hasPress
        }
    }

    public struct HostVoiceApp: Equatable, Sendable {
        public let name: String
        public let bundleId: String

        public init(name: String, bundleId: String) {
            self.name = name
            self.bundleId = bundleId
        }

        var object: [String: Any] { ["name": name, "bundleId": bundleId] }
    }

    /// What the frontmost application offers to press or type into.
    public struct HostVoiceScreen: Equatable, Sendable {
        public var app: HostVoiceApp?
        public var elements: [HostVoiceRawElement]

        public init(app: HostVoiceApp? = nil, elements: [HostVoiceRawElement] = []) {
            self.app = app
            self.elements = elements
        }
    }

    /// An element in the picture pixels of one frame.
    public struct HostVoiceElement: Equatable, Sendable {
        public let role: String
        public let label: String
        public let x: Double
        public let y: Double
        public let width: Double
        public let height: Double
        public let focused: Bool

        var object: [String: Any] {
            var fields: [String: Any] = ["role": role, "label": label, "x": x, "y": y, "width": width, "height": height]
            if focused { fields["focused"] = true }
            return fields
        }
    }

    public enum HostVoiceElements {
        public static let maximumElements = 120
        public static let maximumDepth = 14
        public static let maximumLabel = 60

        private static let roles: Set<String> = [
            "AXButton", "AXPopUpButton", "AXMenuButton", "AXCheckBox", "AXRadioButton", "AXLink", "AXTextField",
            "AXTextArea", "AXComboBox", "AXSlider", "AXMenuItem", "AXMenuBarItem", "AXDisclosureTriangle",
        ]
        private static let valueLabelled: Set<String> = ["AXButton", "AXPopUpButton", "AXMenuButton", "AXLink", "AXMenuItem"]

        static func isSecure(_ raw: HostVoiceRawElement) -> Bool {
            raw.protected || raw.role == "AXSecureTextField" || raw.subrole == "AXSecureTextField"
        }

        /// The name the model sees, or nil when the node is not something to act on.
        public static func role(_ raw: HostVoiceRawElement) -> String? {
            if raw.role == "AXSecureTextField" || raw.subrole == "AXSecureTextField" { return "SecureTextField" }
            if raw.role == "AXCell" || raw.role == "AXRow" { return raw.hasPress ? String(raw.role.dropFirst(2)) : nil }
            guard roles.contains(raw.role) else { return nil }
            switch raw.subrole {
            case "AXSearchField": return "SearchField"
            case "AXSwitch": return "Switch"
            case "AXTabButton": return "Tab"
            default: break
            }
            if raw.role == "AXRadioButton", raw.inTabGroup { return "Tab" }
            return String(raw.role.dropFirst(2))
        }

        /// A protected field contributes nothing; a text input never contributes its value.
        public static func label(_ raw: HostVoiceRawElement) -> String {
            guard !isSecure(raw) else { return "" }
            for candidate in [raw.title, raw.description, raw.placeholder, raw.help] {
                let text = clean(candidate)
                if !text.isEmpty { return String(text.prefix(maximumLabel)) }
            }
            guard valueLabelled.contains(raw.role) else { return "" }
            let value = clean(raw.value)
            return value.count <= maximumLabel ? value : ""
        }

        static func clean(_ text: String) -> String {
            let scalars = text.unicodeScalars.map { CharacterSet.controlCharacters.contains($0) ? " " : Character($0) }
            return String(scalars).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        }

        /// Enabled, of a listed kind, and at least partly on the display.
        public static func accepts(_ raw: HostVoiceRawElement, display: HostDisplayGeometry) -> Bool {
            raw.enabled && role(raw) != nil && raw.frame.width > 0 && raw.frame.height > 0
                && raw.frame.intersection(display.framePoints) != nil
        }

        /// Global points → picture pixels of a frame `width` × `height`, clipped to the
        /// picture. `blocked` is in picture pixels; an element centred there is left out.
        public static func project(
            _ raw: [HostVoiceRawElement], display: HostDisplayGeometry, pointsPerPixel: Double, width: Int, height: Int,
            blocked: [HostRect]
        ) -> [HostVoiceElement] {
            guard pointsPerPixel > 0, pointsPerPixel.isFinite else { return [] }
            let picture = HostRect(x: 0, y: 0, width: Double(width), height: Double(height))
            let origin = display.framePoints
            var result: [HostVoiceElement] = []
            for element in raw where accepts(element, display: display) {
                guard result.count < maximumElements else { break }
                guard let name = role(element),
                    let rect = HostRect(
                        x: (element.frame.x - origin.x) / pointsPerPixel, y: (element.frame.y - origin.y) / pointsPerPixel,
                        width: element.frame.width / pointsPerPixel, height: element.frame.height / pointsPerPixel
                    ).intersection(picture)
                else { continue }
                let centerX = rect.x + rect.width / 2
                let centerY = rect.y + rect.height / 2
                if blocked.contains(where: { $0.contains(x: centerX, y: centerY) }) { continue }
                result.append(
                    HostVoiceElement(
                        role: name, label: label(element), x: tenth(rect.x), y: tenth(rect.y), width: tenth(rect.width),
                        height: tenth(rect.height), focused: element.focused))
            }
            return result
        }

        private static func tenth(_ value: Double) -> Double { (value * 10).rounded() / 10 }
    }

    /// Read-only accessibility walk of the frontmost application. Never presses,
    /// focuses, raises or types; a slow or silent application yields what was read.
    public enum HostVoiceScreenReader {
        static let budget: TimeInterval = 0.15
        static let messagingTimeout: Float = 0.1
        static let maximumVisited = 1_500
        static let ownBundle = RemoteProductIdentity.desktopBundleIdentifier
        static let ownPanelTitle = "Nexting OpenSkydive"

        public static let live: @Sendable (HostDisplayGeometry) async -> HostVoiceScreen = { display in
            // Accessibility calls block on the other process; keep them off the coordinator.
            await Task.detached { read(display: display) }.value
        }

        private static let attributes = [
            "AXRole", "AXSubrole", "AXEnabled", "AXPosition", "AXSize", "AXFocused", "AXProtectedContent", "AXTitle",
            "AXDescription", "AXPlaceholderValue", "AXHelp", "AXSelected", "AXChildren",
        ]
        /// Controls whose children add nothing the model can aim at.
        private static let leaves: Set<String> = [
            "AXButton", "AXPopUpButton", "AXMenuButton", "AXCheckBox", "AXRadioButton", "AXLink", "AXTextField",
            "AXTextArea", "AXComboBox", "AXSlider", "AXMenuItem", "AXDisclosureTriangle", "AXSecureTextField",
            "AXStaticText", "AXImage",
        ]

        private struct Node {
            var raw: HostVoiceRawElement
            var selected: Bool
            var children: [AXUIElement]
        }

        static func read(display: HostDisplayGeometry) -> HostVoiceScreen {
            guard let app = NSWorkspace.shared.frontmostApplication, !app.isTerminated else { return HostVoiceScreen() }
            let bundle = app.bundleIdentifier ?? ""
            var screen = HostVoiceScreen(app: HostVoiceApp(name: app.localizedName ?? "", bundleId: bundle))
            let deadline = ProcessInfo.processInfo.systemUptime + budget
            let root = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(root, messagingTimeout)

            // The menu bar is a handful of calls; read it first so a huge window cannot starve it.
            var menu: [HostVoiceRawElement] = []
            var pending: [(AXUIElement, Int, Bool)] = []
            if let bar = element(root, "AXMenuBar") {
                for item in children(bar).prefix(40) where ProcessInfo.processInfo.systemUptime <= deadline {
                    guard let node = node(item, inTabGroup: false) else { continue }
                    if HostVoiceElements.accepts(node.raw, display: display) { menu.append(node.raw) }
                    // An open menu is on screen; a closed one is not.
                    if node.selected {
                        for child in node.children.prefix(4) { pending.append((child, 1, false)) }
                    }
                }
            }
            let window = [element(root, "AXFocusedWindow"), element(root, "AXMainWindow")].compactMap { $0 }
                .first { !(bundle == ownBundle && string($0, "AXTitle") == ownPanelTitle) }
            if let window { pending.insert((window, 0, false), at: 0) }

            let limit = HostVoiceElements.maximumElements - menu.count
            var found: [HostVoiceRawElement] = []
            var index = 0
            while index < pending.count, index < maximumVisited, found.count < limit,
                ProcessInfo.processInfo.systemUptime <= deadline
            {
                let (ax, depth, inTabGroup) = pending[index]
                index += 1
                guard var node = node(ax, inTabGroup: inTabGroup) else { continue }
                if ["AXCell", "AXRow"].contains(node.raw.role), node.raw.enabled {
                    node.raw.hasPress = actions(ax).contains("AXPress")
                }
                if HostVoiceElements.accepts(node.raw, display: display) { found.append(node.raw) }
                guard depth < HostVoiceElements.maximumDepth, !leaves.contains(node.raw.role),
                    !HostVoiceElements.isSecure(node.raw)
                else { continue }
                let tabs = node.raw.role == "AXTabGroup"
                for child in node.children.prefix(200) { pending.append((child, depth + 1, tabs)) }
            }
            screen.elements = found + menu
            return screen
        }

        private static func node(_ ax: AXUIElement, inTabGroup: Bool) -> Node? {
            AXUIElementSetMessagingTimeout(ax, messagingTimeout)
            var values: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(ax, attributes as CFArray, [], &values) == .success,
                let list = values as? [Any], list.count == attributes.count,
                let role = list[0] as? String, !role.isEmpty
            else { return nil }
            func text(_ index: Int) -> String { (list[index] as? String).map { String($0.prefix(400)) } ?? "" }
            var point = CGPoint.zero
            var size = CGSize.zero
            let position = list[3] as AnyObject
            let extent = list[4] as AnyObject
            if CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(extent) == AXValueGetTypeID() {
                AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &point)
                AXValueGetValue(unsafeDowncast(extent, to: AXValue.self), .cgSize, &size)
            }
            var raw = HostVoiceRawElement(
                role: role, subrole: text(1),
                frame: HostRect(x: point.x, y: point.y, width: size.width, height: size.height),
                enabled: (list[2] as? Bool) ?? true, focused: (list[5] as? Bool) ?? false,
                protected: (list[6] as? Bool) ?? false, inTabGroup: inTabGroup)
            // Nothing a protected field says leaves this function.
            if !HostVoiceElements.isSecure(raw) {
                raw.title = text(7)
                raw.description = text(8)
                raw.placeholder = text(9)
                raw.help = text(10)
                if raw.title.isEmpty, raw.description.isEmpty, ["AXButton", "AXPopUpButton", "AXMenuButton", "AXLink", "AXMenuItem"].contains(role) {
                    raw.value = string(ax, "AXValue")
                }
            }
            return Node(raw: raw, selected: (list[11] as? Bool) ?? false, children: list[12] as? [AXUIElement] ?? [])
        }

        private static func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
            var value: CFTypeRef?
            return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
        }

        private static func string(_ element: AXUIElement, _ name: String) -> String {
            (attribute(element, name) as? String).map { String($0.prefix(400)) } ?? ""
        }

        private static func element(_ parent: AXUIElement, _ name: String) -> AXUIElement? {
            guard let value = attribute(parent, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
            let element = unsafeDowncast(value, to: AXUIElement.self)
            AXUIElementSetMessagingTimeout(element, messagingTimeout)
            return element
        }

        private static func children(_ element: AXUIElement) -> [AXUIElement] {
            attribute(element, "AXChildren") as? [AXUIElement] ?? []
        }

        private static func actions(_ element: AXUIElement) -> [String] {
            var value: CFArray?
            guard AXUIElementCopyActionNames(element, &value) == .success else { return [] }
            return value as? [String] ?? []
        }
    }
#endif
