import Network
import SwiftUI

/// What each hop last proved, as reported by the session protocol.
struct SessionLink: Codable, Equatable {
  /// Phone to the paired relay: connecting, connected or offline.
  var relay = "offline"
  /// Relay to the computer: unknown, online, preparing or offline.
  var computer = "unknown"
  /// Consecutive encrypted synchronization attempts that did not complete.
  var syncFailures = 0
  /// Consecutive connections that closed before becoming ready.
  var reconnects = 0
}

/// Three layers, like the production app: the header dot, the two-link detail
/// in the connection sheet and settings, and one small in-page line. Nothing
/// blocks the page; saved content stays visible. A timeout never means
/// offline; only the relay's report does. "Interrupted" needs two real
/// failures in a row, not a timer.
struct SessionLinkStatus: Equatable {
  enum Tone: Equatable { case live, working, down, unknown }
  struct Line: Equatable { let title: String; let value: String; let tone: Tone }
  struct Bar: Equatable {
    let text: String
    /// Tapping reconnects now.
    let tappable: Bool
    let tone: Tone
  }
  let dot: Tone
  /// The phone itself has no network: keep the last color, dimmed.
  let dimmed: Bool
  let phoneLink: Line
  let computerLink: Line
  let bar: Bar?
  /// The session list could not be read and nothing saved can stand in.
  let readFailure: Bool

  init(state: String, link: SessionLink, phoneOnline: Bool, computer: String, hasContent: Bool, zh: Bool = L10n.isZh) {
    func text(_ chinese: String, _ english: String) -> String { zh ? chinese : english }
    let ready = state == "ready"
    let computerOffline = link.relay == "connected" && link.computer == "offline"
    let interrupted = !ready && link.syncFailures + link.reconnects >= 2
    let failed = state == "error"
    dimmed = !phoneOnline
    dot = ready ? .live : computerOffline || failed ? .down : .working
    readFailure = !ready && !hasContent && (failed || interrupted || computerOffline || !phoneOnline)

    phoneLink = Line(title: text("手机 ↔ 中转", "Phone ↔ relay"),
      value: !phoneOnline ? text("手机网络不可用", "No network on this phone")
        : link.relay == "connected" ? text("已连接", "Connected")
        : link.relay == "connecting" ? text("正在连接", "Connecting")
        : link.reconnects > 0 ? text("连接中断，正在重试", "Interrupted · retrying") : text("未连接", "Not connected"),
      tone: !phoneOnline ? .down : link.relay == "connected" ? .live : link.reconnects > 0 || failed ? .down : .working)
    computerLink = Line(title: text("中转 ↔ ", "Relay ↔ ") + computer,
      value: link.relay != "connected" ? text("等待中转确认", "Waiting for the relay")
        : link.computer == "offline" ? text("电脑已离线", "Computer offline")
        : link.computer == "preparing" ? text("电脑正在准备会话", "Computer is preparing sessions")
        : link.computer == "online" ? (ready ? text("已同步", "Synced") : text("正在同步加密会话", "Syncing encrypted sessions"))
        : text("等待中转确认", "Waiting for the relay"),
      tone: link.relay != "connected" ? .unknown : link.computer == "offline" ? .down
        : link.computer == "online" && ready ? .live : link.computer == "unknown" ? .unknown : .working)

    if ready { bar = nil }
    else if !phoneOnline {
      bar = Bar(text: text("网络不可用 · 恢复后自动更新", "No network · updates when you're back online"), tappable: true, tone: .down)
    } else if computerOffline {
      bar = Bar(text: hasContent ? text("\(computer) 已离线 · 显示的是上次内容", "\(computer) is offline · showing saved content")
                                 : text("\(computer) 已离线 · 在电脑上打开后自动连接", "\(computer) is offline · reconnects when it's back"),
                tappable: true, tone: .down)
    } else if failed {
      bar = Bar(text: text("没能连上 \(computer) · 点按重试", "Couldn't reach \(computer) · tap to retry"), tappable: true, tone: .down)
    } else if interrupted {
      bar = Bar(text: text("实时同步已断开，正在重试 · 点按立即重连", "Live sync interrupted, retrying · tap to reconnect now"), tappable: true, tone: .working)
    } else {
      bar = Bar(text: text("正在同步…", "Syncing…"), tappable: false, tone: .working)
    }
  }

