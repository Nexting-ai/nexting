// Pure translation: one parsed NDJSON object from the `claude` stream-json child
// → zero-or-more bridge frames the cloud/phone understand. No I/O, fully unit-tested.
//
// Shapes verified against a real captured turn (test/fixtures/stream-json-turn.ndjson).

import type { CursorProtectedEvent } from "./cursor/acp-events.js";

export type TranslatedFrame =
  | { type: "event"; kind: string; payload: Record<string, unknown> }
  | {
      type: "control_request";
      controlRequestId: string;
      requestId?: string;
      turnId?: string;
      toolName: string;
      input: unknown;
    }
  | { type: "control_cancel"; controlRequestId: string };

function ev(kind: string, payload: Record<string, unknown>): TranslatedFrame {
  return { type: "event", kind, payload };
}

export function translateCursorEvent(event: CursorProtectedEvent): TranslatedFrame {
  return {
    type: "event",
    kind: "cursor_update",
    payload: { ...event },
  };
}

export function translateChildEvent(raw: unknown): TranslatedFrame[] {
  const o = raw as Record<string, any>;
  if (!o || typeof o !== "object") return [];

  switch (o.type) {
    case "stream_event":
      return translateStreamEvent(o.event ?? {});
    case "assistant":
      return translateAssistant(o);
    case "user":
      return translateUser(o);
    case "system":
      return translateSystem(o);
    case "result":
      return translateResult(o);
    case "control_request":
      return translateControlRequest(o);
    case "control_cancel_request":
      return o.request_id
        ? [{ type: "control_cancel", controlRequestId: o.request_id }]
        : [];
    case "rate_limit_event": {
      const info = o.rate_limit_info as Record<string, any> | undefined;
      if (!info || typeof info.rateLimitType !== "string") return [];
      return [
        ev("rate_limit", {
          windowId: info.rateLimitType,
          resetsAt: typeof info.resetsAt === "number" ? info.resetsAt : null,
          status:
            info.status === "allowed" || info.status === "rejected"
              ? info.status
              : null,
          usedPercent:
            typeof info.utilization === "number" ? info.utilization : null,
        }),
      ];
    }
    default:
      return []; // anything else: ignore
  }
}

function translateStreamEvent(event: Record<string, any>): TranslatedFrame[] {
  // message_delta carries running usage — the phone mirrors the terminal's
  // "(1m 11s · ↓2.6k tokens)" status line from it.
  if (event.type === "message_delta") {
    const tokens = event.usage?.output_tokens;
    return typeof tokens === "number"
      ? [ev("usage", { output_tokens: tokens })]
      : [];
  }
  if (event.type !== "content_block_delta") return [];
  const d = event.delta ?? {};
  if (d.type === "text_delta") {
    return [ev("stream_text_delta", { index: event.index, text: d.text })];
  }
  if (d.type === "thinking_delta") {
    return [
      ev("stream_thinking_delta", { index: event.index, text: d.thinking }),
    ];
  }
  return []; // signature_delta, input_json_delta: ignore (final assistant msg carries them)
}

function translateAssistant(o: Record<string, any>): TranslatedFrame[] {
  const content = o.message?.content;
  if (!Array.isArray(content)) return [];
  const out: TranslatedFrame[] = [];
  if (typeof o.message?.model === "string") {
    out.push(ev("model_info", { model: o.message.model, source: "turn" }));
  }
  content.forEach((b: Record<string, any>, index: number) => {
    if (b.type === "tool_use") {
      out.push(
        ev("tool_use", { id: b.id, name: b.name, input: b.input ?? {} }),
      );
    } else if (b.type === "text") {
      out.push(ev("assistant", { uuid: o.uuid, index, text: b.text }));
    }
    // thinking blocks: covered live by stream_thinking_delta
  });
  return out;
}

function translateUser(o: Record<string, any>): TranslatedFrame[] {
  const content = o.message?.content;
  if (!Array.isArray(content)) return [];
  const out: TranslatedFrame[] = [];
  for (const b of content) {
    if (b.type === "tool_result") {
      out.push(
        ev("tool_result", {
          tool_use_id: b.tool_use_id,
          content: b.content,
          is_error: b.is_error === true,
        }),
      );
    }
  }
  return out;
}

function translateSystem(o: Record<string, any>): TranslatedFrame[] {
  if (o.subtype === "init") {
    const out: TranslatedFrame[] = [
      ev("system_init", {
        model: o.model,
        cwd: o.cwd,
        session_id: o.session_id,
        tools: o.tools,
        slash_commands: o.slash_commands,
      }),
    ];
    if (typeof o.model === "string") {
      out.push(ev("model_info", { model: o.model, source: "init" }));
    }
    return out;
  }
  if (o.subtype === "session_state_changed") {
    return [ev("status", { state: o.state })];
  }
  return []; // status(compacting), hook_started, hook_response: ignore
}

function translateResult(o: Record<string, any>): TranslatedFrame[] {
  if (o.subtype === "success") {
    return [ev("status", { state: "idle" }), ev("term_turn", {
      running: false, outcome: "completed", ...(typeof o.uuid === "string" ? { eventId: o.uuid } : {}),
    })];
  }
  return [ev("result_error", { errors: o.errors ?? [] }), ev("term_turn", {
    running: false, outcome: "failed", ...(typeof o.uuid === "string" ? { eventId: o.uuid } : {}),
  })];
}

function translateControlRequest(o: Record<string, any>): TranslatedFrame[] {
  const req = o.request ?? {};
  if (req.subtype !== "can_use_tool") return [];
  return [
    {
      type: "control_request",
      controlRequestId: o.request_id,
      toolName: req.tool_name,
      input: req.input,
    },
  ];
}
