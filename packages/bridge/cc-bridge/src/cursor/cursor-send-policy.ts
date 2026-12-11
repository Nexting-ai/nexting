// Cursor send matches Codex: the official Desktop app is a viewer.
// Phone write always uses managed cursor-agent ACP
// (`session/resume` + `session/prompt`, or `session/new` on create).
// Never Desktop Bridge `sendMessage`, never open Cursor.app, never
// spawn nexting-cu-, never `--print` a Desktop UUID.

export type CursorSendLane = "gui" | "acp";

export function cursorSendCascadeOrder(): readonly CursorSendLane[] {
  return ["acp"];
}

export function cursorSendShouldLaunchApp(): boolean {
  return false;
}

export function cursorSendShouldOpenTui(): boolean {
  return false;
}

export function cursorSendHiddenOnOfficialWindow(lane: CursorSendLane): boolean {
  return false;
}

export function cursorSendReceiptCode(lane: CursorSendLane): string {
  if (lane === "gui") return "cursor_desktop_submitted";
  return "cursor_desktop_injected";
}

export function cursorGhosttyTabName(nativeThreadId: string): string {
  return `nexting-cu-${nativeThreadId.slice(0, 7)}`;
}

export function cursorGhosttyStableCwd(nativeThreadId: string): string {
  return `/tmp/nexting-cu-${nativeThreadId.slice(0, 7)}`;
}

export function cursorInjectedTranscriptEvents(input: {
  sessionId: string;
  userText: string;
  replyText: string;
}): Array<{ kind: "content" | "activity"; payload: Record<string, unknown> }> {
  const events: Array<{
    kind: "content" | "activity";
    payload: Record<string, unknown>;
  }> = [];
  const userText = input.userText.trim();
  const replyText = input.replyText.trim();
  if (userText) {
    events.push({
      kind: "content",
      payload: {
        v: 1,
        kind: "content",
        sessionId: input.sessionId,
        block: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: userText },
        },
      },
    });
  }
  if (replyText) {
    events.push({
      kind: "content",
      payload: {
        v: 1,
        kind: "content",
        sessionId: input.sessionId,
        block: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: replyText },
        },
      },
    });
  }
  events.push({
    kind: "activity",
    payload: {
      v: 1,
      kind: "activity",
      sessionId: input.sessionId,
      state: "completed",
    },
  });
  return events;
}
