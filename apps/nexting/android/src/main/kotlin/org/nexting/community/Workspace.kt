package org.nexting.community

import org.json.JSONObject

internal fun JSONObject.text(name: String) = opt(name) as? String ?: ""
internal fun JSONObject.rows(name: String): List<JSONObject> {
    val items = optJSONArray(name) ?: return emptyList()
    return (0 until items.length()).mapNotNull(items::optJSONObject)
}
internal fun JSONObject.words(name: String): List<String> {
    val items = optJSONArray(name) ?: return emptyList()
    return (0 until items.length()).mapNotNull { items.opt(it) as? String }
}
// The shared client answers by index. Dropping just one malformed button
// could select a different action, so keep the full sequence or none of it.
internal fun JSONObject.approvalButtons(): List<String> {
    val count = optJSONArray("buttons")?.length() ?: return emptyList()
    return words("buttons").takeIf { it.size == count && it.none(String::isBlank) }.orEmpty()
}
internal fun intent(vararg entries: Pair<String, Any?>) = JSONObject().apply {
    for ((key, value) in entries) if (value != null) put(key, value)
}

/** Commands carry the selected source computer as well as the session ID. */
internal data class ThreadKey(val engine: String, val source: String, val id: String) {
    fun args(text: String? = null) = intent("engine" to engine, "source" to source, "id" to id, "text" to text)

    companion object {
        fun from(event: JSONObject) = ThreadKey(event.text("engine"), event.text("source"), event.text("id"))
    }
}

internal class Conversation(val data: JSONObject = JSONObject()) {
    val engine = data.text("engine")
    val sessions = data.rows("rows")
    val messages = data.rows("messages")
    val approvals = data.rows("approvals")
    val selected = data.text("selected")
    val current = sessions.singleOrNull { it.text("id") == selected && selected.isNotBlank() }
    val key = current?.let { ThreadKey(engine, it.text("source"), selected) }
        ?.takeIf { it.engine.isNotBlank() && it.source.isNotBlank() }
    val editable = data.optBoolean("editable") && key != null
    val ready = data.text("state") == "ready"
    val canCreate = data.optBoolean("canCreate") && ready
    val canStop = data.optBoolean("canStop") && key != null && ready
    val status = data.text("state")
    val title = current?.text("title").orEmpty().ifEmpty { selected }
    val folder = current?.text("folder").orEmpty()
}

internal class Board(val data: JSONObject = JSONObject()) {
    val view = data.text("view")
    val works = data.rows("works")
    val connected = data.optBoolean("connected")
    val pending = data.optBoolean("pending")
    val editable = connected && !pending && data.optBoolean("editable") && view.isNotEmpty()
    val canCreate = editable && data.optBoolean("canCreate")
    val needsAttention = works.count { it.text("status") == "waiting_you" }
    val directory = data.optJSONObject("directory")
    val more = directory?.words("ids").orEmpty().distinct() - works.map { it.text("id") }.toSet()

    // No UI-supplied scopes, approval arguments or policy fields are accepted.
    fun action(name: String, work: String? = null, step: String? = null, text: String? = null, cwd: String? = null) =
        intent("action" to name, "view" to view, "workId" to work, "stepId" to step, "text" to text, "cwd" to cwd)
}

internal class TaskDraft {
    var text = ""
    var folder = ""
    private var request: String? = null
    private var submittedText: String? = null
    private var submittedFolder: String? = null

    fun update(board: Board): Boolean {
        val draft = board.data.optJSONObject("pendingCreate")
        if (draft != null) {
            if (text.isEmpty() && folder.isEmpty() && request == null) {
                text = draft.text("text")
                folder = draft.text("cwd")
            }
            request = draft.text("id").ifBlank { null }
            submittedText = draft.text("text")
            submittedFolder = draft.text("cwd")
        }
        val accepted = request != null && request == board.data.text("created")
        if (!accepted) return false
        request = null
        if (text != submittedText || folder.trim() != submittedFolder) return false
        text = ""
        return true
    }
}

internal class ReplyDraft(val target: String, val text: String)

/** Keep drafts across card collapse, navigation and list recycling, in memory
 * only. An acknowledgement applies to the submitted edit, not a later one. */
internal class Replies(private val drafts: MutableMap<String, ReplyDraft>) {
    private var submitted: Pair<String, ReplyDraft>? = null
    private var receipt: String? = null

    operator fun get(id: String) = drafts[id]
    fun edit(id: String, target: String, text: String) {
        if (text.isEmpty()) drafts.remove(id) else drafts[id] = ReplyDraft(target, text)
    }
    fun submit(id: String, target: String): String? {
        val item = drafts[id] ?: return null
        if (target.isBlank() || target != item.target || item.text.isBlank()) return null
        submitted = id to item
        return item.text
    }
    fun receive(value: JSONObject?) {
        val key = value?.text("id")?.takeIf { it.isNotBlank() } ?: return
        if (key == receipt) return
        receipt = key
        val (id, item) = submitted ?: return
        if (id != value.text("workId") || item.text != value.text("text")) return
        if (drafts[id] === item) drafts.remove(id)
        submitted = null
    }
    fun clear() {
        drafts.clear()
        submitted = null
        receipt = null
    }
}
