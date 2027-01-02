import SwiftUI

enum SessionSettingsPage: Hashable { case devices, notifications, more, privacy, about }

struct SessionSettingsBadge: View {
  var symbol = "person.crop.circle"
  var body: some View {
    Image(systemName: symbol)
      .font(.system(size: 19, weight: .medium)).foregroundStyle(NextingTheme.textPrimary)
      .frame(width: 36, height: 36).background(NextingTheme.surfaceLight, in: Circle())
      .overlay { Circle().stroke(NextingTheme.textPrimary.opacity(0.14), lineWidth: 1) }
      .shadow(color: .black.opacity(0.14), radius: 7, y: 2)
      .frame(width: 44, height: 44).contentShape(Rectangle())
  }
}

struct SessionSettingsDrawer: View {
  @Binding var path: [SessionSettingsPage]
  let origin: URL?
  let computer: String
  let mode: String?
  let screen: SessionScreen
  let remove: (() -> Void)?
  /// Two-link connection detail (phone ↔ relay ↔ computer) and its recheck.
  var link: SessionLinkStatus? = nil
  var recheck: () -> Void = {}
  @State private var confirmingRemoval = false
  @ObservedObject private var push = PushNotifications.shared
  let close, pair, scan, modes: () -> Void

  private func copy(_ zh: String, _ en: String) -> String { L10n.isZh ? zh : en }
  private var devices: String { copy("设备", "Devices") }
  private var more: String { copy("更多设置", "More Settings") }
  private var privacy: String { copy("隐私与安全", "Privacy and security") }
  private var about: String { copy("关于", "About") }
  private var notifications: String { copy("通知", "Notifications") }
  private var notificationStatus: String {
    PushPolicy.status(enabled: push.enabled, authorization: push.authorization, official: push.official, computer: push.computerState, zh: L10n.isZh)
  }
  private var version: String? { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String }

