package org.nexting.community

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.json.JSONObject

private fun status(value: String) = when (value) {
    "wait", "queued" -> tr("排队中", "Queued")
    "planned" -> tr("等待开始", "Ready to start")
    "planning" -> tr("正在规划", "Planning")
    "run", "running" -> tr("进行中", "Running")
    "you", "waiting_you" -> tr("等你确认", "Needs you")
    "done" -> tr("已完成", "Done")
    "cancelled" -> tr("已取消", "Cancelled")
    "failed" -> tr("失败", "Failed")
    else -> value
}

private fun receipt(text: String) = when (text) {
    "" -> ""
    "confirmed" -> tr("电脑已确认操作", "Confirmed by the computer")
    "unknown" -> tr("没有收到确认。请先检查任务列表，再决定是否重试。", "No confirmation. Check the task list before retrying.")
    "rejected" -> tr("电脑拒绝了操作。请刷新后再试。", "Declined by the computer. Refresh and try again.")
    "storage" -> tr("保存失败，请检查手机存储。", "Save failed. Check your phone storage.")
    "report_unconfirmed" -> tr("报告未确认，请重连后复核。", "Report not confirmed. Recheck after reconnecting.")
    else -> tr("请求已变化，请检查最新内容。", "Request changed. Review the latest details.")
}

private fun heading(gate: JSONObject): String {
    if (gate.optBoolean("tool")) return tr("允许这次工具调用？", "Allow this tool once?")
    return when (gate.text("reason")) {
        "accept" -> tr("验收这次交付？", "Accept this delivery?")
        "budget" -> tr("需要增加用量预算", "More tokens requested")
        "scope" -> tr("扩大文件范围？", "Expand file access?")
        "dep" -> tr("依赖还没准备好，继续？", "Continue with a pending dependency?")
        "redo_limit" -> tr("评审还有问题，仍然接受？", "Accept with outstanding review issues?")
        "bad_check" -> tr("检查未通过，仍然接受？", "Accept without a successful check?")
        "timeout" -> tr("检查超时，仍然接受？", "Accept after a timeout?")
        else -> tr("允许执行外部操作？", "Allow this external action?")
    }
}

@Composable
internal fun TaskBoard(model: CommunityModel) {
    val board = model.board
    val data = board.data
    val notice = data.text("notice")
    val engines = data.words("engines").map { engineNames[it] ?: it }
    val index = board.directory
    val top = index?.optInt("offset") ?: 0
    val next = top + index?.words("ids").orEmpty().size
    val total = index?.optInt("total") ?: 0
    fun send(intent: JSONObject) = model.action("task", intent)
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)) {
        item {
            if (board.pending) LinearProgressIndicator(Modifier.fillMaxWidth())
            Note(receipt(notice), alert = notice.isNotEmpty() && notice != "confirmed")
            if (!board.connected) {
                Note(when (data.text("state")) {
                    "error" -> tr("无法连接，请确认电脑在线且授权有效。", "Check your computer and access, then refresh.")
                    "offline" -> tr("电脑离线，等待重连。", "Waiting for the computer to reconnect.")
                    else -> tr("正在同步任务", "Syncing tasks")
                })
            } else {
                Note(engines.joinToString(" · "))
                if (!board.canCreate && !board.pending) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Outlined.Lock, null, Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Note(tr("电脑未开放新任务。请在电脑设置中启用可规划任务的工具。",
                            "New tasks are disabled. Enable a planner in Settings on your computer."))
                    }
                }
                if (board.canCreate) {
                    TextButton({ model.composing = !model.composing }) {
                        Icon(if (model.composing) Icons.Outlined.Close else Icons.Outlined.Add, null)
                        Text(if (model.composing) tr("收起", "Collapse") else tr("新建任务", "New task"))
                    }
                }
            }
        }
        if (!board.connected) return@LazyColumn
        if (model.composing || data.optJSONObject("pendingCreate") != null) item {
            Panel {
                if (data.text("mode") == "auto") Note(tr("电脑会自动开始执行。", "The computer will start automatically."), alert = true)
                OutlinedTextField(model.taskText, { model.taskText = it }, Modifier.fillMaxWidth(), minLines = 3, maxLines = 8,
                    label = { Text(tr("让电脑做什么？", "What should your computer do?")) })
                OutlinedTextField(model.taskFolder, { model.taskFolder = it }, Modifier.fillMaxWidth(), singleLine = true,
                    label = { Text(tr("电脑上的项目路径（可选）", "Computer project path (optional)")) })
                Button({ send(board.action("create", text = model.taskText, cwd = model.taskFolder)) },
                    enabled = board.canCreate && model.taskText.isNotBlank(), modifier = Modifier.align(Alignment.End)) {
                    Text(tr("发送任务", "Send task"))
                }
            }
        }
        if (board.works.isEmpty() && total == 0 && !model.composing) item {
            Column(Modifier.fillMaxWidth().padding(top = 78.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                Icon(painterResource(R.drawable.checklist), null, Modifier.size(52.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(tr("还没有任务", "No tasks yet"), style = MaterialTheme.typography.titleMedium)
            }
        }
        items(board.works, key = { it.text("id") }) { work -> WorkCard(board, work, model.replies, ::send) }
        items(board.more) { workId ->
            OutlinedButton({ send(board.action("inspect", workId)) }, enabled = !board.pending) { Text(workId) }
        }
        item {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                if (top > 0) TextButton({ send(board.action("previous")) }, enabled = !board.pending) { Text(tr("上一页", "Previous")) }
                if (next < total) TextButton({ send(board.action("next")) }, enabled = !board.pending) { Text(tr("下一页", "Next")) }
            }
        }
    }
}

