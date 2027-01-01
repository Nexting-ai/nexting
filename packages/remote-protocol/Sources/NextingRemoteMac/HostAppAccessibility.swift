#if os(macOS)
import AppKit
import ApplicationServices
import Foundation
import CryptoKit

/// Accessibility-only adapter. Never activates, raises, focuses, posts events,
/// moves the pointer, changes the clipboard, or selects another browser tab.
@MainActor
public final class HostAppAccessibility: HostAppControlBackend {
    private static let browsers: Set<String> = ["com.apple.Safari", "com.google.Chrome", "com.google.Chrome.canary", "org.chromium.Chromium", "com.microsoft.edgemac", "com.brave.Browser", "company.thebrowser.Browser", "com.operasoftware.Opera"]
    private static let allowedActions: Set<String> = ["AXPress", "AXIncrement", "AXDecrement", "AXShowMenu", "AXConfirm", "AXCancel"]
    private final class Target: HostAppControlTarget {
        let id = UUID().uuidString
        let app: NSRunningApplication
        let launchDate: Date?
        let root: AXUIElement
        let window: AXUIElement?
        let kind: String
        let url: String?
        let title: String
        init(app: NSRunningApplication, root: AXUIElement, window: AXUIElement?, kind: String, title: String, url: String?) {
            self.app = app; launchDate = app.launchDate; self.root = root; self.window = window
            self.kind = kind; self.title = title; self.url = url
        }
        var metadata: [String: Any] {
            var fields: [String: Any] = ["targetId": id, "kind": kind, "app": app.localizedName ?? "", "bundleId": app.bundleIdentifier ?? "", "pid": app.processIdentifier, "title": title, "driver": "macos_accessibility", "globalInput": false]
            if let url { fields["url"] = url }
            if kind == "tab" { fields["limitation"] = "Exposed web area only; navigation or tab switching requires discovering and binding a fresh target." }
            return fields
        }
    }
    private struct Element {
        let ax: AXUIElement
        let signature: [String: String]
        let actions: [String]
        let settable: Bool
        let scope: [(AXUIElement, String)]
    }
    private final class Observation: HostAppControlObservation {
        let elements: [String: Element]
        /// Every observed node, for target-side postcondition reads only (never for actions).
        let readable: [String: AXUIElement]
        init(fields: [String: Any], elements: [String: Element], readable: [String: AXUIElement]) {
            self.elements = elements; self.readable = readable; super.init(fields: fields)
        }
    }
    private let browserIdentifiers: Set<String>
    public init(browserBundleIdentifiers: Set<String>? = nil) { browserIdentifiers = browserBundleIdentifiers ?? Self.browsers }

    public func targets(app filter: String?) throws -> [any HostAppControlTarget] {
        guard AXIsProcessTrusted() else { throw HostAppControlError("accessibility_permission_required") }
        var result: [any HostAppControlTarget] = []
        let deadline = ProcessInfo.processInfo.systemUptime + 4
        for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular && !app.isTerminated {
            if result.count >= 240 || ProcessInfo.processInfo.systemUptime > deadline { break }
            if let filter, ![app.bundleIdentifier ?? "", app.localizedName ?? "", String(app.processIdentifier)].contains(filter) { continue }
            let root = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(root, 0.15)
            result.append(Target(app: app, root: root, window: nil, kind: "app", title: app.localizedName ?? "", url: nil))
            guard filter != nil else { continue }
            for window in children(root, "AXWindows").prefix(16) {
                let title = string(window, "AXTitle")
                result.append(Target(app: app, root: window, window: window, kind: "window", title: title, url: nil))
                if browserIdentifiers.contains(app.bundleIdentifier ?? "") {
                    for web in webAreas(window, deadline: deadline) {
                        result.append(Target(app: app, root: web, window: window, kind: "tab", title: string(web, "AXTitle"), url: string(web, "AXURL")))
                    }
                }
                if result.count >= 240 || ProcessInfo.processInfo.systemUptime > deadline { break }
            }
        }
        return result
    }

