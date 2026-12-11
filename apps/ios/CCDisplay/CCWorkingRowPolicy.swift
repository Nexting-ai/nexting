import Foundation

/// Working-row lifecycle for the Claude Code page.
///
/// The bottom orange working row (verb + elapsed + tokens), the composer
/// stop chrome, and the accessory "working" status mirror the REAL Claude
/// Code working state only: `status{running}`, `term_turn{running:true}`,
/// stream deltas, and the jsonl-committed tail shape.
///
/// A local send NEVER arms them, and the elapsed "(Ns)" counter anchors to
/// the first real working signal — never to the send tap. Whether the
/// phone's message reached the Mac is delivery state, and delivery state
/// already has its own honest channel: the user bubble's spinner → 已排队 →
/// red 未送达. Arming the working row from the send tap painted a fake
/// "Deliberating… (Ns)" — and a fake stop button — for a turn the engine
/// never started. The negative rules ("a send never arms the row") are
/// stated here, not encoded as constant-returning functions.
enum CCWorkingRowPolicy {
    /// A trailing LOCAL user bubble (optimistic — sending, queued, or
    /// receipt-confirmed but not yet jsonl-committed) is phone-side delivery
    /// state. Like a 未送达 bubble it never animates the working row, even
    /// while the session is live. Only a committed `user_text` tail is real
    /// turn evidence.
    static func trailingUserBubbleIsLocal(failed: Bool, isLocalPending: Bool) -> Bool {
        failed || isLocalPending
    }
}
