import { isCodexGoalAction } from "../engine/codex-thread-goal.js";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { isEnvelope, openEnvelope, sealEnvelope } from "./crypto.js";
import { SessionKeyStore } from "./key-store.js";

type JsonRecord = Record<string, unknown>;

export type ProtectedFieldRule = {
  type: string;
  kind?: string;
  path: readonly (string | number)[];
  aadTag: string;
  encoding: "text" | "json";
};

// A numeric component is an auditable array wildcard in these templates. The
// runtime expands it to concrete indexes before reading or replacing a field.
const OUTBOUND_PROTECTED_FIELD_RULES = [
  ...["send_receipt", "create_turn_receipt"].flatMap(kind =>
    ["nativeAccountScope", "nativeComputerId", "nativeSessionId", "nativeTurnId", "queueTicket", "handoffAcceptance"].map(field => ({
      type: "cc_event", kind, path: ["payload", field], aadTag: field, encoding: "json" as const,
    }))),
  { type: "selfhost_grok_event", path: ["payload"], aadTag: "selfhost_grok_event", encoding: "json" },
  { type: "dsh_result", path: ["payload"], aadTag: "dsh_result_payload", encoding: "json" },
  { type: "dsh_event", path: ["payload"], aadTag: "dsh_event_payload", encoding: "json" },
  { type: "pi_result", path: ["payload"], aadTag: "pi_result_payload", encoding: "json" },
  { type: "pi_event", path: ["payload"], aadTag: "pi_event_payload", encoding: "json" },
  { type: "kimi_result", path: ["payload"], aadTag: "kimi_result_payload", encoding: "json" },
  { type: "kimi_event", path: ["payload"], aadTag: "kimi_event_payload", encoding: "json" },
  { type: "opencode_result", path: ["payload"], aadTag: "opencode_result_payload", encoding: "json" },
  { type: "opencode_event", path: ["payload"], aadTag: "opencode_event_payload", encoding: "json" },
  { type: "cc_event", kind: "codex_subagent_activity", path: ["payload", "agentPath"], aadTag: "agent_path", encoding: "text" },
  { type: "cc_event", kind: "codex_snapshot", path: ["payload", "entities", 0, "publicFields"], aadTag: "codex_entity_fields", encoding: "json" },
  { type: "cc_event", kind: "codex_snapshot", path: ["payload", "unresolvedRequests", 0, "questions"], aadTag: "codex_request_questions", encoding: "json" },
  { type: "cc_event", kind: "codex_snapshot", path: ["payload", "resourceRefs", 0, "path"], aadTag: "codex_resource_path", encoding: "text" },
  { type: "cc_event", kind: "codex_delta", path: ["payload", "upserts", 0, "publicFields"], aadTag: "codex_entity_fields", encoding: "json" },
  { type: "cc_event", kind: "codex_request", path: ["payload", "questions"], aadTag: "codex_request_questions", encoding: "json" },
  { type: "cc_event", kind: "codex_resource_ref", path: ["payload", "path"], aadTag: "codex_resource_path", encoding: "text" },
  { type: "cc_event", kind: "transcript_append", path: ["payload", "entries", 0, "codexSubagent"], aadTag: "codex_subagent", encoding: "json" },
  { type: "cc_transcript_result", path: ["entries", 0, "codexSubagent"], aadTag: "codex_subagent", encoding: "json" },
  // Async-answer quotes: only on opted-in history pages and the separate
  // patch event, so phones that predate these paths keep verifying frames.
  { type: "cc_transcript_result", path: ["entries", 0, "questionReplies"], aadTag: "question_replies", encoding: "json" },
  { type: "cc_event", kind: "codex_question_replies", path: ["payload", "items", 0, "questionReplies"], aadTag: "question_replies", encoding: "json" },
  {
    type: "cursor_snapshot",
    path: ["sessions", 0, "cwd"],
    aadTag: "cursor_cwd",
    encoding: "text",
  },
  {
    type: "cursor_snapshot",
    path: ["sessions", 0, "title"],
    aadTag: "cursor_title",
    encoding: "text",
  },
  {
    type: "cursor_snapshot",
    path: ["sessions", 0, "summary"],
    aadTag: "cursor_summary",
    encoding: "text",
  },
  {
    type: "cursor_event",
    path: ["payload"],
    aadTag: "cursor_event_payload",
    encoding: "json",
  },
  {
    type: "cursor_file_result",
    path: ["preview"],
    aadTag: "cursor_file_preview",
    encoding: "json",
  },
  {
    type: "cursor_file_stream_chunk",
    path: ["contentBase64"],
    aadTag: "cursor_file_chunk",
    encoding: "text",
  },
  {
    type: "cursor_file_stream_begin",
    path: ["name"],
    aadTag: "cursor_file_name",
    encoding: "text",
  },
  {
    type: "cursor_file_stream_error",
    path: ["error"],
    aadTag: "cursor_file_stream_error",
    encoding: "text",
  },
  {
    type: "cursor_scm_result",
    path: ["result"],
    aadTag: "cursor_scm_result",
    encoding: "json",
  },
  {
    type: "cursor_config_result",
    path: ["result"],
    aadTag: "cursor_config_result",
    encoding: "json",
  },
  {
    type: "cursor_close_result",
    path: ["result"],
    aadTag: "cursor_close_result",
    encoding: "json",
  },
  {
    type: "cc_snapshot",
    path: ["sessions", 0, "projectPath"],
    aadTag: "project_path",
    encoding: "text",
  },
  {
    type: "cc_snapshot",
    path: ["sessions", 0, "projectId"],
    aadTag: "project_id",
    encoding: "text",
  },
  {
    type: "cc_snapshot",
    path: ["sessions", 0, "projectRoot"],
    aadTag: "project_root",
    encoding: "text",
  },
  {
    type: "cc_snapshot",
    path: ["sessions", 0, "cwd"],
    aadTag: "cwd",
    encoding: "text",
  },
  {
    type: "cc_snapshot",
    path: ["sessions", 0, "title"],
    aadTag: "title",
    encoding: "text",
  },
  {
    type: "cc_snapshot",
    path: ["sessions", 0, "summary"],
    aadTag: "summary",
    encoding: "text",
  },
  {
    type: "cc_snapshot",
    path: ["sessions", 0, "recentMessages", 0, "text"],
    aadTag: "msg",
    encoding: "text",
  },
  {
    type: "cc_transcript_result",
    path: ["entries", 0, "text"],
    aadTag: "text",
    encoding: "text",
  },
  {
    type: "cc_transcript_result",
    path: ["entries", 0, "name"],
    aadTag: "tool_name",
    encoding: "text",
  },
  {
    type: "cc_transcript_result",
    path: ["entries", 0, "inputJson"],
    aadTag: "tool_input",
    encoding: "text",
  },
  {
    type: "cc_transcript_result",
    path: ["entries", 0, "commandActions"],
    aadTag: "command_actions",
    encoding: "json",
  },
  {
    type: "cc_transcript_result",
    path: ["entries", 0, "fileChanges"],
    aadTag: "file_changes",
    encoding: "json",
  },
  {
    type: "cc_transcript_result",
    path: ["entries", 0, "media"],
    aadTag: "media_meta",
    encoding: "json",
  },
  { type: "cc_transcript_result", path: ["subagents", 0, "failureSummary"], aadTag: "subagent_failure", encoding: "text" },
  { type: "cc_subagent_transcript_result", path: ["entries", 0, "text"], aadTag: "subagent_text", encoding: "text" },
  { type: "cc_subagent_transcript_result", path: ["entries", 0, "name"], aadTag: "subagent_tool_name", encoding: "text" },
  { type: "cc_subagent_transcript_result", path: ["entries", 0, "inputJson"], aadTag: "subagent_tool_input", encoding: "text" },
  { type: "cc_subagent_transcript_result", path: ["entries", 0, "commandActions"], aadTag: "subagent_command_actions", encoding: "json" },
  { type: "cc_subagent_transcript_result", path: ["entries", 0, "fileChanges"], aadTag: "subagent_file_changes", encoding: "json" },
  { type: "cc_subagent_transcript_result", path: ["entries", 0, "media"], aadTag: "subagent_media", encoding: "json" },
  { type: "cc_subagent_transcript_result", path: ["failureSummary"], aadTag: "subagent_failure", encoding: "text" },
  { type: "cc_subagent_file_preview_result", path: ["ok"], aadTag: "subagent_file_ok", encoding: "json" },
  { type: "cc_subagent_file_preview_result", path: ["name"], aadTag: "subagent_file_name", encoding: "text" },
  { type: "cc_subagent_file_preview_result", path: ["kind"], aadTag: "subagent_file_kind", encoding: "text" },
  { type: "cc_subagent_file_preview_result", path: ["mimeType"], aadTag: "subagent_file_mime", encoding: "text" },
  { type: "cc_subagent_file_preview_result", path: ["sizeBytes"], aadTag: "subagent_file_size", encoding: "json" },
  { type: "cc_subagent_file_preview_result", path: ["lineStart"], aadTag: "subagent_file_line", encoding: "json" },
  { type: "cc_subagent_file_preview_result", path: ["truncated"], aadTag: "subagent_file_truncated", encoding: "json" },
  { type: "cc_subagent_file_preview_result", path: ["text"], aadTag: "subagent_file_text", encoding: "text" },
  { type: "cc_subagent_file_preview_result", path: ["contentBase64"], aadTag: "subagent_file_bytes", encoding: "text" },
  { type: "cc_subagent_file_preview_result", path: ["error"], aadTag: "subagent_file_error", encoding: "text" },
  {
    type: "cc_event",
    kind: "transcript_append",
    path: ["payload", "entries", 0, "text"],
    aadTag: "text",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "transcript_append",
    path: ["payload", "entries", 0, "name"],
    aadTag: "tool_name",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "transcript_append",
    path: ["payload", "entries", 0, "inputJson"],
    aadTag: "tool_input",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "transcript_append",
    path: ["payload", "entries", 0, "commandActions"],
    aadTag: "command_actions",
    encoding: "json",
  },
  {
    type: "cc_event",
    kind: "transcript_append",
    path: ["payload", "entries", 0, "fileChanges"],
    aadTag: "file_changes",
    encoding: "json",
  },
  {
    type: "cc_event",
    kind: "transcript_append",
    path: ["payload", "entries", 0, "media"],
    aadTag: "media_meta",
    encoding: "json",
  },
  {
    type: "cc_event",
    kind: "stream_text_delta",
    path: ["payload", "text"],
    aadTag: "delta",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "stream_text_delta",
    path: ["payload", "delta"],
    aadTag: "delta",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "stream_thinking_delta",
    path: ["payload", "text"],
    aadTag: "delta",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "stream_thinking_delta",
    path: ["payload", "delta"],
    aadTag: "delta",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "assistant",
    path: ["payload", "text"],
    aadTag: "assistant",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "user",
    path: ["payload", "text"],
    aadTag: "user",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "tool_use",
    path: ["payload", "name"],
    aadTag: "tool_name",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "tool_use",
    path: ["payload", "input"],
    aadTag: "tool_input",
    encoding: "json",
  },
  {
    type: "cc_event",
    kind: "tool_use",
    path: ["payload", "commandActions"],
    aadTag: "command_actions",
    encoding: "json",
  },
  {
    type: "cc_event",
    kind: "tool_result",
    path: ["payload", "content"],
    aadTag: "tool_result",
    encoding: "json",
  },
  {
    type: "cc_event",
    kind: "result_error",
    path: ["payload", "errors"],
    aadTag: "error",
    encoding: "json",
  },
  {
    type: "cc_event",
    kind: "file_change",
    path: ["payload", "changes"],
    aadTag: "file_changes",
    encoding: "json",
  },
  {
    type: "cc_event",
    kind: "queue_status",
    path: ["payload", "items", 0, "text"],
    aadTag: "queue_item",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "activity_status",
    path: ["payload", "summary"],
    aadTag: "activity_summary",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "subagent_roster",
    path: ["payload", "agents"],
    aadTag: "subagent_roster",
    encoding: "json",
  },
  { type: "cc_event", kind: "codex_observation", path: ["payload", "workDisplay"], aadTag: "work_display", encoding: "json" },
  { type: "cc_transcript_result", path: ["observation", "workDisplay"], aadTag: "work_display", encoding: "json" },
  {
    type: "cc_event",
    kind: "reasoning_summary",
    path: ["payload", "text"],
    aadTag: "reasoning_summary",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "system_init",
    path: ["payload", "cwd"],
    aadTag: "cwd",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "system_init",
    path: ["payload", "tools"],
    aadTag: "tools",
    encoding: "json",
  },
  {
    type: "cc_event",
    kind: "system_init",
    path: ["payload", "slash_commands"],
    aadTag: "commands",
    encoding: "json",
  },
  {
    type: "cc_event",
    kind: "watch_failed",
    path: ["payload", "error"],
    aadTag: "error",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "control_receipt",
    path: ["payload", "error"],
    aadTag: "error",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "create_turn_receipt",
    path: ["payload", "error"],
    aadTag: "error",
    encoding: "text",
  },
  {
    type: "cc_control_request",
    path: ["toolName"],
    aadTag: "tool_name",
    encoding: "text",
  },
  {
    type: "cc_control_request",
    path: ["input"],
    aadTag: "tool_input",
    encoding: "json",
  },
  {
    type: "cc_term_hello",
    path: ["cwd"],
    aadTag: "term_cwd",
    encoding: "text",
  },
  {
    type: "cc_term_hello",
    path: ["title"],
    aadTag: "term_title",
    encoding: "text",
  },
  {
    type: "cc_term_output",
    path: ["data"],
    aadTag: "term_output",
    encoding: "text",
  },
  {
    type: "cc_term_prompt",
    path: ["title"],
    aadTag: "prompt_title",
    encoding: "text",
  },
  {
    type: "cc_term_prompt",
    path: ["detail"],
    aadTag: "prompt_detail",
    encoding: "text",
  },
  {
    type: "cc_term_prompt",
    path: ["options", 0, "label"],
    aadTag: "prompt_option",
    encoding: "text",
  },
  {
    type: "cc_term_prompt",
    path: ["options", 0, "description"],
    aadTag: "prompt_option_detail",
    encoding: "text",
  },
  {
    type: "cc_completion",
    path: ["result"],
    aadTag: "completion",
    encoding: "json",
  },
  {
    type: "cc_control_cancel",
    path: ["intent"],
    aadTag: "intent",
    encoding: "text",
  },
  { type: "codex_settings_result", path: ["result"], aadTag: "settings_result", encoding: "text" },
  { type: "cc_event", kind: "codex_settings", path: ["payload", "settingsJson"], aadTag: "settings", encoding: "text" },
  { type: "codex_goal_result", path: ["result"], aadTag: "goal_result", encoding: "text" },
  { type: "cc_event", kind: "codex_goal", path: ["payload", "goalJson"], aadTag: "goal", encoding: "text" },
  {
    type: "codex_patch_action_result",
    path: ["paths"],
    aadTag: "patch_paths",
    encoding: "json",
  },
  {
    type: "codex_patch_action_result",
    path: ["error"],
    aadTag: "patch_error",
    encoding: "text",
  },
  {
    type: "cc_file_result",
    path: ["path"],
    aadTag: "file_path",
    encoding: "text",
  },
  {
    type: "cc_file_result",
    path: ["resolvedPath"],
    aadTag: "file_resolved_path",
    encoding: "text",
  },
  {
    type: "cc_file_result",
    path: ["name"],
    aadTag: "file_name",
    encoding: "text",
  },
  {
    type: "cc_file_result",
    path: ["sourceFingerprint"],
    aadTag: "file_fingerprint",
    encoding: "text",
  },
  {
    type: "cc_file_result",
    path: ["entries"],
    aadTag: "file_entries",
    encoding: "json",
  },
  {
    type: "cc_file_stream_begin",
    path: ["name"],
    aadTag: "file_name",
    encoding: "text",
  },
  {
    type: "cc_file_stream_chunk",
    path: ["contentBase64"],
    aadTag: "file_chunk",
    encoding: "text",
  },
  {
    type: "cc_event",
    kind: "e2e_sequence_required",
    path: ["payload", "minimumNextSequence"],
    aadTag: "minimum_sequence",
    encoding: "json",
  },
] as const satisfies readonly ProtectedFieldRule[];

