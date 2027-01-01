package org.nexting.community

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.util.Locale

internal fun tr(zh: String, en: String) = if (Locale.getDefault().language == "zh") zh else en

private val palette = lightColorScheme(
    primary = Color(0xFFC94040), onPrimary = Color.White,
    primaryContainer = Color(0xFFFCECEC), onPrimaryContainer = Color(0xFF832323),
    secondary = Color(0xFF6B6B6B), secondaryContainer = Color(0xFFEFEFEF),
    onSecondaryContainer = Color(0xFF1A1A1A),
    background = Color(0xFFF5F5F5), surface = Color.White, surfaceTint = Color.White,
    onSurface = Color(0xFF1A1A1A), onBackground = Color(0xFF1A1A1A),
    onSurfaceVariant = Color(0xFF65656A), surfaceVariant = Color(0xFFEDEEF0),
    surfaceContainer = Color.White, surfaceContainerLow = Color.White,
    surfaceContainerHigh = Color.White, surfaceContainerHighest = Color(0xFFEFEFEF),
    outline = Color(0xFF86878D), outlineVariant = Color(0xFFDCDCE0),
    error = Color(0xFFAF2525),
)

class CommunityActivity : ComponentActivity() {
    private val model by viewModels<CommunityModel>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            MaterialTheme(colorScheme = palette) {
                Surface(color = palette.background, modifier = Modifier.fillMaxSize()) {
                    Column(Modifier.safeDrawingPadding().imePadding()) {
                        if (model.busy) {
                            Box(Modifier.fillMaxSize(), Alignment.Center) { CircularProgressIndicator() }
                        } else if (model.grant == null) PairingScreen(model)
                        else Workspace(model, model.grant!!)
                    }
                }
            }
        }
    }
    override fun onStart() { super.onStart(); model.lifecycle(true) }
    override fun onStop() { model.lifecycle(false); super.onStop() }
}

@Composable
internal fun Panel(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Surface(modifier.fillMaxWidth(), shape = RoundedCornerShape(18.dp)) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp), content = content)
    }
}

@Composable
internal fun Note(text: String, modifier: Modifier = Modifier, alert: Boolean = false) {
    if (text.isNotBlank()) Text(text, modifier, style = MaterialTheme.typography.bodySmall,
        color = if (alert) palette.error else palette.onSurfaceVariant)
}

@Composable
internal fun ActionIcon(icon: ImageVector, description: String, enabled: Boolean = true, onClick: () -> Unit) {
    IconButton(onClick, enabled = enabled) { Icon(icon, description) }
}

@Composable
internal fun Confirm(title: String, detail: String, label: String, dismiss: () -> Unit, accept: () -> Unit) {
    AlertDialog(onDismissRequest = dismiss, title = { Text(title) }, text = {
        Text(detail, Modifier.verticalScroll(rememberScrollState()))
    }, confirmButton = { Button(accept) { Text(label) } },
        dismissButton = { TextButton(dismiss) { Text(tr("返回", "Back")) } })
}

