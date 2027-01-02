import SwiftUI

struct SessionComputerMenu: View {
  let name: String
  let server: String?
  let pair: () -> Void

  var body: some View {
    Menu {
      Label(name, systemImage: "checkmark")
      if let server {
        Section(L10n.isZh ? "连接地址" : "Address") { Text(verbatim: server) }
      }
      Button(L10n.isZh ? "更换电脑／重新配对" : "Replace pairing", action: pair)
    } label: {
      HStack(spacing: 5) {
        Image(lucide: "desktopcomputer").font(.system(size: 14))
        Text(name).lineLimit(1).truncationMode(.middle)
        Image(lucide: "chevron.down").font(.caption2)
      }.font(NextingTheme.captionFont(12)).foregroundStyle(NextingTheme.textSecondary)
    }
  }
}

struct SessionModePicker: View {
  typealias ModeRow = (id: String, title: String, subtitle: String, icon: String)
  typealias AgentListCopy = L10n.ConnectionMode.AgentList
  enum ListScreen { case modes, manage }
  let engines: [String]
  let selected: String
  let scope: String
  let state: String
  let relayConnected: Bool
  let peerOffline: Bool
  let link: SessionLinkStatus
  let computer: SessionComputerMenu
  let change: (String) -> Void
  let retry: () -> Void
  @State private var showingAddAgent = false
  @State private var scanUpdatedInvitation = false
  @State var listScreen = ListScreen.modes
  @State var listPreferences = ConnectionModeListPreferences()
  @State var lastRemovedAgent: String?

