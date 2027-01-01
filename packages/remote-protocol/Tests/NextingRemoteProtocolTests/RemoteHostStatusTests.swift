import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test func remoteStatusRequiresCurrentCloudEvidence() {
    #expect(RemoteHostStatus.resolve(online: true, reachable: true, availability: "ready", current: false) == .unknown)
    #expect(RemoteHostStatus.resolve(online: false, reachable: false, availability: "ready", current: true) == .offline)
    #expect(RemoteHostStatus.resolve(online: true, reachable: true, availability: "ready", current: true) == .ready)
    #expect(RemoteHostStatus.resolve(online: false, reachable: true, availability: "ready", current: true) == .preparing)
    #expect(RemoteHostStatus.resolve(online: true, reachable: true, availability: "needs_permission", current: true) == .needsPermission)
}

@Test func remoteObservationExpiresWithoutAnotherRequest() {
    let now = Date(timeIntervalSince1970: 1_000)
    #expect(RemoteHostStatus.freshnessDeadline(receivedAt: now, presenceExpiresAt: 1_010_000) == now.addingTimeInterval(10))
    #expect(RemoteHostStatus.freshnessDeadline(receivedAt: now, presenceExpiresAt: nil) == now.addingTimeInterval(30))
    #expect(RemoteHostStatus.freshnessDeadline(receivedAt: now, presenceExpiresAt: .infinity) == now)
    #expect(RemoteHostStatus.freshnessDeadline(receivedAt: now, presenceExpiresAt: 9_000_000) == now.addingTimeInterval(30))
    #expect(RemoteHostStatus.unknown.canConnect == false)
    #expect(RemoteHostStatus.offline.canConnect == false)
    #expect(RemoteHostStatus.ready.title(chinese: true) == "可以远程连接")
}

@Test func remoteStatusCatalogResolvesLocaleAliasesParentsAndEnglishFallback() {
    let platform = RemoteTargetPlatform.macOS
    for locale in ["zh-Hans", "zh-CN", "zh", "ZH_hans_CN"] {
        #expect(RemoteHostStatus.ready.title(locale: locale) == "可以远程连接")
        #expect(platform.setupGuidance(locale: locale) == platform.setupGuidance(chinese: true))
    }
    for locale in ["en", "en-GB", "pt-BR"] {
        #expect(RemoteHostStatus.ready.title(locale: locale) == "Ready for remote access")
        #expect(platform.setupGuidance(locale: locale) == platform.setupGuidance(chinese: false))
    }
    let cases = [
        ("de-AT", "de", "Bereit für Fernzugriff"),
        ("fr-CA", "fr", "Prêt pour l’accès à distance"),
        ("es-MX", "es", "Listo para el acceso remoto"),
        ("ru-RU", "ru", "Удалённый доступ готов"),
        ("ja-JP", "ja", "リモートアクセス可能"),
        ("ko-KR", "ko", "원격 접근 가능"),
        ("ko-Kore-CN", "ko", "원격 접근 가능"),
        ("zh-Hant", "zh-Hant", "可以遠端存取"),
        ("zh-TW", "zh-Hant", "可以遠端存取"),
        ("zh-HK", "zh-Hant", "可以遠端存取"),
        ("zh-MO", "zh-Hant", "可以遠端存取"),
    ]
    for (system, locale, ready) in cases {
        #expect(NextingLocale.resolve("system", preferredLanguages: ["pt-BR", system, "en"]) == locale)
        #expect(RemoteHostStatus.ready.title(locale: system) == ready)
    }
    let partial = NextingStringCatalog(["en": ["test": "English {name}"]])
    #expect(partial.text("test", locale: "zh-CN", params: ["name": "Studio"]) == "English Studio")
    #expect(NextingLocale.fallbackChain("zh-TW") == ["zh-Hant", "zh-Hans", "en"])
}

