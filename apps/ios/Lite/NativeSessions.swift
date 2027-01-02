import SwiftUI

struct SessionRow: Codable, Identifiable, Equatable, Sendable, CCPickerSession, GrokPickerSession, CodexSidebarSession {
  let id: String
  let source: String
  let title: String
  let folder: String

  let projectPath: String
  let pinned, archived, projectPinned, hasUnreadTurn: Bool?
  let snapshotPosition, pinnedPosition, projectPosition: Int?
  let projectId, projectRoot, repositoryId, repositoryName, runtimeKind, originSessionId: String?
  let presence, activity, pendingPromptId, historyKind: String?
  let `protocol`: String?
  let activeFlags: [String]?
  var sessionId: String { id }
  var sourceDeviceId: String { source }
  var isPinned: Bool { pinned == true }
  var isArchived: Bool { archived == true }
  var isLegacyACP: Bool {
    !(runtimeKind == "desktop" || self.protocol == "desktop_bridge" || historyKind == "cursor_desktop")
  }
  var continuationOriginId: String? { originSessionId.flatMap { $0.isEmpty || $0 == id ? nil : $0 } }
  var isContinuation: Bool { continuationOriginId != nil }
  var repositoryKey: String {
    if let repositoryId, !repositoryId.isEmpty { return repositoryId }
    return repositoryDisplayName.isEmpty ? "workspace" : "workspace:" + repositoryDisplayName
  }
  var repositoryDisplayName: String {
    if let repositoryName, !repositoryName.isEmpty { return repositoryName }
    return project
  }
  var lastActiveAt: String? { updatedAt }
  let status: String
  let isLiveSync: Bool
  let externalTerminal: Bool
  let updatedAt: String?
  var activityDate: Date? {
    guard let updatedAt else { return nil }
    return (try? Date(updatedAt, strategy: .iso8601.time(includingFractionalSeconds: true)))
      ?? (try? Date(updatedAt, strategy: .iso8601))
  }
  var cwd: String { folder }
  var key: String { id }

  var project: String { Self.projectName(folder) }
  /// The folder's last path component: the session cards show "/" + this.
  static func projectName(_ folder: String) -> String {
    folder.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\\", with: "/")
      .split(separator: "/").last.map(String.init) ?? ""
  }
  var displayTitle: String { title.isEmpty ? L10n.ui("未命名会话") : title }
}
struct SessionLine: Codable, Identifiable, Equatable {
  let id: String
  let role: String
  let text: String
  var delivery: String? = nil
  var page: Int? = nil
  /// Milliseconds since the epoch: send time, or the native message time.
  var at: Double? = nil
  /// Set on paper pages: whether this is the message's last page.
  var final: Bool? = nil
  /// Why a bubble did not reach the computer.
  var reason: String? = nil
  /// Claude Code: the structured transcript record behind this line.
  var block: CCWireBlock? = nil
  /// Codex: the structured transcript record behind this line.
  var codex: CodexWireBlock? = nil
  /// ACP agents (Kimi Code, OpenCode, ...): the record behind this line.
  var acp: AcpWireBlock? = nil
  /// Grok Build: the native record behind this line.
  var grok: GrokWireBlock? = nil
  /// Cursor: the structured transcript block behind this line.
  var cursor: CursorWireBlock? = nil
}
/// One readable line of an approval (apps/web/src/approval-summary.ts): the
/// command, a file, what an edit changes, or the reason.
struct SessionApprovalField: Decodable, Hashable {
  let kind, label, value: String
  var detail: String? = nil
}
struct SessionApproval: Decodable, Identifiable {
  let id, title, detail: String
  var fields = [SessionApprovalField]()
  let buttons: [String]
  let pending, enabled: Bool
  /// When set, replaces the "use the computer" note (empty: no note), for
  /// agents whose requests have no computer-side screen (ACP).
  var hint: String? = nil