    public func validate(_ target: any HostAppControlTarget) -> Bool {
        guard AXIsProcessTrusted(), let target = target as? Target,
              !target.app.isTerminated,
              let live = NSRunningApplication(processIdentifier: target.app.processIdentifier),
              live.launchDate == target.launchDate, live.bundleURL == target.app.bundleURL,
              live.executableURL == target.app.executableURL,
              !string(target.root, "AXRole").isEmpty else { return false }
        if let window = target.window {
            let appRoot = AXUIElementCreateApplication(live.processIdentifier)
            AXUIElementSetMessagingTimeout(appRoot, 0.15)
            guard children(appRoot, "AXWindows").contains(where: { CFEqual($0, window) }) else { return false }
            if target.kind == "tab" {
                guard string(target.root, "AXURL") == target.url,
                      descendant(target.root, of: window),
                      webAreas(window, deadline: ProcessInfo.processInfo.systemUptime + 1).contains(where: { CFEqual($0, target.root) }) else { return false }
            }
        }
        return true
    }

    public func observe(_ target: any HostAppControlTarget, screenshot: Bool, maxEdge: Int, query: String? = nil) throws -> HostAppControlObservation {
        guard let target = target as? Target, validate(target) else { throw HostAppControlError("target_changed") }
        let deadline = ProcessInfo.processInfo.systemUptime + 2
        var pending: [(AXUIElement, Int)] = [(target.root, 0)], nodes: [[String: Any]] = []
        var elements: [String: Element] = [:], readable: [String: AXUIElement] = [:], seen: [AXUIElement] = []
        while let (ax, depth) = pending.popLast(), nodes.count < 400, seen.count < 2000, ProcessInfo.processInfo.systemUptime <= deadline {
            if depth > 20 || seen.contains(where: { CFEqual($0, ax) }) { continue }
            seen.append(ax)
            let role = string(ax, "AXRole")
            if role.isEmpty { continue }
            let id = UUID().uuidString
            let secure = isSecure(ax)
            let sig = signature(ax, secure: secure)
            if !secure { for child in children(ax).prefix(400).reversed() { pending.append((child, depth + 1)) } }
            if let query, !query.isEmpty, ![role, sig["AXTitle"] ?? "", sig["AXDescription"] ?? "", sig["AXValue"] ?? ""].contains(where: { $0.localizedCaseInsensitiveContains(query) }) { continue }
            let available = secure ? [] : actions(ax).filter { Self.allowedActions.contains($0) }
            var canSet: DarwinBoolean = false
            let settable = !secure && !isWebContent(ax) && AXUIElementIsAttributeSettable(ax, "AXValue" as CFString, &canSet) == .success && canSet.boolValue && ["AXTextField", "AXTextArea", "AXComboBox"].contains(role)
            if (!available.isEmpty || settable), let scope = scopeStamps(ax, root: target.root) {
                elements[id] = Element(ax: ax, signature: sig, actions: available, settable: settable, scope: scope)
            }
            var node: [String: Any] = ["elementId": id, "depth": depth, "role": role, "title": sig["AXTitle"] ?? "", "description": sig["AXDescription"] ?? "", "value": secure ? "[protected]" : sig["AXValue"] ?? "", "actions": available, "settable": settable, "enabled": (attribute(ax, "AXEnabled") as? Bool) ?? true]
            if let r = bounds(ax) { node["bounds"] = ["x": r.minX, "y": r.minY, "width": r.width, "height": r.height] }
            nodes.append(node)
            readable[id] = ax
        }
        var fields: [String: Any] = ["elements": nodes, "truncated": !pending.isEmpty, "backgroundInput": "accessibility_only", "capturedAt": Int64(Date().timeIntervalSince1970 * 1000)]
        if screenshot { fields.merge(windowImage(target, maxEdge: maxEdge)) { _, new in new } }
        guard validate(target) else { throw HostAppControlError("target_changed") }
        return Observation(fields: fields, elements: elements, readable: readable)
    }

