package org.nexting.shared

/**
 * Approval replies can refer to the original button index. A partial list
 * could silently turn a refusal into an approval. Keep every position, or
 * let the caller fall back to its native picker without sending a decision.
 */
internal inline fun <T : Any> completeApprovalChoices(
    count: Int,
    decode: (index: Int) -> T?,
): List<T> {
    if (count <= 0) return emptyList()
    val choices = mutableListOf<T>()
    for (index in 0 until count) {
        choices.add(decode(index) ?: return emptyList())
    }
    return choices
}