  init(id: String, title: String, detail: String, fields: [SessionApprovalField] = [], buttons: [String],
       pending: Bool, enabled: Bool, hint: String? = nil) {
    self.id = id; self.title = title; self.detail = detail; self.fields = fields
    self.buttons = buttons; self.pending = pending; self.enabled = enabled; self.hint = hint
  }
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id); title = try c.decode(String.self, forKey: .title)
    detail = try c.decodeIfPresent(String.self, forKey: .detail) ?? ""
    // A malformed line never hides the request: drop the lines, keep the card.
    fields = (try? c.decodeIfPresent([SessionApprovalField].self, forKey: .fields)) ?? []
    buttons = try c.decode([String].self, forKey: .buttons)
    pending = try c.decode(Bool.self, forKey: .pending); enabled = try c.decode(Bool.self, forKey: .enabled)
    hint = try c.decodeIfPresent(String.self, forKey: .hint)
  }
  private enum CodingKeys: String, CodingKey { case id, title, detail, fields, buttons, pending, enabled, hint }

  /// The raw request opens folded when readable lines describe it.
  var detailFolded: Bool { !fields.isEmpty }
  /// Refusals look secondary; the first other answer is the primary one.
  static func isRefusal(_ label: String) -> Bool {
    ["拒绝", "取消请求", "拒绝计划", "Deny", "Reject", "Cancel"].contains { label.hasPrefix($0) }
      || label.lowercased().hasPrefix("reject") || label.lowercased().hasPrefix("deny") || label.hasPrefix("No")
  }
  var primaryIndex: Int? { buttons.indices.first { !Self.isRefusal(buttons[$0]) } }
  var showsComputerNote: Bool {
    hint == nil && (buttons.isEmpty || buttons == ["拒绝"] || buttons == ["取消请求"])
  }
}
/// A pending approval opened from its card: what the agent asks as readable
/// lines (raw request folded), and each answer it accepts, always in view.
struct SessionApprovalSheet: View {
  let card: SessionApproval
  let respond: (Int) -> Void
  let close: () -> Void
  @State private var rawOpen = false
  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          Text(card.title).font(.headline).textSelection(.enabled)
          ForEach(card.fields, id: \.self) { field in fieldView(field) }
          if !card.detail.isEmpty {
            if card.detailFolded {
              DisclosureGroup(L10n.ui("详细信息"), isExpanded: $rawOpen) { raw }
                .font(.footnote).foregroundStyle(.secondary)
            } else { raw }
          }
          if let hint = card.hint {
            if !hint.isEmpty { Text(L10n.ui(hint)).font(.footnote).foregroundStyle(.secondary) }
          } else if card.showsComputerNote {
            Text(L10n.ui("其他选项请在电脑上的对应会话处理。")).font(.footnote).foregroundStyle(.secondary)
          }
        }.padding().frame(maxWidth: .infinity, alignment: .leading)
      }
      // The answers stay in view however long the request is.
      .safeAreaInset(edge: .bottom) {
        VStack(spacing: 8) {
          ForEach(card.buttons.indices, id: \.self) { index in
            if index == card.primaryIndex {
              Button { respond(index) } label: { Text(L10n.ui(card.buttons[index])).frame(maxWidth: .infinity, minHeight: 30) }
                .buttonStyle(.borderedProminent)
            } else {
              Button { respond(index) } label: { Text(L10n.ui(card.buttons[index])).frame(maxWidth: .infinity, minHeight: 30) }
                .buttonStyle(.bordered)
            }
          }
        }
        .disabled(card.pending || !card.enabled)
        .padding(.horizontal).padding(.vertical, 10)
        .background(.bar)
        .accessibilityIdentifier("approval-actions")
      }
      .navigationTitle(L10n.ui("审批请求")).navigationBarTitleDisplayMode(.inline)
      .toolbar { Button(L10n.ui("关闭"), action: close) }
    }.presentationDragIndicator(.visible)
  }

  private var raw: some View {
    Text(card.detail).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
      .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder private func fieldView(_ field: SessionApprovalField) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      if !field.label.isEmpty {
        Text(field.kind == "change" ? field.label : L10n.ui(field.label)).font(.caption).foregroundStyle(.secondary)
      }
      switch field.kind {
      case "command", "change":
        Text(field.value).font(.callout.monospaced()).textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(10).background(Color.secondary.opacity(0.1), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        if field.kind == "change", let path = field.detail {
          Text(path).font(.caption2).foregroundStyle(.secondary).lineLimit(2).truncationMode(.middle)
        }
      case "file":
        Label { Text(field.value).font(.body.weight(.medium)) } icon: { Image(systemName: "doc") }
        if let path = field.detail {
          Text(path).font(.caption).foregroundStyle(.secondary).lineLimit(2).truncationMode(.middle).textSelection(.enabled)
        }
      default:
        Text(field.value).font(.body).textSelection(.enabled)
      }
    }
  }
}
struct SessionScreen: Decodable {
  var activityOrder: [SessionRow]?
  var approvals = [SessionApproval]()
  var state = "connecting", detail = "", engine = "", engines = [String]()
  var computerName, phoneDeviceID: String?
  var restoreID, restoreSource, localDraft: String?
  var bridgeGrants: [String: String]?
  var isLastContent: Bool?
  var bookmark: SessionCache.Bookmark?
  var preferenceScope = "", relayConnected = false, peerOffline = false
  var phoneOnline = true, link = SessionLink()
  /// The list shown is the last one saved on this phone, not yet confirmed.
  var rowsFromCache: Bool?
  var directoryLoaded = false, historyLoaded = false
  var hasOlder = false, readingHistory = false
  var canCreate = false, canStop = false, activity = ""
  var editable = false, selected = "", rows = [SessionRow](), messages = [SessionLine]()
  /// Claude Code: live state of the open conversation.
  var cc: CCWireLive?
  /// Codex: live state of the open conversation.
  var codexLive: CodexWireLive?
  /// Grok Build: the official status line of the open conversation.
  var grokLive: GrokWireLive?
  /// Cursor: footer state and review of the open conversation.
  var cursorLive: CursorWireLive?
}
@MainActor private final class SessionWorkspace: ObservableObject {
  #if NEXTING_COMMUNITY
  @Published var tasks: CommunityTasks?
  @Published var taskFailure = false
  #endif
  @Published var screen = SessionScreen()
  @Published var problem = ""
  @Published var sending = false
  @Published var creating = false
  @Published var newSheet = false
  @Published var newFolder = ""
  @Published var firstMessage = ""
  @Published var codexHost: CodexDraftDestination?
  @Published var createError = ""
  /// Counts confirmed creations, including one the computer confirmed after
  /// this phone had stopped waiting (Codex and Cursor cold starts).
  @Published var created = 0

