#if os(macOS)
    @preconcurrency import ApplicationServices
    import CoreGraphics
    import Foundation

    public struct HostPermissionSnapshot: Equatable, Sendable {
        public let screenRecording: Bool
        /// Whole-desktop control, never just one app on macOS 27.3 and later.
        public let accessibility: Bool
        public let accessibilityLimited: Bool
        /// False when this process cannot determine the scope. Never a grant or a denial.
        public let accessibilityScopeKnown: Bool

        public init(
            screenRecording: Bool,
            accessibility: Bool,
            accessibilityLimited: Bool = false,
            accessibilityScopeKnown: Bool = true
        ) {
            self.screenRecording = screenRecording
            self.accessibilityScopeKnown = accessibilityScopeKnown
            self.accessibility = accessibilityScopeKnown && accessibility
            self.accessibilityLimited = accessibilityScopeKnown && !accessibility && accessibilityLimited
        }

        public var isReady: Bool {
            screenRecording && accessibility
        }
    }

    /// Process-capability evidence. `CGPreflightScreenCaptureAccess()` and
    /// `AXIsProcessTrusted()` can stay false for an adhoc CDHash even when
    /// System Settings lists a same-named Nexting row; those APIs are not the
    /// Settings toggle. A silent system-wide AX query is only evidence for
    /// whole-desktop control on systems without per-app grants.
    public enum HostPermissionEvidence: Sendable {
        public static func screenRecordingGranted(
            preflight: Bool,
            readsForeignWindowTitle: Bool
        ) -> Bool {
            preflight || readsForeignWindowTitle
        }

        public static func isForeignTitledWindow(
            owner: String,
            title: String?,
            ownerPid: pid_t,
            selfPid: pid_t
        ) -> Bool {
            guard ownerPid != selfPid else { return false }
            if owner == "Window Server" || owner == "WindowServer" {
                return false
            }
            guard let title, !title.isEmpty else { return false }
            return true
        }

        public static func accessibilityGranted(
            trusted: Bool,
            systemWideQuerySucceeded: Bool
        ) -> Bool {
            trusted || systemWideQuerySucceeded
        }
    }

    /// Only cache the public option names. Grants must be checked at the point of use.
    @available(macOS 27.3, *)
    struct HostAccessibilityScopeKeys: Sendable {
        let target: String
        let allApplications: String

        #if compiler(>=6.4.4)
            static let current: Self? = .init(
                target: kAXTrustedCheckOptionTargetBundleIdentifier as String,
                allApplications: kAXTrustedCheckTargetAllApplications as String
            )
        #else
            static let current = fromApplicationServices()
        #endif

        /// Older SDKs do not declare these constants. Resolve their exported CFStringRef
        /// variables from the system framework, never guess their string values.
        static func fromApplicationServices() -> Self? {
            let url = URL(fileURLWithPath: "/System/Library/Frameworks/ApplicationServices.framework")
            guard let bundle = CFBundleCreate(nil, url as CFURL) else { return nil }
            return fromSymbols(
                target: CFBundleGetDataPointerForName(
                    bundle, "kAXTrustedCheckOptionTargetBundleIdentifier" as CFString),
                allApplications: CFBundleGetDataPointerForName(
                    bundle, "kAXTrustedCheckTargetAllApplications" as CFString)
            )
        }

        static func fromSymbols(target: UnsafeMutableRawPointer?, allApplications: UnsafeMutableRawPointer?) -> Self? {
            func string(at address: UnsafeMutableRawPointer?) -> String? {
                guard let address,
                    let value = address.load(as: Unmanaged<CFTypeRef>?.self)?.takeUnretainedValue(),
                    CFGetTypeID(value) == CFStringGetTypeID()
                else { return nil }
                return value as? String
            }
            guard let target = string(at: target), let all = string(at: allApplications),
                !target.isEmpty, !all.isEmpty, target != all
            else { return nil }
            return .init(target: target, allApplications: all)
        }
    }

    /// AXIsProcessTrusted can mean permission for just one app on macOS 27.3.
    /// Keep these probes live: a grant can change while a session is running.
    struct HostAccessibilityAccess {
        enum Target: Equatable {
            case allApplications
            case application(String)
        }

        let general: () -> Bool
        let legacyQuery: () -> Bool
        /// No probe means a legacy OS. A probe returning nil means scope is unavailable.
        let scoped: ((Target) -> Bool?)?

        private func wholeMacEvidence() -> Bool? {
            if let scoped { return scoped(.allApplications) }
            return HostPermissionEvidence.accessibilityGranted(
                trusted: general(), systemWideQuerySucceeded: legacyQuery()
            )
        }

        func allApplications() -> Bool {
            wholeMacEvidence() == true
        }

        func canControl(_ bundleIdentifier: String?) -> Bool {
            guard let scoped else { return general() }
            guard let bundleIdentifier, !bundleIdentifier.isEmpty else { return false }
            return scoped(.application(bundleIdentifier)) == true
        }

        func snapshot(screenRecording: Bool) -> HostPermissionSnapshot {
            let full = wholeMacEvidence()
            return .init(
                screenRecording: screenRecording,
                accessibility: full == true,
                accessibilityLimited: scoped != nil && full == false && general(),
                accessibilityScopeKnown: full != nil
            )
        }
    }

    public struct HostPermissions: Sendable {
        public init() {}

        private var access: HostAccessibilityAccess {
            let scoped: ((HostAccessibilityAccess.Target) -> Bool?)?
            if #available(macOS 27.3, *) {
                scoped = { target in
                    guard let keys = HostAccessibilityScopeKeys.current else { return nil }
                    let destination: String
                    switch target {
                    case .allApplications: destination = keys.allApplications
                    case .application(let id): destination = id
                    }
                    return AXIsProcessTrustedWithOptions([keys.target: destination] as CFDictionary)
                }
            } else {
                scoped = nil
            }
            return .init(
                general: { AXIsProcessTrusted() }, legacyQuery: canQuerySystemWideAccessibility, scoped: scoped)
        }

        public func current() -> HostPermissionSnapshot {
            access.snapshot(
                screenRecording: HostPermissionEvidence.screenRecordingGranted(
                    preflight: CGPreflightScreenCaptureAccess(),
                    readsForeignWindowTitle: canReadForeignWindowTitles()
                )
            )
        }

        /// For a known external app at the point of use. Never requests access.
        public func accessibilityTrusted(for bundleIdentifier: String?) -> Bool {
            access.canControl(bundleIdentifier)
        }

        /// 高频路径（每个输入事件）的 Accessibility 实时检查；
        /// 会话中权限被撤销时输入注入必须显式拒绝，不能静默失败。
        public func accessibilityTrusted() -> Bool {
            access.allApplications()
        }

        private func canReadForeignWindowTitles() -> Bool {
            let selfPid = ProcessInfo.processInfo.processIdentifier
            guard
                let info = CGWindowListCopyWindowInfo(
                    [.optionOnScreenOnly, .excludeDesktopElements],
                    kCGNullWindowID
                ) as? [[String: Any]]
            else {
                return false
            }
            return info.contains { window in
                let owner =
                    window[kCGWindowOwnerName as String] as? String ?? ""
                let title = window[kCGWindowName as String] as? String
                let ownerPid =
                    window[kCGWindowOwnerPID as String] as? pid_t ?? 0
                return HostPermissionEvidence.isForeignTitledWindow(
                    owner: owner,
                    title: title,
                    ownerPid: ownerPid,
                    selfPid: selfPid
                )
            }
        }

        private func canQuerySystemWideAccessibility() -> Bool {
            var focused: CFTypeRef?
            let error = AXUIElementCopyAttributeValue(
                AXUIElementCreateSystemWide(),
                kAXFocusedApplicationAttribute as CFString,
                &focused
            )
            return error == .success && focused != nil
        }

        @discardableResult
        public func requestScreenRecording() -> Bool {
            CGRequestScreenCaptureAccess()
        }

        @discardableResult
        public func requestAccessibility() -> Bool {
            let options =
                [
                    kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true
                ] as CFDictionary
            return AXIsProcessTrustedWithOptions(options)
        }
    }
#endif
