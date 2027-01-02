package org.nexting.community

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.json.JSONObject

@Composable
internal fun Sessions(model: CommunityModel) {
    val chat = model.conversation
    if (model.dialogOpen && chat.engine == "codex") {
        val zh = tr("zh", "en") == "zh"
        val back = { model.dialogOpen = false; model.codexHost = null }
        androidx.activity.compose.BackHandler(enabled = !model.creating, onBack = back)
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            TextButton(onClick = back, enabled = !model.creating) { Text(tr("返回会话", "Sessions")) }
            Text(tr("新建会话", "New session"), style = MaterialTheme.typography.headlineSmall)
            OutlinedTextField(model.newFolder, { model.newFolder = it }, Modifier.fillMaxWidth(), singleLine = true,
                enabled = !model.creating, label = { Text(tr("电脑上的项目路径", "Project folder on computer")) })
            for (folder in chat.sessions.map { it.text("folder") }.filter(String::isNotBlank).distinct().take(3)) {
                TextButton({ model.newFolder = folder }, enabled = !model.creating) { Text(folder, maxLines = 2) }
            }
            Text(tr("托管位置", "Host"))
            org.nexting.shared.CodexHostPicker(model.codexHost, zh, terminalAvailable = false,
                enabled = !model.creating) { model.codexHost = it }
            if (model.codexHost == null) Note(org.nexting.shared.CodexDraftDestination.hint(null, zh))
            OutlinedTextField(model.firstMessage, { model.firstMessage = it }, Modifier.fillMaxWidth(), minLines = 3,
                maxLines = 6, enabled = !model.creating, label = { Text(tr("首条消息", "First message")) })
            if (model.problem == Problem.ACTION) Note(tr("先检查会话列表再重试。", "Check the session list before retrying."), alert = true)
            Button(model::create, enabled = chat.canCreate && !model.creating &&
                model.codexHost == org.nexting.shared.CodexDraftDestination.BRIDGE &&
                model.newFolder.isNotBlank() && model.firstMessage.isNotBlank()) {
                Text(if (model.creating) tr("等待确认", "Waiting") else tr("创建并发送", "Create and send"))
            }
        }
        return
    }
    if (chat.selected.isEmpty()) Catalog(model, chat)
    else key(chat.key) { ThreadScreen(model, chat) }
    if (model.dialogOpen) {
        val dismiss = { if (!model.creating) model.dialogOpen = false }
        AlertDialog(onDismissRequest = dismiss,
            title = { Text(tr("新建会话", "New session")) },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Note(engineNames[chat.engine].orEmpty())
                    OutlinedTextField(model.newFolder, { model.newFolder = it }, singleLine = true,
                        enabled = !model.creating, label = { Text(tr("电脑上的项目路径", "Project folder on computer")) })
                    for (folder in chat.sessions.map { it.text("folder") }.filter(String::isNotBlank).distinct().take(3)) {
                        TextButton({ model.newFolder = folder }, enabled = !model.creating) {
                            Text(folder, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                    }
                    OutlinedTextField(model.firstMessage, { model.firstMessage = it }, minLines = 3, maxLines = 6,
                        enabled = !model.creating, label = { Text(tr("首条消息", "First message")) })
                    if (model.problem == Problem.ACTION) Note(tr("电脑还没确认。先检查会话列表再重试。", "Check the session list before retrying."), alert = true)
                }
            },
            confirmButton = { Button(model::create, enabled = chat.canCreate && !model.creating &&
                model.newFolder.isNotBlank() && model.firstMessage.isNotBlank()) {
                Text(if (model.creating) tr("等待确认", "Waiting") else tr("创建并发送", "Create and send"))
            } },
            dismissButton = { TextButton(dismiss, enabled = !model.creating) { Text(tr("返回", "Back")) } })
    }
}