  @Published var drafts = [String: String]()
  private var transport: SessionTransport?
  private var reachedComputer = false
  var connected: Bool { transport != nil }
  private var network: PhoneNetworkMonitor?
  private var draftKey: String { Self.key(screen.engine, row?.source ?? "", screen.selected) }
  private static func key(_ engine: String, _ source: String, _ id: String) -> String {
    SessionTransport.json([engine, source, id])
  }
  var row: SessionRow? { screen.rows.first { $0.id == screen.selected } }
  var draft: String {
    get { drafts[draftKey] ?? "" }
    set {
      guard let row else { return }
      drafts[draftKey] = newValue
      transport?.saveDraft(newValue, engine: screen.engine, source: row.source, id: row.id)
    }
  }
  func open(_ url: URL, saved: (String) -> Void) async {
    problem = ""
    #if NEXTING_COMMUNITY
    tasks = nil
    taskFailure = false
    #endif
    screen = SessionScreen()
    let invitation = SelfHostedSessions.invitation(url.absoluteString) != nil
    guard let origin = invitation ? SelfHostedSessions.pairingOrigin(url) : (SelfHostedSessions.isOrigin(url) ? url : nil) else {
      problem = L10n.ui("连接地址无效，请重新扫码。")
      return
    }
    let t = SessionTransport(origin: origin)
    transport?.stop()
    transport = t
    let key = "grant:" + origin.absoluteString
    do {
      let grant: [String: Any]
      if invitation {
        grant = try await t.redeem(url)
        guard !Task.isCancelled, transport === t else { return }
        try SessionKeys.write(key, SessionTransport.json(grant))
        saved(origin.absoluteString)
      } else if let stored = try SessionKeys.read(key),
        let value = try JSONSerialization.jsonObject(with: Data(stored.utf8)) as? [String: Any]
      {
        grant = value
      } else {
        throw SessionFailure(L10n.ui("请打开左侧栏，用电脑生成的新配对码重新连接。"))
      }
      reachedComputer = false
      PushNotifications.shared.send = { [weak t] name, value in t?.action(name, value) }
      t.event = { [weak self, weak t] name, value in
        guard let self, let t, self.transport === t else { return }
        switch name {
        #if NEXTING_COMMUNITY
        case "tasks":
          self.tasks = value as? CommunityTasks
          self.taskFailure = self.tasks == nil
        case "tasksFailed":
          self.taskFailure = true
          self.tasks = nil
        #endif
        case "view":
          if let view = value as? SessionScreen {
            self.screen = view
            let push = PushNotifications.shared
            push.viewing = view.selected.isEmpty ? nil : PushRoute(engine: view.engine, sessionId: view.selected)
            if let name = view.computerName, !name.isEmpty { push.computerName = name }
            // Notification permission is asked after pairing worked, not at launch.
            if view.state == "ready" && !self.reachedComputer { self.reachedComputer = true; push.connectedToComputer() }
            if let saved = view.localDraft, let row = self.row {
              let key = Self.key(view.engine, row.source, row.id)
              if self.drafts[key] == nil { self.drafts[key] = saved }
            }
          }
        case "authorizationLost":
          self.drafts.removeAll()
          self.screen = SessionScreen()
          self.problem = L10n.isZh ? "授权已失效，请重新配对。" : "Authorization expired. Pair again."
          if value as? Bool == false {
            self.problem = L10n.isZh ? "授权已失效，未能清除本地数据。请解锁后在设置中移除配对。" :
              "Access expired. Unlock your phone and remove the pairing in Settings to finish clearing local data."
          }
          self.stop()
        case "created":
          guard let result = value as? [String: Any], let id = result["id"] as? String,
            let engine = result["engine"] as? String, let source = result["source"] as? String,
            let text = result["text"] as? String else { return }
          if result["keepDraft"] as? Bool == true {
            self.drafts[Self.key(engine, source, id)] = text
            self.sending = ["cc", "grok", "opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity"].contains(engine)
          }
          self.creating = false
          self.createError = ""
          self.codexHost = nil
          self.newSheet = false
          self.firstMessage = ""
          self.newFolder = ""
          self.created += 1
        case "creationFailed":
          self.creating = false
          self.createError = value as? String ?? L10n.ui("电脑尚未确认新会话。")
        case "submitted":
          if let m = value as? [String: String], let id = m["id"], let e = m["engine"],
            let source = m["source"]
          {
            let key = Self.key(e, source, id)
            if self.drafts[key] == m["text"] {
              self.drafts[key] = ""
              t.saveDraft("", engine: e, source: source, id: id)
            }
          }
          self.sending = false
        case "failed":
          self.problem = value as? String ?? L10n.ui("操作未完成。")
          self.sending = false
        case "push":
          PushNotifications.shared.computerAnswered(value)
        case "signal":
          PushNotifications.shared.localSignal(value)
        case "restoreDraft":
          // A discarded undelivered bubble returns its text after any draft.
          guard let m = value as? [String: String], let id = m["id"], let e = m["engine"],
            let source = m["source"], let text = m["text"] else { return }
          let key = Self.key(e, source, id)
          let current = self.drafts[key] ?? ""
          let merged = current.isEmpty ? text : current + "\n" + text
          self.drafts[key] = merged
          t.saveDraft(merged, engine: e, source: source, id: id)
        default: break
        }
      }
      try await t.start(grant)
      // A notification tapped before the computer connected.
      if let route = PushNotifications.shared.pendingRoute {
        PushNotifications.shared.pendingRoute = nil
        t.action("open", ["engine": route.engine, "sessionId": route.sessionId])
      }
      // Reconfirm on every network change; dims the status while offline.
      network?.stop()
      let monitor = PhoneNetworkMonitor()
      network = monitor
      monitor.start { [weak self, weak t] online in
        guard let self, let t, self.transport === t else { return }
        t.action("network", online)
      }
    } catch {
      if !Task.isCancelled, transport === t {
        screen.state = "error"
        problem = error.localizedDescription
      }
    }
  }
  func act(_ name: String, _ value: Any = NSNull()) {
    problem = ""
    transport?.action(name, value)
  }
  func send() {
    guard let row, !sending, screen.editable,
      !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return }
    sending = true
    act("send", ["text": draft, "id": row.id, "source": row.source, "engine": screen.engine])
  }
  /// Retry or discard a bubble that did not reach the computer.
  /// The protocol removes the bubble before resending, so a second tap finds nothing.
  func delivery(_ action: String, id: String) {
    if action == "retry" && !screen.editable { return }
    act(action, ["id": id])
  }
  func remember(_ mark: SessionCache.Bookmark?, engine: String, row: SessionRow) {
    transport?.remember(mark, engine: engine, source: row.source, id: row.id)
  }
  func create() {
    guard screen.canCreate, !creating else { return }
    var request = ["engine": screen.engine, "cwd": newFolder, "text": firstMessage]
    if screen.engine == "codex" {
      guard codexHost == .bridge else { return }
      request["hostTarget"] = CodexDraftDestination.bridge.rawValue
    }
    creating = true
    createError = ""
    act("create", request)
  }
  func stop() {
    #if NEXTING_COMMUNITY
    tasks = nil
    taskFailure = false
    #endif
    if transport != nil { PushNotifications.shared.send = nil; PushNotifications.shared.viewing = nil }
    network?.stop(); network = nil
    transport?.stop()
    transport = nil
  }
  /// Background stops polling and reconnects; foreground reconfirms the connection.
  func lifecycle(active: Bool) { transport?.action(active ? "foreground" : "background") }
}

struct NativeSessions: View {
  let url: URL?
  let saved: (String) -> Void
  let pair: () -> Void
  var scan: (() -> Void)? = nil
  var forgetPairing: (() -> Void)? = nil
  var closeWorkspace: (() -> Void)? = nil
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  private enum Drawer { case home, settings }
  @State private var openDrawer: Drawer?
  @State private var settingsPath: [SessionSettingsPage] = []
  @GestureState private var drawerDrag: CGFloat = 0
  @StateObject private var model = SessionWorkspace()
  @State private var approvalID: String?
  @State private var connectionAttempt = 0
  @State private var composingNew = false
  @State private var pendingProjects = [String: String]()
  @State private var pendingMessages = [String: String]()
  @State private var choosingMode = false
  #if NEXTING_COMMUNITY
  @State private var showingTasks = false
  @State private var pairAfterTasks = false
  #endif
  @State private var showingDirectory = false
  @State private var pairAfterMode = false
  @State private var createAfterDirectory = false
  @State private var searching = false
  @State private var query = ""
  @State private var lastSelected = [String: String]()
  @State private var expandedClosed = Set<String>()
  @State private var collapsed = Set<String>()

  private let names = [
    "cc": "Claude Code", "codex": "Codex", "cursor": "Cursor", "opencode": "OpenCode", "kimi": "Kimi Code", "hermes": "Hermes", "openclaw": "OpenClaw", "dsh": "DeepSeek Harness", "pi": "Pi", "antigravity": "Antigravity", "grok": "Grok Build",
  ]
  private var view: SessionScreen { model.screen }
  private var engineName: String { names[view.engine] ?? "Nexting" }
  private var notice: String { model.problem.isEmpty ? view.detail : model.problem }
  /// Header dot, two-link detail and the in-page line all derive from this.
  private var link: SessionLinkStatus {
    SessionLinkStatus(state: view.state, link: view.link, phoneOnline: view.phoneOnline, computer: computerName,
                      hasContent: !view.rows.isEmpty || !view.messages.isEmpty)
  }
  /// Operation problems only; connectivity is shown by the status line.
  private var issue: String? {
    if !model.problem.isEmpty { return model.problem }
    if link.readFailure { return L10n.isZh ? "暂时无法读取会话，请重试" : "Could not load conversations. Try again." }
    return nil
  }
  private var computerName: String {
    if let name = view.computerName, !name.isEmpty { return name }
    return L10n.isZh ? "已配对电脑" : "Paired computer"
  }
  private var computer: SessionComputerMenu {
    SessionComputerMenu(name: computerName, server: url?.host, pair: pair)
  }
  private func retry() {
    if view.engines.isEmpty { model.stop(); connectionAttempt += 1 }
    else { model.act("refresh") }
  }
  private func newSession() {
    model.createError = ""
    if !composingNew && model.firstMessage.isEmpty { model.firstMessage = pendingMessages[view.engine] ?? "" }
    if model.newFolder.isEmpty { model.newFolder = pendingProjects[view.engine] ?? "" }
    if showingDirectory { createAfterDirectory = true; showingDirectory = false }
    else { model.newSheet = true }
  }
  private func chooseMode(_ engine: String) {
    choosingMode = false
    guard engine != view.engine else { return }
    pendingMessages[view.engine] = model.firstMessage
    pendingProjects[view.engine] = model.newFolder
    composingNew = false
    model.firstMessage = pendingMessages[engine] ?? ""
    model.newFolder = pendingProjects[engine] ?? ""
    searching = false
    query = ""
    expandedClosed.removeAll()
    collapsed.removeAll()
    model.act("engine", engine)
  }
  private var recentRows: [SessionRow] {
    Array((view.activityOrder ?? []).prefix(8))
  }

