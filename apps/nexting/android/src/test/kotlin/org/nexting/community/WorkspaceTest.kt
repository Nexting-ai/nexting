package org.nexting.community

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class WorkspaceTest {
    @Test fun ambiguousRoutesAndDisconnectedControlsFailClosed() {
        val item = intent("source" to "laptop", "id" to "chat")
        val rows = JSONArray().put(item)
        val data = intent("rows" to rows, "engine" to "codex", "selected" to "chat",
            "editable" to true, "canStop" to true, "canCreate" to true, "state" to "ready")
        val chat = Conversation(data)
        assertEquals(ThreadKey("codex", "laptop", "chat"), chat.key)
        assertTrue(chat.editable && chat.canStop && chat.canCreate)
        data.put("state", "offline")
        // The shared client may still queue a text in a known conversation.
        assertTrue(Conversation(data).editable)
        assertFalse(Conversation(data).canStop || Conversation(data).canCreate)
        rows.put(intent("source" to "other", "id" to "chat"))
        assertFalse(Conversation(data).editable)
        assertNull(Conversation(data).key)
    }

    @Test fun neverReindexAnInvalidApproval() {
        fun actions(vararg labels: Any) = intent("buttons" to JSONArray(labels.toList())).approvalButtons()
        assertEquals(listOf("Refuse", "Allow once"), actions("Refuse", "Allow once"))
        assertTrue(actions(JSONObject.NULL, "Allow once").isEmpty())
        assertTrue(actions(1, "Allow once").isEmpty())
        assertTrue(actions("", "Allow once").isEmpty())
        assertTrue(actions("Refuse", "  ", "Allow once").isEmpty())
        assertTrue(actions("Refuse", JSONObject.NULL).isEmpty())
        assertEquals(listOf("Allow", "Allow"), actions("Allow", "Allow"))
    }

    @Test fun approvalCarriesOnlyTheCurrentIdentifiers() {
        val data = intent("view" to "v2", "connected" to true, "editable" to true, "canCreate" to true,
            "policy" to "do-not-forward", "scope" to JSONArray().put("**"))
        val board = Board(data)
        assertTrue(board.canCreate)
        val request = board.action("deny", "work", "step")
        assertEquals(setOf("view", "action", "workId", "stepId"), request.keys().asSequence().toSet())
        assertEquals("v2", request.text("view"))
        assertFalse(Board(data.put("pending", true)).editable)
        assertFalse(Board(data.put("pending", false).put("connected", false)).canCreate)
    }

    @Test fun restoresAnUnconfirmedDraftWithoutErasingAnEditOnLateReceipt() {
        val sent = Board(intent("pendingCreate" to intent("id" to "r1", "text" to "first", "cwd" to "/project")))
        val draft = TaskDraft()
        assertFalse(draft.update(sent))
        assertEquals("first", draft.text)
        assertEquals("/project", draft.folder)
        assertFalse(draft.update(Board(intent("created" to "other"))))
        draft.text = "second"
        assertFalse(draft.update(Board(intent("created" to "r1"))))
        assertEquals("second", draft.text)
        val other = TaskDraft()
        other.update(sent)
        assertTrue(other.update(Board(intent("created" to "r1"))))
        assertEquals("", other.text)
    }

    @Test fun followUpRetainsNewerEditsAndRejectsStaleTargetsAndReceipts() {
        val replies = Replies(mutableMapOf())
        val ack = intent("id" to "request", "workId" to "first", "text" to "same")
        replies.edit("first", "v1", "same")
        replies.edit("second", "v1", "same")
        assertNull(replies.submit("first", "v2"))
        assertEquals("same", replies.submit("first", "v1"))
        replies.edit("first", "v1", "same")
        replies.receive(ack)
        assertEquals("same", replies["first"]?.text)
        assertEquals("same", replies["second"]?.text)
        replies.submit("first", "v1")
        replies.receive(ack)
        assertEquals("same", replies["first"]?.text)
        replies.receive(ack.put("id", "another"))
        assertNull(replies["first"])
        assertEquals("same", replies["second"]?.text)
        replies.clear()
        assertNull(replies["second"])
    }
}