@Composable
private fun Alert(model: CommunityModel) {
    val problem = model.problem ?: return
    val text = when (problem) {
        Problem.INVALID -> tr("请使用电脑生成的完整配对链接。", "Use the full pairing link from your computer.")
        Problem.EXPIRED -> tr("二维码已过期或已使用。请在电脑上重新生成。", "Code expired or already used. Generate another on your computer.")
        Problem.PAIRING -> tr("配对失败。请检查电脑、转发地址和网络，再生成新码。", "Pairing failed. Check the computer, forwarding and network, then get a new code.")
        Problem.STORAGE -> tr("无法读取或保存授权。解锁后重试，或移除本机配对。", "Could not load or save access. Unlock and retry, or remove the local pairing.")
        Problem.REVOKED -> tr("电脑已撤销这台手机的授权。请使用新的配对码。", "Access revoked. Get a fresh code from your computer.")
        Problem.RUNTIME -> {
            val help = when (model.runtimeIssue) {
                "messages", "crypto" -> tr("请更新 Android System WebView 后重新打开。", "Update Android System WebView and reopen.")
                "origin", "navigation", "location", "context" -> tr("地址验证未通过，已停止连接。请检查电脑和中转地址。", "Address verification failed. Check the computer and relay address.")
                "timeout" -> tr("会话组件启动超时，请重试。", "The session took too long to start. Try again.")
                else -> tr("会话组件无法运行，请重试。", "The session component failed. Try again.")
            }
            "$help (${model.runtimeIssue})"
        }
        Problem.TASKS -> tr("任务同步失败，请检查可用存储空间后重试。", "Task sync failed. Check storage and retry.")
        Problem.ACTION -> tr("操作未确认。请先刷新电脑状态再决定是否重试。", "No confirmation. Refresh the computer state before retrying.")
        Problem.CAMERA -> tr("相机不可用，请允许相机权限或粘贴配对链接。", "Camera unavailable. Allow camera access or paste the link.")
    }
    Row(Modifier.fillMaxWidth().background(palette.primaryContainer).padding(horizontal = 16.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Note(text, Modifier.weight(1f), alert = true)
        if (problem == Problem.STORAGE) TextButton({ model.remove() }) { Text(tr("移除", "Remove")) }
        else if (problem == Problem.RUNTIME || problem == Problem.TASKS) TextButton(model::retryRuntime) { Text(tr("重试", "Retry")) }
        else ActionIcon(Icons.Outlined.Close, tr("关闭", "Dismiss")) { model.problem = null }
    }
}

@Composable
private fun PairingScreen(model: CommunityModel) {
    var paste by remember { mutableStateOf(false) }
    var link by remember { mutableStateOf("") }
    val scanner = rememberLauncherForActivityResult(ScanContract()) { result ->
        when {
            result.contents != null -> model.confirm(result.contents)
            result.originalIntent?.getBooleanExtra("MISSING_CAMERA_PERMISSION", false) == true -> model.problem = Problem.CAMERA
        }
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
        Alert(model)
        if (model.problem == Problem.STORAGE) return@Column
        Column(Modifier.padding(horizontal = 24.dp, vertical = 36.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
            Image(painterResource(R.drawable.app_icon), null, Modifier.size(64.dp))
            Text("Nexting Community", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
            Text(tr("连接你的电脑", "Connect your computer"), style = MaterialTheme.typography.headlineLarge)
            Text(tr("在电脑的社区版中打开「手机」，选好允许访问的工具，再生成一次性二维码。",
                "Open Phones in Nexting Community on your computer, choose what to share and generate a single-use code."),
                color = palette.onSurfaceVariant)
            Button({
                val options = ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                    .setBeepEnabled(false).setOrientationLocked(false)
                    .setPrompt(tr("扫描电脑上的配对码", "Scan the code on your computer"))
                runCatching { scanner.launch(options) }.onFailure { model.problem = Problem.CAMERA }
            }, Modifier.fillMaxWidth().heightIn(min = 52.dp)) {
                Icon(painterResource(R.drawable.scan), null)
                Spacer(Modifier.width(10.dp))
                Text(tr("扫码配对", "Scan code"))
            }
            if (paste) {
                OutlinedTextField(link, { link = it.take(2049) }, Modifier.fillMaxWidth(),
                    label = { Text(tr("配对链接", "Pairing link")) }, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
                    visualTransformation = PasswordVisualTransformation())
                Button({ model.confirm(link); link = "" }, Modifier.fillMaxWidth(), enabled = link.isNotBlank()) {
                    Text(tr("检查地址", "Check address"))
                }
            } else OutlinedButton({ paste = true }, Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                Text(tr("使用配对链接", "Use pairing link"))
            }
            Note(tr("仅连接你信任的 HTTPS 中转。USB 调试请先按电脑提示转发端口。请勿分享配对链接。",
                "Only trust your own HTTPS relay. For USB, forward the port shown on your computer first. Keep the link private."))
        }
    }
    model.invitation?.let {
        val explanation = if (it.origin.startsWith("http:")) tr("确认已通过 USB 转发这个端口。", "Confirm this is the forwarded USB port.")
        else tr("核对域名是否和电脑显示的一致。", "Check that this address matches the one on your computer.")
        Confirm(tr("连接这台电脑？", "Connect to this computer?"), it.origin + "\n\n" + explanation,
            tr("连接", "Connect"), model::cancelInvitation, model::pair)
    }
}

@Composable
private fun ColumnScope.Workspace(model: CommunityModel, grant: Grant) {
    val page = model.page
    val chat = model.conversation
    val inThread = page == Page.SESSIONS && chat.selected.isNotEmpty()
    val home = if (grant.engines.isEmpty()) Page.TASKS else Page.SESSIONS
    var previous by remember { mutableStateOf(home) }
    fun back() {
        if (page == Page.SETTINGS) model.page = previous
        else if (inThread) model.action("back")
        else model.page = home
    }
    BackHandler(page != home || inThread) { back() }
    val tasks = model.board
    val failed = model.problem == Problem.RUNTIME || page == Page.TASKS && model.problem == Problem.TASKS
    val title = when {
        page == Page.SETTINGS -> tr("设置", "Settings")
        page == Page.TASKS -> tr("任务", "Tasks")
        inThread -> chat.title
        else -> tr("会话", "Sessions")
    }
    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        if (page == Page.SETTINGS || inThread) ActionIcon(Icons.AutoMirrored.Outlined.ArrowBack, tr("返回", "Back")) { back() }
        else Image(painterResource(R.drawable.nexting_mark), null, Modifier.padding(10.dp).size(28.dp))
        Column(Modifier.weight(1f)) {
            Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.Bold,
                style = MaterialTheme.typography.titleLarge)
            if (page != Page.SETTINGS) {
                val state = if (page == Page.SESSIONS) chat.status else tasks.data.text("state")
                val status = when {
                    (if (page == Page.SESSIONS) chat.ready else tasks.connected) -> tr("已加密连接", "Encrypted")
                    failed || state == "error" -> tr("连接失败，请重试", "Connection failed")
                    state == "offline" -> tr("等待重连", "Offline")
                    else -> tr("同步中", "Syncing")
                }
                Text(listOfNotNull(if (page == Page.SESSIONS) engineNames[chat.engine] else null, status).joinToString(" · "),
                    style = MaterialTheme.typography.labelSmall, color = palette.onSurfaceVariant)
            }
        }
        if (page != Page.SETTINGS) {
            ActionIcon(Icons.Outlined.Refresh, tr("刷新", "Refresh"), !failed && (page != Page.TASKS || !tasks.pending)) {
                if (page == Page.TASKS) model.action("task", tasks.action(if (tasks.connected) "refresh" else "reconnect"))
                else model.action("refresh")
            }
            ActionIcon(Icons.Outlined.Settings, tr("设置", "Settings")) { previous = page; model.page = Page.SETTINGS }
        }
    }
    Alert(model)
    Box(Modifier.fillMaxWidth().weight(1f)) {
        when {
            page == Page.SETTINGS -> Settings(model, grant)
            failed -> Unit
            page == Page.SESSIONS -> Sessions(model)
            else -> TaskBoard(model)
        }
    }
    if (grant.scheduler && grant.engines.isNotEmpty() && page != Page.SETTINGS) {
        NavigationBar(windowInsets = WindowInsets(0)) {
            NavigationBarItem(page == Page.SESSIONS, { model.page = Page.SESSIONS }, icon = {
                Icon(painterResource(R.drawable.chat), null)
            }, label = { Text(tr("会话", "Sessions")) })
            NavigationBarItem(page == Page.TASKS, { model.page = Page.TASKS }, icon = {
                BadgedBox(badge = { if (tasks.needsAttention > 0) Badge { Text(tasks.needsAttention.toString()) } }) {
                    Icon(painterResource(R.drawable.checklist), null)
                }
            }, label = { Text(tr("任务", "Tasks")) })
        }
    }
}

@Composable
private fun Settings(model: CommunityModel, grant: Grant) {
    var removing by remember { mutableStateOf(false) }
    Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Panel {
            Text(model.conversation.data.text("computerName").ifEmpty { "Nexting Community" }, fontWeight = FontWeight.SemiBold)
            Text(grant.origin)
            HorizontalDivider()
            Note(tr("已授权", "Granted access"))
            if (grant.scheduler) Text(tr("任务", "Tasks"))
            for (engine in grant.engines) Text(engineNames.getValue(engine))
        }
        Note(tr("移除配对会清除本机凭证和未发送的消息。请在电脑的「手机」页面另行撤销授权。",
            "Removing the pairing clears credentials and unsent messages on this phone. Revoke the device separately in Phones on your computer."))
        OutlinedButton({ removing = true }) { Text(tr("移除配对", "Remove pairing")) }
    }
    if (removing) Confirm(tr("移除本机配对？", "Remove local pairing?"), grant.origin,
        tr("移除", "Remove"), { removing = false }, { model.remove() })
}