  var body: some View {
    GeometryReader { geometry in
      let width = min(geometry.size.width, min(max(geometry.size.width * 0.88, 320), 390))
      let home: CGFloat = openDrawer == .settings ? 0 : min(width, max(0, (openDrawer == .home ? width : 0) + drawerDrag))
      let settings: CGFloat = openDrawer == .home ? 0 : min(width, max(0, (openDrawer == .settings ? width : 0) - drawerDrag))
      ZStack {
        chat.allowsHitTesting(openDrawer == nil).accessibilityHidden(openDrawer != nil)
        if max(home, settings) > 0 {
          Color.black.opacity(0.16 * max(home, settings) / max(width, 1)).ignoresSafeArea()
            .onTapGesture { setDrawer(nil) }
            .accessibilityLabel(L10n.ui("关闭侧栏")).accessibilityAddTraits(.isButton)
        }
        drawerPanel(width: width, alignment: .leading, offset: home - width, active: openDrawer == .home) {
          drawer
        }
        drawerPanel(width: width, alignment: .trailing, offset: width - settings, active: openDrawer == .settings) {
          SessionSettingsDrawer(path: $settingsPath, origin: url, computer: computerName,
            mode: view.engine.isEmpty ? nil : engineName, screen: view, remove: forgetPairing.map { forget in { model.stop(); forget() } },
            link: view.engine.isEmpty ? nil : link, recheck: retry, close: { setDrawer(nil) },
            pair: pair, scan: { setDrawer(nil); (scan ?? pair)() }, modes: { choosingMode = true })
        }
      }
      .simultaneousGesture(DragGesture(minimumDistance: 10)
        .updating($drawerDrag) { drag, delta, _ in
          if let side = gestureSide(drag, screen: geometry.size.width) {
            let dx = drag.translation.width
            delta = side == .home ? (openDrawer == nil ? max(0, dx) : min(0, dx))
                                  : (openDrawer == nil ? min(0, dx) : max(0, dx))
          }
        }.onEnded { drag in
          guard let side = gestureSide(drag, screen: geometry.size.width) else { return }
          let towardsOpen = drag.predictedEndTranslation.width * (side == .home ? 1 : -1)
          if openDrawer == nil && towardsOpen > width / 3 { setDrawer(side) }
          else if openDrawer != nil && towardsOpen < -width / 3 { setDrawer(nil) }
        })
    }
  }

  private func drawerPanel<Content: View>(width: CGFloat, alignment: Alignment, offset: CGFloat,
    active: Bool, @ViewBuilder content: () -> Content) -> some View {
    content().frame(width: width).frame(maxHeight: .infinity)
      .background { RoundedRectangle(cornerRadius: 26, style: .continuous)
        .fill(page).ignoresSafeArea(.container, edges: .vertical) }
      .offset(x: offset).frame(maxWidth: .infinity, alignment: alignment)
      .allowsHitTesting(active).accessibilityElement(children: .contain).accessibilityHidden(!active)
  }

