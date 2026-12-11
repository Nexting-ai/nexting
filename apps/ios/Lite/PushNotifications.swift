import Foundation
import SwiftUI
import UIKit
import UserNotifications

/// Rules with no system dependency, so tests can check them directly.
enum PushPolicy {
  /// Apple only delivers Nexting's push gateway alerts to this app (its APNs
  /// topic). A copy built under another identifier keeps local notifications.
  static let officialBundleID = "ai.nexting.opensource.sessions"
  static func canUseRemotePush(bundleID: String?) -> Bool { bundleID == officialBundleID }

  static func hex(_ token: Data) -> String { token.map { String(format: "%02x", $0) }.joined() }

  /// The APNs environment this build's signature registers with. App Store
  /// and TestFlight builds carry no embedded profile and use production.
  static func environment(profile: Data?, simulator: Bool) -> String {
    if simulator { return "sandbox" }
    guard let profile, let start = profile.range(of: Data("<?xml".utf8)), let end = profile.range(of: Data("</plist>".utf8)),
      start.lowerBound < end.upperBound,
      let plist = try? PropertyListSerialization.propertyList(from: profile.subdata(in: start.lowerBound..<end.upperBound), format: nil) as? [String: Any],
      let entitlements = plist["Entitlements"] as? [String: Any]
    else { return "production" }
    return entitlements["aps-environment"] as? String == "development" ? "sandbox" : "production"
  }

  /// The tapped notification's conversation, from the gateway's or a local alert's payload.
  static func route(_ userInfo: [AnyHashable: Any]) -> PushRoute? {
    guard let nexting = userInfo["nexting"] as? [String: Any], let engine = nexting["engine"] as? String,
      let session = nexting["sessionId"] as? String, !engine.isEmpty, !session.isEmpty, session.count <= 128 else { return nil }
    return PushRoute(engine: engine, sessionId: session)
  }

  /// A local alert while the app runs: not for the conversation on screen,
  /// and not when the lock-screen push already covers the app in background.
  static func showLocal(viewingThatSession: Bool, appActive: Bool, remoteRegistered: Bool) -> Bool {
    if appActive { return !viewingThatSession }
    return !remoteRegistered
  }

  /// The same sentences as the gateway's localized keys (Localizable.strings).
  static func text(kind: String, title: String?, zh: Bool) -> String {
    let named = title.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.flatMap { $0.isEmpty ? nil : String($0.prefix(80)) }
    switch (kind, named) {
    case ("needs_approval", let name?): return zh ? "「\(name)」需要你批准" : "“\(name)” needs your approval"
    case ("needs_approval", nil): return zh ? "需要你批准" : "Needs your approval"
    case (_, let name?): return zh ? "「\(name)」已完成" : "“\(name)” finished"
    default: return zh ? "已完成" : "Finished"
    }
  }

  /// What the settings row says about lock-screen delivery.
  static func status(enabled: Bool, authorization: UNAuthorizationStatus, official: Bool, computer: String, zh: Bool) -> String {
    if !enabled { return zh ? "已关闭" : "Off" }
    switch authorization {
    case .denied: return zh ? "未允许通知，请在系统设置中打开" : "Not allowed. Turn on in iOS Settings"
    case .notDetermined: return zh ? "连上电脑后会询问是否允许" : "You will be asked after connecting"
    default: break
    }
    if !official { return zh ? "这个版本只在 App 运行时提醒" : "This build alerts only while the app runs" }
    switch computer {
    case "registered": return zh ? "锁屏时也会提醒" : "Also on the Lock Screen"
    case "self_hosted": return zh ? "自建中转没有锁屏通知，App 运行时会提醒" : "Self-hosted relay: alerts only while the app runs"
    case "computer_update_needed": return zh ? "请更新电脑端以启用锁屏通知" : "Update the computer to enable Lock Screen alerts"
    case "unsupported_app": return zh ? "这个版本只在 App 运行时提醒" : "This build alerts only while the app runs"
    case "unavailable", "failed": return zh ? "电脑暂时没能登记，下次连接时重试" : "The computer could not register it yet; retrying next time"
    default: return zh ? "等待电脑确认" : "Waiting for the computer"
    }
  }
}

struct PushRoute: Equatable { let engine: String; let sessionId: String }

