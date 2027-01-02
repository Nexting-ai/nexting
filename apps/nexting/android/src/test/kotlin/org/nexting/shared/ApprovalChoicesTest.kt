package org.nexting.shared

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ApprovalChoicesTest {
    @Test fun preservesOriginalPositionsEvenForRepeatedLabels() {
        val labels = listOf("Deny", "Allow", "Allow")
        val choices = completeApprovalChoices(labels.size) { it to labels[it] }
        assertEquals(listOf(0 to "Deny", 1 to "Allow", 2 to "Allow"), choices)
    }

    @Test fun anUnrecognizedOptionNeverLeavesAPartialDecision() {
        for (missing in 0..2) {
            assertTrue(completeApprovalChoices(3) { it.takeUnless { it == missing } }.isEmpty())
        }
        assertTrue(completeApprovalChoices(0) { error("no choices") }.isEmpty())
    }
}
