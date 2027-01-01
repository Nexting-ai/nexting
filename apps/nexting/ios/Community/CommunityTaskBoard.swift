import SwiftUI

private func localizedTask(_ zh: String, _ en: String) -> String { L10n.isZh ? zh : en }

private func taskStatus(_ state: String) -> String {
  switch state {
  case "queued", "wait": localizedTask("排队中", "Queued")
  case "planned": localizedTask("等待开始", "Ready to start")
  case "planning": localizedTask("正在规划", "Planning")
  case "run", "running": localizedTask("进行中", "In progress")
  case "you", "waiting_you": localizedTask("等你确认", "Needs you")
  case "done": localizedTask("已完成", "Done")
  case "cancelled": localizedTask("已取消", "Cancelled")
  case "failed": localizedTask("失败", "Failed")
  default: state
  }
}

struct CommunityTaskBoard: View {
  let tasks: CommunityTasks
  let send: ([String: String]) -> Void
  let pair: () -> Void
  @State private var text = ""
  @State private var folder = ""
  @State private var submitted: CommunityTasks.Pending?
  @State private var composing = false

  var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 12) {
        header
        if tasks.connected {
          if !tasks.canCreate && !tasks.pending {
            Label(localizedTask("电脑未开放新任务。请在电脑设置中启用可规划任务的工具。", "New tasks are disabled. Enable a planner in Settings on your computer."),
              systemImage: "lock").font(.footnote).foregroundStyle(NextingTheme.textSecondary)
          }
          if composing || tasks.pendingCreate != nil { composer }
          if tasks.works.isEmpty && tasks.omitted == 0 && !composing {
            ContentUnavailableView(localizedTask("还没有任务", "No tasks yet"), systemImage: "checklist")
          }
          ForEach(tasks.works) { work in
            CommunityWorkCard(work: work, tasks: tasks, send: send)
          }
          directory
        } else {
          if tasks.state == "error" {
            ContentUnavailableView(localizedTask("电脑没有接受连接", "Connection refused"), systemImage: "link.badge.plus",
              description: Text(localizedTask("确认电脑在线且授权有效，或重新扫码。", "Check your computer and access, or scan a new code.")))
            Button(localizedTask("重新配对", "Pair again"), action: pair)
              .frame(maxWidth: .infinity, minHeight: 44)
          } else if tasks.state == "offline" {
            Label(localizedTask("电脑离线，等待重连", "Waiting for the computer to reconnect"), systemImage: "wifi.slash")
          } else {
            ProgressView(localizedTask("正在同步任务", "Syncing tasks")).frame(maxWidth: .infinity, minHeight: 110)
          }
        }
      }
      .padding(.horizontal, 16).padding(.vertical, 12)
    }
    .background(NextingTheme.paper).tint(NextingTheme.brand)
    .scrollDismissesKeyboard(.interactively)
    .accessibilityIdentifier("community-tasks")
    .onChange(of: tasks.pendingCreate, initial: true) { _, draft in
      guard let draft else { return }
      if text.isEmpty && folder.isEmpty { text = draft.text; folder = draft.cwd }
      if draft.text == text && draft.cwd == folder.trimmingCharacters(in: .whitespacesAndNewlines) { submitted = draft }
    }
    .onChange(of: tasks.created) { _, receipt in
      if let submitted, submitted.id == receipt, submitted.text == text,
         submitted.cwd == folder.trimmingCharacters(in: .whitespacesAndNewlines) {
        text = ""; composing = false; self.submitted = nil
      }
    }
  }

  @ViewBuilder private var header: some View {
    HStack {
      Image(systemName: tasks.connected ? "lock.fill" : "antenna.radiowaves.left.and.right.slash")
        .foregroundStyle(tasks.connected ? NextingTheme.success : NextingTheme.textSecondary)
      Text(tasks.engines.isEmpty ? localizedTask("任务", "Tasks") : tasks.engines.joined(separator: " · "))
        .font(.subheadline.weight(.semibold)).lineLimit(2)
      Spacer()
      if tasks.pending { ProgressView() }
      Button { send(tasks.intent(tasks.connected ? "refresh" : "reconnect")) } label: {
        Image(systemName: "arrow.clockwise").frame(width: 40, height: 44)
      }.disabled(tasks.pending).accessibilityLabel(localizedTask("刷新任务", "Refresh tasks"))
      if tasks.canCreate {
        Button { withAnimation { composing.toggle() } } label: {
          Image(systemName: composing ? "minus.circle" : "plus.circle.fill").font(.title2).frame(width: 40, height: 44)
        }.accessibilityLabel(localizedTask("新建任务", "New task"))
      }
    }
    if !tasks.notice.isEmpty {
      Text(notice).font(.footnote).accessibilityIdentifier("task-receipt")
        .foregroundStyle(tasks.notice == "confirmed" ? NextingTheme.success : NextingTheme.error)
    }
  }

  private var notice: String {
    switch tasks.notice {
    case "confirmed": localizedTask("电脑已确认操作", "Confirmed by the computer")
    case "unknown": localizedTask("没有收到确认。请先检查任务列表，再决定是否重试。", "No confirmation. Check the list before retrying.")
    case "rejected": localizedTask("电脑拒绝了操作，请刷新后再试。", "The computer declined. Refresh and try again.")
    case "storage": localizedTask("保存失败，请检查手机存储。", "Save failed. Check device storage.")
    case "report_unconfirmed": localizedTask("报告未确认，请重连后复核。", "Report not confirmed. Recheck after reconnecting.")
    default: localizedTask("请求已变化，请检查最新内容。", "The request changed. Review the latest details.")
    }
  }

  private var composer: some View {
    VStack(alignment: .leading, spacing: 10) {
      if tasks.mode == "auto" {
        Label(localizedTask("电脑会自动开始执行。", "Your computer will start automatically."),
          systemImage: "bolt").font(.footnote)
      }
      TextField(localizedTask("让电脑做什么？", "What should your computer do?"), text: $text, axis: .vertical)
        .lineLimit(3...8).accessibilityIdentifier("new-task-text")
      Divider()
      TextField(localizedTask("电脑上的项目路径（可选）", "Project path on computer (optional)"), text: $folder)
        .autocorrectionDisabled().textInputAutocapitalization(.never).font(.footnote)
      HStack {
        Spacer()
        Button(localizedTask("发送任务", "Send task")) { send(tasks.intent("create", text: text, cwd: folder)) }
          .buttonStyle(.borderedProminent).disabled(!tasks.canCreate || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }.padding(16).background(NextingTheme.surfaceLight, in: RoundedRectangle(cornerRadius: 18))
  }

  @ViewBuilder private var directory: some View {
    if let index = tasks.directory {
      if tasks.omitted > 0 {
        Text(localizedTask("另有 \(tasks.omitted) 个任务", "\(tasks.omitted) more tasks")).font(.footnote)
      }
      ForEach(tasks.visibleDirectory, id: \.self) { id in
        Button { send(tasks.intent("inspect", work: id)) } label: {
          Label(id, systemImage: "doc.text").font(.footnote.monospaced()).frame(minHeight: 44)
        }.disabled(tasks.pending)
      }
      HStack {
        if index.offset > 0 { Button(localizedTask("上一页", "Previous")) { send(tasks.intent("previous")) } }
        Spacer()
        if index.offset + index.ids.count < index.total { Button(localizedTask("下一页", "Next")) { send(tasks.intent("next")) } }
      }.disabled(tasks.pending).frame(minHeight: 44)
    }
  }
}

private struct CommunityWorkCard: View {
  let work: CommunityTasks.Work
  let tasks: CommunityTasks
  let send: ([String: String]) -> Void
  @State private var expanded = false
  @State private var followUp = ""
  @State private var draftTarget: String?
  @State private var confirmation: Confirmation?

  private struct Confirmation: Identifiable {
    let id = UUID()
    let title: String
    let text: String
    let command: [String: String]
    let destructive: Bool
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text(taskStatus(work.status)).font(.caption.weight(.semibold)).foregroundStyle(tone)
        if let owner = work.owner { Text(owner).font(.caption).foregroundStyle(NextingTheme.textSecondary) }
        Spacer()
        if !work.progress.isEmpty {
          Text("\(work.progress.filter { $0.status == "done" }.count)/\(work.progress.count)").monospacedDigit().font(.caption)
        }
      }
      Button { withAnimation { expanded.toggle() } } label: {
        HStack(alignment: .firstTextBaseline) {
          Text(work.title).font(.headline).multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
          Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.caption)
        }.frame(minHeight: 36)
      }.buttonStyle(.plain)
      if !work.cwd.isEmpty {
        Label(work.cwd, systemImage: "folder").font(.caption).foregroundStyle(NextingTheme.textSecondary).textSelection(.enabled)
      }
      if let planned = work.planned, work.canStart {
        Text(localizedTask("计划修改的文件", "Planned files")).font(.footnote.weight(.medium))
        Text(planned.isEmpty ? localizedTask("只读", "Read only") : planned.joined(separator: "\n"))
          .font(.footnote.monospaced()).textSelection(.enabled)
      }
      if work.canStart || expanded {
        ForEach(work.progress) { step in
          VStack(alignment: .leading, spacing: 4) {
            Text([step.engine, taskStatus(step.status)].filter { !$0.isEmpty }.joined(separator: " · ")).font(.caption.weight(.medium))
            Text(step.brief).font(.subheadline).textSelection(.enabled)
          }
        }
      }
      if !work.questions.isEmpty {
        Text(work.questions.joined(separator: "\n")).textSelection(.enabled)
      }
      ForEach(work.gates) { gate in approval(gate) }
      if let report = work.report, !report.isEmpty {
        Divider()
        Text(report).textSelection(.enabled).font(.body).lineLimit(expanded ? nil : 6)
        if work.reportTruncated { Text(localizedTask("这是摘要，全文请在电脑查看。", "Preview only. Open the full report on the computer.")).font(.footnote) }
      }
      if expanded && !work.changes.isEmpty {
        Text(work.changes.joined(separator: "\n")).font(.caption.monospaced()).textSelection(.enabled)
      }
      if let error = work.error, !error.isEmpty {
        Text(error).font(.footnote).foregroundStyle(NextingTheme.error)
        if error == "report_pending" {
          Button(localizedTask("复核报告", "Recheck report")) { send(tasks.intent("recheck", work: work.id)) }.disabled(!tasks.editable)
        }
      }
      controls
    }
    .padding(16)
    .background(NextingTheme.surfaceLight, in: RoundedRectangle(cornerRadius: 18))
    .foregroundStyle(NextingTheme.textPrimary)
    .alert(item: $confirmation) { choice in
      let perform = { send(choice.command) }
      return Alert(title: Text(choice.title), message: Text(choice.text),
        primaryButton: choice.destructive ? .destructive(Text(choice.title), action: perform) : .default(Text(choice.title), action: perform),
        secondaryButton: .cancel(Text(localizedTask("返回", "Back"))))
    }
    .onChange(of: tasks.view) { _, _ in confirmation = nil }
    .onChange(of: tasks.followed) { _, receipt in
      if let receipt, receipt.workId == work.id, receipt.text == followUp { followUp = "" }
    }
  }

  private var tone: Color {
    switch work.status {
    case "waiting_you", "failed": NextingTheme.brand
    case "done": NextingTheme.success
    default: NextingTheme.textSecondary
    }
  }
  @ViewBuilder private var controls: some View {
    HStack {
      if work.canStart {
        Button(localizedTask("开始", "Start")) {
          confirmation = Confirmation(title: localizedTask("按这个计划开始", "Start this plan"),
            text: work.title, command: tasks.intent("go", work: work.id), destructive: false)
        }.buttonStyle(.borderedProminent)
      }
      if work.canCancel {
        Button(localizedTask("取消任务", "Cancel task"), role: .destructive) {
          confirmation = Confirmation(title: localizedTask("取消任务", "Cancel task"), text: work.title,
            command: tasks.intent("cancel", work: work.id), destructive: true)
        }.buttonStyle(.bordered)
      }
    }.disabled(!tasks.editable)
    if (expanded || !work.questions.isEmpty) && work.canFollowUp {
      if !followUp.isEmpty && draftTarget != work.followTarget {
        Text(localizedTask("任务已更新，请核对并编辑补充要求后再发。", "The task changed. Review and edit your reply before sending."))
          .font(.footnote).foregroundStyle(NextingTheme.error)
      }
      HStack {
        TextField(localizedTask("补充要求", "Follow up"), text: $followUp, axis: .vertical).lineLimit(1...5)
          .onChange(of: followUp) { _, _ in draftTarget = work.followTarget }
        Button(localizedTask("发送", "Send")) { send(tasks.intent("followup", work: work.id, text: followUp)) }
          .disabled(!tasks.editable || draftTarget != work.followTarget || followUp.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }.frame(minHeight: 44)
    }
  }

  private func heading(_ gate: CommunityTasks.Gate) -> String {
    if gate.tool { return localizedTask("允许这次工具调用？", "Allow this tool once?") }
    switch gate.reason {
    case "accept": return localizedTask("验收这次交付？", "Accept this delivery?")
    case "budget": return localizedTask("需要增加用量预算", "More tokens requested")
    case "scope": return localizedTask("扩大文件范围？", "Expand file access?")
    case "dep": return localizedTask("依赖还没准备好，继续？", "Continue with a pending dependency?")
    case "redo_limit": return localizedTask("评审还有问题，仍然接受？", "Accept with outstanding review issues?")
    case "bad_check": return localizedTask("检查未通过，仍然接受？", "Accept without a successful check?")
    case "timeout": return localizedTask("检查超时，仍然接受？", "Accept after a timeout?")
    default: return localizedTask("允许执行外部操作？", "Allow this external action?")
    }
  }

  private func approval(_ gate: CommunityTasks.Gate) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Label(heading(gate), systemImage: "hand.raised")
        .font(.subheadline.weight(.semibold))
      Text(gate.action)
      Text(gate.brief).font(.footnote.monospaced()).textSelection(.enabled)
      Text(localizedTask("当前范围", "Current scope")).fontWeight(.medium)
      Text(gate.scope.isEmpty ? localizedTask("只读", "Read only") : gate.scope.joined(separator: "\n"))
      if !gate.outside.isEmpty {
        Text(localizedTask("额外权限", "Additional access")).fontWeight(.medium)
        Text(gate.outside.contains("**") ? localizedTask("此目录下的全部文件", "All files under this directory") : gate.outside.joined(separator: "\n"))
      }
      if gate.actionable {
        HStack {
          let approve = gate.tool ? localizedTask("允许一次", "Allow once") : localizedTask("批准", "Approve")
          let deny = gate.tool ? localizedTask("拒绝", "Deny") : localizedTask("拒绝并取消", "Deny and cancel")
          Button(approve) {
            confirmation = Confirmation(title: approve, text: heading(gate) + "\n" + gate.action, command: tasks.intent("approve", work: work.id, step: gate.id), destructive: false)
          }.buttonStyle(.borderedProminent)
          Button(deny, role: .destructive) {
            confirmation = Confirmation(title: deny, text: gate.action, command: tasks.intent("deny", work: work.id, step: gate.id), destructive: true)
          }.buttonStyle(.bordered)
        }.disabled(!tasks.editable)
      } else {
        Text(localizedTask("请回电脑查看完整请求并处理。", "Review the complete request on the computer.")).fontWeight(.medium)
      }
    }.font(.footnote).frame(maxWidth: .infinity, alignment: .leading)
      .padding(12).background(NextingTheme.accentSoft, in: RoundedRectangle(cornerRadius: 12))
  }
}