  private func gestureSide(_ drag: DragGesture.Value, screen: CGFloat) -> Drawer? {
    guard !model.creating, abs(drag.translation.width) > abs(drag.translation.height) * 1.5 else { return nil }
    if let openDrawer {
      return openDrawer == .settings && !settingsPath.isEmpty ? nil : openDrawer
    }
    if drag.startLocation.x < 48 && drag.translation.width > 0 { return .home }
    if drag.startLocation.x > screen - 48 && drag.translation.width < 0 { return .settings }
    return nil
  }
  private func setDrawer(_ side: Drawer?) {
    if side != nil { UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) }
    withAnimation(reduceMotion ? nil : .spring(response: 0.30, dampingFraction: 0.8)) {
      openDrawer = side
      if side != .settings { settingsPath.removeAll() }
    }
  }
  private var drawer: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 4) {
        Image("NextingMark").renderingMode(.original).resizable().scaledToFit().frame(width: 25, height: 25)
        Text("Nexting").font(.system(size: 20, weight: .semibold))
        Spacer(minLength: 0)
        if url != nil {
          Button {
            setDrawer(nil); query = ""; searching = true; showingDirectory = true
          } label: { Image(lucide: "magnifyingglass").frame(width: 44, height: 44) }
            .accessibilityLabel(L10n.ui("搜索会话")).accessibilityIdentifier("drawer-search")
        }
        Button { setDrawer(nil) } label: { Image(lucide: "sidebar.left").frame(width: 44, height: 44) }
          .accessibilityLabel(L10n.ui("收起侧栏")).accessibilityIdentifier("drawer-close")
      }.frame(height: 44).padding(.bottom, NextingTheme.spacingSM)
      ScrollView {
        VStack(alignment: .leading, spacing: 2) {
          Button { setDrawer(nil); if url == nil { pair() } else { newSession() } } label: {
            Label(url == nil ? L10n.ui("连接电脑") : L10n.Codex.newSession,
                  systemImage: url == nil ? "desktopcomputer" : "square.and.pencil")
              .font(.system(size: 15, weight: .medium))
              .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).padding(.horizontal, 12)
          }.disabled(url != nil && !view.canCreate)
          if url != nil {
            HStack {
              Text(L10n.Codex.recentSessions).foregroundStyle(muted)
              Spacer()
              Button(L10n.Codex.viewAll) {
                setDrawer(nil); query = ""; searching = false; showingDirectory = true
              }.foregroundStyle(accent)
            }.font(.footnote).frame(minHeight: 44).padding(.horizontal, 12)
            if recentRows.isEmpty {
              if let issue {
                HStack {
                  Text(issue).font(.footnote).foregroundStyle(muted)
                  Spacer()
                  Button(L10n.Connection.retry, action: retry).font(.footnote).foregroundStyle(accent)
                }.padding(.horizontal, 12).frame(minHeight: 44)
              } else if view.directoryLoaded {
                Text(L10n.isZh ? "这台电脑还没有会话" : "No conversations on this computer yet")
                  .font(.footnote).foregroundStyle(muted).padding(.horizontal, 12).frame(minHeight: 44)
              } else {
                ProgressView().frame(maxWidth: .infinity, minHeight: 44)
                  .accessibilityLabel(L10n.ui("正在读取会话"))
              }
            }
            ForEach(recentRows) { row in
              WorkspaceSessionRow(title: row.displayTitle,
                                  selected: model.row?.id == row.id && model.row?.source == row.source) {
                selectSession(row)
              }.accessibilityIdentifier("session-" + row.id).opacity(view.rowsFromCache == true ? 0.6 : 1)
            }
          }
        }
      }
      if let url {
        Divider()
        SessionComputerMenu(name: computerName, server: url.host) { setDrawer(nil); pair() }
          .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading).padding(.horizontal, 12)
      }
      if let closeWorkspace { Button(L10n.ui("关闭电脑会话"), action: closeWorkspace).frame(minHeight: 44) }
    }.foregroundStyle(NextingTheme.textPrimary)
      .padding(.horizontal, NextingTheme.spacingLG).buttonStyle(.plain)
      .accessibilityAction(.escape) { setDrawer(nil) }
  }

  #if NEXTING_COMMUNITY
  private var hasTasks: Bool { view.bridgeGrants?["scheduler"] != nil }

  @ViewBuilder private var taskBoard: some View {
    if let tasks = model.tasks {
      CommunityTaskBoard(tasks: tasks, send: { model.act("task", $0) }, pair: {
        if showingTasks { pairAfterTasks = true; showingTasks = false } else { pair() }
      })
    } else if model.taskFailure {
      ContentUnavailableView {
        Label(L10n.isZh ? "暂时无法打开任务" : "Tasks unavailable", systemImage: "exclamationmark.circle")
      } description: {
        Text(L10n.isZh ? "请检查存储空间和电脑的授权。" : "Check storage and access on the computer.")
      } actions: {
        Button(L10n.isZh ? "重试" : "Retry") { model.stop(); connectionAttempt += 1 }
      }
    } else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
  }

  private var taskButton: some View {
    Button { showingTasks = true } label: {
      Image(systemName: "checklist").font(.title3).frame(width: 40, height: 44)
        .overlay(alignment: .topTrailing) {
          if let count = model.tasks?.attention, count > 0 {
            Text(String(count)).font(.caption2.bold()).foregroundStyle(.white)
              .padding(4).background(NextingTheme.accent, in: Circle())
          }
        }
    }.accessibilityLabel(L10n.isZh ? "任务" : "Tasks").accessibilityIdentifier("open-tasks")
      .disabled(model.creating)
      .sheet(isPresented: $showingTasks, onDismiss: {
        if pairAfterTasks { pairAfterTasks = false; pair() }
      }) {
        NavigationStack {
          taskBoard.navigationTitle(L10n.isZh ? "任务" : "Tasks").navigationBarTitleDisplayMode(.inline)
            .toolbar {
              ToolbarItem(placement: .confirmationAction) {
                Button(L10n.isZh ? "完成" : "Done") { showingTasks = false }
              }
            }
        }
      }
  }
  #endif

  @ViewBuilder private var workspacePane: some View {
    #if NEXTING_COMMUNITY
    if hasTasks && view.engines.isEmpty { taskBoard }
    else { sessionPane }
    #else
    sessionPane
    #endif
  }

  @ViewBuilder private var sessionPane: some View {
    if url != nil, !view.engine.isEmpty, let bar = link.bar { SessionSyncBar(bar: bar, retry: retry) }
    if composingNew {
      newConversation
    } else if let row = model.row {
      if !model.problem.isEmpty || (!notice.isEmpty && notice != "Connected · end-to-end encrypted" && link.bar == nil) {
        HStack {
          Text(L10n.ui(model.problem.isEmpty ? notice : model.problem)).font(.footnote)
          Spacer()
          Button(L10n.ui("刷新"), action: retry).font(.footnote)
        }.foregroundStyle(.secondary).padding(.horizontal, 16).padding(.vertical, 8)
      }
      if view.isLastContent == true {
        Text(L10n.isZh ? "上次内容 · 等待电脑同步" : "Last saved conversation · waiting for your computer")
          .font(.footnote).foregroundStyle(muted).accessibilityIdentifier("last-content")
      }
      conversation(row)
    } else {
      emptyChat
    }
  }

  private var chat: some View {
    VStack(spacing: 0) {
      ZStack {
        Button {
          if url == nil { pair() }
          else if !view.engines.isEmpty { choosingMode = true }
          else { setDrawer(.settings) }
        } label: {
          if view.engine.isEmpty {
            #if NEXTING_COMMUNITY
            Text(hasTasks ? (L10n.isZh ? "任务" : "Tasks") : "Nexting Community").font(.headline).frame(minHeight: 44)
            #else
            Text("Chat").font(.headline).frame(minHeight: 44)
            #endif
          }
          else { EngineChip(name: engineName, engine: view.engine, connected: view.state == "ready", switchable: true, dot: url == nil ? nil : link.dotColor) }
        }.disabled(model.creating).accessibilityLabel(L10n.ui("切换引擎")).accessibilityValue(engineName).accessibilityIdentifier("mode-picker")
        HStack {
          Button { setDrawer(.home) } label: {
            Image("NextingMark").renderingMode(.original).resizable().scaledToFit().padding(6)
              .frame(width: 40, height: 40).background(NextingTheme.surfaceLight, in: RoundedRectangle(cornerRadius: 14))
              .overlay { RoundedRectangle(cornerRadius: 14).stroke(NextingTheme.divider, lineWidth: 0.5) }
              .shadow(color: .black.opacity(0.07), radius: 8, y: 3)
          }.disabled(model.creating).accessibilityLabel(L10n.ui("打开首页侧栏")).accessibilityIdentifier("open-drawer")
          Spacer()
          #if NEXTING_COMMUNITY
          if hasTasks && !view.engines.isEmpty { taskButton }
          #endif
          Button { setDrawer(.settings) } label: { SessionSettingsBadge() }
            .disabled(model.creating).accessibilityLabel(L10n.isZh ? "打开设置" : "Open Settings")
            .accessibilityIdentifier("open-settings")
        }
      }.buttonStyle(.plain).foregroundStyle(NextingTheme.textPrimary).frame(height: 44).padding(.horizontal, 16)
      workspacePane
    }.background(NextingTheme.paper.ignoresSafeArea()).task(id: connectionAttempt) {
      if let url { await model.open(url, saved: saved) }
    }.onDisappear { model.stop() }
      .onReceive(PushNotifications.shared.$pendingRoute) { route in
        // Opening a notification: show that conversation (or keep it for the next connection).
        guard let route, model.connected else { return }
        PushNotifications.shared.pendingRoute = nil
        setDrawer(nil); showingDirectory = false
        model.act("open", ["engine": route.engine, "sessionId": route.sessionId])
      }
      .onChange(of: scenePhase) { _, phase in
        if phase == .active { PushNotifications.shared.refreshAuthorization() }
        if phase == .active { model.lifecycle(active: true) }
        else if phase == .background { model.lifecycle(active: false) }
      }
      .sheet(isPresented: $choosingMode, onDismiss: {
        if pairAfterMode { pairAfterMode = false; pair() }
      }) {
        SessionModePicker(engines: view.engines, selected: view.engine, scope: view.preferenceScope,
          state: view.state, relayConnected: view.relayConnected, peerOffline: view.peerOffline, link: link,
          computer: SessionComputerMenu(name: computerName, server: url?.host, pair: { pairAfterMode = true; choosingMode = false }),
          change: chooseMode, retry: retry)
      }
      .sheet(isPresented: $showingDirectory, onDismiss: {
        query = ""; searching = false
        if createAfterDirectory { createAfterDirectory = false; model.newSheet = true }
      }) {
        VStack(spacing: 0) {
          AgentSessionSwitcherHeader(title: engineName, subtitle: url == nil ? nil : computerName,
            closeAccessibilityLabel: L10n.ui("关闭"), onClose: { showingDirectory = false }) {
            Button { searching.toggle(); if !searching { query = "" } } label: {
              Image(lucide: "magnifyingglass").frame(width: 44, height: 44)
            }.accessibilityLabel(L10n.ui("搜索会话或项目"))
          }
          directory
        }.background(page.ignoresSafeArea()).presentationDetents([.large])
      }
      .sheet(isPresented: $model.newSheet) { folderPicker }
      .onChange(of: model.creating) { _, creating in
        if !creating && model.newFolder.isEmpty && model.createError.isEmpty {
          composingNew = false
          pendingMessages[view.engine] = nil
          pendingProjects[view.engine] = nil
        }
      }
      .onChange(of: model.created) { _, _ in
        composingNew = false
        pendingMessages[view.engine] = nil
        pendingProjects[view.engine] = nil
      }
  }
  private func sessionControls(title: String, folder: String, identifier: String, open: @escaping () -> Void) -> some View {
    HStack(spacing: AgentSessionSwitcherChrome.composerStackSpacing) {
      if url != nil {
        AgentComposerNewSessionButton(accessibilityLabel: L10n.Codex.newSession, action: newSession)
          .disabled(!view.canCreate || model.creating).accessibilityIdentifier("composer-new-session")
      }
      AgentComposerSessionCard(title: title, folder: folder, action: open)
        .frame(maxWidth: .infinity).accessibilityIdentifier(identifier)
    }
  }
  /// No conversation open: this mode's home on this computer (new session,
  /// recent 8, empty or read-failure states), above the composer.
  private var emptyChat: some View {
    VStack(spacing: 0) {
      if url != nil {
        AgentSessionHome(computer: computer, hasSessions: !recentRows.isEmpty,
          loading: !view.directoryLoaded && recentRows.isEmpty && issue == nil,
          canCreate: view.canCreate, issue: recentRows.isEmpty ? issue : nil, onNew: newSession,
          onViewAll: { query = ""; searching = false; showingDirectory = true }, onRefresh: { retry() }) {
          ForEach(recentRows) { row in
            WorkspaceSessionRow(title: row.displayTitle) { selectSession(row) }
              .accessibilityIdentifier("home-session-" + row.id)
              .opacity(view.rowsFromCache == true || view.state != "ready" ? 0.6 : 1)
          }
        }.accessibilityIdentifier("session-home")
      } else {
        Spacer()
      }
      VStack(spacing: 8) {
        sessionControls(title: url == nil ? L10n.ui("连接电脑") : L10n.ui("选择会话"), folder: "", identifier: "chat-session-picker") {
          if url == nil { pair() } else { showingDirectory = true }
        }
        SessionComposer(text: $model.firstMessage, sendEnabled: view.canCreate &&
          !model.firstMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          send: newSession)
          .disabled(url == nil)
      }.padding(.horizontal, 14).padding(.bottom, 6)
    }.background(NextingTheme.paper)
  }

  private func startDraft(_ folder: String) {
    model.newFolder = folder.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !model.newFolder.isEmpty else { return }
    if !composingNew { model.codexHost = nil }
    model.newSheet = false
    composingNew = true
  }
  private var folderPicker: some View {
    let recent = AgentFolderBrowserPolicy.visibleRecents((view.activityOrder ?? []).map(\.folder))
    return NavigationStack {
      VStack(spacing: 0) {
        ScrollView {
          VStack(spacing: 0) {
            AgentFolderBrowserChrome.Header(crumbs: [], title: nil, homeLabel: L10n.ui("项目")) { _ in }
            if !recent.isEmpty {
              AgentFolderBrowserChrome.SectionLabel(text: L10n.ui("最近项目"))
              let labels = AgentFolderBrowserPolicy.recentLabels(recent, homePath: nil)
              ForEach(Array(zip(recent, labels)), id: \.0) { path, label in
                AgentFolderBrowserChrome.Row(icon: "clock", title: label.title, subtitle: label.subtitle,
                                             chevron: false) { startDraft(path) }
              }
            }
            AgentFolderBrowserChrome.SectionLabel(text: L10n.ui("项目路径"))
            TextField(L10n.ui("电脑上的项目路径"), text: $model.newFolder).font(NextingTheme.bodyFont(16))
              .textInputAutocapitalization(.never).autocorrectionDisabled().padding(.vertical, 13)
              .accessibilityIdentifier("new-folder")
          }.padding(.horizontal, AgentFolderBrowserChrome.inset)
        }
        AgentFolderBrowserChrome.StartBar(path: model.newFolder.trimmingCharacters(in: .whitespacesAndNewlines),
          displayPath: model.newFolder, title: L10n.ui("在此开始新会话"), action: { startDraft(model.newFolder) })
      }.background(NextingTheme.paper).navigationTitle(L10n.ui("新建会话")).navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L10n.ui("取消")) { model.newSheet = false } } }
    }
  }

  private var newConversation: some View {
    VStack(spacing: 0) {
      HStack {
        Button { composingNew = false; pendingMessages[view.engine] = model.firstMessage
          pendingProjects[view.engine] = model.newFolder
        } label: { Label(L10n.ui("返回会话"), systemImage: "chevron.left") }.disabled(model.creating)
        Spacer()
      }.font(.footnote).foregroundStyle(muted).padding(16)
      if view.engine == "codex" {
        VStack(alignment: .leading, spacing: 12) {
          Text(L10n.isZh ? "托管位置" : "Host").font(.headline)
          CodexHostPicker(selection: model.codexHost, terminalAvailable: false, zh: L10n.isZh) {
            model.codexHost = $0
          }.disabled(model.creating)
          if model.codexHost == nil {
            Text(CodexDraftDestination.hint(nil, zh: L10n.isZh)).font(.caption).foregroundStyle(.secondary)
          }
        }.padding(.horizontal, 16)
      }
      Spacer()
      if !model.createError.isEmpty || issue != nil {
        Text(model.createError.isEmpty ? (issue ?? "") : model.createError)
          .font(.footnote).foregroundStyle(muted).padding(.horizontal, 14)
      }
      if model.creating { ProgressView(L10n.ui("等待电脑确认")).font(.footnote) }
      VStack(spacing: 8) {
        AgentComposerSessionCard(title: L10n.ui("新建会话"), folder: SessionRow.projectName(model.newFolder)) { model.newSheet = true }
          .disabled(model.creating)
        SessionComposer(text: $model.firstMessage, sendEnabled: view.canCreate && !model.creating &&
          (view.engine != "codex" || model.codexHost == .bridge) &&
          !model.firstMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, send: model.create)
          .disabled(model.creating)
      }.padding(.horizontal, 14).padding(.bottom, 6)
    }.background(NextingTheme.paper)
  }

  private let page = NextingTheme.background
  private let surface = NextingTheme.surface
  private let muted = NextingTheme.textSecondary
  private let accent = NextingTheme.accent

  private var directory: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 12) {
        if searching {
          TextField(L10n.ui("搜索会话或项目"), text: $query).textInputAutocapitalization(.never)
            .padding(12).background(surface, in: RoundedRectangle(cornerRadius: 8))
            .accessibilityIdentifier("session-search")
        }
        if !showingDirectory {
          HStack {
            computer
            Spacer()
            Button { searching.toggle(); if !searching { query = "" } } label: {
              Image(lucide: "magnifyingglass").frame(width: 44, height: 44)
            }.accessibilityLabel(L10n.ui("搜索会话或项目"))
          }
        }
        if let issue {
          HStack {
            Text(L10n.ui(issue)).font(NextingTheme.captionFont(12)).foregroundStyle(muted)
            Spacer()
            Button(L10n.Connection.retry, action: retry).font(NextingTheme.captionFont(12)).foregroundStyle(accent)
          }
        } else if !view.directoryLoaded { ProgressView().accessibilityLabel(L10n.ui("正在读取会话")) }
        AgentSwitcherNewSessionRow(title: L10n.Codex.newSession, enabled: view.canCreate, action: newSession)
        if view.directoryLoaded && view.rows.isEmpty {
          Text(L10n.isZh ? "这台电脑还没有会话" : "No conversations on this computer yet").font(.system(size: 13))
            .foregroundStyle(muted).padding(.top, 24)
        }
        if !query.isEmpty && view.directoryLoaded && !view.rows.isEmpty && filteredRows.isEmpty {
          Text(L10n.ui("没有匹配的会话")).font(.footnote).foregroundStyle(muted)
        }
        if let current = currentRow {
          Text(L10n.ui("当前会话")).font(.caption).foregroundStyle(muted)
          sessionButton(current)
        }
        if view.engine == "codex" || view.engine == "cursor" {
          desktopDirectory
        } else {
          ForEach(folderGroups, id: \.project) { group in folderSection(group) }
        }
      }.padding(16)
    }.refreshable { retry() }
  }

  private var filteredRows: [SessionRow] {
    guard !query.isEmpty else { return view.rows }
    return view.rows.filter { $0.displayTitle.localizedCaseInsensitiveContains(query) || $0.folder.localizedCaseInsensitiveContains(query) }
  }

  private var currentRow: SessionRow? {
    guard let id = lastSelected[view.engine] else { return nil }
    return filteredRows.first { $0.id == id }
  }

  private var folderGroups: [CCSessionPickerPolicy.FolderGroup<SessionRow>] {
    let current = currentRow?.id ?? ""
    if view.engine == "grok" {
      return GrokSessionPickerPolicy.makeFolderGroups(filteredRows, currentKey: current, offline: view.state != "ready")
        .map { .init(project: $0.project, alive: $0.alive, dead: $0.dead) }
    }
    return CCSessionPickerPolicy.makeFolderGroups(filteredRows, currentKey: current, offline: view.state != "ready")
  }

  @ViewBuilder private var desktopDirectory: some View {
    if view.engine == "codex" {
      let sections = CodexSidebarPolicy.makeSections(filteredRows, currentKey: currentRow?.id ?? "", noProjectTitle: L10n.ui("其他会话"))
      desktopSection(L10n.ui("置顶"), key: "pinned", symbol: "pin.fill", rows: sections.pinned)
      ForEach(sections.folders) { group in
        desktopSection(group.title, key: group.id, symbol: group.isPinned ? "pin.fill" : "folder.fill", rows: group.sessions)
      }
      desktopSection(L10n.ui("已归档"), key: "archived", symbol: "archivebox", rows: sections.archived)
    } else {
      let sections = CursorSidebarPolicy.sections(filteredRows)
      let repos = sections.filter { !["pinned", "legacy", "archived"].contains($0.id) }
      ForEach(sections, id: \.id) { section in
        if section.id == repos.first?.id {
          Text(L10n.ui("代码仓库")).font(.system(size: 13, weight: .semibold)).foregroundStyle(muted)
        }
        desktopSection(section.title, key: section.id,
          symbol: section.id == "pinned" ? "pin.fill" : section.id == "archived" ? "archivebox" : "folder.fill",
          rows: section.rows.filter { $0.id != currentRow?.id })
      }
    }
  }

  @ViewBuilder private func desktopSection(_ title: String, key: String, symbol: String, rows: [SessionRow]) -> some View {
    if !rows.isEmpty {
      Button {
        if collapsed.contains(key) { collapsed.remove(key) } else { collapsed.insert(key) }
      } label: {
        HStack(spacing: 8) {
          Image(systemName: collapsed.contains(key) ? "chevron.right" : "chevron.down").font(.caption2)
          Image(systemName: symbol)
          Text(title).lineLimit(1)
          Spacer()
          Text(String(rows.count)).font(.caption)
        }.font(.system(size: 14, weight: .medium)).foregroundStyle(muted).contentShape(Rectangle())
      }.buttonStyle(.plain)
      if !collapsed.contains(key) || !query.isEmpty {
        ForEach(rows) { row in sessionButton(row).padding(.leading, 8) }
      }
    }
  }

  private func folderSection(_ group: CCSessionPickerPolicy.FolderGroup<SessionRow>) -> some View {
    let path = group.project
    let closedVisible = expandedClosed.contains(path)
    return VStack(alignment: .leading, spacing: 6) {
      Button {
        if collapsed.contains(path) { collapsed.remove(path) } else { collapsed.insert(path) }
      } label: {
        HStack(spacing: 6) {
          Image(systemName: collapsed.contains(path) ? "chevron.right" : "chevron.down")
            .font(.system(size: 10, weight: .semibold))
          Text(path.isEmpty ? L10n.ui("会话") : path).font(.system(size: 11, design: .monospaced))
            .lineLimit(1).truncationMode(.head)
          Spacer()
          Text(String(group.alive.count + group.dead.count)).font(.system(size: 10))
        }.foregroundStyle(muted).contentShape(Rectangle())
      }
      if !collapsed.contains(path) || !query.isEmpty {
        LazyVStack(spacing: 0) {
          ForEach(group.alive) { row in
            sessionButton(row)
            Divider().padding(.leading, 12)
          }
          if !group.dead.isEmpty {
            Button {
              if closedVisible { expandedClosed.remove(path) } else { expandedClosed.insert(path) }
            } label: {
              HStack(spacing: 6) {
                Image(systemName: closedVisible ? "chevron.down" : "chevron.right")
                Text(closedVisible ? L10n.ui("收起已关闭会话") : L10n.ui("显示全部 · ") + String(group.dead.count) + L10n.ui(" 个已关闭"))
                Spacer()
              }.font(.system(size: 12)).foregroundStyle(muted).padding(.horizontal, 12)
                .padding(.vertical, 10).contentShape(Rectangle())
            }
            if closedVisible || !query.isEmpty {
              ForEach(group.dead) { row in
                Divider().padding(.leading, 12)
                sessionButton(row)
              }
            }
          }
        }.background(surface, in: RoundedRectangle(cornerRadius: 8))
      }
    }.buttonStyle(.plain)
  }

  private func selectSession(_ row: SessionRow) {
    setDrawer(nil)
    showingDirectory = false
    if composingNew {
      pendingMessages[view.engine] = model.firstMessage
      pendingProjects[view.engine] = model.newFolder
      composingNew = false
    }
    guard model.row?.id != row.id || model.row?.source != row.source else { return }
    lastSelected[view.engine] = row.id
    model.act("select", ["id": row.id, "source": row.source])
  }

  private func sessionButton(_ row: SessionRow) -> some View {
    Button { selectSession(row) } label: {
      HStack(spacing: 10) {
        Circle().fill(view.state != "ready" ? muted :
          row.status == "running" ? Color.green : row.status == "pending" ? .orange : muted)
          .frame(width: 9, height: 9)
        VStack(alignment: .leading, spacing: 2) {
          Text(row.displayTitle).font(.system(size: 14)).lineLimit(2)
          if let label = row.detailLabel(engine: view.engine, connected: view.state == "ready") {
            Text(label).font(.caption2).foregroundStyle(muted)
          }
          if view.engine == "cc" && view.state == "ready" {
            if row.isLiveSync { Text(L10n.ui("与电脑实时同步")).font(.caption2).foregroundStyle(.green) }
            else if row.externalTerminal { Text(L10n.ui("已在电脑终端打开")).font(.caption2).foregroundStyle(.blue) }
          }
          HStack(spacing: 4) {
            if !row.project.isEmpty { Text("/" + row.project) }
            if let date = row.activityDate {
              Text(date, style: .relative)
            }
          }.font(.system(size: 11)).foregroundStyle(muted).lineLimit(1)
        }
        Spacer()
        Image(lucide: "chevron.right").font(.system(size: 12, weight: .medium)).foregroundStyle(accent)
      }.multilineTextAlignment(.leading).padding(.horizontal, 12).padding(.vertical, 10)
        .contentShape(Rectangle())
    }.accessibilityIdentifier("session-" + row.id)
  }
  private func conversation(_ row: SessionRow) -> some View {
    VStack(spacing: 0) {
      Group {
        if view.engine == "cc" {
          CCSessionPaper(messages: view.messages, live: view.cc, loaded: view.historyLoaded,
            canReadOlder: view.hasOlder && view.state == "ready", reading: view.readingHistory,
            readOlder: { model.act("older") }, deliveryAction: { model.delivery($0, id: $1) })
        } else if view.engine == "cursor" {
          CursorSessionPaper(messages: view.messages, live: view.cursorLive, loaded: view.historyLoaded,
            canReadOlder: view.hasOlder && view.state == "ready", reading: view.readingHistory,
            readOlder: { model.act("older") }, deliveryAction: { model.delivery($0, id: $1) },
            refreshReview: { model.act("cursorReview") })
        } else if view.engine == "codex" {
          CodexSessionPaper(messages: view.messages, live: view.codexLive, loaded: view.historyLoaded,
            canReadOlder: view.hasOlder && view.state == "ready", reading: view.readingHistory,
            readOlder: { model.act("older") }, deliveryAction: { model.delivery($0, id: $1) })
        } else if AcpBlockProjection.engines.contains(view.engine) {
          AcpSessionPaper(engine: view.engine, messages: view.messages, loaded: view.historyLoaded,
            deliveryAction: { model.delivery($0, id: $1) })
        } else if view.engine == "grok" {
          GrokSessionPaper(session: row.source + ":" + row.id, messages: view.messages, live: view.grokLive,
            loaded: view.historyLoaded, canReadOlder: view.hasOlder && view.state == "ready", reading: view.readingHistory,
            readOlder: { model.act("older") }, deliveryAction: { model.delivery($0, id: $1) },
            retryImage: { model.act("grokMedia", ["ref": $0]) })
        } else {
          SessionPaper(engine: view.engine, messages: view.messages, loaded: view.historyLoaded,
            bookmark: view.bookmark, remember: { [engine = view.engine] in model.remember($0, engine: engine, row: row) },
            canReadOlder: view.hasOlder && view.state == "ready", reading: view.readingHistory,
            readOlder: { model.act("older") }, deliveryAction: { model.delivery($0, id: $1) })
        }
      }.id(row.source + ":" + row.id)
      VStack(spacing: AgentSessionSwitcherChrome.composerStackSpacing) {
        ForEach(view.approvals) { card in
          Button {
            approvalID = card.id
          } label: {
            Label(card.pending ? L10n.ui("等待电脑确认") : card.title, systemImage: "hand.raised")
              .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
          }.sheet(isPresented: Binding(get: { approvalID == card.id }, set: { if !$0 { approvalID = nil } })) {
            SessionApprovalSheet(card: card, respond: { index in
              model.act("respond", ["id": card.id, "index": index] as [String: Any])
              approvalID = nil
            }, close: { approvalID = nil })
          }
        }
        if !view.activity.isEmpty || view.canStop {
          HStack {
            Text(L10n.activity(view.activity)).font(.footnote).foregroundStyle(.secondary).lineLimit(3)
            Spacer()
            if view.canStop {
              Button {
                model.act("interrupt", ["engine": view.engine, "source": row.source, "id": row.id])
              } label: { Label(L10n.ui("停止"), systemImage: "stop.fill") }
                .font(.footnote.weight(.medium)).frame(minHeight: 44)
            }
          }
        }
        sessionControls(title: row.displayTitle, folder: row.project, identifier: "current-" + row.id) {
          lastSelected[view.engine] = row.id
          showingDirectory = true
        }
        SessionComposer(text: Binding(get: { model.draft }, set: { model.draft = $0 }),
          sendEnabled: view.editable && !model.sending && !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          send: model.send)
      }.padding(.horizontal, 14).padding(.bottom, 6)
    }.background(view.engine == "grok" ? GrokTUITheme.bgBase : NextingTheme.paper)
  }
}