private class Decision(val label: String, val detail: String, val command: JSONObject)

@Composable
private fun WorkCard(board: Board, work: JSONObject, replies: Replies, send: (JSONObject) -> Unit) {
    val id = work.text("id")
    val title = work.text("title")
    val start = work.optBoolean("canStart")
    var expanded by remember(id) { mutableStateOf(false) }
    var decision by remember(id, board.view) { mutableStateOf<Decision?>(null) }
    val progress = work.rows("progress")
    Panel {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(status(work.text("status")), color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelLarge)
            Note(work.text("owner"))
            if (progress.isNotEmpty()) Note("${progress.count { it.text("status") == "done" }}/${progress.size}")
        }
        Row(Modifier.fillMaxWidth().clickable { expanded = !expanded }.heightIn(min = 44.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Text(title, Modifier.weight(1f), fontWeight = FontWeight.Bold)
            Icon(if (expanded) Icons.Outlined.KeyboardArrowUp else Icons.Outlined.KeyboardArrowDown, tr("步骤", "Steps"))
        }
        Note(work.text("cwd"))
        if (start) Scope(tr("计划修改的文件", "Planned files"), work.words("planned"))
        if (expanded || start) {
            for (step in progress) {
                Note(listOf(step.text("engine"), status(step.text("status"))).filter(String::isNotBlank).joinToString(" · "))
                SelectionContainer { Text(step.text("brief")) }
            }
        }
        for (question in work.words("questions")) Text(question)
        for (gate in work.rows("gates")) {
            HorizontalDivider()
            Text(heading(gate), fontWeight = FontWeight.SemiBold)
            Text(gate.text("action"))
            SelectionContainer { Text(gate.text("brief"), fontFamily = FontFamily.Monospace) }
            Scope(tr("当前范围", "Current scope"), gate.words("scope"))
            if (gate.words("outside").isNotEmpty()) Scope(tr("额外权限", "Additional access"), gate.words("outside"))
            if (gate.optBoolean("actionable")) {
                val tool = gate.optBoolean("tool")
                val accept = if (tool) tr("允许一次", "Allow once") else tr("批准", "Approve")
                val deny = if (tool) tr("拒绝", "Deny") else tr("拒绝并取消", "Deny and cancel")
                val detail = heading(gate) + "\n" + gate.text("action")
                fun decide(label: String, action: String) {
                    decision = Decision(label, detail, board.action(action, id, gate.text("id")))
                }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Button({ decide(accept, "approve") }, enabled = board.editable) { Text(accept) }
                    OutlinedButton({ decide(deny, "deny") }, enabled = board.editable) { Text(deny) }
                }
            } else Note(tr("请在电脑上查看完整请求并处理。", "Review the complete request on the computer."))
        }
        val report = work.text("report")
        if (report.isNotEmpty()) {
            HorizontalDivider()
            SelectionContainer { Text(report, maxLines = if (expanded) Int.MAX_VALUE else 6) }
            if (work.optBoolean("reportTruncated")) Note(tr("这是摘要，全文请在电脑查看。", "Preview only. Open the full report on the computer."))
        }
        if (expanded) Note(work.words("changes").joinToString("\n"))
        val error = work.text("error")
        if (error == "report_pending") TextButton({ send(board.action("recheck", id)) }, enabled = board.editable) {
            Text(tr("复核报告", "Recheck report"))
        } else Note(error, alert = true)
        if (start || work.optBoolean("canCancel")) Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            if (start) Button({
                decision = Decision(tr("按这个计划开始", "Start this plan"), title, board.action("go", id))
            }, enabled = board.editable) { Text(tr("开始", "Start")) }
            if (work.optBoolean("canCancel")) OutlinedButton({
                decision = Decision(tr("取消任务", "Cancel task"), title, board.action("cancel", id))
            }, enabled = board.editable) { Text(tr("取消任务", "Cancel task")) }
        }
        if (work.optBoolean("canFollowUp") && (expanded || work.words("questions").isNotEmpty())) {
            val target = work.text("followTarget")
            val reply = replies[id]?.text.orEmpty()
            val matches = target.isNotBlank() && target == replies[id]?.target
            OutlinedTextField(reply, { replies.edit(id, target, it) }, Modifier.fillMaxWidth(),
                label = { Text(tr("补充要求", "Follow up")) }, maxLines = 6)
            if (reply.isNotBlank() && !matches) Note(tr("任务已更新，请核对并编辑补充要求后再发。", "The task changed. Review and edit your reply."), alert = true)
            Button({
                replies.submit(id, target)?.let { send(board.action("followup", id, text = it)) }
            }, enabled = board.editable && matches && reply.isNotBlank()) {
                Text(tr("发送", "Send"))
            }
        }
    }
    decision?.takeIf { board.editable }?.let { choice ->
        Confirm(choice.label, choice.detail, choice.label, { decision = null }, { decision = null; send(choice.command) })
    }
}

@Composable
private fun Scope(label: String, paths: List<String>) {
    Note(label)
    SelectionContainer {
        Text(when {
            paths.isEmpty() -> tr("只读", "Read only")
            "**" in paths -> tr("此目录下的全部文件", "All files under this directory")
            else -> paths.joinToString("\n")
        }, fontFamily = FontFamily.Monospace)
    }
}