    public func apply(_ action: [String: Any], target: any HostAppControlTarget, observation: HostAppControlObservation) throws -> [String: Any] {
        guard let target = target as? Target, let observation = observation as? Observation,
              validate(target) else { throw HostAppControlError("target_changed") }
        guard let id = action["elementId"] as? String, let element = observation.elements[id] else { throw HostAppControlError("element_not_observed") }
        guard descendant(element.ax, of: target.root), !isSecure(element.ax),
              signature(element.ax, secure: false) == element.signature,
              let scope = scopeStamps(element.ax, root: target.root), scope.count == element.scope.count,
              zip(scope, element.scope).allSatisfy({ CFEqual($0.0, $1.0) && $0.1 == $1.1 }) else { throw HostAppControlError("element_changed") }
        guard (attribute(element.ax, "AXEnabled") as? Bool) != false else { throw HostAppControlError("element_disabled") }
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let status: AXError
        switch action["kind"] as? String {
        case "press":
            let name = action["action"] as? String ?? "AXPress"
            guard Self.allowedActions.contains(name), element.actions.contains(name), actions(element.ax).contains(name) else { throw HostAppControlError("background_action_unsupported") }
            status = AXUIElementPerformAction(element.ax, name as CFString)
        case "set_value":
            guard element.settable, let value = action["value"] as? String, value.count <= 16_384 else { throw HostAppControlError("background_action_unsupported") }
            var settable: DarwinBoolean = false
            guard AXUIElementIsAttributeSettable(element.ax, "AXValue" as CFString, &settable) == .success, settable.boolValue else { throw HostAppControlError("background_action_unsupported") }
            status = AXUIElementSetAttributeValue(element.ax, "AXValue" as CFString, value as CFString)
        default: throw HostAppControlError("background_action_required")
        }
        // cannotComplete can mean delivery occurred but the reply was lost; never retry it.
        guard status == .success else { throw HostAppControlError(status == .cannotComplete ? "result_unknown" : "background_action_unsupported") }
        return ["applied": 1, "delivery": "accessibility", "focusChanged": front != NSWorkspace.shared.frontmostApplication?.processIdentifier, "verificationRequired": true]
    }

    public func evaluate(_ expect: HostAppExpect, target: any HostAppControlTarget, observation: HostAppControlObservation) -> HostAppExpectReading {
        guard let target = target as? Target, validate(target) else { return .unknown }
        var element: AXUIElement?
        if let id = expect.elementId {
            guard let observation = observation as? Observation, let ax = observation.readable[id] else { return .unknown }
            // An element that left the bound root or lost its role no longer exists.
            if descendant(ax, of: target.root), !string(ax, "AXRole").isEmpty { element = ax }
        } else if let query = expect.query {
            element = find(query, under: target.root)
        }
        guard let element else {
            switch (expect.field, expect.match) {
            case (_, .absent): return .met
            case (.exists, .equals(let flag)): return flag == "false" ? .met : .notMet
            default: return .notMet
            }
        }
        let current: String
        switch expect.field {
        case .exists: current = "true"
        case .title: current = string(element, "AXTitle")
        case .value:
            guard !isSecure(element) else { return .unknown }
            current = string(element, "AXValue")
        case .selected:
            if let selected = attribute(element, "AXSelected") as? Bool { current = selected ? "true" : "false" }
            else if ["AXCheckBox", "AXRadioButton"].contains(string(element, "AXRole")), let number = attribute(element, "AXValue") as? NSNumber { current = number.intValue == 0 ? "false" : "true" }
            else { return .unknown }
        }
        switch expect.match {
        case .absent: return .notMet
        case .equals(let wanted): return current == wanted ? .met : .notMet
        case .contains(let wanted): return current.contains(wanted) ? .met : .notMet
        }
    }