const INBOUND_PROTECTED_FIELD_RULES = [
  { type: "selfhost_grok_request", path: ["payload"], aadTag: "selfhost_grok_request", encoding: "json" },
  { type: "dsh_request", path: ["payload"], aadTag: "dsh_request_payload", encoding: "json" },
  { type: "pi_request", path: ["payload"], aadTag: "pi_request_payload", encoding: "json" },
  { type: "kimi_request", path: ["payload"], aadTag: "kimi_request_payload", encoding: "json" },
  { type: "opencode_request", path: ["payload"], aadTag: "opencode_request_payload", encoding: "json" },
  { type: "cursor_load_history", path: ["historyBefore"], aadTag: "cursor_history_before", encoding: "json" },
  {
    type: "cursor_send",
    path: ["content"],
    aadTag: "cursor_send",
    encoding: "text",
  },
  {
    type: "cursor_create_turn",
    path: ["cwd"],
    aadTag: "cursor_create_cwd",
    encoding: "text",
  },
  {
    type: "cursor_create_turn",
    path: ["content"],
    aadTag: "cursor_create_content",
    encoding: "text",
  },
  {
    type: "cursor_control_response",
    path: ["result"],
    aadTag: "cursor_control_result",
    encoding: "json",
  },
  {
    type: "cursor_cancel",
    path: ["intent"],
    aadTag: "cursor_cancel_intent",
    encoding: "text",
  },
  {
    type: "cursor_get_file",
    path: ["path"],
    aadTag: "cursor_file_path",
    encoding: "text",
  },
  {
    type: "cursor_file_stream_start",
    path: ["path"],
    aadTag: "cursor_stream_path",
    encoding: "text",
  },
  {
    type: "cursor_set_config",
    path: ["configId"],
    aadTag: "cursor_config_id",
    encoding: "text",
  },
  {
    type: "cursor_set_config",
    path: ["value"],
    aadTag: "cursor_config_value",
    encoding: "json",
  },
  {
    type: "cursor_scm_request",
    path: ["input"],
    aadTag: "cursor_scm_input",
    encoding: "json",
  },
  {
    type: "cursor_file_stream_start",
    path: ["sourceFingerprint"],
    aadTag: "cursor_stream_fingerprint",
    encoding: "text",
  },
  { type: "cc_send", path: ["admissionPrecondition"], aadTag: "admissionPrecondition", encoding: "json" },
  { type: "cc_send", path: ["queueTicket"], aadTag: "queueTicket", encoding: "json" },
  { type: "cc_create_turn", path: ["admissionPrecondition"], aadTag: "admissionPrecondition", encoding: "json" },
  { type: "cc_create_turn", path: ["queueTicket"], aadTag: "queueTicket", encoding: "json" },
  { type: "cc_send", path: ["content"], aadTag: "send", encoding: "text" },
  { type: "cc_send", path: ["cwd"], aadTag: "send_cwd", encoding: "text" },
  {
    type: "cc_create_turn",
    path: ["content"],
    aadTag: "send",
    encoding: "text",
  },
  // Phones seal every launch choice of an atomic create (cwd and the official
  // model / reasoning / speed picker); the manifest must mark the same paths.
  {
    type: "cc_create_turn",
    path: ["cwd"],
    aadTag: "create_cwd",
    encoding: "text",
  },
  {
    type: "cc_create_turn",
    path: ["approvalMode"],
    aadTag: "create_approval",
    encoding: "text",
  },
  {
    type: "cc_create_turn",
    path: ["effort"],
    aadTag: "create_effort",
    encoding: "text",
  },
  {
    type: "cc_create_turn",
    path: ["model"],
    aadTag: "create_model",
    encoding: "text",
  },
  {
    type: "cc_create_turn",
    path: ["serviceTier"],
    aadTag: "create_service_tier",
    encoding: "text",
  },
  { type: "cc_term_input", path: ["data"], aadTag: "send", encoding: "text" },
  {
    type: "cc_answer",
    path: ["updatedInput"],
    aadTag: "answer",
    encoding: "json",
  },
  { type: "cc_deny", path: ["message"], aadTag: "deny", encoding: "text" },
  {
    type: "codex_queue_edit",
    path: ["content"],
    aadTag: "queue_edit",
    encoding: "text",
  },
  {
    type: "codex_steer_live",
    path: ["content"],
    aadTag: "steer_live",
    encoding: "text",
  },
  {
    type: "cc_term_prompt_answer",
    path: ["answer"],
    aadTag: "prompt_answer",
    encoding: "json",
  },
  {
    type: "cc_term_prompt_answer",
    path: ["answers"],
    aadTag: "prompt_answer",
    encoding: "json",
  },
  {
    type: "cc_term_prompt_answer",
    path: ["optionIndex"],
    aadTag: "prompt_answer",
    encoding: "json",
  },
  {
    type: "cc_ask_user_answer",
    path: ["answers"],
    aadTag: "ask_answer",
    encoding: "json",
  },
  // These bootstrap fields are not routing identifiers: cwd and launch flags
  // can reveal local paths and user choices, so they are protected too.
  {
    type: "cc_term_start",
    path: ["cwd"],
    aadTag: "term_cwd",
    encoding: "text",
  },
  {
    type: "cc_term_start",
    path: ["permissionMode"],
    aadTag: "term_permission",
    encoding: "text",
  },
  {
    type: "cc_term_start",
    path: ["effort"],
    aadTag: "term_effort",
    encoding: "text",
  },
  {
    type: "cc_term_start",
    path: ["model"],
    aadTag: "term_model",
    encoding: "text",
  },
  { type: "cc_attach", path: ["cwd"], aadTag: "attach_cwd", encoding: "text" },
  {
    type: "cc_attach",
    path: ["approvalMode"],
    aadTag: "attach_approval",
    encoding: "text",
  },
  {
    type: "cc_attach",
    path: ["effort"],
    aadTag: "attach_effort",
    encoding: "text",
  },
  {
    type: "cc_attach",
    path: ["model"],
    aadTag: "attach_model",
    encoding: "text",
  },
  {
    type: "cc_attach",
    path: ["serviceTier"],
    aadTag: "attach_service_tier",
    encoding: "text",
  },
  {
    type: "cc_set_model",
    path: ["model"],
    aadTag: "set_model",
    encoding: "text",
  },
  {
    type: "cc_set_model",
    path: ["effort"],
    aadTag: "set_effort",
    encoding: "text",
  },
  { type: "cc_detach", path: ["intent"], aadTag: "intent", encoding: "text" },
  {
    type: "cc_term_refresh",
    path: ["intent"],
    aadTag: "intent",
    encoding: "text",
  },
  {
    type: "cc_term_resize",
    path: ["intent"],
    aadTag: "intent",
    encoding: "text",
  },
  {
    type: "cc_term_stop",
    path: ["intent"],
    aadTag: "intent",
    encoding: "text",
  },
  {
    type: "codex_queue_close",
    path: ["intent"],
    aadTag: "intent",
    encoding: "text",
  },
  {
    type: "codex_queue_delete",
    path: ["intent"],
    aadTag: "intent",
    encoding: "text",
  },
  {
    type: "codex_queue_steer",
    path: ["intent"],
    aadTag: "intent",
    encoding: "text",
  },
  { type: "codex_settings_request", path: ["intent"], aadTag: "settings_intent", encoding: "text" },
  { type: "codex_goal_request", path: ["intent"], aadTag: "goal_intent", encoding: "text" },
  {
    type: "codex_patch_action",
    path: ["intent"],
    aadTag: "intent",
    encoding: "text",
  },
  {
    type: "cc_read_file",
    path: ["path"],
    aadTag: "file_path",
    encoding: "text",
  },
  { type: "cc_read_file", path: ["cwd"], aadTag: "file_cwd", encoding: "text" },
  {
    type: "cc_file_stream_start",
    path: ["path"],
    aadTag: "file_path",
    encoding: "text",
  },
  {
    type: "cc_file_stream_start",
    path: ["cwd"],
    aadTag: "file_cwd",
    encoding: "text",
  },
  {
    type: "cc_file_stream_start",
    path: ["sourceFingerprint"],
    aadTag: "file_fingerprint",
    encoding: "text",
  },
] as const satisfies readonly ProtectedFieldRule[];

const PROOF_ONLY_FRAME_TYPES = new Set([
  "cursor_file_stream_end",
  "cc_transcript_ack",
  "cc_subagent_changed",
  "cc_ownership_fence_changed",
]);

const PROOF_ONLY_INBOUND_FRAME_TYPES = new Set([
  "cc_term_interrupt",
  "cursor_close",
  "cursor_load_history",
  "cursor_file_stream_ack",
  "cursor_file_stream_cancel",
  "cc_get_subagent_transcript",
  "cc_get_subagent_file_preview",
]);

const AUDITED_METADATA_FRAME_TYPES = new Set([
  "codex_sidebar_window",
  "cursor_hello",
  "cursor_refresh_sessions",
  "cursor_cancel",
  "cursor_close",
  "cursor_load_history",
  "cursor_file_stream_ack",
  "cursor_file_stream_cancel",
  "cursor_file_stream_end",
  "cursor_file_stream_error",
  "cc_hello",
  "cc_interrupt",
  "cc_term_interrupt",
  "cc_detach",
  "cc_get_model_info",
  "cc_get_transcript",
  "cc_get_subagent_transcript",
  "cc_get_subagent_file_preview",
  "cc_transcript_ack",
  "cc_subagent_changed",
  "cc_ownership_fence_changed",
  "cc_get_usage",
  "cc_refresh_sessions",
  "cc_term_bye",
  "cc_term_prompt_gone",
  "cc_term_refresh",
  "cc_term_resize",
  "cc_term_stop",
  "cc_unwatch",
  "cc_watch",
  "cc_watch_start",
  "cc_watch_stop",
  "codex_queue_close",
  "codex_queue_delete",
  "codex_queue_steer",
  "cc_usage_result",
  "cc_model_info_result",
  "cc_dir_result",
  "cc_file_result",
  "cc_file_stream_ack",
  "cc_file_stream_cancel",
  "cc_file_stream_end",
  "cc_file_stream_error",
  "cc_skills_result",
  "codex_session_mutation",
  "codex_session_mutation_result",
]);

const AUDITED_METADATA_EVENT_KINDS = new Set([
  "codex_observation",
  "codex_subagent_activity",
  // Engine-generated credential-death signal (OpenAI token_revoked). Carries
  // no user content — the message is the engine's own error text.
  "auth_expired",
  "account_status",
  "codex_capabilities",
  "codex_observation_opened",
  "codex_observation_reset",
  "codex_runtime",
  "codex_operation",
  "e2e_sequence_required",
  "e2e_key_ready",
  "control_receipt",
  "interrupt_receipt",
  "create_turn_receipt",
  "delivery_outcome",
  "model_info",
  "rate_limit",
  "runtime_route",
  "send_receipt",
  "status",
  "term_turn",
  "transcript_hint",
  "transcript_reset",
  "tui_status",
  "usage",
  "watch_ok",
]);

const E2E_TRANSPORT_FIELDS = new Set([
  "e2eKeyRevision",
  "e2ePeerRevision",
  "e2eAadVersion",
  "e2eFrameId",
  "e2eSenderDeviceId",
  "e2eSequence",
  "e2eBridgeEpoch",
  "e2eFrameProof",
]);

const FRAME_PROOF_PLAINTEXT = "nexting-e2e-frame-proof:v2";
const PROTECTED_PATH_MARKER = "$nextingE2EProtected";

