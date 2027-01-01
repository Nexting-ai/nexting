#if os(macOS)
    import CoreGraphics
    import Foundation
    import NextingRemoteProtocol
    import Testing
    @testable import NextingRemoteMac

    struct HostRemoteMicIndicatorPolicyTests {
        @Test func visibilityTintAndActionsMatchSessionModeAndGateState() {
            // 1. Disconnected -> always hidden
            #expect(
                HostRemoteMicIndicatorPolicy.copy(
                    for: .init(mode: .micOnly, gateState: .streaming, controllerName: "Dell Linux", isConnected: false),
                    locale: "zh-Hans"
                ) == nil
            )

            // 2. Screen session + muted -> hidden
            #expect(
                HostRemoteMicIndicatorPolicy.copy(
                    for: .init(mode: .screen, gateState: .muted, controllerName: "Dell Linux", isConnected: true),
                    locale: "zh-Hans"
                ) == nil
            )

            // 3. Screen session + streaming -> prominent red LIVE pill with Mute only
            let screenLive = HostRemoteMicIndicatorPolicy.copy(
                for: .init(mode: .screen, gateState: .streaming, controllerName: "Dell Linux", isConnected: true),
                locale: "zh-Hans"
            )
            #expect(screenLive?.tint == .live)
            #expect(screenLive?.title == "Nexting Mic · 收音中")
            #expect(screenLive?.detail == "Dell Linux")
            #expect(screenLive?.actions == [.mute])

            // 4. Mic-only session + muted -> neutral standby pill with Disconnect only
            let micStandby = HostRemoteMicIndicatorPolicy.copy(
                for: .init(mode: .micOnly, gateState: .muted, controllerName: "Dell Linux", isConnected: true),
                locale: "zh-Hans"
            )
            #expect(micStandby?.tint == .standby)
            #expect(micStandby?.title == "Nexting Mic · 已连接")
            #expect(micStandby?.detail == "Dell Linux")
            #expect(micStandby?.actions == [.disconnect])

            // 5. Mic-only session + streaming -> prominent red LIVE pill with Mute + Disconnect
            let micLive = HostRemoteMicIndicatorPolicy.copy(
                for: .init(mode: .micOnly, gateState: .streaming, controllerName: "  ", isConnected: true),
                locale: "en"
            )
            #expect(micLive?.tint == .live)
            #expect(micLive?.title == "Nexting Mic · Live")
            #expect(micLive?.detail == "another computer")
            #expect(micLive?.actions == [.mute, .disconnect])
        }

        @Test func allNineLocalesResolveTitlesAndButtons() {
            let locales = ["en", "zh-Hans", "zh-Hant", "de", "fr", "es", "ru", "ja", "ko"]
            for locale in locales {
                let live = HostRemoteMicIndicatorPolicy.copy(
                    for: .init(mode: .micOnly, gateState: .streaming, controllerName: "PC", isConnected: true),
                    locale: locale
                )
                let standby = HostRemoteMicIndicatorPolicy.copy(
                    for: .init(mode: .micOnly, gateState: .muted, controllerName: "PC", isConnected: true),
                    locale: locale
                )
                let tempSwitched = HostRemoteMicIndicatorPolicy.copy(
                    for: .init(
                        mode: .micOnly,
                        gateState: .muted,
                        controllerName: "PC",
                        isConnected: true,
                        defaultInputNotice: .temporarySwitched
                    ),
                    locale: locale
                )
                let notSystemInput = HostRemoteMicIndicatorPolicy.copy(
                    for: .init(
                        mode: .micOnly,
                        gateState: .muted,
                        controllerName: "PC",
                        isConnected: true,
                        defaultInputNotice: .notSystemInput
                    ),
                    locale: locale
                )
                let mute = HostRemoteMicIndicatorPolicy.buttonTitle(.mute, locale: locale)
                let disconnect = HostRemoteMicIndicatorPolicy.buttonTitle(.disconnect, locale: locale)
                let switchBtn = HostRemoteMicIndicatorPolicy.buttonTitle(.switchDefaultInput, locale: locale)
                let restoreBtn = HostRemoteMicIndicatorPolicy.buttonTitle(.restoreDefaultInput, locale: locale)
                let soundBtn = HostRemoteMicIndicatorPolicy.buttonTitle(.openSoundSettings, locale: locale)

                #expect(live != nil)
                #expect(standby != nil)
                #expect(live?.title != "liveTitle")
                #expect(standby?.title != "standbyTitle")
                #expect(tempSwitched?.detail != "tempSwitchedDetail" && !(tempSwitched?.detail.isEmpty ?? true))
                #expect(notSystemInput?.detail != "notSystemInputDetail" && !(notSystemInput?.detail.isEmpty ?? true))
                #expect(!mute.isEmpty && mute != "mute")
                #expect(!disconnect.isEmpty && disconnect != "disconnect")
                #expect(!switchBtn.isEmpty && switchBtn != "switchDefaultInput")
                #expect(!restoreBtn.isEmpty && restoreBtn != "restoreDefaultInput")
                #expect(!soundBtn.isEmpty && soundBtn != "openSoundSettings")
                #expect(live?.title != standby?.title)
            }
        }

        @Test func defaultInputNoticesConfigureCopyButtonsAndWidth() {
            // 1. micOnly + temporarySwitched -> shows restore notice + Restore Mic & Disconnect
            let micTemp = HostRemoteMicIndicatorPolicy.copy(
                for: .init(
                    mode: .micOnly,
                    gateState: .muted,
                    controllerName: "Dell Linux",
                    isConnected: true,
                    defaultInputNotice: .temporarySwitched
                ),
                locale: "zh-Hans"
            )
            #expect(micTemp?.tint == .standby)
            #expect(micTemp?.detail == "已临时设为输入（松开/闭麦自动恢复）")
            #expect(micTemp?.actions == [.restoreDefaultInput, .disconnect])

            // 2. micOnly + notSystemInput -> shows warning + Switch Temporarily, Sound Settings, Disconnect
            let micNotInput = HostRemoteMicIndicatorPolicy.copy(
                for: .init(
                    mode: .micOnly,
                    gateState: .muted,
                    controllerName: "Dell Linux",
                    isConnected: true,
                    defaultInputNotice: .notSystemInput
                ),
                locale: "zh-Hans"
            )
            #expect(micNotInput?.tint == .standby)
            #expect(micNotInput?.detail == "未设为系统输入")
            #expect(micNotInput?.actions == [.switchDefaultInput, .openSoundSettings, .disconnect])

            // 3. Screen mode muted + notSystemInput -> stays hidden (never nags during normal screen session)
            #expect(
                HostRemoteMicIndicatorPolicy.copy(
                    for: .init(
                        mode: .screen,
                        gateState: .muted,
                        controllerName: "Dell Linux",
                        isConnected: true,
                        defaultInputNotice: .notSystemInput
                    ),
                    locale: "zh-Hans"
                ) == nil
            )

            // 4. Screen mode muted + temporarySwitched -> visible standby pill with Restore Mic only
            let screenMutedTemp = HostRemoteMicIndicatorPolicy.copy(
                for: .init(
                    mode: .screen,
                    gateState: .muted,
                    controllerName: "Dell Linux",
                    isConnected: true,
                    defaultInputNotice: .temporarySwitched
                ),
                locale: "zh-Hans"
            )
            #expect(screenMutedTemp?.tint == .standby)
            #expect(screenMutedTemp?.detail == "已临时设为输入（松开/闭麦自动恢复）")
            #expect(screenMutedTemp?.actions == [.restoreDefaultInput])

            // 5. Screen mode streaming + notSystemInput -> live pill with Switch, Sound Settings, Mute
            let screenLiveNotInput = HostRemoteMicIndicatorPolicy.copy(
                for: .init(
                    mode: .screen,
                    gateState: .streaming,
                    controllerName: "Dell Linux",
                    isConnected: true,
                    defaultInputNotice: .notSystemInput
                ),
                locale: "zh-Hans"
            )
            #expect(screenLiveNotInput?.tint == .live)
            #expect(screenLiveNotInput?.actions == [.switchDefaultInput, .openSoundSettings, .mute])

            // 6. Expanded barFrame adapts width when default-input actions are shown
            let screen = CGRect(x: 0, y: 0, width: 1_440, height: 900)
            let visible = CGRect(x: 0, y: 0, width: 1_440, height: 875)
            if let micNotInput {
                let expanded = HostRemoteMicIndicatorPolicy.barFrame(screen: screen, visible: visible, for: micNotInput)
                #expect(expanded.width == HostRemoteMicIndicatorPolicy.barExpandedMaxWidth)
                #expect(expanded.midX == screen.midX)
            }
        }

        @Test func barFrameCentersUnderMenuBarAndExclusionOwnerIsIsolated() {
            let screen = CGRect(x: 0, y: 0, width: 1_440, height: 900)
            let visible = CGRect(x: 0, y: 0, width: 1_440, height: 875)
            let frame = HostRemoteMicIndicatorPolicy.barFrame(screen: screen, visible: visible)
            #expect(frame.width == HostRemoteMicIndicatorPolicy.barMaxWidth)
            #expect(frame.height == HostRemoteMicIndicatorPolicy.barHeight)
            #expect(frame.midX == screen.midX)
            #expect(frame.maxY == visible.maxY - 8)

            let registry = HostCaptureExclusionRegistry()
            registry.set([10], for: HostCaptureExclusionRegistry.privacyOwner)
            registry.set([20], for: HostCaptureExclusionRegistry.remoteMicIndicatorOwner)
            #expect(registry.windowIDs == [10, 20])
            registry.set([], for: HostCaptureExclusionRegistry.remoteMicIndicatorOwner)
            #expect(registry.windowIDs == [10])
        }
    }
#endif