@Composable
private fun Catalog(model: CommunityModel, chat: Conversation) {
    var query by remember { mutableStateOf("") }
    var slow by remember(chat.engine, chat.status) { mutableStateOf(false) }
    LaunchedEffect(chat.engine, chat.status) {
        if (chat.status == "synchronizing" || chat.status == "connecting") {
            kotlinx.coroutines.delay(12_000)
            slow = true
        }
    }
    val filtered = remember(query, chat) {
        chat.sessions.filter { row -> listOf("title", "folder", "repositoryName", "id").any { row.text(it).contains(query.trim(), true) } }
    }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (engine in model.grant?.engines.orEmpty()) {
                FilterChip(chat.engine == engine, { model.action("engine", engine) },
                    label = { Text(engineNames[engine] ?: engine) }, enabled = !model.creating)
            }
        }
        Row(Modifier.padding(horizontal = 16.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(query, { query = it }, Modifier.weight(1f), singleLine = true,
                leadingIcon = { Icon(Icons.Outlined.Search, null) }, placeholder = { Text(tr("查找会话或项目", "Search sessions or folders")) },
                shape = RoundedCornerShape(18.dp))
            Spacer(Modifier.width(8.dp))
            FilledIconButton({ model.codexHost = null; model.dialogOpen = true }, enabled = chat.canCreate && !model.creating) {
                Icon(Icons.Outlined.Add, tr("新建会话", "New session"))
            }
        }
        if (!chat.ready) {
            val help = when {
                chat.data.text("detail").isNotBlank() -> chat.data.text("detail")
                chat.status == "offline" -> tr("请确认电脑和工具在线。恢复连接后会更新列表。",
                    "Check the computer and the selected tool. The list will update when they reconnect.")
                slow -> tr("还没收到会话列表。请在电脑社区版终端检查工具能否运行，再刷新。",
                    "No session list yet. Check the tool in the Community terminal on your computer, then refresh.")
                else -> ""
            }
            Note(help, modifier = Modifier.padding(horizontal = 16.dp))
        }
        LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (filtered.isEmpty()) item {
                if (!chat.ready && chat.status !in setOf("error", "offline")) LinearProgressIndicator(Modifier.fillMaxWidth())
                else if (chat.ready) Note(if (query.isBlank()) tr("还没有可查看的会话", "No sessions to show") else tr("没有匹配的会话", "No matches"))
            }
            items(filtered) { row ->
                val route = ThreadKey(chat.engine, row.text("source"), row.text("id"))
                Panel(Modifier.clickable(enabled = route.source.isNotBlank() && route.id.isNotBlank()) {
                    model.action("select", route.args())
                }) {
                    Text(row.text("title").ifBlank { route.id }, fontWeight = FontWeight.SemiBold,
                        maxLines = 2, overflow = TextOverflow.Ellipsis)
                    Note(row.text("folder"))
                    val info = listOf(
                        when {
                            row.optBoolean("externalTerminal") -> tr("电脑终端已打开", "Open in computer terminal")
                            row.optBoolean("isLiveSync") -> tr("与电脑同步", "Live on computer")
                            else -> row.text("status")
                        },
                        row.text("updatedAt").replace('T', ' ').take(16)
                    ).filter(String::isNotBlank)
                    Note(info.joinToString(" · "))
                }
            }
        }
    }
}

@Composable
private fun ThreadScreen(model: CommunityModel, chat: Conversation) {
    var stop by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().padding(horizontal = 14.dp)) {
        Note(chat.folder)
        if (chat.data.text("detail").isNotBlank() && (!chat.ready || !chat.editable)) Note(chat.data.text("detail"))
        if (chat.key == null) {
            Note(tr("请返回列表刷新这条会话。", "Refresh this session from the list."))
            return@Column
        }
        val messages = chat.messages.asReversed()
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), reverseLayout = true, contentPadding = PaddingValues(vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.Bottom)) {
            items(chat.approvals) { approval -> key(approval.text("id")) { ApprovalCard(model, approval) } }
            items(messages) { message -> key(message.text("id")) { Message(model, message) } }
            if (chat.data.optBoolean("readingHistory")) item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
            else if (chat.data.optBoolean("hasOlder")) item {
                TextButton({ model.action("older") }, enabled = chat.ready) { Text(tr("加载更早的消息", "Earlier messages")) }
            }
        }
        Note(chat.data.text("activity"))
        Row(Modifier.fillMaxWidth().padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(model.draft, { model.draft = it }, Modifier.weight(1f), maxLines = 6,
                placeholder = { Text(tr("输入消息", "Message")) }, shape = RoundedCornerShape(20.dp))
            if (chat.canStop) IconButton({ stop = true }) {
                Icon(painterResource(R.drawable.stop), tr("停止", "Stop"))
            }
            FilledIconButton(model::send, enabled = model.canSend) {
                Icon(Icons.AutoMirrored.Outlined.Send, tr("发送", "Send"))
            }
        }
    }
    if (stop && chat.canStop) Confirm(tr("停止当前执行？", "Stop this turn?"), chat.title, tr("停止", "Stop"),
        { stop = false }, { stop = false; model.action("interrupt", chat.key?.args()) })
}