const FRAME_FIELDS: Readonly<Record<string, readonly string[]>> = {
  selfhost_grok_request: ["type", "sessionId", "requestId", "payload"],
  selfhost_grok_event: ["type", "sessionId", "requestId", "payload"],
  dsh_request: ["type", "sessionId", "sourceDeviceId", "ownerEpoch", "requestId", "kind", "payload"],
  dsh_result: ["type", "sessionId", "sourceDeviceId", "ownerEpoch", "requestId", "kind", "payload"],
  dsh_event: ["type", "sessionId", "sourceDeviceId", "ownerEpoch", "seq", "kind", "payload"],
  pi_request: ["type", "sessionId", "sourceDeviceId", "ownerEpoch", "requestId", "kind", "payload"],
  pi_result: ["type", "sessionId", "sourceDeviceId", "ownerEpoch", "requestId", "kind", "payload"],
  pi_event: ["type", "sessionId", "sourceDeviceId", "ownerEpoch", "sessionEpoch", "seq", "kind", "payload"],
  kimi_request: ["type", "sessionId", "sourceDeviceId", "ownerEpoch", "requestId", "kind", "payload"],
  kimi_result: ["type", "sessionId", "sourceDeviceId", "ownerEpoch", "requestId", "kind", "payload"],
  kimi_event: ["type", "sessionId", "sourceDeviceId", "ownerEpoch", "seq", "kind", "payload"],
  opencode_request: ["type", "sessionId", "sourceDeviceId", "ownerEpoch", "requestId", "kind", "payload"],
  opencode_result: ["type", "sessionId", "sourceDeviceId", "ownerEpoch", "requestId", "kind", "payload"],
  opencode_event: ["type", "sessionId", "sourceDeviceId", "ownerEpoch", "seq", "kind", "payload"],
  cursor_snapshot: [
    "type",
    "sessions",
    "executionAvailable", "executionUnavailableCode", "executionUnavailableReason",
    "requestId",
    "catalogHealth",
    "sidebarSnapshot",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cursor_event: [
    "type",
    "sessionId",
    "sourceDeviceId",
    "kind",
    "payload",
    "requestId",
    "responseId",
    "intentId",
    "deliveryState",
    "activityState",
    "encryptedPreview",
    "controlKind",
    "capabilityRevision",
    "expiresAt",
    "e2eKeyRevision",
    "e2ePeerRevision",
    "ok", "originSessionId", "runtimeKind", "protocol", "contextCheckpoint",
    "eventId", "eventDigest", "deliveryCode", "cursorStreamEpoch", "cursorStreamSequence",
  ],
  cursor_send: [
    "prepareOnly",
    "cursorProtocolVersion",
    "type",
    "sessionId",
    "sourceDeviceId",
    "requestId",
    "intentId",
    "capabilityRevision",
    "content",
    "model",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cursor_create_turn: [
    "cursorProtocolVersion",
    "type",
    "provisionalSessionId",
    "intentId",
    "cwd",
    "content",
    "model",
    "capabilityRevision",
    "preferredMachineId",
    "e2eBootstrapVersion",
    "e2eBootstrapAuth",
    "keyEpoch",
    "wrappedCek",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cursor_control_response: [
    "type",
    "sessionId",
    "sourceDeviceId",
    "requestId",
    "responseId",
    "capabilityRevision",
    "result",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cursor_cancel: ["type", "requestId", "sessionId", "sourceDeviceId", "intent"],
  cursor_close: ["type", "requestId", "sessionId", "sourceDeviceId"],
  cursor_load_history: ["type", "requestId", "sessionId", "sourceDeviceId", "historyBefore"],
  cursor_set_config: [
    "type", "requestId", "sessionId", "sourceDeviceId", "capabilityRevision",
    "configId", "value", "e2eKeyRevision", "e2ePeerRevision",
  ],
  cursor_scm_request: [
    "type", "requestId", "sessionId", "sourceDeviceId", "operation", "input",
    "e2eKeyRevision", "e2ePeerRevision",
  ],
  cursor_refresh_sessions: ["type", "requestId"],
  cursor_get_file: [
    "type",
    "requestId",
    "sessionId",
    "sourceDeviceId",
    "path",
    "maxBytes",
    "metadataOnly",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cursor_file_result: [
    "type",
    "requestId",
    "sessionId",
    "sourceDeviceId",
    "preview",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cursor_file_stream_start: [
    "type",
    "requestId",
    "sessionId",
    "sourceDeviceId",
    "path",
    "sourceFingerprint",
    "maxBytes",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cursor_file_stream_begin: [
    "type", "requestId", "sessionId", "sourceDeviceId", "name", "mimeType", "sizeBytes",
  ],
  cursor_file_stream_chunk: [
    "type", "requestId", "sessionId", "sourceDeviceId", "sequence", "contentBase64",
    "e2eKeyRevision", "e2ePeerRevision",
  ],
  cursor_file_stream_ack: [
    "type", "requestId", "sessionId", "sourceDeviceId", "sequence",
    "e2eKeyRevision", "e2ePeerRevision",
  ],
  cursor_file_stream_cancel: [
    "type", "requestId", "sessionId", "sourceDeviceId",
    "e2eKeyRevision", "e2ePeerRevision",
  ],
  cursor_file_stream_end: [
    "type", "requestId", "sessionId", "sourceDeviceId", "bytesSent",
    "e2eKeyRevision", "e2ePeerRevision",
  ],
  cursor_file_stream_error: [
    "type", "requestId", "sessionId", "sourceDeviceId", "error",
    "e2eKeyRevision", "e2ePeerRevision",
  ],
  cursor_scm_result: [
    "type", "requestId", "sessionId", "sourceDeviceId", "result",
    "e2eKeyRevision", "e2ePeerRevision",
  ],
  cursor_config_result: [
    "type", "requestId", "sessionId", "sourceDeviceId", "result",
    "e2eKeyRevision", "e2ePeerRevision",
  ],
  cursor_close_result: [
    "type", "requestId", "sessionId", "sourceDeviceId", "result",
    "e2eKeyRevision", "e2ePeerRevision",
  ],
  cursor_hello: [
    "type", "engine", "host", "version", "bridgeId", "accountDeviceId",
    "executionAvailable", "executionUnavailableCode", "executionUnavailableReason",
    "agentName", "agentVersion", "authState", "capabilityRevision", "capabilities",
    "e2eBridgeEpoch",
  ],
  cc_snapshot: [
    "type",
    "sessions",
    "executionAvailable", "executionUnavailableCode", "executionUnavailableReason",
    "requestId",
    "sessionListHealth",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_transcript_result: [
    "sourceEpoch",
    "parentSessionId",
    "observation",
    "type",
    "requestId",
    "sessionId",
    "ownership",
    "parentHandle",
    "entries",
    "startIndex",
    "total",
    "notFound",
    "subagents",
    "error",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_transcript_ack: ["type", "requestId", "sessionId", "ownership", "parentHandle", "childHandle", "cardAnchor", "e2eKeyRevision", "e2ePeerRevision"],
  cc_subagent_transcript_result: [
    "type", "requestId", "sessionId", "ownership", "parentHandle", "childHandle",
    "cardAnchor", "toolUseId", "resetEpoch", "generation", "revision",
    "authoritativeReset", "startIndex", "total", "entries", "failureSummary",
    "error", "e2eKeyRevision", "e2ePeerRevision",
  ],
  cc_subagent_file_preview_result: [
    "type", "requestId", "sessionId", "ownership", "parentHandle", "childHandle",
    "cardAnchor", "toolUseId", "resetEpoch", "generation", "absoluteIndex", "entryIdentity",
    "pathOrdinal", "ok", "name", "kind", "mimeType", "sizeBytes", "lineStart",
    "truncated", "text", "contentBase64", "error", "routingError", "e2eKeyRevision", "e2ePeerRevision",
  ],
  cc_subagent_changed: [
    "type", "sessionId", "ownership", "parentHandle", "childHandle", "cardAnchor",
    "toolUseId", "resetEpoch", "generation", "revision", "status",
    "authoritativeReset", "e2eKeyRevision", "e2ePeerRevision",
  ],
  cc_ownership_fence_changed: ["type", "sessionId", "ownership", "e2eKeyRevision", "e2ePeerRevision"],
  cc_event: [
    "type",
    "sessionId",
    "kind",
    "payload",
    "encryptedPreview",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_control_request: [
    "requestId",
    "turnId",
    "type",
    "sessionId",
    "controlRequestId",
    "toolName",
    "input",
    "routeEvidence",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_term_hello: [
    "type",
    "termId",
    "sessionId",
    "cwd",
    "title",
    "cols",
    "rows",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_term_output: [
    "type",
    "termId",
    "sessionId",
    "data",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_term_prompt: [
    "requestId",
    "turnId",
    "type",
    "termId",
    "sessionId",
    "promptId",
    "kind",
    "title",
    "detail",
    "options",
    "multiSelect",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_completion: [
    "type",
    "sessionId",
    "result",
    "e2eKeyRevision",
    "e2ePeerRevision",
    "e2eAadVersion",
    "e2eFrameId",
  ],
  cc_send: [
    "operationId", "dispatchId", "dispatchAdmittedSeq", "queueTicket", "idleOnly", "admissionPrecondition",
    "type",
    "sessionId",
    "requestId",
    "intentId",
    "content",
    "cwd",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_create_turn: [
    "operationId", "dispatchId", "dispatchAdmittedSeq", "queueTicket", "idleOnly", "admissionPrecondition",
    "type",
    "provisionalSessionId",
    "intentId",
    "cwd",
    "content",
    "e2eBootstrapVersion",
    "e2eBootstrapAuth",
    "keyEpoch",
    "wrappedCek",
    "preferredMachineId",
    "previousSessionId",
    "approvalMode",
    "effort",
    "model",
    "serviceTier",
    "deviceId",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_term_input: [
    "type",
    "termId",
    "sessionId",
    "requestId",
    "data",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_answer: [
    "type",
    "sessionId",
    "controlRequestId",
    "updatedInput",
    "responseId",
    "routeEvidence",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_deny: [
    "type",
    "sessionId",
    "controlRequestId",
    "message",
    "responseId",
    "routeEvidence",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  codex_queue_edit: [
    "type",
    "sessionId",
    "itemId",
    "content",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  codex_steer_live: [
    "type",
    "sessionId",
    "content",
    "requestId",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_term_prompt_answer: [
    "type",
    "termId",
    "sessionId",
    "promptId",
    "optionIndex",
    "answer",
    "answers",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_ask_user_answer: [
    "type",
    "termId",
    "sessionId",
    "promptId",
    "answers",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_term_start: [
    "type",
    "termId",
    "sessionId",
    "cwd",
    "cols",
    "rows",
    "announceAsNew",
    "permissionMode",
    "effort",
    "model",
    "e2eBootstrapVersion",
    "e2eBootstrapAuth",
    "keyEpoch",
    "wrappedCek",
    "preferredMachineId",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_attach: [
    "type",
    "sessionId",
    "cwd",
    "previousSessionId",
    "approvalMode",
    "effort",
    "model",
    "serviceTier",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_set_model: [
    "type",
    "sessionId",
    "model",
    "effort",
    "serviceTier",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_hello: ["type", "host", "version", "executionAvailable", "executionUnavailableCode", "executionUnavailableReason"],
  cc_control_cancel: ["type", "sessionId", "controlRequestId", "intent"],
  cc_interrupt: [
    "expectedTurnId",
    "type",
    "sessionId",
    "requestId",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_term_interrupt: ["type", "sessionId", "termId", "requestId", "expectedTurnId", "e2eKeyRevision", "e2ePeerRevision"],
  cc_detach: ["type", "sessionId", "intent"],
  cc_get_model_info: ["type", "requestId"],
  cc_get_transcript: [
    "historyFormat",
    "expectedSourceEpoch",
    "parentSessionId",
    "type",
    "requestId",
    "sessionId",
    "ownership",
    "parentHandle",
    "maxBytes",
    "preferTail",
    "tailTurns",
    "tail",
    "fromIndex",
    "limit",
    "questionReplies",
  ],
  cc_get_subagent_transcript: [
    "type", "requestId", "sessionId", "ownership", "parentHandle", "childHandle",
    "cardAnchor", "toolUseId", "knownResetEpoch", "knownGeneration", "fromIndex",
    "e2eKeyRevision", "e2ePeerRevision",
  ],
  cc_get_subagent_file_preview: [
    "type", "requestId", "sessionId", "ownership", "parentHandle", "childHandle",
    "cardAnchor", "toolUseId", "resetEpoch", "generation", "absoluteIndex", "entryIdentity",
    "pathOrdinal", "e2eKeyRevision", "e2ePeerRevision",
  ],
  cc_get_usage: ["type", "requestId"],
  cc_refresh_sessions: ["type", "requestId", "codexWindow"],
  codex_sidebar_window: ["type", "requestId", "window"],
  cc_term_bye: ["type", "termId"],
  cc_term_prompt_gone: ["type", "termId", "sessionId", "promptId"],
  cc_term_refresh: ["type", "termId", "sessionId", "intent"],
  cc_term_resize: ["type", "termId", "sessionId", "cols", "rows", "intent"],
  cc_term_stop: ["type", "termId", "sessionId", "intent"],
  cc_unwatch: ["type", "sessionId"],
  cc_watch: ["type", "sessionId"],
  cc_watch_start: ["type", "sessionId"],
  cc_watch_stop: ["type", "sessionId"],
  codex_queue_close: ["type", "sessionId", "intent"],
  codex_queue_delete: ["type", "sessionId", "itemId", "intent"],
  codex_queue_steer: ["type", "sessionId", "itemId", "intent"],
  codex_settings_request: ["type", "requestId", "sessionId", "action", "intent"],
  codex_settings_result: ["type", "requestId", "sessionId", "action", "result"],
  codex_goal_request: ["type", "requestId", "sessionId", "action", "intent"],
  codex_goal_result: ["type", "requestId", "sessionId", "action", "result"],
  codex_patch_action: [
    "type",
    "requestId",
    "sessionId",
    "itemId",
    "fingerprint",
    "action",
    "intent",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  cc_usage_result: ["type", "requestId", "windows", "error", "sourceScope"],
  cc_model_info_result: ["type", "requestId", "current", "available", "error"],
  cc_dir_result: ["type", "requestId", "path", "parent", "entries", "error"],
  cc_read_file: [
    "type",
    "requestId",
    "sessionId",
    "path",
    "cwd",
    "maxBytes",
    "metadataOnly",
  ],
  cc_file_result: [
    "type",
    "requestId",
    "sessionId",
    "path",
    "resolvedPath",
    "name",
    "kind",
    "family",
    "mimeType",
    "sizeBytes",
    "mtimeMs",
    "lineStart",
    "sourceFingerprint",
    "truncated",
    "entries",
    "error",
  ],
  cc_file_stream_start: [
    "type",
    "requestId",
    "sessionId",
    "path",
    "cwd",
    "sourceFingerprint",
    "maxBytes",
  ],
  cc_file_stream_begin: [
    "type",
    "requestId",
    "sessionId",
    "name",
    "mimeType",
    "sizeBytes",
  ],
  cc_file_stream_chunk: [
    "type",
    "requestId",
    "sessionId",
    "sequence",
    "contentBase64",
  ],
  cc_file_stream_ack: ["type", "requestId", "sessionId", "sequence"],
  cc_file_stream_end: ["type", "requestId", "bytesSent"],
  cc_file_stream_error: ["type", "requestId", "error"],
  cc_file_stream_cancel: ["type", "requestId", "sessionId"],
  cc_skills_result: ["type", "requestId", "skills", "commands", "error"],
  codex_patch_action_result: [
    "type",
    "requestId",
    "sessionId",
    "itemId",
    "fingerprint",
    "action",
    "status",
    "nextAction",
    "paths",
    "error",
    "e2eKeyRevision",
    "e2ePeerRevision",
  ],
  codex_session_mutation: ["type", "requestId", "sessionId", "action"],
  codex_session_mutation_result: [
    "type",
    "requestId",
    "projectionRequestId",
    "sessionId",
    "action",
    "ok",
    "nativeCommitted",
    "error",
  ],
};

const EVENT_PAYLOAD_FIELDS: Readonly<Record<string, readonly string[]>> = {
  codex_observation: ["observationState", "generationId", "connectionEpoch", "ownerId", "activeTurnId", "turnId", "status", "activeFlags", "turnStartedAt", "workDisplay"],
  codex_subagent_activity: ["id", "kind", "parentThreadId", "parentTurnId", "agentThreadId", "agentPath", "itemIndex", "afterMessageId", "beforeMessageId"],
  codex_capabilities: ["contractVersion", "sourceKind", "sourceVersion", "adapterVersion", "capabilities"],
  codex_observation_opened: ["observationId", "scope", "window", "bridgeConnectionEpoch", "projectionEpoch", "streamEpoch", "lease"],
  codex_observation_reset: ["observationId", "scope", "window", "bridgeConnectionEpoch", "projectionEpoch", "streamEpoch", "lease"],
  codex_snapshot: ["scope", "windowId", "projectionEpoch", "revision", "coveredWindow", "entities", "placements", "runtime", "unresolvedRequests", "resourceRefs"],
  codex_delta: ["scope", "windowId", "projectionEpoch", "baseRevision", "revision", "upserts", "removes", "placements"],
  codex_runtime: ["threadId", "turnId", "ownerId", "ownerGeneration", "status", "evidence", "leaseExpiresAtMs", "activeFlags", "observationId", "projectionEpoch", "scope"],
  codex_request: ["requestId", "namespace", "ownerEntityId", "blocking", "questions", "availableDecisions", "resolved", "scope", "sourceItemId", "questionIndex"],
  codex_resource_ref: ["resourceId", "sourceScope", "kind", "mime", "version", "status", "capabilities", "relatedItemId", "relatedTurnId", "path"],
  codex_operation: ["operationId", "scope", "action", "capturedTurnId", "capturedOwnerId", "requestId", "resourceId", "preconditionVersion", "payloadDigest"],
  interrupt_receipt: ["requestId", "expectedTurnId", "ok", "cancelled", "state", "route", "error", "turnId", "termId", "accepted"],
  transcript_append: ["startIndex", "entries", "total", "pushOnly"],
  stream_text_delta: ["index", "text", "delta", "itemId", "turnId", "replace", "streaming"],
  stream_thinking_delta: ["index", "text", "delta"],
  assistant: ["uuid", "index", "text", "timestamp"],
  user: ["uuid", "text", "timestamp"],
  tool_use: ["id", "name", "input", "commandActions", "commandSource"],
  tool_result: ["tool_use_id", "content", "is_error"],
  // `requestId` binds a refusal to the send it refused (phone failure detail).
  result_error: ["errors", "requestId"],
  file_change: ["id", "changes", "status"],
  queue_status: ["items", "activeTurnId", "canSteer"],
  codex_question_replies: ["items"],
  subagent_roster: ["agents"],
  activity_status: [
    "phase",
    "active",
    "summary",
    "count",
    "stepCurrent",
    "stepTotal",
    "filesChanged",
    "added",
    "removed",
    "actionSummary",
    "sourceLocale",
    "startedAt",
  ],
  reasoning_summary: ["id", "summaryIndex", "text", "streaming"],
  system_init: ["model", "cwd", "session_id", "tools", "slash_commands", "e2eKeyReadyExpected"],
  watch_failed: ["reason", "error"],
  // Model identifiers and effort/source labels are protocol capability metadata;
  // they are intentionally audited as plaintext rather than user content.
  codex_settings: ["settingsJson"],
  codex_goal: ["goalJson"],
  model_info: ["model", "effort", "serviceTier", "source"],
  rate_limit: ["windowId", "usedPercent", "resetsAt", "status"],
  // `safeToRetry`: the bridge rejected before any engine handoff (proven unsent).
  account_status: ["state", "reason", "requestId", "delivery", "safeToRetry", "automaticRetry"],
  auth_expired: ["engine", "message", "reason", "delivery", "automaticRetry", "turnId", "requestId"],
  send_receipt: [
    "operationId", "dispatchId", "dispatchAdmittedSeq", "transportStatus", "queueTicket",
    "nativeAccountScopePresent", "nativeAccountScope", "nativeComputerId", "nativeEngine", "nativeSessionId",
    "nativeTurnId", "lateDeliveredAfterCancel", "handoffAcceptance", "deliveryId", "detail",
    "requestId", "ok", "queued", "error", "duplicate", "turnId", "steered", "safeToRetry", "state"],
  status: ["state", "continued"],
  term_turn: ["running", "continued", "turnId", "outcome", "requestId", "eventId", "occurredAt", "stopRequestId", "interruptedMessageId"],
  transcript_hint: ["reason", "startIndex"],
  transcript_reset: [],
  tui_status: ["verb", "tip", "error", "elapsed_seconds", "output_tokens"],
  usage: ["output_tokens"],
  watch_ok: ["entryCount", "periodic"],
  e2e_sequence_required: ["senderDeviceId", "minimumNextSequence"],
  e2e_key_ready: ["ok"],
  control_receipt: ["controlRequestId", "responseId", "ok", "status", "error"],
  create_turn_receipt: [
    "operationId", "dispatchId", "dispatchAdmittedSeq", "transportStatus", "queueTicket",
    "nativeAccountScopePresent", "nativeAccountScope", "nativeComputerId", "nativeEngine", "nativeSessionId",
    "nativeTurnId", "lateDeliveredAfterCancel", "handoffAcceptance", "deliveryId", "detail", "turnId", "safeToRetry",
    "intentId",
    "ok",
    "canonicalSessionId",
    "error",
    "routeEvidence",
  ],
  delivery_outcome: ["requestId", "status"],
  runtime_route: ["route", "reasonCode", "blockers", "safeToRetry"],
};

const SESSION_FIELDS = [
  "sessionId",
  "e2eKeyRevision",
  "projectPath",
  "cwd",
  "status",
  "source",
  "title",
  "summary",
  "lastActiveAt",
  "firstMessageAt",
  "lastAgentMessageAt",
  "recentMessages",
  "totalMessages",
  "controllable",
  "controlDisabledReason",
  "modeId",
  "modelId",
  "historyKind",
  "nameSource",
  "titleRevision",
  "titleUpdatedAt",
  "origin",
  "openIn",
  "appChat",
  "pinned",
  "projectPinned",
  "pinnedPosition",
  "projectId",
  "projectRoot",
  "projectRevision",
  "projectPosition",
  "recencyAt",
  "hasUnreadTurn",
  "activeFlags",
  "gitBranch",
  "archived",
  "parentHandle",
  "subagentLaneAvailable",
] as const;
const CURSOR_SESSION_FIELDS = [
  "sessionId",
  "originSessionId", "contextCheckpoint",
  "sourceDeviceId",
  "cwd",
  "title",
  "summary",
  "status",
  "updatedAt",
  "createdAt",
  "capabilityRevision",
  "controllable",
  "controlDisabledReason",
  "e2eKeyRevision",
  "source",
  "runtimeKind",
  "protocol",
  "historyKind",
  "desktopCanList",
  "desktopCanSend",
  "desktopCanCreate",
  "desktopCanCancel",
  "desktopCanRespondToPermission",
  "desktopCanRespondToQuestion",
  "desktopCanRespondToPlan",
  "pinned",
  "pinnedPosition",
  "repositoryId",
  "repositoryName",
  "repositoryPosition",
  "snapshotPosition",
  "surface",
  "archived",
] as const;
const CURSOR_SIDEBAR_SNAPSHOT_FIELDS = [
  "authority",
  "fingerprint",
  "revision",
] as const;
const RECENT_MESSAGE_FIELDS = ["role", "text", "timestamp"] as const;
const TRANSCRIPT_ENTRY_FIELDS = [
  "hiddenOnOfficialWindow",
  "codexSubagent",
  "kind",
  "uuid",
  "text",
  "timestamp",
  "name",
  "inputJson",
  "commandActions",
  "commandSource",
  "fileChanges",
  "fileChangeStatus",
  "patchFingerprint",
  "patchAction",
  "patchActionReason",
  "isError",
  "toolUseId",
  "media",
  "subtype",
  "truncatedChars",
  "outputTokens",
  "totalTokens",
  "contextWindow",
  "replacementHistoryItems",
  "compactionId",
] as const;
// Live appends stay on the legacy field set; a quote there fails closed.
const HISTORY_ENTRY_FIELDS = [...TRANSCRIPT_ENTRY_FIELDS, "questionReplies"] as const;
const SUBAGENT_ENTRY_FIELDS = [
  ...TRANSCRIPT_ENTRY_FIELDS,
  "absoluteIndex",
  "entryIdentity",
] as const;
const SUBAGENT_SUMMARY_FIELDS = [
  "parentHandle", "childHandle", "parentSessionId", "toolUseId",
  "toolUsePlacementIndex", "resultOnlyPlacementIndex", "cardAnchor", "agentId",
  "parentAgentId", "agentType", "identityState", "status", "resetEpoch",
  "generation", "revision", "detailAvailable", "failureCode", "failureSummary",
  "nextAction", "startedAt", "updatedAt", "endedAt",
] as const;
const OWNERSHIP_FIELDS = ["uid", "bridgeId", "epoch"] as const;
const TERM_PROMPT_OPTION_FIELDS = [
  "index",
  "label",
  "selected",
  "description",
  "isOther",
] as const;
const QUEUE_ITEM_FIELDS = ["id", "text", "createdAt", "position", "paused", "blockedReason", "canResume", "writePending"] as const;
const QUESTION_REPLY_PATCH_FIELDS = ["index", "questionReplies"] as const;
const SUBAGENT_LIFECYCLE_STATUS_BY_FAILURE_CODE = new Map([
  ["agent_failed", "failed"],
  ["agent_killed", "killed"],
  ["agent_cancelled", "cancelled"],
]);
const SUBAGENT_DETAIL_FAILURE_CODES = new Set([
  "subagent_identity_conflict",
  "subagent_clone_ambiguous",
  "workspace_removed",
  "detail_unavailable",
]);

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function frameType(frame: JsonRecord): string {
  return typeof frame.type === "string" ? frame.type : "";
}

function isSnapshotFrame(frame: Readonly<JsonRecord>): boolean {
  return frame.type === "cc_snapshot" || frame.type === "cursor_snapshot";
}

function isCreateTurnFrame(frame: Readonly<JsonRecord>): boolean {
  return frame.type === "cc_create_turn" || frame.type === "cursor_create_turn";
}

function rulesFor(
  frame: JsonRecord,
  rules: readonly ProtectedFieldRule[],
): readonly ProtectedFieldRule[] {
  const type = frameType(frame);
  if (
    type === "cc_file_result" &&
    frame.error === "e2e_protected_session_required" &&
    !requiredString(frame.sessionId)
  ) {
    return [];
  }
  const kind = typeof frame.kind === "string" ? frame.kind : undefined;
  return rules.filter(
    (rule) =>
      rule.type === type && (rule.kind === undefined || rule.kind === kind) &&
      !(type === "cursor_load_history" && rule.path[0] === "historyBefore" && frame.historyBefore === undefined),
  );
}

function expandPath(
  root: unknown,
  template: readonly (string | number)[],
  offset = 0,
  path: readonly (string | number)[] = [],
): (readonly (string | number)[])[] {
  if (offset === template.length) return [path];
  const component = template[offset]!;
  if (typeof component === "number") {
    if (!Array.isArray(root)) return [];
    return root.flatMap((item, index) =>
      expandPath(item, template, offset + 1, [...path, index]),
    );
  }
  if (!isRecord(root) && !Array.isArray(root)) return [];
  const next = (root as JsonRecord)[component];
  return expandPath(next, template, offset + 1, [...path, component]);
}

function readPath(root: unknown, path: readonly (string | number)[]): unknown {
  let current = root;
  for (const component of path) {
    if (!isRecord(current) && !Array.isArray(current)) return undefined;
    current = (current as JsonRecord)[component];
  }
  return current;
}

function hasOwnPath(
  root: unknown,
  path: readonly (string | number)[],
): boolean {
  let current = root;
  for (const component of path) {
    if (!isRecord(current) && !Array.isArray(current)) return false;
    if (!Object.prototype.hasOwnProperty.call(current, component)) return false;
    current = (current as JsonRecord)[component];
  }
  return true;
}

function replacePath(
  root: unknown,
  path: readonly (string | number)[],
  value: unknown,
): unknown {
  if (path.length === 0) return value;
  const [component, ...rest] = path;
  if (typeof component === "number") {
    if (!Array.isArray(root)) return root;
    const copy = [...root];
    copy[component] = replacePath(copy[component], rest, value);
    return copy;
  }
  if (!isRecord(root)) return root;
  return { ...root, [component]: replacePath(root[component], rest, value) };
}

function sessionIdForPath(
  frame: JsonRecord,
  path: readonly (string | number)[],
): string | null {
  if (
    isSnapshotFrame(frame) &&
    path[0] === "sessions" &&
    typeof path[1] === "number"
  ) {
    const session = readPath(frame, ["sessions", path[1]]);
    return isRecord(session) && typeof session.sessionId === "string"
      ? session.sessionId
      : null;
  }
  if (
    isCreateTurnFrame(frame) &&
    typeof frame.provisionalSessionId === "string" &&
    frame.provisionalSessionId
  ) {
    return frame.provisionalSessionId;
  }
  return typeof frame.sessionId === "string" && frame.sessionId
    ? frame.sessionId
    : null;
}

function assertRecordFields(
  value: unknown,
  allowedFields: readonly string[],
): void {
  if (!isRecord(value)) throw new Error("E2E unclassified sensitive frame");
  const allowed = new Set(allowedFields);
  for (const key of Object.keys(value)) {
    if ((key === "hiddenOnOfficialWindow" || key === "writePending") && typeof value[key] !== "boolean") {
      throw new Error("E2E metadata schema is malformed");
    }
    if (!allowed.has(key)) {
      throw new Error("E2E unclassified sensitive frame");
    }
  }
}

function assertRecordArrayFields(
  value: unknown,
  allowedFields: readonly string[],
): void {
  if (!Array.isArray(value))
    throw new Error("E2E unclassified sensitive frame");
  for (const item of value) assertRecordFields(item, allowedFields);
}

function assertNestedClassified(frame: JsonRecord): void {
  if (isSnapshotFrame(frame)) {
    assertRecordArrayFields(
      frame.sessions,
      frame.type === "cursor_snapshot" ? CURSOR_SESSION_FIELDS : SESSION_FIELDS,
    );
    if (frame.type === "cursor_snapshot") {
      if (frame.sidebarSnapshot !== undefined) {
        assertRecordFields(
          frame.sidebarSnapshot,
          CURSOR_SIDEBAR_SNAPSHOT_FIELDS,
        );
      }
      return;
    }
    for (const session of frame.sessions as JsonRecord[]) {
      assertRecordArrayFields(
        session.recentMessages ?? [],
        RECENT_MESSAGE_FIELDS,
      );
    }
    return;
  }
  if (frame.type === "cc_transcript_result") {
    assertRecordArrayFields(frame.entries, HISTORY_ENTRY_FIELDS);
    if (frame.subagents !== undefined) {
      assertRecordArrayFields(frame.subagents, SUBAGENT_SUMMARY_FIELDS);
    }
  } else if (frame.type === "cc_subagent_transcript_result") {
    assertRecordArrayFields(frame.entries, SUBAGENT_ENTRY_FIELDS);
  }
  if (frame.ownership !== undefined) {
    assertRecordFields(frame.ownership, OWNERSHIP_FIELDS);
  }
  if (
    frame.type === "cc_transcript_result" ||
    frame.type === "cc_subagent_transcript_result"
  ) {
    return;
  }
  if (frame.type === "cc_term_prompt") {
    assertRecordArrayFields(frame.options, TERM_PROMPT_OPTION_FIELDS);
    return;
  }
  if (frame.type !== "cc_event" || !isRecord(frame.payload)) return;
  if (OBSERVER_EVENT_KINDS.has(String(frame.kind))) {
    assertObserverEvent(frame);
    return;
  }
  if (frame.kind === "transcript_append") {
    assertRecordArrayFields(frame.payload.entries, TRANSCRIPT_ENTRY_FIELDS);
  } else if (frame.kind === "queue_status") {
    assertRecordArrayFields(frame.payload.items, QUEUE_ITEM_FIELDS);
  } else if (frame.kind === "codex_question_replies") {
    assertRecordArrayFields(frame.payload.items, QUESTION_REPLY_PATCH_FIELDS);
  }
}

const OBSERVER_EVENT_KINDS = new Set([
  "codex_capabilities",
  "codex_observation_opened",
  "codex_observation_reset",
  "codex_snapshot",
  "codex_delta",
  "codex_runtime",
  "codex_request",
  "codex_resource_ref",
  "codex_operation",
]);

const CODEX_SCOPE_FIELDS = [
  "nextingAccountId",
  "sourceDeviceId",
  "engine",
  "codexAccountBinding",
  "runtimeKind",
  "threadId",
] as const;
const CODEX_WINDOW_FIELDS = ["windowId", "startCursor", "endCursor"] as const;
const CODEX_LEASE_FIELDS = ["ttlMs", "evidence"] as const;
const CODEX_ENTITY_FIELDS = [
  "id",
  "kind",
  "version",
  "turnId",
  "placement",
  "publicFields",
  "parentId",
  "childId",
] as const;
const CODEX_PLACEMENT_FIELDS = ["entityId", "orderKey", "placement"] as const;
const CODEX_SNAPSHOT_RUNTIME_FIELDS = [
  "threadId",
  "turnId",
  "ownerId",
  "ownerGeneration",
  "status",
  "evidence",
  "leaseExpiresAtMs",
  "activeFlags",
] as const;
const CODEX_REQUEST_FIELDS = [
  "requestId",
  "namespace",
  "ownerEntityId",
  "blocking",
  "questions",
  "availableDecisions",
  "resolved",
  "scope",
  "sourceItemId",
  "questionIndex",
] as const;
const CODEX_RESOURCE_REF_FIELDS = [
  "resourceId",
  "sourceScope",
  "kind",
  "mime",
  "version",
  "status",
  "capabilities",
  "relatedItemId",
  "relatedTurnId",
  "path",
] as const;
const CODEX_CAPABILITY_FLAG_FIELDS = [
  "read",
  "observe",
  "action",
  "unavailableReason",
] as const;
const CODEX_COVERED_WINDOW_FIELDS = ["start", "end"] as const;
const CODEX_REMOVE_FIELDS = ["id", "version"] as const;
const CODEX_RESOLVED_FIELDS = ["evidence"] as const;

function assertSealedOrRecord(
  value: unknown,
  allowedFields: readonly string[],
): void {
  if (isEnvelope(value)) return;
  assertRecordFields(value, allowedFields);
}

function assertCodexScope(value: unknown): void {
  assertRecordFields(value, CODEX_SCOPE_FIELDS);
}

function assertCapabilityFlags(value: unknown): void {
  assertRecordFields(value, CODEX_CAPABILITY_FLAG_FIELDS);
}

function assertCapabilityFlagMap(value: unknown): void {
  if (!isRecord(value)) throw new Error("E2E unclassified sensitive frame");
  for (const flags of Object.values(value)) assertCapabilityFlags(flags);
}

function assertCodexEntity(value: unknown): void {
  assertRecordFields(value, CODEX_ENTITY_FIELDS);
  if (!isRecord(value)) return;
  if (value.publicFields !== undefined && !isEnvelope(value.publicFields) && !isRecord(value.publicFields)) {
    throw new Error("E2E unclassified sensitive frame");
  }
}

function assertCodexRequest(value: unknown): void {
  assertRecordFields(value, CODEX_REQUEST_FIELDS);
  if (!isRecord(value)) return;
  if (value.scope !== undefined) assertCodexScope(value.scope);
  if (value.resolved !== undefined) assertSealedOrRecord(value.resolved, CODEX_RESOLVED_FIELDS);
}

function assertCodexResourceRef(value: unknown): void {
  assertRecordFields(value, CODEX_RESOURCE_REF_FIELDS);
  if (!isRecord(value)) return;
  if (value.sourceScope !== undefined) assertCodexScope(value.sourceScope);
  if (value.capabilities !== undefined) assertCapabilityFlags(value.capabilities);
}

function assertObserverEvent(frame: JsonRecord): void {
  const payload = frame.payload;
  if (!isRecord(payload)) throw new Error("E2E unclassified sensitive frame");
  switch (frame.kind) {
    case "codex_capabilities":
      assertCapabilityFlagMap(payload.capabilities);
      return;
    case "codex_observation_opened":
    case "codex_observation_reset":
      assertCodexScope(payload.scope);
      assertRecordFields(payload.window, CODEX_WINDOW_FIELDS);
      assertRecordFields(payload.lease, CODEX_LEASE_FIELDS);
      return;
    case "codex_snapshot":
      assertCodexScope(payload.scope);
      assertRecordFields(payload.coveredWindow, CODEX_COVERED_WINDOW_FIELDS);
      if (!Array.isArray(payload.entities)) throw new Error("E2E unclassified sensitive frame");
      for (const entity of payload.entities) assertCodexEntity(entity);
      assertRecordArrayFields(payload.placements, CODEX_PLACEMENT_FIELDS);
      if (payload.runtime != null) assertRecordFields(payload.runtime, CODEX_SNAPSHOT_RUNTIME_FIELDS);
      if (!Array.isArray(payload.unresolvedRequests)) throw new Error("E2E unclassified sensitive frame");
      for (const request of payload.unresolvedRequests) assertCodexRequest(request);
      if (!Array.isArray(payload.resourceRefs)) throw new Error("E2E unclassified sensitive frame");
      for (const ref of payload.resourceRefs) assertCodexResourceRef(ref);
      return;
    case "codex_delta":
      assertCodexScope(payload.scope);
      if (!Array.isArray(payload.upserts)) throw new Error("E2E unclassified sensitive frame");
      for (const entity of payload.upserts) assertCodexEntity(entity);
      assertRecordArrayFields(payload.removes, CODEX_REMOVE_FIELDS);
      assertRecordArrayFields(payload.placements, CODEX_PLACEMENT_FIELDS);
      return;
    case "codex_runtime":
      if (payload.scope !== undefined) assertCodexScope(payload.scope);
      return;
    case "codex_request":
      assertCodexRequest(payload);
      return;
    case "codex_resource_ref":
      assertCodexResourceRef(payload);
      return;
    case "codex_operation":
      assertCodexScope(payload.scope);
      return;
    default:
      return;
  }
}

const FILE_PREVIEW_MAX_BYTES = 512 * 1024;

function requiredString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024;
}

function filePreviewText(value: unknown): value is string {
  return typeof value === "string" &&
    Buffer.byteLength(value, "utf8") <= FILE_PREVIEW_MAX_BYTES &&
    Buffer.from(value, "utf8").toString("utf8") === value;
}

function filePreviewBase64(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const decoded = Buffer.from(value, "base64");
  return decoded.byteLength <= FILE_PREVIEW_MAX_BYTES &&
    decoded.toString("base64") === value;
}

function optionalStringOrNull(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function nonNegativeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function positiveInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

function realisticPtyColumns(value: unknown): boolean {
  return (
    Number.isSafeInteger(value) && Number(value) >= 20 && Number(value) <= 1_000
  );
}

function realisticPtyRows(value: unknown): boolean {
  return (
    Number.isSafeInteger(value) && Number(value) >= 5 && Number(value) <= 500
  );
}

export function isRealisticPtyDimensions(
  cols: unknown,
  rows: unknown,
): boolean {
  return realisticPtyColumns(cols) && realisticPtyRows(rows);
}

function assertRoutingTypes(frame: JsonRecord): void {
  if (!requiredString(frame.type))
    throw new Error("E2E routing metadata is malformed");
  for (const key of [
    "sessionId",
    "provisionalSessionId",
    "sourceDeviceId",
    "termId",
    "requestId",
    "controlRequestId",
    "promptId",
    "itemId",
    "deviceId",
    "parentHandle",
    "childHandle",
    "cardAnchor",
    "toolUseId",
    "generation",
    "knownGeneration",
    "entryIdentity",
    "intentId",
    "responseId",
    "capabilityRevision",
  ]) {
    if (frame[key] !== undefined && !requiredString(frame[key])) {
      throw new Error("E2E routing metadata is malformed");
    }
  }
  if (frame.kind !== undefined && !requiredString(frame.kind)) {
    throw new Error("E2E routing metadata is malformed");
  }
  if (
    frame.e2eKeyRevision !== undefined &&
    !positiveInteger(frame.e2eKeyRevision)
  ) {
    throw new Error("E2E routing metadata is malformed");
  }
  // Peer-directory revision 0 is the valid bootstrap generation returned by
  // legacy/current servers when no explicit directory revision exists yet.
  if (
    frame.e2ePeerRevision !== undefined &&
    !nonNegativeInteger(frame.e2ePeerRevision)
  ) {
    throw new Error("E2E routing metadata is malformed");
  }
  if (frame.e2eAadVersion !== undefined && frame.e2eAadVersion !== 2) {
    throw new Error("E2E routing metadata is malformed");
  }
  if (frame.e2eFrameId !== undefined && !requiredString(frame.e2eFrameId)) {
    throw new Error("E2E routing metadata is malformed");
  }
  if (
    frame.e2eSenderDeviceId !== undefined &&
    !requiredString(frame.e2eSenderDeviceId)
  ) {
    throw new Error("E2E routing metadata is malformed");
  }
  if (frame.e2eSequence !== undefined && !positiveInteger(frame.e2eSequence)) {
    throw new Error("E2E routing metadata is malformed");
  }
  if (
    frame.e2eBridgeEpoch !== undefined &&
    !requiredString(frame.e2eBridgeEpoch)
  ) {
    throw new Error("E2E routing metadata is malformed");
  }
}

function assertUsageResult(frame: JsonRecord): void {
  if (frame.sourceScope !== undefined && !(typeof frame.sourceScope === "string" &&
    /^(?:[a-f0-9]{64}|signed-out)$/.test(frame.sourceScope))) {
    throw new Error("E2E metadata schema is malformed");
  }
  if (!requiredString(frame.requestId) || !Array.isArray(frame.windows)) {
    throw new Error("E2E metadata schema is malformed");
  }
  for (const item of frame.windows) {
    assertRecordFields(item, ["id", "usedPercent", "resetsAt", "sourceUpdatedAt"]);
    if (item.sourceUpdatedAt !== undefined && !(typeof item.sourceUpdatedAt === "number" &&
      Number.isFinite(item.sourceUpdatedAt) && item.sourceUpdatedAt > 0)) {
      throw new Error("E2E metadata schema is malformed");
    }
    if (
      !requiredString(item.id) ||
      !(item.usedPercent === null || typeof item.usedPercent === "number") ||
      !(item.resetsAt === null || typeof item.resetsAt === "number")
    ) {
      throw new Error("E2E metadata schema is malformed");
    }
  }
  if (!optionalStringOrNull(frame.error))
    throw new Error("E2E metadata schema is malformed");
}

function assertModelInfoResult(frame: JsonRecord): void {
  if (
    !requiredString(frame.requestId) ||
    !isRecord(frame.current) ||
    !Array.isArray(frame.available)
  ) {
    throw new Error("E2E metadata schema is malformed");
  }
  assertRecordFields(frame.current, ["model", "effort", "serviceTier"]);
  if (
    !optionalStringOrNull(frame.current.model) ||
    !optionalStringOrNull(frame.current.effort) ||
    !optionalStringOrNull(frame.current.serviceTier)
  ) {
    throw new Error("E2E metadata schema is malformed");
  }
  for (const item of frame.available) {
    assertRecordFields(item, ["model", "effort", "label", "desc", "serviceTiers"]);
    if (
      !requiredString(item.model) ||
      !optionalStringOrNull(item.effort) ||
      !requiredString(item.label) ||
      !optionalStringOrNull(item.desc)
    ) {
      throw new Error("E2E metadata schema is malformed");
    }
  }
  if (!optionalStringOrNull(frame.error))
    throw new Error("E2E metadata schema is malformed");
}

function assertOptionalType(
  value: unknown,
  valid: (candidate: unknown) => boolean,
): void {
  if (value !== undefined && !valid(value)) {
    throw new Error("E2E metadata schema is malformed");
  }
}

function assertMetadataEventTypes(frame: JsonRecord): void {
  if (
    frame.type !== "cc_event" ||
    !AUDITED_METADATA_EVENT_KINDS.has(String(frame.kind))
  )
    return;
  if (!isRecord(frame.payload))
    throw new Error("E2E metadata schema is malformed");
  const payload = frame.payload;
  const stringOrNull = (value: unknown) =>
    value === null || typeof value === "string";
  const finiteNumber = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value);
  const receiptErrorCodes = new Set([
    "controlled_write_failed",
    "spawn_failed",
    "process_error_unconfirmed",
    "operation_cancelled",
    "session_waiting_user",
    "session_busy",
    "lease_token_conflict",
    "matter_revision_stale",
    "authorization_revision_stale",
    "budget_generation_mismatch",
    "reservation_missing_or_released",
    "approval_missing",
    "policy_auto_not_allowed",
    "approval_grant_expired",
    "approval_grant_contract_mismatch",
    "approval_grant_account_mismatch",
    "approval_grant_scope_exceeded",
    "approval_grant_revision_stale",
    "invalid_admission",
    "trusted_admission_missing",
    "missing_admission_consumer",
    "admission_revoked",
    "admission_changed",
    "request_in_flight",
    "already_queued",
    // Self-hosted: another local process (terminal / official bridge) runs it.
    "external_session_unavailable",
    "cc_session_active_elsewhere",
    "grok_session_active_elsewhere",
    "codex_account_changed", "codex_account_unverified", "codex_login_required", "codex_account_syncing",
    // A phone image could not be prepared for the engine: proven unsent.
    "attachment_unavailable",
    // The phone cancelled the attachment while it was being prepared
    // (bridge.ts phone media rejection): proven unsent.
    "attachment_cancelled",
    "desktop_dispatch_unconfirmed",
    "desktop_submit_failed",
    "desktop_thread_not_open",
    "encrypted_media_unavailable",
    "engine_error",
    // Codex could not be handed a phone image (codex-adapter.ts /
    // codex-engine-select.ts): the phone's reason line.
    "media_not_accepted",
    "media_too_large",
    // Claude Code: a pending terminal question must be answered first.
    "question_requires_answer",
    // Claude Code live official window refusals (attach-manager.ts
    // rejectLiveTuiMiss / dispatch failure): nothing was typed.
    "tui_dispatch_failed",
    ...[
      "no-live-tui",
      "no-session-id",
      "tab-not-found",
      "tab-ambiguous",
      "applescript-failed",
      "automation-permission",
      "automation-paused",
      "automation-busy",
      "dialog-busy",
      "composer-dirty",
      "unproven",
      "wrong-window",
    ].map((reason) => `tui_${reason}`),
    // Terminal input refused by the per-session network fence (hub-server.ts
    // / shell.ts input_ack, forwarded by hub.ts): nothing was typed.
    "network_fence_capacity",
    "network_fence_rejected",
    "network_fence_stale",
    "network_fence_unsupported",
    "not_attached",
    "pty_write_failed",
    "session_not_ready_timeout",
    "term_not_found",
    "turn_ack_timeout",
  ]);
  const statusStates = new Set(["idle", "running"]);
  const rateLimitStates = new Set(["allowed", "rejected"]);
  switch (frame.kind) {
    case "interrupt_receipt":
      // `accepted` identifies the exact managed-terminal receipt. Preserve
      // existing official receipt variants that do not use this field.
      if (payload.accepted !== undefined && (typeof payload.accepted !== "boolean" || typeof payload.ok !== "boolean" ||
        !requiredString(payload.requestId) || !requiredString(payload.turnId) || !requiredString(payload.termId)))
        throw new Error("E2E metadata schema is malformed");
      break;
    case "model_info":
      for (const key of ["model", "effort", "serviceTier", "source"])
        assertOptionalType(payload[key], stringOrNull);
      break;
    case "rate_limit":
      assertOptionalType(payload.windowId, requiredString);
      assertOptionalType(
        payload.usedPercent,
        (value) => value === null || finiteNumber(value),
      );
      assertOptionalType(
        payload.resetsAt,
        (value) => value === null || finiteNumber(value),
      );
      assertOptionalType(
        payload.status,
        (value) =>
          value === null ||
          (typeof value === "string" && rateLimitStates.has(value)),
      );
      break;
    case "send_receipt":
      assertOptionalType(payload.detail, v => typeof v === "string" && receiptErrorCodes.has(v));
      if (
        !requiredString(payload.requestId) ||
        typeof payload.ok !== "boolean"
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      assertOptionalType(payload.queued, (value) => typeof value === "boolean");
      assertOptionalType(
        payload.duplicate,
        (value) => typeof value === "boolean",
      );
      assertOptionalType(payload.steered, (value) => typeof value === "boolean");
      assertOptionalType(
        payload.safeToRetry,
        (value) => typeof value === "boolean",
      );
      assertOptionalType(payload.state, (value) => value === "unknown" || value === "rejected");
      assertOptionalType(
        payload.error,
        (value) => typeof value === "string" && receiptErrorCodes.has(value),
      );
      break;
    case "status":
      assertOptionalType(
        payload.state,
        (value) => typeof value === "string" && statusStates.has(value),
      );
      assertOptionalType(
        payload.continued,
        (value) => typeof value === "boolean",
      );
      break;
    case "term_turn":
      if (payload.outcome === "interrupted" && (payload.running !== false ||
        !requiredString(payload.requestId) || !requiredString(payload.turnId) || !requiredString(payload.stopRequestId) ||
        !requiredString(payload.eventId) || !requiredString(payload.interruptedMessageId)))
        throw new Error("E2E metadata schema is malformed");
      assertOptionalType(payload.occurredAt, finiteNumber);
      assertOptionalType(
        payload.running,
        (value) => typeof value === "boolean",
      );
      assertOptionalType(
        payload.continued,
        (value) => typeof value === "boolean",
      );
      break;
    case "tui_status":
      for (const key of ["verb", "tip", "error"])
        assertOptionalType(payload[key], stringOrNull);
      assertOptionalType(payload.elapsed_seconds, finiteNumber);
      assertOptionalType(payload.output_tokens, finiteNumber);
      break;
    case "usage":
      assertOptionalType(payload.output_tokens, finiteNumber);
      break;
    case "watch_ok":
      assertOptionalType(payload.entryCount, nonNegativeInteger);
      assertOptionalType(
        payload.periodic,
        (value) => typeof value === "boolean",
      );
      break;
    case "e2e_sequence_required":
      if (
        !requiredString(payload.senderDeviceId) ||
        !positiveInteger(payload.minimumNextSequence)
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      break;
    case "e2e_key_ready":
      if (typeof payload.ok !== "boolean") {
        throw new Error("E2E metadata schema is malformed");
      }
      break;
    case "control_receipt":
      if (
        !requiredString(payload.controlRequestId) ||
        typeof payload.ok !== "boolean" ||
        !requiredString(payload.status)
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      assertOptionalType(payload.responseId, requiredString);
      assertOptionalType(payload.error, requiredString);
      break;
    case "create_turn_receipt":
      assertOptionalType(payload.detail, v => typeof v === "string" && receiptErrorCodes.has(v));
      if (
        !requiredString(payload.intentId) ||
        typeof payload.ok !== "boolean"
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      assertOptionalType(payload.safeToRetry, value => typeof value === "boolean");
      assertOptionalType(payload.canonicalSessionId, requiredString);
      assertOptionalType(payload.error, requiredString);
      if (payload.routeEvidence !== undefined) {
        if (!isRecord(payload.routeEvidence)) {
          throw new Error("E2E metadata schema is malformed");
        }
        assertRecordFields(payload.routeEvidence, [
          "runtimeKind",
          "executionLeaseId",
          "runtimeId",
          "connectionEpoch",
        ]);
        assertOptionalType(payload.routeEvidence.runtimeKind, (value) => value === "desktop" || value === "managed");
        assertOptionalType(
          payload.routeEvidence.executionLeaseId,
          requiredString,
        );
        assertOptionalType(payload.routeEvidence.runtimeId, requiredString);
        assertOptionalType(
          payload.routeEvidence.connectionEpoch,
          nonNegativeInteger,
        );
      }
      break;
    case "delivery_outcome":
      if (
        !requiredString(payload.requestId) ||
        (payload.status !== "landed" && payload.status !== "stalled")
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      break;
    case "runtime_route":
      if (
        !requiredString(payload.route) ||
        !requiredString(payload.reasonCode) ||
        !Array.isArray(payload.blockers) ||
        payload.blockers.some((value) => typeof value !== "string") ||
        typeof payload.safeToRetry !== "boolean"
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      break;
    case "transcript_hint":
      if (payload.reason !== "media_ready" || !nonNegativeInteger(payload.startIndex)) {
        throw new Error("E2E metadata schema is malformed");
      }
      break;
    case "transcript_reset":
      break;
    case "account_status":
      if (!["ready", "blocked"].includes(String(payload.state)) ||
          ((payload.state === "blocked" || payload.reason !== undefined) && !["codex_account_changed", "codex_account_unverified", "codex_login_required", "codex_account_syncing"].includes(String(payload.reason))) ||
          (payload.delivery !== undefined && payload.delivery !== "not_dispatched") ||
          (payload.automaticRetry !== undefined && payload.automaticRetry !== false) ||
          (payload.safeToRetry !== undefined && payload.safeToRetry !== true)) throw new Error("E2E metadata schema is malformed");
      assertOptionalType(payload.requestId, value => typeof value === "string");
      break;
    case "auth_expired":
      if (!requiredString(payload.engine)) {
        throw new Error("E2E metadata schema is malformed");
      }
      assertOptionalType(payload.message, stringOrNull);
      assertOptionalType(payload.requestId, value => typeof value === "string");
      assertOptionalType(payload.turnId, value => typeof value === "string");
      assertOptionalType(payload.reason, value => ["codex_account_changed", "codex_account_unverified", "codex_login_required", "codex_account_syncing"].includes(String(value)));
      assertOptionalType(payload.delivery, value => value === "accepted" || value === "unknown");
      assertOptionalType(payload.automaticRetry, value => value === false);
      break;
  }
}

function assertProtectedFrameTypes(frame: JsonRecord): void {
  const requireSession = () => {
    if (!requiredString(frame.sessionId))
      throw new Error("E2E routing metadata is malformed");
  };
  switch (frame.type) {
    case "selfhost_grok_request":
    case "selfhost_grok_event":
      if (frame.sessionId !== "__grok_control__" || !requiredString(frame.requestId) ||
          !(isRecord(frame.payload) || isEnvelope(frame.payload))) {
        throw new Error("E2E self-hosted Grok wrapper is malformed");
      }
      return;
    case "cursor_snapshot":
      if (!Array.isArray(frame.sessions)) {
        throw new Error("E2E metadata schema is malformed");
      }
      for (const session of frame.sessions) {
        if (
          !isRecord(session) ||
          !requiredString(session.sessionId) ||
          !requiredString(session.sourceDeviceId) ||
          !requiredString(session.capabilityRevision)
        ) {
          throw new Error("E2E metadata schema is malformed");
        }
        if (session.runtimeKind !== undefined) {
          if (
            session.runtimeKind !== "desktop" &&
            session.runtimeKind !== "legacy_acp"
          ) {
            throw new Error("E2E metadata schema is malformed");
          }
          if (
            (session.runtimeKind === "desktop" && session.protocol !== "desktop_bridge") ||
            (session.runtimeKind === "legacy_acp" && session.protocol !== "acp")
          ) {
            throw new Error("E2E metadata schema is malformed");
          }
        }
        if (
          session.historyKind !== undefined &&
          session.historyKind !== "cursor_desktop" &&
          session.historyKind !== "nexting" &&
          session.historyKind !== "verified_acp" &&
          session.historyKind !== "migrated_legacy"
        ) {
          throw new Error("E2E metadata schema is malformed");
        }
        for (const field of [
          "desktopCanList",
          "desktopCanSend",
          "desktopCanCreate",
          "desktopCanCancel",
          "desktopCanRespondToPermission",
          "desktopCanRespondToQuestion",
          "desktopCanRespondToPlan",
        ]) {
          if (session[field] !== undefined && typeof session[field] !== "boolean") {
            throw new Error("E2E metadata schema is malformed");
          }
        }
      }
      if (frame.sidebarSnapshot !== undefined) {
        const sidebar = frame.sidebarSnapshot;
        if (!isRecord(sidebar)) {
          throw new Error("E2E metadata schema is malformed");
        }
        if (sidebar.authority === "verified") {
          if (
            !requiredString(sidebar.fingerprint) ||
            !positiveInteger(sidebar.revision)
          ) {
            throw new Error("E2E metadata schema is malformed");
          }
        } else if (
          sidebar.authority !== "cached" &&
          sidebar.authority !== "unavailable"
        ) {
          throw new Error("E2E metadata schema is malformed");
        } else if (
          sidebar.fingerprint !== undefined ||
          sidebar.revision !== undefined
        ) {
          throw new Error("E2E metadata schema is malformed");
        }
      }
      return;
    case "pi_request":
    case "pi_result":
    case "pi_event":
    case "kimi_request":
    case "kimi_result":
    case "kimi_event":
    case "dsh_request":
    case "dsh_result":
    case "dsh_event":
    case "opencode_request":
    case "opencode_result":
    case "opencode_event":
      requireSession();
      if (frame.type === "pi_event" && frame.sessionEpoch !== undefined && !requiredString(frame.sessionEpoch)) throw new Error("E2E metadata schema is malformed");
      if (!requiredString(frame.sourceDeviceId) || !requiredString(frame.ownerEpoch) ||
          !requiredString(frame.kind) || (String(frame.type).endsWith("_event")
            ? !Number.isSafeInteger(frame.seq) || Number(frame.seq) <= 0
            : !requiredString(frame.requestId))) throw new Error("E2E metadata schema is malformed");
      return;
    case "cursor_event":
      requireSession();
      if (!requiredString(frame.sourceDeviceId) || !requiredString(frame.kind)) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cursor_send":
      requireSession();
      if (
        (frame.prepareOnly !== undefined && frame.prepareOnly !== true) ||
        (frame.prepareOnly === true && (frame.content !== undefined || frame.model !== undefined)) ||
        !requiredString(frame.sourceDeviceId) ||
        !requiredString(frame.intentId) ||
        !requiredString(frame.capabilityRevision) ||
        (frame.model !== undefined && (typeof frame.model !== "string" || frame.model.length > 256))
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cursor_create_turn":
      if (
        !requiredString(frame.provisionalSessionId) ||
        !requiredString(frame.intentId) ||
        !requiredString(frame.preferredMachineId) ||
        !requiredString(frame.capabilityRevision) ||
        (frame.model !== undefined && (typeof frame.model !== "string" || frame.model.length > 256))
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cursor_control_response":
      requireSession();
      if (
        !requiredString(frame.sourceDeviceId) ||
        !requiredString(frame.requestId) ||
        !requiredString(frame.responseId) ||
        !requiredString(frame.capabilityRevision)
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cursor_cancel":
    case "cursor_close":
    case "cursor_load_history":
      requireSession();
      if (
        !requiredString(frame.sourceDeviceId) ||
        !requiredString(frame.requestId)
      ) {
        throw new Error("E2E routing metadata is malformed");
      }
      return;
    case "cursor_set_config":
      requireSession();
      if (
        !requiredString(frame.sourceDeviceId) ||
        !requiredString(frame.requestId) ||
        !requiredString(frame.capabilityRevision)
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cursor_scm_request":
      requireSession();
      if (
        !requiredString(frame.sourceDeviceId) ||
        !requiredString(frame.requestId) ||
        !requiredString(frame.operation)
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cursor_get_file":
    case "cursor_file_stream_start":
      requireSession();
      if (
        !requiredString(frame.sourceDeviceId) ||
        !requiredString(frame.requestId)
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cursor_file_result":
    case "cursor_file_stream_begin":
    case "cursor_file_stream_chunk":
    case "cursor_file_stream_end":
    case "cursor_file_stream_error":
    case "cursor_scm_result":
    case "cursor_config_result":
    case "cursor_close_result":
      requireSession();
      if (
        !requiredString(frame.sourceDeviceId) ||
        !requiredString(frame.requestId)
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cursor_file_stream_ack":
    case "cursor_file_stream_cancel":
      requireSession();
      if (
        !requiredString(frame.sourceDeviceId) ||
        !requiredString(frame.requestId) ||
        (frame.type === "cursor_file_stream_ack" && !positiveInteger(frame.sequence))
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cc_snapshot":
      if (!Array.isArray(frame.sessions))
        throw new Error("E2E metadata schema is malformed");
      return;
    case "cc_transcript_result":
      requireSession();
      if (frame.sourceEpoch !== undefined && (typeof frame.sourceEpoch !== "string" || !/^[a-f0-9]{32}$/.test(frame.sourceEpoch))) throw new Error("E2E metadata schema is malformed");
      if (!requiredString(frame.requestId) || !Array.isArray(frame.entries)) {
        throw new Error("E2E metadata schema is malformed");
      }
      if (frame.parentHandle !== undefined) {
        if (!requiredString(frame.parentHandle)) throw new Error("E2E metadata schema is malformed");
        assertOwnership(frame.ownership);
        if (!Array.isArray(frame.subagents)) throw new Error("E2E metadata schema is malformed");
        for (const summary of frame.subagents) {
          if (!isRecord(summary)) throw new Error("E2E metadata schema is malformed");
          assertSubagentSummary(summary);
        }
      }
      return;
    case "cc_subagent_transcript_result":
      assertSubagentTranscriptResult(frame);
      return;
    case "cc_subagent_file_preview_result":
      assertSubagentFileFrame(frame);
      return;
    case "cc_event":
      requireSession();
      if (!requiredString(frame.kind) || !isRecord(frame.payload)) {
        throw new Error("E2E metadata schema is malformed");
      }
      if (frame.kind === "system_init") {
        assertOptionalType(frame.payload.e2eKeyReadyExpected, (value) => typeof value === "boolean");
      }
      return;
    case "cc_control_request":
      requireSession();
      if (!requiredString(frame.controlRequestId))
        throw new Error("E2E routing metadata is malformed");
      return;
    case "cc_term_hello":
      requireSession();
      if (
        !requiredString(frame.termId) ||
        !isRealisticPtyDimensions(frame.cols, frame.rows)
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cc_term_output":
    case "cc_term_prompt":
      requireSession();
      if (!requiredString(frame.termId))
        throw new Error("E2E routing metadata is malformed");
      return;
    case "cc_completion":
      requireSession();
      return;
    case "cc_send":
      requireSession();
      if (!requiredString(frame.requestId))
        throw new Error("E2E routing metadata is malformed");
      return;
    case "cc_interrupt":
      requireSession();
      if (!requiredString(frame.requestId))
        throw new Error("E2E routing metadata is malformed");
      return;
    case "cc_term_interrupt":
      requireSession();
      if (!requiredString(frame.requestId) || !requiredString(frame.termId) || !requiredString(frame.expectedTurnId))
        throw new Error("E2E routing metadata is malformed");
      return;
    case "cc_term_input":
      requireSession();
      if (!requiredString(frame.termId))
        throw new Error("E2E routing metadata is malformed");
      return;
    case "cc_answer":
    case "cc_deny":
      requireSession();
      if (!requiredString(frame.controlRequestId))
        throw new Error("E2E routing metadata is malformed");
      return;
    case "codex_queue_edit":
      requireSession();
      if (!requiredString(frame.itemId))
        throw new Error("E2E routing metadata is malformed");
      return;
    case "codex_steer_live":
      requireSession();
      return;
    case "cc_term_prompt_answer":
    case "cc_ask_user_answer":
      requireSession();
      if (!requiredString(frame.termId) || !requiredString(frame.promptId)) {
        throw new Error("E2E routing metadata is malformed");
      }
      return;
    case "cc_term_start":
      requireSession();
      if (!requiredString(frame.termId))
        throw new Error("E2E routing metadata is malformed");
      if (!isRealisticPtyDimensions(frame.cols, frame.rows)) {
        throw new Error("E2E metadata schema is malformed");
      }
      assertOptionalType(
        frame.announceAsNew,
        (value) => typeof value === "boolean",
      );
      if (
        frame.e2eBootstrapVersion !== undefined ||
        frame.keyEpoch !== undefined ||
        frame.wrappedCek !== undefined ||
        frame.preferredMachineId !== undefined
      ) {
        if (
          frame.e2eBootstrapVersion !== 1 ||
          !Number.isSafeInteger(frame.keyEpoch) ||
          Number(frame.keyEpoch) <= 0 ||
          !requiredString(frame.wrappedCek) ||
          !String(frame.wrappedCek).startsWith("wrap:v1:") ||
          !requiredString(frame.preferredMachineId)
        ) {
          throw new Error("E2E metadata schema is malformed");
        }
      }
      return;
    case "codex_settings_request":
    case "codex_settings_result":
      requireSession();
      if (!requiredString(frame.requestId) || (frame.action !== "read" && frame.action !== "update"))
        throw new Error("E2E settings metadata malformed");
      return;
    case "codex_goal_request":
    case "codex_goal_result":
      requireSession();
      if (!requiredString(frame.requestId) || !isCodexGoalAction(frame.action))
        throw new Error("E2E goal metadata malformed");
      return;
    case "cc_attach":
    case "cc_set_model":
      requireSession();
      return;
    case "codex_patch_action":
    case "codex_patch_action_result":
      requireSession();
      if (
        !requiredString(frame.requestId) ||
        !requiredString(frame.itemId) ||
        !requiredString(frame.fingerprint) ||
        (frame.action !== "undo" && frame.action !== "reapply")
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      if (
        frame.type === "codex_patch_action_result" &&
        (!["success", "unavailable", "conflict", "failed"].includes(
          String(frame.status),
        ) ||
          !Array.isArray(frame.paths))
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
  }
}

const PROTECTED_RPC_REJECTION = "e2e_protected_session_required";

function assertSafeRejectionResult(frame: JsonRecord): void {
  if (
    !requiredString(frame.requestId) ||
    frame.error !== PROTECTED_RPC_REJECTION
  ) {
    throw new Error("E2E sensitive response requires a protected session");
  }
  if (frame.type === "cc_dir_result") {
    if (
      frame.path !== "" ||
      frame.parent !== "" ||
      !Array.isArray(frame.entries) ||
      frame.entries.length !== 0
    ) {
      throw new Error("E2E sensitive response requires a protected session");
    }
  } else if (frame.type === "cc_file_result") {
    if (
      frame.path !== "" ||
      frame.resolvedPath !== "" ||
      frame.name !== "" ||
      frame.kind !== "unsupported" ||
      frame.mimeType !== "application/octet-stream" ||
      frame.sizeBytes !== 0 ||
      frame.mtimeMs !== 0 ||
      frame.truncated !== false
    ) {
      throw new Error("E2E sensitive response requires a protected session");
    }
  } else if (frame.type === "cc_skills_result") {
    if (
      !Array.isArray(frame.skills) ||
      frame.skills.length !== 0 ||
      !Array.isArray(frame.commands) ||
      frame.commands.length !== 0
    ) {
      throw new Error("E2E sensitive response requires a protected session");
    }
  }
}

function assertOwnership(value: unknown): void {
  if (!isRecord(value)) throw new Error("E2E metadata schema is malformed");
  assertRecordFields(value, OWNERSHIP_FIELDS);
  if (
    !requiredString(value.uid) ||
    !requiredString(value.bridgeId) ||
    !nonNegativeInteger(value.epoch)
  ) {
    throw new Error("E2E metadata schema is malformed");
  }
}

function assertSubagentRouting(frame: JsonRecord): void {
  if (
    !requiredString(frame.sessionId) ||
    !requiredString(frame.requestId) ||
    !requiredString(frame.parentHandle) ||
    !requiredString(frame.childHandle) ||
    !requiredString(frame.cardAnchor)
  ) {
    throw new Error("E2E metadata schema is malformed");
  }
  assertOwnership(frame.ownership);
}

function assertSubagentMetadataFrame(frame: JsonRecord): void {
  const statuses = new Set(["running", "completed", "failed", "killed", "cancelled"]);
  if (!requiredString(frame.sessionId)) throw new Error("E2E metadata schema is malformed");
  assertOwnership(frame.ownership);
  if (frame.type === "cc_ownership_fence_changed") return;
  if (
    !requiredString(frame.parentHandle) ||
    !requiredString(frame.childHandle) ||
    !requiredString(frame.cardAnchor) ||
    !requiredString(frame.toolUseId) ||
    !nonNegativeInteger(frame.resetEpoch) ||
    !requiredString(frame.generation) ||
    !nonNegativeInteger(frame.revision) ||
    !statuses.has(String(frame.status))
  ) {
    throw new Error("E2E metadata schema is malformed");
  }
  assertOptionalType(frame.authoritativeReset, (value) => typeof value === "boolean");
}

function assertSubagentSummary(value: JsonRecord): void {
  const statuses = new Set(["running", "completed", "failed", "killed", "cancelled"]);
  const failureCodes = new Set([
    "agent_failed", "agent_killed", "agent_cancelled",
    "subagent_identity_conflict", "subagent_clone_ambiguous",
    "workspace_removed", "detail_unavailable",
  ]);
  const nextActions = new Set([
    "open_detail", "retry", "wait_for_mac", "return_to_parent",
    "reopen_workspace",
  ]);
  if (
    !requiredString(value.parentHandle) ||
    !requiredString(value.parentSessionId) ||
    !requiredString(value.toolUseId) ||
    !nonNegativeInteger(value.toolUsePlacementIndex) ||
    !requiredString(value.cardAnchor) ||
    (value.identityState !== "pending" && value.identityState !== "authoritative") ||
    !statuses.has(String(value.status)) ||
    typeof value.detailAvailable !== "boolean"
  ) {
    throw new Error("E2E metadata schema is malformed");
  }
  for (const field of ["childHandle", "agentId", "parentAgentId", "agentType", "generation", "failureSummary", "startedAt", "updatedAt", "endedAt"]) {
    assertOptionalType(value[field], requiredString);
  }
  for (const field of ["resultOnlyPlacementIndex", "resetEpoch", "revision"]) {
    assertOptionalType(value[field], nonNegativeInteger);
  }
  assertOptionalType(value.failureCode, (candidate) =>
    typeof candidate === "string" && failureCodes.has(candidate));
  assertOptionalType(value.nextAction, (candidate) =>
    typeof candidate === "string" && nextActions.has(candidate));

  const authoritativeFields = ["childHandle", "resetEpoch", "generation", "revision"];
  if (value.identityState === "pending") {
    if (
      value.detailAvailable !== false ||
      authoritativeFields.some((field) => value[field] !== undefined)
    ) {
      throw new Error("E2E metadata schema is malformed");
    }
  } else if (
    !requiredString(value.childHandle) ||
    !nonNegativeInteger(value.resetEpoch) ||
    !requiredString(value.generation) ||
    !nonNegativeInteger(value.revision)
  ) {
    throw new Error("E2E metadata schema is malformed");
  }

  const failureCode = typeof value.failureCode === "string"
    ? value.failureCode
    : undefined;
  const lifecycleStatus = failureCode === undefined
    ? undefined
    : SUBAGENT_LIFECYCLE_STATUS_BY_FAILURE_CODE.get(failureCode);
  const detailFailure = failureCode !== undefined &&
    SUBAGENT_DETAIL_FAILURE_CODES.has(failureCode);
  if (
    (value.status === "running" &&
      (value.endedAt !== undefined || value.failureSummary !== undefined)) ||
    (value.status === "completed" && value.failureSummary !== undefined) ||
    (lifecycleStatus !== undefined && value.status !== lifecycleStatus) ||
    (detailFailure &&
      (value.detailAvailable !== false || value.nextAction === undefined)) ||
    (value.failureSummary !== undefined && value.failureCode === undefined) ||
    (value.nextAction !== undefined && value.failureCode === undefined)
  ) {
    throw new Error("E2E metadata schema is malformed");
  }
}

function assertSubagentTranscriptResult(frame: JsonRecord): void {
  assertSubagentRouting(frame);
  if (
    !requiredString(frame.toolUseId) ||
    !nonNegativeInteger(frame.resetEpoch) ||
    !requiredString(frame.generation) ||
    !nonNegativeInteger(frame.revision) ||
    typeof frame.authoritativeReset !== "boolean" ||
    !nonNegativeInteger(frame.startIndex) ||
    !nonNegativeInteger(frame.total) ||
    !Array.isArray(frame.entries)
  ) {
    throw new Error("E2E metadata schema is malformed");
  }
  assertOptionalType(frame.failureSummary, requiredString);
  assertOptionalType(frame.error, requiredString);
}

const SUBAGENT_ROUTING_ERRORS = new Set([
  "unknown_parent_handle",
  "parent_identity_conflict",
  "unknown_child_handle",
  "subagent_identity_conflict",
  "subagent_entry_conflict",
  "entry_path_mismatch",
  "relative_path_context_missing",
  "workspace_removed",
  "file_access_denied",
  "file_not_found",
  "file_changed",
  "unsupported_file_type",
  "subagent_identity_pending",
  "subagent_clone_ambiguous",
  "same_epoch_different_generation",
  "detail_unavailable",
]);

function assertSubagentFileFrame(frame: JsonRecord): void {
  assertSubagentRouting(frame);
  if (!requiredString(frame.toolUseId)) {
    throw new Error("E2E metadata schema is malformed");
  }
  for (const field of ["resetEpoch", "absoluteIndex", "pathOrdinal"]) {
    if (!nonNegativeInteger(frame[field])) throw new Error("E2E metadata schema is malformed");
  }
  if (!requiredString(frame.generation) || !requiredString(frame.entryIdentity)) {
    throw new Error("E2E metadata schema is malformed");
  }
  if (frame.type === "cc_get_subagent_file_preview") return;
  if (typeof frame.ok !== "boolean") throw new Error("E2E metadata schema is malformed");
  for (const field of ["name", "kind", "mimeType", "error"]) {
    assertOptionalType(frame[field], requiredString);
  }
  assertOptionalType(
    frame.routingError,
    (value) => typeof value === "string" && SUBAGENT_ROUTING_ERRORS.has(value),
  );
  assertOptionalType(frame.text, filePreviewText);
  assertOptionalType(frame.contentBase64, filePreviewBase64);
  for (const field of ["sizeBytes", "lineStart"]) {
    assertOptionalType(frame[field], nonNegativeInteger);
  }
  assertOptionalType(frame.truncated, (value) => typeof value === "boolean");
}

const CODEX_WINDOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function assertCodexWindowIds(value: unknown, max: number): void {
  if (
    !Array.isArray(value) ||
    value.length > max ||
    !value.every((id) => typeof id === "string" && CODEX_WINDOW_ID_RE.test(id))
  ) {
    throw new Error("E2E metadata schema is malformed");
  }
}

/** Phone window request relayed by Cloud: page count and thread ids only. */
function assertCodexWindowRequest(value: unknown): void {
  assertRecordFields(value, ["pages", "includeIds", "requester"]);
  const record = value as JsonRecord;
  if (
    record.requester !== undefined &&
    !(typeof record.requester === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(record.requester))
  ) {
    throw new Error("E2E metadata schema is malformed");
  }
  if (
    record.pages !== undefined &&
    !(Number.isInteger(record.pages) && (record.pages as number) >= 1 && (record.pages as number) <= 100)
  ) {
    throw new Error("E2E metadata schema is malformed");
  }
  if (record.includeIds !== undefined) assertCodexWindowIds(record.includeIds, 32);
}

/** Window metadata is plaintext by design: counts, booleans and thread ids,
 * which already travel as plaintext routing metadata on every frame. */
function assertCodexSidebarWindow(value: unknown): void {
  assertRecordFields(value, [
    "version", "pages", "maxPages", "pageSize", "hasMore", "hasMoreActive",
    "hasMoreArchived", "found", "missing",
  ]);
  const record = value as JsonRecord;
  for (const key of ["version", "pages", "maxPages", "pageSize"]) {
    if (!positiveInteger(record[key])) throw new Error("E2E metadata schema is malformed");
  }
  for (const key of ["hasMore", "hasMoreActive", "hasMoreArchived"]) {
    if (typeof record[key] !== "boolean") throw new Error("E2E metadata schema is malformed");
  }
  assertCodexWindowIds(record.found, 128);
  assertCodexWindowIds(record.missing, 128);
}

function assertMetadataTypes(frame: JsonRecord): void {
  switch (frame.type) {
    case "cc_get_subagent_transcript":
      assertSubagentRouting(frame);
      if (!requiredString(frame.toolUseId)) throw new Error("E2E metadata schema is malformed");
      for (const key of ["knownResetEpoch", "fromIndex"]) {
        if (frame[key] !== undefined && !nonNegativeInteger(frame[key])) {
          throw new Error("E2E metadata schema is malformed");
        }
      }
      assertOptionalType(frame.knownGeneration, requiredString);
      return;
    case "cc_get_subagent_file_preview":
      assertSubagentFileFrame(frame);
      return;
    case "cc_transcript_ack":
      if (!requiredString(frame.requestId) || !requiredString(frame.sessionId)) {
        throw new Error("E2E metadata schema is malformed");
      }
      if (frame.parentHandle !== undefined) {
        if (!requiredString(frame.parentHandle)) throw new Error("E2E metadata schema is malformed");
        assertOwnership(frame.ownership);
      }
      assertOptionalType(frame.childHandle, requiredString);
      assertOptionalType(frame.cardAnchor, requiredString);
      return;
    case "cc_subagent_changed":
    case "cc_ownership_fence_changed":
      assertSubagentMetadataFrame(frame);
      return;
    case "cc_subagent_file_preview_result":
      assertSubagentFileFrame(frame);
      return;
    case "cc_usage_result":
      assertUsageResult(frame);
      return;
    case "cc_model_info_result":
      assertModelInfoResult(frame);
      return;
    case "cc_dir_result":
    case "cc_skills_result":
      assertSafeRejectionResult(frame);
      return;
    case "cc_file_result":
      if (!requiredString(frame.sessionId)) {
        assertSafeRejectionResult(frame);
        return;
      }
      if (
        !requiredString(frame.requestId) ||
        typeof frame.path !== "string" ||
        typeof frame.resolvedPath !== "string" ||
        typeof frame.name !== "string" ||
        !requiredString(frame.kind) ||
        !requiredString(frame.mimeType) ||
        !nonNegativeInteger(frame.sizeBytes) ||
        typeof frame.mtimeMs !== "number" ||
        !Number.isFinite(frame.mtimeMs) ||
        (frame.entries !== undefined && !Array.isArray(frame.entries))
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cc_file_stream_ack":
      if (
        !requiredString(frame.requestId) ||
        !nonNegativeInteger(frame.sequence)
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cc_file_stream_cancel":
      if (!requiredString(frame.requestId)) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cc_file_stream_end":
      if (
        !requiredString(frame.requestId) ||
        !nonNegativeInteger(frame.bytesSent)
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cc_file_stream_error":
      if (!requiredString(frame.requestId) || !requiredString(frame.error)) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cc_get_usage":
    case "cc_get_model_info":
    case "cc_refresh_sessions":
      if (!requiredString(frame.requestId))
        throw new Error("E2E metadata schema is malformed");
      if (frame.type === "cc_refresh_sessions" && frame.codexWindow !== undefined) {
        assertCodexWindowRequest(frame.codexWindow);
      }
      return;
    case "codex_sidebar_window":
      assertOptionalType(frame.requestId, requiredString);
      assertCodexSidebarWindow(frame.window);
      return;
    case "cc_get_transcript":
      if (frame.historyFormat !== undefined && frame.historyFormat !== 1) throw new Error("E2E metadata schema is malformed");
      if (frame.expectedSourceEpoch !== undefined && (frame.historyFormat !== 1 || typeof frame.expectedSourceEpoch !== "string" || !/^[a-f0-9]{32}$/.test(frame.expectedSourceEpoch))) throw new Error("E2E metadata schema is malformed");
      if (
        !requiredString(frame.requestId) ||
        !requiredString(frame.sessionId)
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      if (frame.parentHandle !== undefined) {
        if (!requiredString(frame.parentHandle)) {
          throw new Error("E2E metadata schema is malformed");
        }
        assertOwnership(frame.ownership);
      } else if (frame.ownership !== undefined) {
        throw new Error("E2E metadata schema is malformed");
      }
      if (frame.preferTail !== undefined && typeof frame.preferTail !== "boolean") {
        throw new Error("E2E metadata schema is malformed");
      }
      for (const key of ["maxBytes", "tailTurns", "tail", "fromIndex", "limit"]) {
        if (frame[key] !== undefined && !nonNegativeInteger(frame[key])) {
          throw new Error("E2E metadata schema is malformed");
        }
      }
      return;
    case "cc_term_resize":
      if (
        !requiredString(frame.termId) ||
        !isRealisticPtyDimensions(frame.cols, frame.rows)
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cc_term_refresh":
    case "cc_term_stop":
      if (!requiredString(frame.termId))
        throw new Error("E2E metadata schema is malformed");
      return;
    case "cc_detach":
    case "cc_watch":
    case "cc_unwatch":
    case "cc_watch_start":
    case "cc_watch_stop":
    case "codex_queue_close":
      if (!requiredString(frame.sessionId))
        throw new Error("E2E metadata schema is malformed");
      return;
    case "cc_control_cancel":
      if (
        !requiredString(frame.sessionId) ||
        !requiredString(frame.controlRequestId)
      ) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "codex_queue_delete":
    case "codex_queue_steer":
      if (!requiredString(frame.sessionId) || !requiredString(frame.itemId)) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cc_term_bye":
      if (!requiredString(frame.termId))
        throw new Error("E2E metadata schema is malformed");
      return;
    case "cc_term_prompt_gone":
      if (!requiredString(frame.termId) || !requiredString(frame.promptId)) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    case "cc_hello":
      if (!requiredString(frame.host) || !requiredString(frame.version)) {
        throw new Error("E2E metadata schema is malformed");
      }
      return;
    default:
      return;
  }
}

function isSensitiveFamily(type: string): boolean {
  return /^(cc_|codex_|cursor_|kimi_|pi_|opencode_|dsh_|tool_|term_|selfhost_grok_)/.test(type);
}

// Validate protected objects only on the plaintext side of the codec.
function assertDispatchFields(frame: JsonRecord): void {
  const request = frame.type === "cc_send" || frame.type === "cc_create_turn";
  const receipt = frame.type === "cc_event" && (frame.kind === "send_receipt" || frame.kind === "create_turn_receipt");
  if (!request && !receipt) return;
  const data = request ? frame : frame.payload;
  const valid = (condition: boolean) => {
    if (!condition) throw new Error("E2E dispatch schema is malformed");
  };
  if (!isRecord(data)) throw new Error("E2E dispatch payload required");
  const nullable = (v: unknown) => v === null || requiredString(v);
  assertOptionalType(data.operationId, requiredString);
  assertOptionalType(data.dispatchId, requiredString);
  assertOptionalType(data.queueTicket, nullable);
  assertOptionalType(data.dispatchAdmittedSeq, positiveInteger);
  if (request) {
    assertOptionalType(data.idleOnly, v => typeof v === "boolean");
    const pre = data.admissionPrecondition;
    if (pre === undefined) return;
    if (!isRecord(pre)) throw new Error("E2E admission required");
    assertRecordFields(pre, ["idleOnly", "expectedMatterRevision", "expectedAuthorizationRevision",
      "expectedBudgetGeneration", "expectedReservationId", "approvalGrant", "leaseToken"]);
    valid(typeof pre.idleOnly === "boolean" && requiredString(pre.expectedReservationId) &&
      [pre.expectedMatterRevision, pre.expectedAuthorizationRevision, pre.expectedBudgetGeneration].every(nonNegativeInteger));
    assertOptionalType(pre.leaseToken, requiredString);
    const grant = pre.approvalGrant;
    if (grant === null) return;
    if (!isRecord(grant)) throw new Error("E2E malformed grant");
    assertRecordFields(grant, ["grantKind", "grantId", "accountScope", "operationId", "matterId", "matterRevision",
      "authorizationRevision", "allowedScope", "grantedAt", "expiresAt", "grantedBy"]);
    valid(grant.grantKind === "step_execution" && [grant.grantId, grant.operationId, grant.matterId].every(requiredString)
      && nullable(grant.accountScope) && [grant.matterRevision, grant.authorizationRevision, grant.grantedAt].every(nonNegativeInteger)
      && (grant.expiresAt === null || nonNegativeInteger(grant.expiresAt)) && Array.isArray(grant.allowedScope)
      && grant.allowedScope.every(requiredString) && (grant.grantedBy === "user" || grant.grantedBy === "policy_auto"));
    return;
  }
  for (const field of ["nativeAccountScope", "nativeComputerId", "nativeSessionId", "nativeTurnId", "nativeEngine", "deliveryId"])
    assertOptionalType(data[field], nullable);
  for (const field of ["nativeAccountScopePresent", "lateDeliveredAfterCancel"])
    assertOptionalType(data[field], v => typeof v === "boolean");
  assertOptionalType(data.transportStatus, v => ["acked", "queued", "busy", "waiting_user", "revoked",
    "cancelled", "lease_conflict", "target_unavailable", "uncertain"].some(s => s === v));
  const acceptance = data.handoffAcceptance;
  if (acceptance == null) return;
  if (!isRecord(acceptance) || !isRecord(acceptance.acceptedBy)) throw new Error("E2E malformed acceptance");
  const ref = acceptance.acceptedBy;
  assertRecordFields(acceptance, ["handoffId", "matterId", "acknowledgedRevision", "acceptedBy", "operationId", "acceptedAt"]);
  assertRecordFields(ref, ["accountScope", "computerId", "engine", "sessionId"]);
  valid([acceptance.handoffId, acceptance.matterId, acceptance.operationId, ref.computerId, ref.engine, ref.sessionId].every(requiredString)
    && nullable(ref.accountScope) && [acceptance.acknowledgedRevision, acceptance.acceptedAt].every(nonNegativeInteger));
}

function assertClassified(
  frame: JsonRecord,
  matchedRules: readonly ProtectedFieldRule[],
): void {
  const type = frameType(frame);
  if (!isSensitiveFamily(type)) return;
  assertRoutingTypes(frame);
  const knownFrame =
    matchedRules.length > 0 || AUDITED_METADATA_FRAME_TYPES.has(type);
  const knownEvent =
    (type === "cc_event" || type === "cursor_event") &&
    typeof frame.kind === "string" &&
    (matchedRules.length > 0 || AUDITED_METADATA_EVENT_KINDS.has(frame.kind));
  if (!knownFrame && !knownEvent) {
    throw new Error("E2E unclassified sensitive frame");
  }

  const allowedFrameFields = FRAME_FIELDS[type];
  if (allowedFrameFields) {
    const allowed = new Set(allowedFrameFields);
    for (const key of Object.keys(frame)) {
      if (!allowed.has(key) && !E2E_TRANSPORT_FIELDS.has(key)) {
        throw new Error("E2E unclassified sensitive frame");
      }
    }
  }
  if (type === "cc_event" && typeof frame.kind === "string") {
    const payload = frame.payload;
    const allowedPayloadFields = EVENT_PAYLOAD_FIELDS[frame.kind];
    if (!isRecord(payload) || !allowedPayloadFields) {
      if (payload !== undefined)
        throw new Error("E2E unclassified sensitive frame");
      return;
    }
    const allowed = new Set(allowedPayloadFields);
    for (const key of Object.keys(payload)) {
      if (!allowed.has(key)) {
        throw new Error("E2E unclassified sensitive frame");
      }
    }
  }
  assertNestedClassified(frame);
  assertMetadataTypes(frame);
  assertMetadataEventTypes(frame);
  assertProtectedFrameTypes(frame);
}

function encodeProtected(value: unknown, encoding: "text" | "json"): string {
  if (encoding === "text") {
    if (typeof value !== "string")
      throw new Error("E2E protected text is malformed");
    return value;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("E2E protected JSON is malformed");
  return encoded;
}

function decodeProtected(value: string, encoding: "text" | "json"): unknown {
  if (encoding === "text") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("E2E protected JSON is malformed");
  }
}

function positiveRevision(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) > 0
    ? Number(value)
    : null;
}

const AAD_IDENTITY_FIELDS = [
  "termId",
  "requestId",
  "controlRequestId",
  "promptId",
  "itemId",
] as const;

function pushRoutingIdentity(
  out: Array<readonly [string, string]>,
  key: string,
  value: unknown,
): void {
  if (typeof value === "string" && value.length > 0) out.push([key, value]);
}

function collectScopeRoutingIdentities(
  out: Array<readonly [string, string]>,
  scope: unknown,
  prefix: string,
): void {
  if (!isRecord(scope)) return;
  pushRoutingIdentity(out, `${prefix}.sourceDeviceId`, scope.sourceDeviceId);
  pushRoutingIdentity(out, `${prefix}.nextingAccountId`, scope.nextingAccountId);
  pushRoutingIdentity(out, `${prefix}.codexAccountBinding`, scope.codexAccountBinding);
  pushRoutingIdentity(out, `${prefix}.threadId`, scope.threadId);
}

function observerRoutingIdentities(
  frame: Readonly<JsonRecord>,
): Array<readonly [string, string]> {
  if (frame.type !== "cc_event" || !OBSERVER_EVENT_KINDS.has(String(frame.kind))) {
    return [];
  }
  const payload = isRecord(frame.payload) ? frame.payload : {};
  const out: Array<readonly [string, string]> = [];
  collectScopeRoutingIdentities(out, payload.scope, "scope");
  collectScopeRoutingIdentities(out, payload.sourceScope, "sourceScope");
  pushRoutingIdentity(out, "childId", payload.childId);
  pushRoutingIdentity(out, "resourceId", payload.resourceId);
  for (const key of ["entities", "upserts"] as const) {
    const items = payload[key];
    if (!Array.isArray(items)) continue;
    items.forEach((item, index) => {
      if (!isRecord(item)) return;
      pushRoutingIdentity(out, `${key}.${index}.childId`, item.childId);
    });
  }
  const refs = payload.resourceRefs;
  if (Array.isArray(refs)) {
    refs.forEach((item, index) => {
      if (!isRecord(item)) return;
      pushRoutingIdentity(out, `resourceRefs.${index}.resourceId`, item.resourceId);
      collectScopeRoutingIdentities(
        out,
        item.sourceScope,
        `resourceRefs.${index}.sourceScope`,
      );
    });
  }
  out.sort(([left], [right]) => left.localeCompare(right));
  return out;
}

function concreteProtectedPaths(
  frame: JsonRecord,
): Map<string, ProtectedFieldRule> {
  const paths = new Map<string, ProtectedFieldRule>();
  const rules = [
    ...rulesFor(frame, OUTBOUND_PROTECTED_FIELD_RULES),
    ...rulesFor(frame, INBOUND_PROTECTED_FIELD_RULES),
  ];
  for (const rule of rules) {
    for (const path of expandPath(frame, rule.path)) {
      if (!hasOwnPath(frame, path) || readPath(frame, path) === undefined)
        continue;
      paths.set(JSON.stringify(path), rule);
    }
  }
  return paths;
}

function canonicalFrameValue(
  value: unknown,
  protectedPaths: ReadonlyMap<string, ProtectedFieldRule>,
  path: readonly (string | number)[],
  active: Set<object>,
): unknown {
  const rule = protectedPaths.get(JSON.stringify(path));
  if (rule) {
    return { [PROTECTED_PATH_MARKER]: { encoding: rule.encoding, path } };
  }
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new Error("E2E canonical frame is malformed");
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== "object")
    throw new Error("E2E canonical frame is malformed");
  if (active.has(value)) throw new Error("E2E canonical frame is malformed");
  active.add(value);
  try {
    if (Array.isArray(value)) {
      assertCanonicalArrayShape(value);
      return value.map((item, index) =>
        canonicalFrameValue(item, protectedPaths, [...path, index], active),
      );
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error("E2E canonical frame is malformed");
    }
    if (Reflect.ownKeys(value).some((key) => typeof key === "symbol")) {
      throw new Error("E2E canonical frame is malformed");
    }
    const output = Object.create(null) as JsonRecord;
    for (const key of Object.keys(value as JsonRecord).sort()) {
      if (path.length === 0 && key === "e2eFrameProof") continue;
      output[key] = canonicalFrameValue(
        (value as JsonRecord)[key],
        protectedPaths,
        [...path, key],
        active,
      );
    }
    return output;
  } finally {
    active.delete(value);
  }
}

function assertCanonicalArrayShape(value: readonly unknown[]): void {
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== value.length + 1) {
    throw new Error("E2E canonical frame is malformed");
  }
  let indexes = 0;
  for (const key of ownKeys) {
    if (key === "length") continue;
    if (typeof key !== "string") {
      throw new Error("E2E canonical frame is malformed");
    }
    const index = Number(key);
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= value.length ||
      String(index) !== key
    ) {
      throw new Error("E2E canonical frame is malformed");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      throw new Error("E2E canonical frame is malformed");
    }
    indexes += 1;
  }
  if (indexes !== value.length) {
    throw new Error("E2E canonical frame is malformed");
  }
}

function assertValidUnicodeScalarString(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new Error("E2E canonical frame is malformed");
      }
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new Error("E2E canonical frame is malformed");
    }
  }
}

/** RFC 8785/JCS serialization over an already classified JSON value. */
function serializeCanonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") {
    assertValidUnicodeScalarString(value);
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new Error("E2E canonical frame is malformed");
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeCanonicalJson(item)).join(",")}]`;
  }
  if (!isRecord(value)) throw new Error("E2E canonical frame is malformed");
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((key) => {
      assertValidUnicodeScalarString(key);
      return `${JSON.stringify(key)}:${serializeCanonicalJson(value[key])}`;
    })
    .join(",")}}`;
}

/**
 * Canonical semantic manifest for E2E v2. Protected bodies are represented by
 * typed, concrete-path markers; every other field and array position is bound
 * exactly. The proof itself is the sole excluded field.
 */
export function e2eFrameManifestV2(frame: Readonly<JsonRecord>): string {
  try {
    return serializeCanonicalJson(
      canonicalFrameValue(
        frame,
        concreteProtectedPaths(frame as JsonRecord),
        [],
        new Set<object>(),
      ),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "E2E canonical frame is malformed"
    )
      throw error;
    throw new Error("E2E canonical frame is malformed");
  }
}

function keyRevisionForSession(
  frame: Readonly<JsonRecord>,
  sessionId: string,
): unknown {
  if (!isSnapshotFrame(frame)) return frame.e2eKeyRevision;
  const sessions = Array.isArray(frame.sessions) ? frame.sessions : [];
  const session = sessions.find(
    (candidate) => isRecord(candidate) && candidate.sessionId === sessionId,
  );
  return isRecord(session) ? session.e2eKeyRevision : null;
}

/** Fixed-plaintext AEAD proof AAD shared with phone clients. A caller opening
 * many envelopes of one unchanged frame may pass `e2eFrameManifestV2(frame)`
 * once; recomputing it per session is quadratic for a large snapshot. */
export function e2eFrameProofAADv2(
  frame: Readonly<JsonRecord>,
  sessionId: string,
  manifest?: string,
): string {
  return frameProofAAD(frame, sessionId, manifest);
}

function frameProofAAD(
  frame: Readonly<JsonRecord>,
  sessionId: string,
  manifest?: string,
): string {
  const revision = keyRevisionForSession(frame, sessionId);
  if (!positiveInteger(revision)) throw new Error("E2E key revision required");
  if (!nonNegativeInteger(frame.e2ePeerRevision))
    throw new Error("E2E peer revision required");
  return jsonArrayEndingWithManifest([
    "nexting-e2e-frame-proof",
    2,
    sessionId,
    revision,
  ], manifest ?? e2eFrameManifestV2(frame));
}

let escapedManifest: { manifest: string; json: string } | undefined;
/** Byte-identical to `JSON.stringify([...prefix, manifest])`. A snapshot seals
 * one envelope per session field with the same large manifest; escape it once
 * per frame instead of once per envelope. */
function jsonArrayEndingWithManifest(prefix: readonly unknown[], manifest: string): string {
  if (escapedManifest?.manifest !== manifest) escapedManifest = { manifest, json: JSON.stringify(manifest) };
  return `${JSON.stringify(prefix).slice(0, -1)},${escapedManifest.json}]`;
}

/**
 * Canonical E2E AAD v2 contract shared with phone clients. JSON arrays avoid
 * delimiter ambiguity. Every envelope is bound to the exact frame, concrete
 * field path (including array indexes), and all present control/routing ids.
 */
export function e2eAADv2(
  frame: Readonly<JsonRecord>,
  path: readonly (string | number)[],
  sessionId: string,
  manifest?: string,
): string {
  return fieldAAD(frame, path, sessionId, manifest);
}

function fieldAAD(
  frame: Readonly<JsonRecord>,
  path: readonly (string | number)[],
  sessionId: string,
  manifest?: string,
): string {
  const effectiveKeyRevision =
    isSnapshotFrame(frame) &&
    path[0] === "sessions" &&
    typeof path[1] === "number"
      ? (readPath(frame, ["sessions", path[1], "e2eKeyRevision"]) ?? null)
      : (frame.e2eKeyRevision ?? null);
  if (!positiveInteger(effectiveKeyRevision)) {
    throw new Error("E2E key revision required");
  }
  if (!nonNegativeInteger(frame.e2ePeerRevision)) {
    throw new Error("E2E peer revision required");
  }
  const identities = [
    ...AAD_IDENTITY_FIELDS.flatMap((key) =>
      typeof frame[key] === "string" ? [[key, frame[key]] as const] : [],
    ),
    ...observerRoutingIdentities(frame),
  ];
  return jsonArrayEndingWithManifest([
    "nexting-e2e-aad",
    2,
    frame.e2eFrameId,
    frame.e2eSenderDeviceId,
    frame.e2eSequence,
    sessionId,
    effectiveKeyRevision,
    frame.e2ePeerRevision ?? null,
    frame.type,
    typeof frame.kind === "string" ? frame.kind : null,
    path,
    identities,
  ], manifest ?? e2eFrameManifestV2(frame));
}

const AUTHENTICATED_INTENT_TYPES = new Set([
  "cursor_cancel",
  "cc_control_cancel",
  "cc_detach",
  "cc_term_refresh",
  "cc_term_resize",
  "cc_term_stop",
  "codex_queue_close",
  "codex_queue_delete",
  "codex_queue_steer",
  "codex_patch_action",
]);

const SERVER_AUDITED_INBOUND_TYPES = new Set([
  "cc_get_model_info",
  "cc_get_transcript",
  "cc_get_usage",
  "cc_refresh_sessions",
  "cc_unwatch",
  "cc_watch",
  "cc_watch_start",
  "cc_watch_stop",
  "codex_session_mutation",
]);

function assertAuthenticatedIntent(frame: JsonRecord): void {
  if (!AUTHENTICATED_INTENT_TYPES.has(frameType(frame))) return;
  if (frame.intent !== frame.type) {
    throw new Error("E2E authenticated intent mismatch");
  }
}

export function protectedFrameNames(): readonly string[] {
  return Array.from(
    new Set([
      ...[
        ...OUTBOUND_PROTECTED_FIELD_RULES,
        ...INBOUND_PROTECTED_FIELD_RULES,
      ].map((rawRule) => {
        const rule: ProtectedFieldRule = rawRule;
        return rule.kind ? `${rule.type}:${rule.kind}` : rule.type;
      }),
      ...Array.from(AUDITED_METADATA_EVENT_KINDS, (kind) => `cc_event:${kind}`),
      ...PROOF_ONLY_FRAME_TYPES,
      ...PROOF_ONLY_INBOUND_FRAME_TYPES,
    ]),
  ).sort();
}

/** Pure wire-schema view for non-Node endpoints. Keep field classification and
 * canonical AAD in one source; callers supply their platform's AEAD and key
 * storage. This does not decrypt, authorize, or advance replay state. */
export function protectedFieldLocations(
  frame: Readonly<JsonRecord>,
  direction: "to-bridge" | "from-bridge",
): Array<{ path: readonly (string | number)[]; sessionId: string; encoding: "text" | "json"; aadTag: string }> {
  const rules = rulesFor(frame, direction === "to-bridge"
    ? INBOUND_PROTECTED_FIELD_RULES : OUTBOUND_PROTECTED_FIELD_RULES);
  return rules.flatMap(rule => expandPath(frame, rule.path).flatMap(path => {
    const value = readPath(frame, path);
    if (value === undefined || value === null) return [];
    const sessionId = sessionIdForPath(frame, path);
    if (!sessionId) throw new Error("E2E sessionId required");
    return [{ path, sessionId, encoding: rule.encoding, aadTag: rule.aadTag }];
  }));
}

export function outboundProtectionSessionIds(frame: unknown): string[] {
  if (!isRecord(frame)) return [];
  const ids = new Set<string>();
  for (const rule of rulesFor(frame, OUTBOUND_PROTECTED_FIELD_RULES)) {
    for (const path of expandPath(frame, rule.path)) {
      if (readPath(frame, path) === undefined) continue;
      const sessionId = sessionIdForPath(frame, path);
      if (sessionId) ids.add(sessionId);
    }
  }
  if (
    !isSnapshotFrame(frame) &&
    isProtectedOutboundFrame(frame) &&
    typeof frame.sessionId === "string" &&
    frame.sessionId.length > 0
  ) {
    ids.add(frame.sessionId);
  }
  return Array.from(ids);
}

export function isProtectedOutboundFrame(frame: unknown): boolean {
  return (
    isRecord(frame) &&
    (rulesFor(frame, OUTBOUND_PROTECTED_FIELD_RULES).length > 0 ||
      PROOF_ONLY_FRAME_TYPES.has(frameType(frame)) ||
      (frame.type === "cc_event" &&
        typeof frame.kind === "string" &&
        AUDITED_METADATA_EVENT_KINDS.has(frame.kind)))
  );
}

function requiresInboundFrameProof(frame: JsonRecord): boolean {
  return (
    rulesFor(frame, INBOUND_PROTECTED_FIELD_RULES).length > 0 ||
    PROOF_ONLY_INBOUND_FRAME_TYPES.has(frameType(frame)) ||
    (frame.type === "cc_get_transcript" && frame.parentHandle !== undefined)
  );
}

function isSubagentLaneFrame(frame: JsonRecord): boolean {
  const type = frameType(frame);
  return type.startsWith("cc_subagent_") ||
    type.startsWith("cc_get_subagent_") ||
    type === "cc_ownership_fence_changed" ||
    ((type === "cc_get_transcript" || type === "cc_transcript_result" ||
      type === "cc_transcript_ack") && frame.parentHandle !== undefined);
}

export class E2EReplayRejectedError extends Error {
  readonly name = "E2EReplayRejectedError";

  constructor(
    readonly senderDeviceId: string,
    readonly minimumNextSequence: number,
  ) {
    super("E2E replay rejected");
  }
}

/** The single Bridge transport seam for all protected JSON fields. */
export class EnvelopeCodec {
  #senderDeviceId: string | null;
  // Cloud identifies a protected control by its complete wire. A Desktop
  // observer can forget/reobserve the same request within this codec's epoch.
  // Keep exact wires (not plaintext) so that retransmission preserves identity.
  // Capacity eviction/restart intentionally falls back to the usual fail-closed
  // Cloud conflict; this is not a durable control store or an execution cache.
  private readonly controlWires = new Map<string, { wire: string; bytes: number }>();
  private controlWireBytes = 0;

  /** Without an explicit sender id the device public key is used, resolved on
   * the first protected frame (not at construction) so a locked or keyless
   * sealed identity fails that frame closed instead of the bridge startup. */
  constructor(
    private keys: SessionKeyStore,
    private enabled: () => boolean,
    senderDeviceId?: string,
    private currentBridgeEpoch: string = randomUUID(),
  ) {
    this.#senderDeviceId = senderDeviceId ?? null;
  }

  private senderDeviceId(): string {
    return (this.#senderDeviceId ??= this.keys.publicKeyB64());
  }

  bridgeEpoch(): string {
    return this.currentBridgeEpoch;
  }

  assertInboundBridgeEpoch(frame: unknown): void {
    if (
      !this.enabled() ||
      !isRecord(frame) ||
      !isSensitiveFamily(frameType(frame)) ||
      (SERVER_AUDITED_INBOUND_TYPES.has(frameType(frame)) &&
        !(frame.type === "cc_get_transcript" && frame.parentHandle !== undefined))
    ) {
      return;
    }
    if (frame.e2eBridgeEpoch !== this.currentBridgeEpoch) {
      throw new Error("E2E bridge epoch mismatch");
    }
  }

  encryptOutbound(frame: unknown): unknown {
    if (!this.enabled()) {
      if (isRecord(frame) && isSubagentLaneFrame(frame)) {
        throw new Error("E2E subagent lane disabled");
      }
      return frame;
    }
    if (!isRecord(frame)) return frame;
    if (
      frame.type === "cc_session_rename_result" ||
      frame.type === "codex_session_rename_result"
    ) {
      if (typeof frame.title !== "string") return frame;
      const sessionId =
        typeof frame.sessionId === "string" ? frame.sessionId : "";
      const requestId =
        typeof frame.requestId === "string" ? frame.requestId : "";
      if (!sessionId || !requestId || !this.keys.hasCek(sessionId)) {
        throw new Error("E2E rename key unavailable");
      }
      const engine =
        frame.type === "cc_session_rename_result" ? "claude" : "codex";
      return {
        ...frame,
        title: sealEnvelope(
          frame.title,
          this.keys.cekFor(sessionId),
          `${engine}|${sessionId}|${requestId}|rename-title`,
        ),
      };
    }

    const matchingRules = rulesFor(frame, OUTBOUND_PROTECTED_FIELD_RULES);
    const requiresFrameProof = isProtectedOutboundFrame(frame);
    assertDispatchFields(frame);
    if (requiresFrameProof) e2eFrameManifestV2(frame);
    assertClassified(frame, matchingRules);
    if (!requiresFrameProof) return frame;
    assertAuthenticatedIntent(frame);

    let output: unknown = this.stampOutboundRevisions(frame);
    if (!nonNegativeInteger((output as JsonRecord).e2ePeerRevision)) {
      throw new Error("E2E peer revision required");
    }
    const controlWireKey = this.prepareControlWireKey(output as JsonRecord);
    if (controlWireKey !== null) {
      const cached = this.controlWires.get(controlWireKey);
      if (cached) {
        this.controlWires.delete(controlWireKey);
        this.controlWires.set(controlWireKey, cached);
        return JSON.parse(cached.wire);
      }
    }
    // Stamping and control JSON normalization are complete. The manifest
    // binds every unprotected field and replaces protected values with typed
    // path markers, so sealing those values does not change it. Keep this
    // string local to one encryption; never cache by mutable frame identity.
    const manifest = e2eFrameManifestV2(output as JsonRecord);
    for (const rule of matchingRules) {
      const concretePaths = expandPath(output, rule.path);
      for (const path of concretePaths) {
        const value = readPath(output, path);
        if (value === undefined || value === null) continue;
        const outputRecord = output as JsonRecord;
        const sessionId = sessionIdForPath(outputRecord, path);
        if (!sessionId) throw new Error("E2E sessionId required");
        const revision = this.outboundRevision(outputRecord, path, sessionId);
        const cek = this.keys.cekForRevision(sessionId, revision);
        if (!cek) throw new Error("E2E key revision unavailable");
        output = replacePath(
          output,
          path,
          sealEnvelope(
            encodeProtected(value, rule.encoding),
            cek,
            fieldAAD(outputRecord, path, sessionId, manifest),
          ),
        );
      }
    }
    const outputRecord = output as JsonRecord;
    if (isSnapshotFrame(outputRecord)) {
      const proofs: Record<string, string> = {};
      for (const sessionId of outboundProtectionSessionIds(outputRecord)) {
        const revision = positiveRevision(
          keyRevisionForSession(outputRecord, sessionId),
        );
        if (revision === null) throw new Error("E2E key revision required");
        const cek = this.keys.cekForRevision(sessionId, revision);
        if (!cek) throw new Error("E2E key revision unavailable");
        proofs[sessionId] = sealEnvelope(
          FRAME_PROOF_PLAINTEXT,
          cek,
          frameProofAAD(outputRecord, sessionId, manifest),
        );
      }
      output = { ...outputRecord, e2eFrameProof: proofs };
    } else {
      const sessionId = String(outputRecord.sessionId);
      const revision = positiveRevision(outputRecord.e2eKeyRevision);
      if (revision === null) throw new Error("E2E key revision required");
      const cek = this.keys.cekForRevision(sessionId, revision);
      if (!cek) throw new Error("E2E key revision unavailable");
      output = {
        ...outputRecord,
        e2eFrameProof: sealEnvelope(
          FRAME_PROOF_PLAINTEXT,
          cek,
          frameProofAAD(outputRecord, sessionId, manifest),
        ),
      };
    }
    // Protected JSON encoding may invoke caller-owned getters/toJSON. Refuse
    // any resulting routing, shape or metadata mutation before returning or
    // retaining a wire whose proof used the earlier manifest.
    if (e2eFrameManifestV2(output as JsonRecord) !== manifest) throw new Error("E2E frame changed during encryption");
    if (controlWireKey !== null) return this.rememberControlWire(controlWireKey, output);
    return output;
  }

  private prepareControlWireKey(frame: JsonRecord): string | null {
    if (
      frame.type !== "cc_control_request" ||
      !isRecord(frame.input) ||
      !isRecord(frame.input.codexControl)
    ) return null;
    const revision = positiveRevision(frame.e2eKeyRevision);
    if (revision === null) throw new Error("E2E key revision required");
    const cek = this.keys.cekForRevision(String(frame.sessionId), revision);
    if (!cek) throw new Error("E2E key revision unavailable");
    // Bind exactly the JSON plaintext that encryption will use. Native control
    // normalization includes optional undefined members (omitted on the wire).
    // Materialize once so getters/toJSON cannot change between lookup and seal.
    frame.input = decodeProtected(encodeProtected(frame.input, "json"), "json");
    const semantic = { ...frame };
    delete semantic.e2eFrameId;
    delete semantic.e2eSequence;
    delete semantic.e2eFrameProof;
    // No protected-path markers: every plaintext value participates, as do
    // route/owner fields and resolved sender/key/peer/epoch metadata. Bind the
    // actual key too, so replacing key material at a revision cannot hit cache.
    const canonical = serializeCanonicalJson(
      canonicalFrameValue(semantic, new Map(), [], new Set<object>()),
    );
    return createHash("sha256")
      .update("nexting-local-control-wire:v1\0")
      .update(cek)
      .update(canonical)
      .digest("hex");
  }

  private rememberControlWire(key: string, output: unknown): unknown {
    const wire = JSON.stringify(output);
    const bytes = Buffer.byteLength(wire, "utf8");
    const maxBytes = 8 * 1024 * 1024;
    if (bytes > maxBytes) return JSON.parse(wire);
    while (this.controlWires.size >= 256 || this.controlWireBytes + bytes > maxBytes) {
      const oldest = this.controlWires.entries().next().value;
      if (!oldest) break;
      this.controlWires.delete(oldest[0]);
      this.controlWireBytes -= oldest[1].bytes;
    }
    this.controlWires.set(key, { wire, bytes });
    this.controlWireBytes += bytes;
    return JSON.parse(wire);
  }

  decryptOutbound(frame: unknown): unknown {
    if (!this.enabled()) return frame;
    if (!isRecord(frame)) return frame;
    const matchingRules = rulesFor(frame, OUTBOUND_PROTECTED_FIELD_RULES);
    const requiresFrameProof = isProtectedOutboundFrame(frame);
    assertClassified(frame, matchingRules);
    if (!requiresFrameProof) return frame;
    const sessionId =
      typeof frame.sessionId === "string" && frame.sessionId.length > 0
        ? frame.sessionId
        : "";
    const revision = positiveRevision(frame.e2eKeyRevision);
    if (!sessionId || revision === null) throw new Error("E2E key revision required");
    const cek = this.keys.cekForRevision(sessionId, revision);
    if (!cek) throw new Error("E2E key revision unavailable");
    if (!isEnvelope(frame.e2eFrameProof)) throw new Error("E2E frame proof required");
    try {
      if (
        openEnvelope(
          frame.e2eFrameProof,
          cek,
          e2eFrameProofAADv2(frame, sessionId),
        ) !== FRAME_PROOF_PLAINTEXT
      ) {
        throw new Error("invalid proof plaintext");
      }
    } catch {
      throw new Error("E2E frame authentication failed");
    }
    let output: unknown = frame;
    for (const rule of matchingRules) {
      for (const path of expandPath(output, rule.path)) {
        const value = readPath(output, path);
        if (value === undefined || value === null) continue;
        if (!isEnvelope(value)) throw new Error("E2E plaintext rejected");
        const plaintext = openEnvelope(
          value,
          cek,
          e2eAADv2(output as JsonRecord, path, sessionId),
        );
        output = replacePath(
          output,
          path,
          decodeProtected(plaintext, rule.encoding),
        );
      }
    }
    assertDispatchFields(output as JsonRecord);
    return output;
  }

  decryptInbound(frame: unknown): unknown {
    if (!isRecord(frame)) return frame;
    if (!this.enabled() && isSubagentLaneFrame(frame)) {
      throw new Error("E2E subagent lane disabled");
    }
    if (
      frame.type === "cc_session_rename" ||
      frame.type === "codex_session_rename"
    ) {
      if (!isEnvelope(frame.title)) {
        if (this.enabled()) throw new Error("e2e_plaintext_forbidden");
        return frame;
      }
      const sessionId =
        typeof frame.sessionId === "string" ? frame.sessionId : "";
      const requestId =
        typeof frame.requestId === "string" ? frame.requestId : "";
      if (!sessionId || !requestId || !this.keys.hasCek(sessionId)) {
        throw new Error("E2E rename key unavailable");
      }
      const engine = frame.type === "cc_session_rename" ? "claude" : "codex";
      return {
        ...frame,
        title: openEnvelope(
          frame.title,
          this.keys.cekFor(sessionId),
          `${engine}|${sessionId}|${requestId}|rename-title`,
        ),
      };
    }
    const matchingRules = rulesFor(frame, INBOUND_PROTECTED_FIELD_RULES);
    const requiresFrameProof = requiresInboundFrameProof(frame);
    const liveEnabled = this.enabled();
    if (liveEnabled) {
      assertClassified(frame, matchingRules);
      this.assertInboundBridgeEpoch(frame);
    }
    if (!requiresFrameProof) return frame;

    const usesV2 =
      frame.e2eAadVersion === 2 &&
      requiredString(frame.e2eFrameId) &&
      requiredString(frame.e2eSenderDeviceId) &&
      positiveInteger(frame.e2eSequence);
    if (liveEnabled && !usesV2) throw new Error("E2E AAD v2 required");
    const inboundRevision =
      positiveRevision(frame.e2eKeyRevision) ??
      (isCreateTurnFrame(frame)
        ? positiveRevision(frame.keyEpoch)
        : null);
    if (liveEnabled && inboundRevision === null) {
      throw new Error("E2E key revision required");
    }
    if (liveEnabled && !nonNegativeInteger(frame.e2ePeerRevision)) {
      throw new Error("E2E peer revision required");
    }

    if (liveEnabled) {
      if (!isEnvelope(frame.e2eFrameProof))
        throw new Error("E2E frame proof required");
      const sessionId =
        typeof frame.sessionId === "string"
          ? frame.sessionId
          : isCreateTurnFrame(frame) &&
              typeof frame.provisionalSessionId === "string"
            ? frame.provisionalSessionId
            : "";
      const revision = inboundRevision;
      if (!sessionId || revision === null)
        throw new Error("E2E key revision required");
      if (revision !== this.keys.currentRevision(sessionId)) {
        throw new Error("E2E stale key revision rejected");
      }
      const cek = this.keys.cekForRevision(sessionId, revision);
      if (!cek) throw new Error("E2E key revision unavailable");
      try {
        if (
          openEnvelope(
            frame.e2eFrameProof,
            cek,
            e2eFrameProofAADv2(frame, sessionId),
          ) !== FRAME_PROOF_PLAINTEXT
        ) {
          throw new Error("invalid proof plaintext");
        }
      } catch {
        throw new Error("E2E frame authentication failed");
      }
    }

    let output: unknown = frame;
    let openedEnvelope = false;
    for (const rule of matchingRules) {
      const concretePaths = expandPath(output, rule.path);
      for (const path of concretePaths) {
        const value = readPath(output, path);
        if (value === undefined) continue;
        const outputRecord = output as JsonRecord;
        if (value === null && path[0] === "queueTicket") continue;
        const sessionId = sessionIdForPath(outputRecord, path);
        if (!sessionId) {
          if (this.enabled() || isEnvelope(value)) {
            throw new Error("E2E sessionId required");
          }
          continue;
        }
        if (!isEnvelope(value)) {
          if (this.enabled()) throw new Error("E2E plaintext rejected");
          continue;
        }
        const declared =
          positiveRevision(outputRecord.e2eKeyRevision) ??
          (isCreateTurnFrame(outputRecord)
            ? positiveRevision(outputRecord.keyEpoch)
            : null);
        if (
          this.enabled() &&
          declared === null &&
          !isCreateTurnFrame(outputRecord)
        ) {
          throw new Error("E2E key revision required");
        }
        const revision = declared ?? this.keys.currentRevision(sessionId);
        if (liveEnabled && revision !== this.keys.currentRevision(sessionId)) {
          throw new Error("E2E stale key revision rejected");
        }
        const cek = this.keys.cekForRevision(sessionId, revision);
        if (!cek) throw new Error("E2E key revision unavailable");
        const plaintext = openEnvelope(
          value,
          cek,
          usesV2
            ? e2eAADv2(outputRecord, path, sessionId)
            : `${sessionId}|0|${rule.aadTag}`,
        );
        openedEnvelope = true;
        output = replacePath(
          output,
          path,
          decodeProtected(plaintext, rule.encoding),
        );
      }
    }
    if (liveEnabled) {
      const outputRecord = output as JsonRecord;
      assertDispatchFields(outputRecord);
      assertAuthenticatedIntent(outputRecord);
      // Preparation is metadata-only, but still requires the authenticated frame
      // proof, strict schema, current session key and replay checks above/below.
      const cursorPreparation = outputRecord.type === "cursor_send" && outputRecord.prepareOnly === true
        && outputRecord.content === undefined && outputRecord.model === undefined;
      if (matchingRules.length > 0 && !openedEnvelope && !cursorPreparation) {
        throw new Error("E2E protected field required");
      }
      const senderDeviceId = String(outputRecord.e2eSenderDeviceId);
      const claim = this.keys.claimInboundSequenceWithMinimum(
        senderDeviceId,
        Number(outputRecord.e2eSequence),
      );
      if (!claim.accepted) {
        throw new E2EReplayRejectedError(
          senderDeviceId,
          claim.minimumNextSequence,
        );
      }
    }
    return output;
  }

  private stampOutboundRevisions(frame: JsonRecord): JsonRecord {
    if (isSnapshotFrame(frame)) {
      const sessions = Array.isArray(frame.sessions) ? frame.sessions : [];
      const stamped = sessions.map((session) => {
        if (!isRecord(session) || typeof session.sessionId !== "string")
          return session;
        const revision = this.keys.currentRevision(session.sessionId);
        if (revision <= 0) throw new Error("E2E key revision unavailable");
        const cek = this.keys.cekForRevision(session.sessionId, revision);
        if (!cek) throw new Error("E2E key revision unavailable");
        if (frame.type === "cursor_snapshot") {
          return { ...session, e2eKeyRevision: revision };
        }
        const projectMetadata = [
          "projectPath",
          "cwd",
          "projectId",
          "projectRoot",
        ].map((field) => [
          field,
          Object.prototype.hasOwnProperty.call(session, field),
          Object.prototype.hasOwnProperty.call(session, field)
            ? session[field]
            : null,
        ]);
        const projectRevision = createHmac("sha256", cek)
          .update("nexting-sidebar-project:v1\0", "utf8")
          .update(JSON.stringify(projectMetadata), "utf8")
          .digest("base64url");
        return {
          ...session,
          e2eKeyRevision: revision,
          projectRevision,
        };
      });
      const revisions = new Set(
        stamped.flatMap((session) =>
          isRecord(session) && positiveRevision(session.e2eKeyRevision) !== null
            ? [Number(session.e2eKeyRevision)]
            : [],
        ),
      );
      const senderDeviceId = this.senderDeviceId();
      const output: JsonRecord = {
        ...frame,
        sessions: stamped,
        e2eAadVersion: 2,
        e2eFrameId: randomUUID(),
        e2eSenderDeviceId: senderDeviceId,
        e2eSequence: this.keys.nextOutboundSequence(senderDeviceId),
        e2eBridgeEpoch: this.currentBridgeEpoch,
      };
      if (revisions.size === 1)
        output.e2eKeyRevision = Array.from(revisions)[0];
      else delete output.e2eKeyRevision;
      return output;
    }
    if (typeof frame.sessionId !== "string" || !frame.sessionId) {
      throw new Error("E2E sessionId required");
    }
    const revision = this.keys.currentRevision(frame.sessionId);
    if (revision <= 0) throw new Error("E2E key revision unavailable");
    const declared = positiveRevision(frame.e2eKeyRevision);
    if (declared !== null && declared !== revision) {
      throw new Error("E2E key revision mismatch");
    }
    const senderDeviceId = this.senderDeviceId();
    return {
      ...frame,
      e2eKeyRevision: revision,
      e2eAadVersion: 2,
      e2eFrameId: randomUUID(),
      e2eSenderDeviceId: senderDeviceId,
      e2eSequence: this.keys.nextOutboundSequence(senderDeviceId),
      e2eBridgeEpoch: this.currentBridgeEpoch,
    };
  }

  private outboundRevision(
    frame: JsonRecord,
    path: readonly (string | number)[],
    sessionId: string,
  ): number {
    const holder =
      isSnapshotFrame(frame) && typeof path[1] === "number"
        ? readPath(frame, ["sessions", path[1]])
        : frame;
    const revision = isRecord(holder)
      ? positiveRevision(holder.e2eKeyRevision)
      : null;
    if (
      revision === null ||
      revision !== this.keys.currentRevision(sessionId)
    ) {
      throw new Error("E2E key revision mismatch");
    }
    return revision;
  }
}