    /// Bounded read-only search for a postcondition query; secure fields never match.
    private func find(_ query: String, under root: AXUIElement) -> AXUIElement? {
        let deadline = ProcessInfo.processInfo.systemUptime + 1
        var pending = [root], visited = 0
        while !pending.isEmpty, visited < 1500, ProcessInfo.processInfo.systemUptime <= deadline {
            let node = pending.removeFirst()
            visited += 1
            if isSecure(node) { continue }
            if ["AXTitle", "AXDescription", "AXValue", "AXIdentifier"].contains(where: { string(node, $0).localizedCaseInsensitiveContains(query) }) { return node }
            pending.append(contentsOf: children(node).prefix(400))
        }
        return nil
    }

    // WebKit may acknowledge AXValue without updating its DOM. Do not advertise
    // this unreliable path as editable; browser DOM is the text-entry driver.
    private func isWebContent(_ element: AXUIElement) -> Bool {
        var current: AXUIElement? = element
        for _ in 0..<32 {
            guard let node = current else { return false }
            if string(node, "AXRole") == "AXWebArea" { return true }
            guard let parent = attribute(node, "AXParent"), CFGetTypeID(parent) == AXUIElementGetTypeID() else { return false }
            current = (parent as! AXUIElement)
        }
        return true
    }