@Test func remoteSetupHelpPreservesDiscoveryAndEvidence() {
    let status = RemoteHostStatus.resolve(online: false, reachable: true, availability: "needs_permission", current: true)
    #expect(status.discoveryTitle(chinese: true) == "电脑在线 · 完成设置后可远控")
    #expect(!status.canConnect)
    let hint = status.setupGuidance(chinese: true, missingPermissions: ["screenRecording"], platform: "macos")
    #expect(hint.contains("屏幕录制"))
    #expect(!hint.contains("辅助功能"))
    #expect(!RemoteHostStatus.unknown.discoveryTitle(chinese: true).contains("在线"))
    #expect(!RemoteHostStatus.unknown.setupGuidance(chinese: true, missingPermissions: ["screenRecording"]).contains("屏幕录制"))
}

@Test
func offlineCopySeparatesComputerPresenceFromRemoteControl() {
    let offline = RemoteHostStatus.offline
    #expect(offline.title(chinese: true) == "远程控制未连接")
    #expect(offline.title(chinese: true, computerOnline: true) == "电脑在线 · 远程控制未连接")
    #expect(offline.title(chinese: true, computerOnline: false) == "电脑离线")
    #expect(offline.discoveryTitle(chinese: false, computerOnline: true)
        == "Computer online · Remote control not connected")
    #expect(offline.detail(chinese: true, computerOnline: true) == "电脑在线，远程控制正在自动恢复。")
    #expect(offline.detail(chinese: false, computerOnline: true) == "The computer is online; remote control is reconnecting.")
    #expect(offline.setupGuidance(chinese: true, missingPermissions: nil, computerOnline: false)
        == offline.detail(chinese: true, computerOnline: false))
    // Only .offline is refined; other states ignore computer presence.
    #expect(RemoteHostStatus.ready.title(chinese: true, computerOnline: false) == "可以远程连接")
}

@Test func remoteTargetPlatformUsesOnlyCanonicalMetadata() {
    #expect(RemoteTargetPlatform(" macOS ") == .macOS)
    #expect(RemoteTargetPlatform("WINDOWS") == .windows)
    #expect(RemoteTargetPlatform(" Linux ") == .linux)
    for value in [nil, "", " ", "MacBook Pro", "mac", "darwin", "Dell-Inspiron15"] as [String?] {
        #expect(RemoteTargetPlatform(value) == .unknown)
    }
}

@Test func remoteTargetGuidanceDoesNotInventPermissions() {
    for chinese in [false, true] {
        for platform in ["windows", "linux", "unknown", ""] {
            let setup = RemoteHostStatus.needsPermission.setupGuidance(chinese: chinese, missingPermissions: ["screenRecording", "accessibility"], platform: platform)
            #expect(!setup.contains("Mac"))
            #expect(!setup.contains("Accessibility"))
            #expect(!setup.contains("辅助功能"))
            let reason = RemoteTargetPlatform(platform).inputUnavailable("accessibility_revoked", chinese: chinese)
            #expect(!reason.contains("Mac"))
            #expect(!reason.contains("辅助功能"))
        }
        let mac = RemoteTargetPlatform("macos").inputUnavailable("accessibility_revoked", chinese: chinese)
        #expect(mac.contains(chinese ? "辅助功能" : "Accessibility"))
        let windows = RemoteTargetPlatform("windows").inputUnavailable("input_desktop_unavailable", chinese: chinese)
        #expect(windows.contains("Windows"))
        #expect(!windows.contains(chinese ? "已锁屏" : "is locked"))
        let unknown = RemoteTargetPlatform(nil).inputUnavailable("untrusted-reason", chinese: chinese)
        #expect(!unknown.contains("untrusted-reason"))
        let privacy = RemotePrivacyNotice(.updateRequired).text(chinese: chinese, platform: "windows")
        #expect(!privacy.contains("Mac"))
        #expect(!privacy.contains(chinese ? "更新" : "Update"))
        #expect(RemotePrivacyNotice(.updateRequired).text(chinese: chinese, platform: "macos").contains("Mac"))
        #expect(!RemotePrivacySheetCopy.localRelease(chinese: chinese, platform: "windows").contains("⌃⌥⌘P"))
    }
}