  var body: some View {
    NavigationStack(path: $path) {
      VStack(spacing: 0) {
        HStack {
          Text(copy("设置", "Settings")).font(NextingTheme.headlineFont(24))
          Spacer()
          Button(action: scan) { SessionSettingsBadge(symbol: "qrcode.viewfinder") }
            .accessibilityLabel(copy("扫码连接电脑", "Scan to connect a computer")).accessibilityIdentifier("settings-scan")
          Button(action: close) { SessionSettingsBadge() }
            .accessibilityLabel(copy("返回聊天", "Return to Chat")).accessibilityIdentifier("settings-close")
        }.padding(.horizontal, NextingTheme.spacingLG).padding(.vertical, NextingTheme.spacingSM)
        ScrollView {
          VStack(spacing: NextingTheme.spacingSM) {
            if origin != nil, let link {
              Text(copy("连接状态", "Connection"))
                .font(NextingTheme.captionFont(12)).foregroundStyle(NextingTheme.textTertiary)
                .frame(maxWidth: .infinity, alignment: .leading)
              SessionLinkCard(status: link, recheck: recheck)
            }
            NextingSettingsCategoryRow(icon: "iphone", title: devices, subtitle: origin == nil ? nil : computer) {
              path.append(.devices)
            }.accessibilityIdentifier("settings-devices")
            NextingSettingsCategoryRow(icon: "bell", title: notifications, subtitle: notificationStatus) {
              path.append(.notifications)
            }.accessibilityIdentifier("settings-notifications")
            NextingSettingsCategoryRow(icon: "ellipsis.circle", title: more, subtitle: copy("外观 · 字号 · 关于", "Appearance · Text Size · About")) {
              path.append(.more)
            }.accessibilityIdentifier("settings-more")
          }.padding(.horizontal, NextingTheme.spacingLG)
        }
      }.foregroundStyle(NextingTheme.textPrimary).background(NextingTheme.background)
        .toolbar(.hidden, for: .navigationBar)
        .navigationDestination(for: SessionSettingsPage.self) { page in
          ScrollView {
            switch page {
            case .devices:
              VStack(spacing: NextingTheme.spacingSM) {
                if let origin {
                  NextingCard {
                    Label(computer, systemImage: "desktopcomputer").font(.headline)
                    Text(verbatim: origin.absoluteString).font(.footnote).foregroundStyle(.secondary).textSelection(.enabled)
                    if let deviceID = screen.phoneDeviceID {
                      Text(copy("本机授权 ID", "Phone authorization ID")).font(.caption).foregroundStyle(.secondary)
                      Text(verbatim: deviceID).font(.footnote.monospaced()).textSelection(.enabled)
                    }
                  }
                  ForEach((screen.bridgeGrants ?? [:]).keys.sorted(), id: \.self) { engine in
                    NextingCard {
                      Text(["cc":"Claude Code", "grok":"Grok Build", "codex":"Codex", "cursor":"Cursor", "opencode": "OpenCode", "kimi": "Kimi Code", "hermes": "Hermes", "openclaw": "OpenClaw", "dsh": "DeepSeek Harness", "pi": "Pi", "antigravity": "Antigravity"][engine] ?? engine)
                      Text(engine == screen.engine ? computer : (screen.bridgeGrants?[engine] ?? "")).font(.footnote)
                      Text(engine != screen.engine ? copy("已授权 · 未观察", "Authorized · unobserved") :
                        screen.state == "ready" ? copy("会话已同步", "Sessions synced") :
                        screen.peerOffline ? copy("电脑离线", "Computer offline") :
                        screen.relayConnected ? copy("中转已连接，等待会话同步", "Relay connected · waiting for sessions") :
                        copy("尚未确认连接", "Connection unconfirmed")).font(.caption).foregroundStyle(.secondary)
                    }
                  }
                  NextingSettingsCategoryRow(icon: "arrow.up.arrow.down", title: L10n.ConnectionMode.title, subtitle: mode, action: modes)
                }
                NextingSettingsCategoryRow(icon: "plus.circle", title: origin == nil ? copy("连接电脑", "Connect computer") : copy("更换电脑／重新配对", "Replace pairing"), action: pair)
                if origin != nil, remove != nil {
                  Button(copy("移除本机配对", "Remove local pairing"), role: .destructive) { confirmingRemoval = true }
                    .frame(minHeight: 44)
                }
              }.padding(NextingTheme.spacingLG)
            case .notifications:
              VStack(alignment: .leading, spacing: NextingTheme.spacingSM) {
                NextingCard {
                  Toggle(notifications, isOn: $push.enabled).accessibilityIdentifier("settings-notifications-enabled")
                  Text(notificationStatus).font(.footnote).foregroundStyle(.secondary)
                  if push.enabled && push.authorization == .denied {
                    Button(copy("打开系统设置", "Open iOS Settings")) {
                      if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) }
                    }.frame(minHeight: 44)
                  }
                }
                NextingCard {
                  Toggle(copy("通知里显示会话标题", "Show conversation titles in notifications"), isOn: $push.titlesEnabled)
                    .disabled(!push.enabled).accessibilityIdentifier("settings-notification-titles")
                  Text(copy("关闭后，电脑不会把标题发给推送服务，通知只写电脑名称和「已完成／需要你批准」。", "When off, your computer does not send titles to the push service. Notifications show only the computer name and “finished” or “needs your approval”."))
                    .font(.footnote).foregroundStyle(.secondary)
                }
                Text(copy("Agent 做完一轮或需要批准时提醒。通知不含会话内容；点开后从电脑读取。", "Alerts when an Agent finishes a turn or needs approval. Notifications never contain conversation content; tap to read it from your computer."))
                  .font(.footnote).foregroundStyle(.secondary).padding(.horizontal, NextingTheme.spacingSM)
              }.padding(NextingTheme.spacingLG)
            case .more:
              VStack(alignment: .leading, spacing: NextingTheme.spacingSM) {
                AppearanceSection()
                TextScaleSection()
                NextingSettingsCategoryRow(icon: "lock.shield", title: privacy) { path.append(.privacy) }
                  .padding(.horizontal, NextingTheme.spacingLG)
                NextingSettingsCategoryRow(icon: "info.circle", title: about, subtitle: version) { path.append(.about) }
                  .padding(NextingTheme.spacingLG).accessibilityIdentifier("settings-about")
              }
            case .privacy:
              NextingCard {
                Text(copy("电脑保管完整会话。手机保存最近阅读的内容和草稿。", "Your computer owns the full history. This iPhone saves recent content and drafts."))
                Text(copy("配对时请核对 HTTPS 地址。中转管理设备授权和首次公钥目录，转发加密消息。", "Check the HTTPS address when pairing. Your relay manages grants and initial key discovery and forwards encrypted messages."))
                Text(copy("移除本机配对会清除本机授权和缓存。要让旧授权彻底失效，请在电脑上列出设备并撤销这台手机。复杂授权和表单请回到电脑处理。", "Removing local pairing clears credentials and cached conversations on this iPhone. To invalidate its grant, list devices on the computer and revoke this phone. Complete complex prompts and forms on the computer."))
              }.padding(NextingTheme.spacingLG)
            case .about:
              NextingCard {
                HStack(spacing: NextingTheme.spacingMD) {
                  Image("NextingMark").resizable().scaledToFit().frame(width: 36, height: 36)
                  VStack(alignment: .leading) {
                    Text(copy("Nexting 开源版", "Nexting Open Source")).font(.headline)
                    if let version { Text(version).font(.footnote).foregroundStyle(.secondary) }
                  }
                }
              }.padding(NextingTheme.spacingLG)
            }
          }.frame(maxWidth: .infinity).background(NextingTheme.background)
            .navigationTitle(page == .devices ? devices : page == .notifications ? notifications : page == .more ? more : page == .privacy ? privacy : about)
            .navigationBarTitleDisplayMode(.inline)
        }
    }.background(NextingTheme.background)
      .alert(copy("移除本机配对？", "Remove local pairing?"), isPresented: $confirmingRemoval) {
        Button(copy("移除", "Remove"), role: .destructive) { remove?() }
        Button(copy("取消", "Cancel"), role: .cancel) {}
      } message: { Text(copy("将清除此手机保存的草稿、正文和配对凭证。电脑上的设备授权需在电脑上另行撤销。", "Clears drafts, saved messages and pairing credentials on this iPhone. Revoke its grant on the computer separately.")) }
      .accessibilityAction(.escape) { if path.isEmpty { close() } else { path.removeLast() } }
  }
}