    private func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
    }
    private func string(_ element: AXUIElement, _ name: String) -> String {
        if let value = attribute(element, name) as? String { return String(value.prefix(4000)) }
        if let value = attribute(element, name) as? URL { return value.absoluteString }
        if let value = attribute(element, name) as? NSNumber { return value.stringValue }
        return ""
    }
    private func children(_ element: AXUIElement, _ name: String = "AXChildren") -> [AXUIElement] { attribute(element, name) as? [AXUIElement] ?? [] }
    private func actions(_ element: AXUIElement) -> [String] {
        var value: CFArray?
        guard AXUIElementCopyActionNames(element, &value) == .success else { return [] }
        return value as? [String] ?? []
    }
    private func isSecure(_ element: AXUIElement) -> Bool {
        string(element, "AXSubrole") == "AXSecureTextField" || string(element, "AXRole") == "AXSecureTextField" || (attribute(element, "AXProtectedContent") as? Bool) == true
    }
    private func signature(_ element: AXUIElement, secure: Bool) -> [String: String] {
        var fields = Dictionary(uniqueKeysWithValues: ["AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXIdentifier"].map { ($0, string(element, $0)) })
        if !secure {
            fields["AXValue"] = string(element, "AXValue")
            fields["valueDigest"] = digest(attribute(element, "AXValue"))
        }
        return fields
    }
    private func digest(_ value: CFTypeRef?) -> String {
        let raw: String
        if let value = value as? URL { raw = value.absoluteString }
        else if let value = value as? String { raw = value }
        else if let value = value as? NSNumber { raw = value.stringValue }
        else { raw = "" }
        return SHA256.hash(data: Data(raw.utf8)).map { String(format: "%02x", $0) }.joined()
    }
    private func scopeStamps(_ element: AXUIElement, root: AXUIElement) -> [(AXUIElement, String)]? {
        var current = element, result: [(AXUIElement, String)] = []
        for _ in 0..<32 {
            let role = string(current, "AXRole")
            if ["AXWindow", "AXWebArea"].contains(role) {
                result.append((current, string(current, "AXTitle") + ":" + digest(attribute(current, "AXURL"))))
            }
            if CFEqual(current, root) { return result }
            guard let parent = attribute(current, "AXParent"), CFGetTypeID(parent) == AXUIElementGetTypeID() else { return nil }
            current = unsafeDowncast(parent, to: AXUIElement.self)
        }
        return nil
    }
    private func descendant(_ element: AXUIElement, of root: AXUIElement) -> Bool {
        var current = element
        for _ in 0..<32 {
            if CFEqual(current, root) { return true }
            guard let parent = attribute(current, "AXParent"), CFGetTypeID(parent) == AXUIElementGetTypeID() else { return false }
            current = unsafeDowncast(parent, to: AXUIElement.self)
        }
        return false
    }
    private func webAreas(_ window: AXUIElement, deadline: TimeInterval) -> [AXUIElement] {
        var pending = [window], found: [AXUIElement] = [], seen = 0
        while let node = pending.popLast(), seen < 250, ProcessInfo.processInfo.systemUptime < deadline {
            seen += 1
            if string(node, "AXRole") == "AXWebArea" { found.append(node); continue }
            pending.append(contentsOf: children(node).prefix(100))
        }
        return found
    }
    private func bounds(_ element: AXUIElement) -> CGRect? {
        guard let p = attribute(element, "AXPosition"), CFGetTypeID(p) == AXValueGetTypeID(), let s = attribute(element, "AXSize"), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
        var point = CGPoint.zero, size = CGSize.zero
        guard AXValueGetValue(unsafeDowncast(p, to: AXValue.self), .cgPoint, &point), AXValueGetValue(unsafeDowncast(s, to: AXValue.self), .cgSize, &size) else { return nil }
        return CGRect(origin: point, size: size)
    }
    private func windowImage(_ target: Target, maxEdge: Int) -> [String: Any] {
        guard CGPreflightScreenCaptureAccess() else { return ["screenshotUnavailable": "screen_recording_required"] }
        guard let window = target.window, let rect = bounds(window), let all = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return ["screenshotUnavailable": "select_a_window"] }
        let matches = all.filter { info in
            guard info[kCGWindowOwnerPID as String] as? Int32 == target.app.processIdentifier, let r = info[kCGWindowBounds as String] as? NSDictionary, let candidate = CGRect(dictionaryRepresentation: r), info[kCGWindowName as String] as? String == string(window, "AXTitle") else { return false }
            return abs(candidate.minX - rect.minX) < 1 && abs(candidate.minY - rect.minY) < 1 && abs(candidate.width - rect.width) < 1 && abs(candidate.height - rect.height) < 1
        }
        guard matches.count == 1, let id = matches[0][kCGWindowNumber as String] as? UInt32,
              var image = CGWindowListCreateImage(.null, .optionIncludingWindow, id, [.boundsIgnoreFraming, .bestResolution]) else { return ["screenshotUnavailable": "window_image_unavailable"] }
        if target.kind == "tab" {
            guard let area = bounds(target.root), rect.contains(area), rect.width > 0, rect.height > 0 else { return ["screenshotUnavailable": "tab_bounds_unavailable"] }
            let scaleX = CGFloat(image.width) / rect.width, scaleY = CGFloat(image.height) / rect.height
            let crop = CGRect(x: (area.minX - rect.minX) * scaleX, y: (area.minY - rect.minY) * scaleY, width: area.width * scaleX, height: area.height * scaleY)
            guard let cropped = image.cropping(to: crop) else { return ["screenshotUnavailable": "tab_crop_unavailable"] }; image = cropped
        }
        let scale = min(1, CGFloat(maxEdge) / CGFloat(max(image.width, image.height)))
        let width = max(1, Int(CGFloat(image.width) * scale)), height = max(1, Int(CGFloat(image.height) * scale))
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return ["screenshotUnavailable": "image_encode"] }
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let scaled = context.makeImage(), let data = NSBitmapImageRep(cgImage: scaled).representation(using: .jpeg, properties: [.compressionFactor: 0.75]) else { return ["screenshotUnavailable": "image_encode"] }
        return ["jpegBase64": data.base64EncodedString(), "width": width, "height": height, "imageScope": target.kind]
    }
}
#endif