  static func color(_ tone: Tone) -> Color {
    switch tone {
    case .live: return NextingTheme.success
    case .working: return NextingTheme.warning
    case .down: return NextingTheme.error
    case .unknown: return NextingTheme.textTertiary
    }
  }
  var dotColor: Color { Self.color(dot).opacity(dimmed ? 0.38 : 1) }
}

/// The small line under the header. Never covers content.
struct SessionSyncBar: View {
  let bar: SessionLinkStatus.Bar
  let retry: () -> Void
  var body: some View {
    Button(action: retry) {
      HStack(spacing: 8) {
        Circle().fill(SessionLinkStatus.color(bar.tone)).frame(width: 6, height: 6)
        Text(bar.text).font(NextingTheme.captionFont(12)).foregroundStyle(NextingTheme.textSecondary)
          .lineLimit(2).multilineTextAlignment(.leading)
        Spacer(minLength: 0)
      }.padding(.horizontal, 16).padding(.vertical, 6).contentShape(Rectangle())
    }.buttonStyle(.plain).disabled(!bar.tappable)
      .accessibilityIdentifier("sync-bar").accessibilityAddTraits(bar.tappable ? .isButton : [])
  }
}

/// Two-link detail with a recheck that is always available.
struct SessionLinkCard: View {
  let status: SessionLinkStatus
  let recheck: () -> Void
  var body: some View {
    VStack(spacing: 0) {
      row(status.phoneLink)
      HStack { Rectangle().fill(NextingTheme.divider).frame(width: 1, height: 6).padding(.leading, 3); Spacer() }
      row(status.computerLink)
      Divider().padding(.vertical, 6)
      HStack {
        Spacer()
        // A recheck always does something: a fresh connection that keeps what is shown.
        Button(L10n.isZh ? "重新检测" : "Check again", action: recheck)
          .font(NextingTheme.captionFont(13)).foregroundStyle(NextingTheme.accent)
          .frame(minHeight: 44).accessibilityIdentifier("link-recheck")
      }
    }.padding(NextingTheme.spacingMD).background(NextingTheme.surface).cornerRadius(NextingTheme.radiusSM)
      .opacity(status.dimmed ? 0.7 : 1)
  }
  private func row(_ line: SessionLinkStatus.Line) -> some View {
    HStack(spacing: 10) {
      Circle().fill(SessionLinkStatus.color(line.tone)).frame(width: 7, height: 7)
      Text(line.title).font(NextingTheme.bodyFont(14)).foregroundStyle(NextingTheme.textPrimary).lineLimit(1)
      Spacer()
      Text(line.value).font(NextingTheme.captionFont(12)).foregroundStyle(NextingTheme.textSecondary).lineLimit(1)
    }.frame(minHeight: 28).accessibilityElement(children: .combine)
  }
}

/// Reports whether this phone has any usable network path.
final class PhoneNetworkMonitor: @unchecked Sendable {
  private let monitor = NWPathMonitor()
  private let queue = DispatchQueue(label: "ai.nexting.sessions.network")
  private var last: String?
  /// Called on every change of reachability or interface (Wi-Fi to cellular).
  func start(_ changed: @escaping @MainActor (Bool) -> Void) {
    monitor.pathUpdateHandler = { [weak self] path in
      let online = path.status == .satisfied
      let key = "\(online):" + path.availableInterfaces.map(\.name).joined(separator: ",")
      guard let self, self.last != key else { return }
      let first = self.last == nil
      self.last = key
      // The first report only confirms the starting state.
      if first && online { return }
      DispatchQueue.main.async { changed(online) }
    }
    monitor.start(queue: queue)
  }
  func stop() { monitor.cancel() }
}