@Composable
private fun Message(model: CommunityModel, item: JSONObject) {
    val mine = item.text("role") == "user"
    val status = item.text("delivery")
    val color = MaterialTheme.colorScheme
    val detail = item.text("text").ifBlank {
        listOf("block", "codex", "acp", "grok", "cursor").firstNotNullOfOrNull { kind ->
            val block = item.optJSONObject(kind) ?: return@firstNotNullOfOrNull null
            listOf("text", "title", "summary", "name", "command", "output")
                .map { block.text(it) }.filter { it.isNotBlank() }.joinToString("\n").ifBlank { null }
        }.orEmpty()
    }
    if (detail.isBlank()) return
    var retry by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth(), horizontalAlignment = if (mine) Alignment.End else Alignment.Start) {
        Surface(Modifier.fillMaxWidth(if (mine) 0.88f else 1f), shape = RoundedCornerShape(17.dp),
            color = if (mine) color.primary else color.surface, contentColor = if (mine) Color.White else color.onSurface) {
            SelectionContainer {
                Text(detail, Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                    fontFamily = if (item.text("role") == "tool") FontFamily.Monospace else FontFamily.Default)
            }
        }
        val notice = when (status) {
            "waiting" -> tr("等待连接", "Waiting for connection")
            "sending" -> tr("正在发送", "Sending")
            "unknown" -> tr("未确认，请先检查电脑", "Unconfirmed. Check your computer first.")
            "refused" -> tr("电脑拒绝了这条消息", "Declined by computer")
            "failed" -> tr("发送失败", "Send failed")
            "sent", "accepted" -> tr("已发送", "Sent")
            else -> ""
        }
        Note(notice, alert = status in setOf("unknown", "refused", "failed"))
        if (mine && status in setOf("refused", "unknown", "failed", "waiting")) {
            Row {
                if (status != "waiting") TextButton({ retry = true }, enabled = model.conversation.editable) { Text(tr("重试", "Retry")) }
                TextButton({ model.action("discard", intent("id" to item.text("id"))) }) { Text(tr("退回草稿", "Return to draft")) }
            }
        }
    }
    if (retry) Confirm(tr("已确认电脑没收到？", "Checked the computer for this message?"), detail,
        tr("重新发送", "Send again"), { retry = false }, { retry = false; model.action("retry", intent("id" to item.text("id"))) })
}

@Composable
private fun ApprovalCard(model: CommunityModel, approval: JSONObject) {
    val id = approval.text("id")
    var chosen by remember(id) { mutableStateOf<Int?>(null) }
    val enabled = id.isNotEmpty() && approval.optBoolean("enabled") && !approval.optBoolean("pending")
    val buttons = approval.approvalButtons()
    Panel {
        Text(approval.text("title"), fontWeight = FontWeight.Bold)
        for (field in approval.rows("fields")) {
            Note(field.text("label"))
            SelectionContainer { Text(field.text("value"), fontFamily = FontFamily.Monospace) }
            Note(field.text("detail"))
        }
        SelectionContainer { Text(approval.text("detail"), fontFamily = FontFamily.Monospace) }
        Note(approval.text("hint"))
        buttons.forEachIndexed { index, label ->
            OutlinedButton({ chosen = index }, enabled = enabled, modifier = Modifier.fillMaxWidth()) { Text(label) }
        }
        if (buttons.isEmpty()) Note(tr("请在电脑上处理此请求。", "Review this request on your computer."))
    }
    val index = chosen ?: return
    if (enabled && index in buttons.indices) Confirm(approval.text("title"), approval.text("detail"),
        buttons[index], { chosen = null }, {
            chosen = null
            model.action("respond", intent("id" to id, "index" to index))
        })
}
