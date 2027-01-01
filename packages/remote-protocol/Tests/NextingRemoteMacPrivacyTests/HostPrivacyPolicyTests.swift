#if os(macOS)
    import Foundation
    import Testing
    import NextingRemoteProtocol
    @testable import NextingRemoteMac

    private func isolatedStore() -> HostPrivacyPreferenceStore {
        let suite = "privacy-policy-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        return HostPrivacyPreferenceStore(defaults: defaults)
    }

    @Test
    func stateMapsEveryCoverOutcomeToReason() {
        let on = RemotePrivacySettings(screen: true, mute: false, lockOnEnd: false)
        func state(_ cover: HostPrivacyCoverOutcome, released: Bool = false) -> RemotePrivacyState {
            HostPrivacyStatePolicy.state(
                settings: on, releasedLocally: released, cover: cover,
                muted: false, muteUnavailable: false, requestId: nil
            )
        }
        #expect(state(.covered(displays: 2, uncovered: 0, screenLocked: false)).screen == .on)
        #expect(state(.covered(displays: 2, uncovered: 0, screenLocked: false)).reason == nil)
        #expect(state(.covered(displays: 1, uncovered: 1, screenLocked: false)).reason == RemotePrivacyReason.displayUncovered)
        #expect(state(.covered(displays: 1, uncovered: 1, screenLocked: false)).screen == .failed)
        #expect(state(.covered(displays: 1, uncovered: 0, screenLocked: true)).reason == RemotePrivacyReason.screenLocked)
        #expect(state(.exclusionUnavailable).screen == .failed)
        #expect(state(.exclusionUnavailable).reason == RemotePrivacyReason.captureExclusionUnavailable)
        #expect(state(.noDisplay).reason == RemotePrivacyReason.displayUncovered)
        #expect(state(.applying(displays: 2)).screen == .applying)
        #expect(state(.applying(displays: 2)).coveredDisplays == 0)
        let released = state(.off, released: true)
        #expect(released.screen == .off)
        #expect(released.reason == RemotePrivacyReason.releasedLocally)
        #expect(released.settings.screen == false)
    }

    @Test
    func muteUnavailableIsReportedWhenScreenHasNoReason() {
        let state = HostPrivacyStatePolicy.state(
            settings: .init(screen: false, mute: true, lockOnEnd: false),
            releasedLocally: false, cover: .off,
            muted: false, muteUnavailable: true, requestId: 4
        )
        #expect(state.reason == RemotePrivacyReason.muteUnavailable)
        #expect(state.requestId == 4)
        #expect((try? state.validate()) != nil)
    }

    @Test
    func preferenceStoreDefaultsOffAndRoundTrips() {
        let store = isolatedStore()
        #expect(store.rememberedSettings() == .off)
        let settings = RemotePrivacySettings(screen: true, mute: true, lockOnEnd: false)
        store.remember(settings)
        #expect(store.rememberedSettings() == settings)
    }

    @Test
    func releaseHotkeyDefaultsAndRejectsUnsafeKeys() {
        let store = isolatedStore()
        #expect(store.releaseHotkey() == .defaultRelease)
        #expect(HostPrivacyHotkey.defaultRelease.displayString == "⌃⌥⌘P")
        let custom = HostPrivacyHotkey(keyCode: 37, modifiers: [.command, .shift])
        store.setReleaseHotkey(custom)
        #expect(store.releaseHotkey() == custom)
        #expect(custom.displayString == "⇧⌘L")
        store.setReleaseHotkey(nil)
        #expect(store.releaseHotkey() == .defaultRelease)
        #expect(HostPrivacyHotkey(keyCode: 35, modifiers: [.option]).isAcceptable == false)
        #expect(HostPrivacyHotkey(keyCode: 55, modifiers: [.command]).isAcceptable == false)
        #expect(HostPrivacyHotkey(keyCode: RemoteMacKeyCode.f5, modifiers: [.control]).displayString == "⌃F5")
    }

    @Test
    func injectedKeyLedgerOnlyMatchesRecentRemoteKeys() {
        HostInjectedKeyLedger.recordKeyDown(35, at: 100)
        #expect(HostInjectedKeyLedger.wasInjected(35, now: 100.5))
        #expect(HostInjectedKeyLedger.wasInjected(35, now: 101) == false)
        #expect(HostInjectedKeyLedger.wasInjected(36, now: 100.1) == false)
    }

    @Test
    func claimCarriesPrivacyOnlyWhenRequested() {
        let claim = HostClaimedSession(
            id: "s", hostId: "h", controllerDeviceId: "c", state: "pending",
            scopes: ["input"], requestedQualityProfile: .balanced,
            signalToken: "t", signalTokenExpiresAt: 0, iceServers: []
        )
        #expect(claim.supportsPrivacy == false)
    }

    @Test
    func releaseMatchIgnoresCapsLockButNeedsExactChord() {
        let hotkey = HostPrivacyHotkey.defaultRelease
        let p = HostPrivacyKeyNames.ansiP
        #expect(hotkey.matches(keyCode: p, modifiers: [.control, .option, .command]))
        #expect(hotkey.matches(keyCode: p, modifiers: [.control, .option, .command, .capsLock]))
        #expect(!hotkey.matches(keyCode: p, modifiers: [.control, .command]))
        #expect(!hotkey.matches(keyCode: p, modifiers: [.control, .option, .shift, .command]))
        #expect(!hotkey.matches(keyCode: HostPrivacyKeyNames.ansiQ, modifiers: [.control, .option, .command]))
    }

    @Test
    func carbonAndMonitorSeeingOnePressReleaseOnce() {
        var deduper = HostPrivacyReleaseDeduper(window: 0.5)
        let first = deduper.shouldFire(at: 10)
        let duplicate = deduper.shouldFire(at: 10.1)
        let next = deduper.shouldFire(at: 10.7)
        #expect(first)
        #expect(!duplicate)
        #expect(next)
    }

    @Test
    func coverHintShowsTheConfiguredHotkey() {
        #expect(HostPrivacyCoverCopy.hint(for: .defaultRelease, chinese: true)
            == "远程控制中 · 防窥已开启 · 按 ⌃⌥⌘P 解除")
        #expect(HostPrivacyCoverCopy.hint(for: .defaultRelease, chinese: false)
            == "Remote session · Privacy screen on · Press ⌃⌥⌘P to release")
        let custom = HostPrivacyHotkey(keyCode: 0, modifiers: [.control, .shift])
        #expect(HostPrivacyCoverCopy.hint(for: custom, chinese: true).contains("⌃⇧A"))
    }

    @Test
    func coverHintLanguageFollowsNextingSettingThenSystem() {
        #expect(HostPrivacyCoverCopy.prefersChinese(appLanguage: "zh", systemLanguages: ["en-US"]))
        #expect(!HostPrivacyCoverCopy.prefersChinese(appLanguage: "en", systemLanguages: ["zh-Hans-CN"]))
        #expect(HostPrivacyCoverCopy.prefersChinese(appLanguage: nil, systemLanguages: ["zh-Hans-CN"]))
        #expect(!HostPrivacyCoverCopy.prefersChinese(appLanguage: nil, systemLanguages: []))
        #expect(HostPrivacyCoverCopy.currentLocale(appLanguage: "zh-CN", systemLanguages: ["en-US"]) == "zh-Hans")
        #expect(HostPrivacyCoverCopy.currentLocale(appLanguage: "system", systemLanguages: ["fr-CA", "zh-SG"]) == "fr")
    }

    @Test
    func macPrivacyCopyUsesNamedShortcutAndLocaleFallback() {
        for locale in ["zh-Hans", "zh-CN", "zh"] {
            #expect(HostPrivacyCoverCopy.hint(for: .defaultRelease, locale: locale)
                == "远程控制中 · 防窥已开启 · 按 ⌃⌥⌘P 解除")
        }
        for locale in ["en", "pt-BR"] {
            #expect(HostPrivacyCoverCopy.hint(for: .defaultRelease, locale: locale)
                == "Remote session · Privacy screen on · Press ⌃⌥⌘P to release")
        }
        let cases = [
            ("de-AT", "Fernsteuerung · Sichtschutz aktiv · ⌃⌥⌘P zum Aufheben drücken"),
            ("fr-CA", "Session à distance · Écran de confidentialité actif · Appuyez sur ⌃⌥⌘P pour le désactiver"),
            ("es-ES", "Sesión remota · Pantalla de privacidad activa · Presiona ⌃⌥⌘P para desactivarla"),
            ("ru-RU", "Удалённый сеанс · Приватный экран включён · Нажмите ⌃⌥⌘P, чтобы выключить"),
            ("ja-JP", "リモート操作中 · プライバシースクリーンはオン · ⌃⌥⌘Pで解除"),
            ("ko-Kore-CN", "원격 세션 · 화면 가리기 켜짐 · ⌃⌥⌘P 키로 해제"),
            ("zh-HK", "遠端控制中・防窺已開啟・按 ⌃⌥⌘P 解除"),
        ]
        for (system, text) in cases {
            let locale = HostPrivacyCoverCopy.currentLocale(appLanguage: "system", systemLanguages: [system])
            #expect(HostPrivacyCoverCopy.hint(for: .defaultRelease, locale: locale) == text)
        }
    }
#endif