/// Notification permission, the APNs token, the user's two settings, and
/// what the computer said about the registration. The token goes only to the
/// paired computer, sealed end to end (see SessionTransport / session.js).
@MainActor final class PushNotifications: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
  static let shared = PushNotifications()
  private static let enabledKey = "selfhost.push.enabled.v1", titlesKey = "selfhost.push.titles.v1", askedKey = "selfhost.push.asked.v1"

  @Published private(set) var authorization: UNAuthorizationStatus = .notDetermined
  /// The computer's last answer: registered, self_hosted, unsupported_app, ...
  @Published private(set) var computerState = ""
  /// A tapped notification waiting for the conversation screen to open it.
  @Published var pendingRoute: PushRoute?
  @Published var enabled: Bool { didSet { UserDefaults.standard.set(enabled, forKey: Self.enabledKey); enabledChanged() } }
  /// 「通知里显示会话标题」. Off: the computer drops titles before anything leaves it.
  @Published var titlesEnabled: Bool { didSet { UserDefaults.standard.set(titlesEnabled, forKey: Self.titlesKey); synchronize() } }

  /// Hands an action to the connected computer's session protocol.
  var send: ((String, Any) -> Void)? { didSet { synchronize() } }
  /// What is on screen, so its own events do not alert.
  var viewing: PushRoute?
  var computerName = ""
  private var token: String?
  let official = PushPolicy.canUseRemotePush(bundleID: Bundle.main.bundleIdentifier)

  private override init() {
    let defaults = UserDefaults.standard
    enabled = defaults.object(forKey: Self.enabledKey) as? Bool ?? true
    titlesEnabled = defaults.object(forKey: Self.titlesKey) as? Bool ?? true
    super.init()
  }

  func configure() {
    UNUserNotificationCenter.current().delegate = self
    refreshAuthorization()
  }
  func refreshAuthorization() {
    Task {
      let settings = await UNUserNotificationCenter.current().notificationSettings()
      authorization = settings.authorizationStatus
      if enabled, official, [.authorized, .provisional, .ephemeral].contains(authorization) { UIApplication.shared.registerForRemoteNotifications() }
    }
  }

  /// The first time a paired computer is reachable, ask once. Never at launch.
  func connectedToComputer() {
    guard enabled else { return }
    let defaults = UserDefaults.standard
    if authorization == .notDetermined && !defaults.bool(forKey: Self.askedKey) {
      defaults.set(true, forKey: Self.askedKey)
      Task {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        refreshAuthorization()
        if granted, official { UIApplication.shared.registerForRemoteNotifications() }
      }
    } else { refreshAuthorization() }
    synchronize()
  }

  func received(token data: Data) {
    token = PushPolicy.hex(data)
    synchronize()
  }

  /// Tell the computer what this phone wants now. The protocol sends it once
  /// per change and again on the next connection if it could not.
  func synchronize() {
    guard official, let send, let token else { return }
    if enabled && [.authorized, .provisional, .ephemeral].contains(authorization) {
      send("pushRegister", ["token": token, "apnsEnvironment": environment, "bundleId": Bundle.main.bundleIdentifier ?? "", "titleEnabled": titlesEnabled])
    } else if !enabled {
      send("pushUnregister", NSNull())
    }
  }
  private func enabledChanged() {
    if enabled { connectedToComputer() } else { synchronize(); UNUserNotificationCenter.current().removeAllDeliveredNotifications() }
  }
  private var environment: String {
    #if targetEnvironment(simulator)
    let simulator = true
    #else
    let simulator = false
    #endif
    let profile = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision").flatMap { try? Data(contentsOf: $0) }
    return PushPolicy.environment(profile: profile, simulator: simulator)
  }

  func computerAnswered(_ value: Any) {
    guard let answer = value as? [String: Any] else { return }
    if let state = answer["state"] as? String { computerState = state }
    else if answer["error"] != nil { computerState = "failed" }
  }

  /// Done / needs-approval seen by the running app: a local alert, so a
  /// self-hosted relay or a self-built app still gets told.
  func localSignal(_ value: Any) {
    guard enabled, [.authorized, .provisional, .ephemeral].contains(authorization),
      let signal = value as? [String: Any], let kind = signal["kind"] as? String, let engine = signal["engine"] as? String,
      let session = signal["sessionId"] as? String else { return }
    let active = UIApplication.shared.applicationState == .active
    guard PushPolicy.showLocal(viewingThatSession: signal["viewing"] as? Bool == true, appActive: active,
      remoteRegistered: official && computerState == "registered") else { return }
    let content = UNMutableNotificationContent()
    content.title = computerName.isEmpty ? (L10n.isZh ? "电脑" : "Computer") : String(computerName.prefix(40))
    content.body = PushPolicy.text(kind: kind, title: titlesEnabled ? signal["title"] as? String : nil, zh: L10n.isZh)
    content.sound = .default
    content.threadIdentifier = "local-" + engine
    content.userInfo = ["nexting": ["v": 1, "kind": kind, "engine": engine, "sessionId": session]]
    let request = UNNotificationRequest(identifier: ["local", kind, engine, session].joined(separator: ":"), content: content, trigger: nil)
    UNUserNotificationCenter.current().add(request)
  }

  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
    let route = PushPolicy.route(notification.request.content.userInfo)
    Task { @MainActor in
      // Already on screen: the conversation itself shows the new state.
      completionHandler(route != nil && route == self.viewing ? [] : [.banner, .list, .sound])
    }
  }
  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void) {
    let route = PushPolicy.route(response.notification.request.content.userInfo)
    Task { @MainActor in
      if let route { self.pendingRoute = route }
      completionHandler()
    }
  }
}

final class PushAppDelegate: NSObject, UIApplicationDelegate {
  func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
    MainActor.assumeIsolated { PushNotifications.shared.configure() }
    return true
  }
  func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    MainActor.assumeIsolated { PushNotifications.shared.received(token: deviceToken) }
  }
  func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    // No push entitlement (unsigned or self-built): local alerts only.
  }
}