  private func text(_ zh: String, _ en: String) -> String { L10n.isZh ? zh : en }
  var supportedModes: [ModeRow] {
    [
      ("cc", "Claude Code", text("远程接管 Mac 上的 Claude Code", "Drive Claude Code on your Mac"), "logo-anthropic"),
      ("codex", "Codex", text("远程接管 Mac 上的 Codex", "Drive Codex on your Mac"), "logo-openai"),
      ("grok", "Grok Build", text("远程接管 Mac 上的 Grok Build", "Drive Grok Build on your Mac"), "logo-grok"),
      ("cursor", "Cursor", text("在手机上计划、构建和审查 Mac 上的 Cursor 任务", "Plan, build, and review Cursor work on your Mac"), "logo-cursor"),
      ("opencode", "OpenCode", text("连接电脑上的 OpenCode", "Connect to OpenCode on your computer"), "AgentOpenCodeMark"),
      ("kimi", "Kimi Code", text("连接电脑上的 Kimi Code", "Connect to Kimi Code on your computer"), "logo-kimi"),
      ("hermes", "Hermes", text("连接电脑上的 Hermes", "Connect to Hermes on your computer"), "logo-hermes"),
      ("openclaw", "OpenClaw", text("连接电脑上的 OpenClaw", "Connect to OpenClaw on your computer"), "logo-openclaw"),
      ("dsh", "DeepSeek Harness", text("连接电脑上的 DeepSeek Harness", "Connect to DeepSeek Harness on your computer"), "logo-deepseek"),
      ("pi", "Pi", text("连接电脑上的 Pi", "Connect to Pi on your computer"), "AgentPiMark"),
      ("antigravity", "Antigravity", text("连接电脑上的 Antigravity", "Connect to Antigravity on your computer"), "AgentAntigravityMark")
    ]
  }
  var eligibleModes: [ModeRow] {
    supportedModes.filter { engines.contains($0.id) }
  }
  func agentRows(_ ids: [String], from modes: [ModeRow]) -> [ModeRow] {
    ids.compactMap { id in modes.first { $0.id == id } }
  }
  func isSelected(_ id: String) -> Bool { id == selected }
  func updateListPreferences(_ change: (inout ConnectionModeListPreferences) -> Void) {
    change(&listPreferences)
    listPreferences.save(accountID: scope)
  }
  private var agentStatus: String {
    if state == "ready" { return text("就绪", "Ready") }
    if peerOffline { return text("离线", "Offline") }
    if relayConnected && state == "synchronizing" { return text("正在同步会话", "Syncing sessions") }
    return text("等待连接", "Waiting for connection")
  }
  var body: some View {
    VStack(spacing: 0) {
      listHeader
      if listScreen == .manage { manageAgents } else {
        ScrollView {
          VStack(alignment: .leading, spacing: NextingTheme.spacingSM) {
            let ids = listPreferences.visibleIDs(among: eligibleModes.map(\.id))
            ForEach(agentRows(ids, from: eligibleModes), id: \.id) { mode in
              Button { change(mode.id) } label: {
                let selected = isSelected(mode.id)
                SessionModeRow(
                  mode: (mode.id, mode.title, selected ? agentStatus : mode.subtitle, mode.icon),
                  selected: selected, available: selected ? (state == "ready") : nil,
                  badge: mode.id == "cloud" ? "Pro" : nil)
                  .padding(NextingTheme.spacingMD)
                  .background(selected ? NextingTheme.accentSoft : NextingTheme.surface)
                  .cornerRadius(NextingTheme.radiusSM)
              }.buttonStyle(.plain).accessibilityIdentifier("mode-" + mode.id)
            }
            Button { showingAddAgent = true } label: {
              HStack(spacing: NextingTheme.spacingMD) {
                Image(lucide: "plus.circle.fill").font(.system(size: 18, weight: .light)).frame(width: 28)
                Text(text("接入 Agent", "Connect an Agent")).font(NextingTheme.bodyFont(14))
                Spacer()
                Image(lucide: "chevron.right").font(.system(size: 12, weight: .medium))
              }.foregroundStyle(NextingTheme.textSecondary).padding(NextingTheme.spacingMD)
                .background(NextingTheme.surface).cornerRadius(NextingTheme.radiusSM)
            }.buttonStyle(.plain).accessibilityIdentifier("connection-add")
            Text(text("连接状态", "CONNECTION STATUS"))
              .font(NextingTheme.monoFont(11)).foregroundStyle(NextingTheme.textTertiary)
              .tracking(1).padding(.top, NextingTheme.spacingLG)
            SessionLinkCard(status: link, recheck: retry)
          }.padding(.horizontal, NextingTheme.spacingLG).padding(.bottom, NextingTheme.spacingLG)
        }
      }
    }.frame(maxHeight: .infinity, alignment: .top).background(NextingTheme.background)
      .presentationDetents([.large])
      .sheet(isPresented: $showingAddAgent, onDismiss: {
        if scanUpdatedInvitation {
          scanUpdatedInvitation = false
          computer.pair()
        }
      }) { addAgentSheet }
      .onAppear { listPreferences = .load(accountID: scope) }
  }
  private var addAgentSheet: some View {
    NavigationStack {
      List {
        Section {
          Text(computer.name).font(.headline)
          ForEach(eligibleModes, id: \.id) { mode in
            Button {
              updateListPreferences { $0.restore(mode.id, makeVisible: true) }
              showingAddAgent = false
              change(mode.id)
            } label: {
              HStack {
                Image(mode.icon).resizable().scaledToFit().frame(width: 28, height: 28)
                Text(mode.title)
                Spacer()
                Image(lucide: "chevron.right").foregroundStyle(.secondary)
              }.frame(minHeight: 44)
            }.accessibilityIdentifier("setup-" + mode.id)
          }
        } header: { Text(text("此电脑已授权的 Agent", "Agents granted on this computer")) }
        let additional = supportedModes.filter { !engines.contains($0.id) }
        if !additional.isEmpty {
          Section {
            ForEach(additional, id: \.id) { mode in
              HStack(spacing: 12) {
                Image(mode.icon).resizable().scaledToFit().frame(width: 28, height: 28)
                Text(mode.title)
              }.frame(minHeight: 44)
            }
            Button(text("扫描新邀请", "Scan a new invitation")) {
              scanUpdatedInvitation = true
              showingAddAgent = false
            }.accessibilityIdentifier("scan-updated-invitation")
          } header: {
            Text(text("更多可接入的 Agent", "More agents you can connect"))
          } footer: {
            Text(text("在这台电脑上启用想用的 Agent，用同一个桥生成包含它的新邀请，再用手机扫码。", "Enable the agent on this computer, create a new invitation for it using the same bridge, then scan it here."))
          }
        }

      }.scrollContentBackground(.hidden).background(NextingTheme.background)
        .navigationTitle(text("接入 Agent", "Connect an Agent"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .confirmationAction) {
            Button(text("完成", "Done")) { showingAddAgent = false }
          }
        }
    }
  }
}
