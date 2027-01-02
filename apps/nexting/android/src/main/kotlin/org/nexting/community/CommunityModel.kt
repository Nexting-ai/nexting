package org.nexting.community

import android.app.Application
import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.edit
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

internal enum class Problem { INVALID, EXPIRED, PAIRING, STORAGE, REVOKED, RUNTIME, TASKS, ACTION, CAMERA }
internal enum class Page { SESSIONS, TASKS, SETTINGS }

internal class CommunityModel(app: Application) : AndroidViewModel(app) {
    private val store = GrantStore(app)
    private val script by lazy { app.assets.open("phone.js").bufferedReader().use { it.readText() } }
    private val network = app.getSystemService(ConnectivityManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    private val cleaning = app.getSharedPreferences("lifecycle", 0)
    private val registration = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) { main.post { protocol?.send("network", true) } }
        override fun onLost(network: Network) {
            main.post {
                if (this@CommunityModel.network.activeNetwork == null && grant?.origin?.startsWith("https:") == true) {
                    protocol?.send("network", false)
                }
            }
        }
    }
    private var protocol: PhoneProtocol? = null
    private var foreground = true
    var grant by mutableStateOf<Grant?>(null)
        private set
    var invitation by mutableStateOf<Invitation?>(null)
        private set
    var busy by mutableStateOf(true)
        private set
    var problem by mutableStateOf<Problem?>(null)
    var runtimeIssue by mutableStateOf("")
        private set
    var page by mutableStateOf(Page.SESSIONS)
    var conversation by mutableStateOf(Conversation())
        private set
    var board by mutableStateOf(Board())
        private set
    var dialogOpen by mutableStateOf(false)
    var codexHost by mutableStateOf<String?>(null)
    var creating by mutableStateOf(false)
        private set
    var firstMessage by mutableStateOf("")
    var newFolder by mutableStateOf("")
    private val drafts = mutableStateMapOf<ThreadKey, String>()
    private var sending by mutableStateOf<ThreadKey?>(null)
    val canSend get() = conversation.editable && sending == null && draft.isNotBlank()
    var draft: String
        get() = conversation.key?.let { drafts[it] }.orEmpty()
        set(text) { conversation.key?.let { drafts[it] = text } }
    private var pending = TaskDraft()
    val replies = Replies(mutableStateMapOf())
    var composing by mutableStateOf(false)
    var taskText by mutableStateOf("")
    var taskFolder by mutableStateOf("")
    private var removing = false

    init {
        network.registerDefaultNetworkCallback(registration)
        if (cleaning.getBoolean("remove", false)) remove()
        else viewModelScope.launch {
            try {
                val restored = withContext(Dispatchers.IO) { store.read() }
                if (restored != null) connect(restored)
            } catch (_: Exception) {
                problem = Problem.STORAGE
            } finally {
                busy = false
            }
        }
    }

    fun confirm(text: String?) {
        if (busy || grant != null || problem == Problem.STORAGE || text == null) return
        invitation = runCatching { Invitation.parse(text) }.getOrNull()
        problem = if (invitation == null) Problem.INVALID else null
    }

    fun cancelInvitation() { if (!busy) invitation = null }

    fun pair() {
        val request = invitation ?: return
        if (busy || grant != null || problem == Problem.STORAGE) return
        busy = true
        invitation = null
        problem = null
        viewModelScope.launch {
            try {
                val next = withContext(Dispatchers.IO) { request.redeem() }
                try {
                    withContext(Dispatchers.IO) { store.save(next) }
                    connect(next)
                } catch (_: Exception) {
                    problem = Problem.STORAGE
                }
            } catch (_: ExpiredInvitation) {
                problem = Problem.EXPIRED
            } catch (_: Exception) {
                problem = Problem.PAIRING
            } finally { busy = false }
        }
    }

    private suspend fun connect(next: Grant) {
        grant = next
        runtimeIssue = ""
        page = if (next.engines.isEmpty()) Page.TASKS else Page.SESSIONS
        problem = null
        try {
            val asset = withContext(Dispatchers.IO) { script }
            if (next !== grant) return
            val runtime = PhoneProtocol(getApplication(), next, asset) { name, value ->
                if (grant === next && !removing) receive(name, value)
            }
            protocol = runtime
            runtime.start()
            if (!foreground) runtime.send("background")
        } catch (_: Exception) {
            if (next === grant) receive("unavailable", "startup")
        }
    }

    fun retryRuntime() {
        val current = grant ?: return
        if (busy || removing || problem !in setOf(Problem.RUNTIME, Problem.TASKS)) return
        val destination = page
        protocol?.close()
        protocol = null
        conversation = Conversation()
        board = Board()
        sending = null
        creating = false
        codexHost = null
        dialogOpen = false
        busy = true
        viewModelScope.launch {
            try {
                connect(current)
                if (current === grant) page = destination
            } finally { busy = false }
        }
    }

    fun lifecycle(active: Boolean) {
        if (foreground == active) return
        foreground = active
        protocol?.send(if (active) "foreground" else "background")
    }

    fun remove(revoked: Boolean = false) {
        if (removing) return
        removing = true
        busy = true
        protocol?.close()
        protocol = null
        grant = null
        conversation = Conversation()
        board = Board()
        drafts.clear()
        replies.clear()
        sending = null
        pending = TaskDraft()
        composing = false
        taskText = ""
        taskFolder = ""
        creating = false
        codexHost = null
        dialogOpen = false
        firstMessage = ""
        newFolder = ""
        invitation = null
        problem = null
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) {
                    // Resume local removal if the process exits during storage cleanup.
                    val recorded = cleaning.edit().putBoolean("remove", true).commit()
                    store.remove()
                    check(recorded)
                }
                PhoneProtocol.removeData {
                    cleaning.edit { remove("remove") }
                    busy = false
                    removing = false
                    problem = if (revoked) Problem.REVOKED else null
                }
            } catch (_: Exception) {
                busy = false
                removing = false
                problem = Problem.STORAGE
            }
        }
    }

    fun action(name: String, args: Any? = null) {
        if (busy || removing) return
        if (problem == Problem.ACTION) problem = null
        protocol?.send(name, args)
    }

    fun send() {
        val key = conversation.key ?: return
        if (!canSend) return
        sending = key
        action("send", key.args(draft))
    }

    fun create() {
        if (creating || !conversation.canCreate || firstMessage.isBlank() || newFolder.isBlank()) return
        val request = intent("engine" to conversation.engine, "cwd" to newFolder, "text" to firstMessage)
        if (conversation.engine == "codex") {
            if (codexHost != org.nexting.shared.CodexDraftDestination.BRIDGE) return
            request.put("hostTarget", codexHost)
        }
        creating = true
        action("create", request)
    }

    private fun receive(name: String, value: Any?) {
        val obj = value as? JSONObject
        when (name) {
            "unavailable" -> {
                runtimeIssue = value as? String ?: "unknown"
                problem = Problem.RUNTIME
                protocol?.close()
                protocol = null
                sending = null
                creating = false
                codexHost = null
                dialogOpen = false
                conversation = Conversation()
                board = Board()
            }
            "revoked" -> remove(revoked = true)
            "view" -> if (obj != null) conversation = Conversation(obj)
            "tasks" -> if (obj != null) {
                if (problem == Problem.TASKS) problem = null
                board = Board(obj)
                replies.receive(obj.optJSONObject("followed"))
                pending.text = taskText
                pending.folder = taskFolder
                if (pending.update(board)) composing = false
                taskText = pending.text
                taskFolder = pending.folder
            }
            "tasksFailed" -> { board = Board(); problem = Problem.TASKS }
            "created" -> if (obj != null) {
                val text = obj.text("text")
                if (obj.optBoolean("keepDraft")) drafts[ThreadKey.from(obj)] = text
                if (firstMessage == text) firstMessage = ""
                codexHost = null
                dialogOpen = false
                creating = false
            }
            "submitted" -> if (obj != null) {
                val key = ThreadKey.from(obj)
                if (drafts[key] == obj.text("text")) drafts.remove(key)
                if (sending == key) sending = null
            }
            "restoreDraft" -> if (obj != null) {
                val key = ThreadKey.from(obj)
                drafts[key] = listOf(drafts[key].orEmpty(), obj.text("text")).filter { it.isNotBlank() }.joinToString("\n")
            }
            "failed", "creationFailed" -> {
                if (name == "creationFailed") creating = false else sending = null
                problem = Problem.ACTION
            }
        }
    }

    override fun onCleared() {
        network.unregisterNetworkCallback(registration)
        protocol?.close()
        protocol = null
    }
}
