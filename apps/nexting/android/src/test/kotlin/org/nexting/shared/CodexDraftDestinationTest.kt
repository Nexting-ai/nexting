package org.nexting.shared

import org.junit.Assert.*
import org.junit.Test

class CodexDraftDestinationTest {
    @Test fun onlyExplicitHostsAreValid() {
        listOf(null, "", "other").forEach { assertFalse(CodexDraftDestination.valid(it)) }
        assertTrue(CodexDraftDestination.valid("desktop_app"))
        assertTrue(CodexDraftDestination.valid("managed_pty"))
        for (zh in listOf(false, true)) {
            val hints = listOf(null, "desktop_app", "managed_pty").map { CodexDraftDestination.hint(it, zh) }
            assertEquals(3, hints.distinct().size)
        }
    }
}
