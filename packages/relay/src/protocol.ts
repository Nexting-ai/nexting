import { usesAgentChannel, agentEngineMap, type Engine, type Json } from "./types.js";

export const BRIDGE_PATHS: Record<Engine, string> = {
  cc: "/cc-bridge/connect", codex: "/codex-bridge/connect",
  cursor: "/api/v1/cursor-bridge/connect", grok: "/grok-bridge/connect",
  scheduler: "/scheduler-bridge/connect", ...agentEngineMap(engine => "/" + engine + "-bridge/connect"),
};
export const HELLO: Record<Engine, string> = { cc: "cc_hello", codex: "cc_hello", cursor: "cursor_hello", grok: "gb_hello", scheduler: "gb_hello", ...agentEngineMap(() => "gb_hello") };
export const SNAPSHOT: Record<Engine, string> = { cc: "cc_snapshot", codex: "cc_snapshot", cursor: "cursor_snapshot", grok: "gb_snapshot", scheduler: "gb_snapshot", ...agentEngineMap(() => "gb_snapshot") };

const COMMON_READS = ["cc_refresh_sessions", "cc_get_transcript", "cc_get_subagent_transcript", "cc_get_subagent_file_preview", "cc_list_dir", "cc_read_file", "cc_watch", "cc_watch_start", "cc_unwatch", "cc_watch_stop", "cc_list_skills", "cc_get_usage", "cc_get_model_info", "cc_file_stream_start", "cc_file_stream_ack", "cc_file_stream_cancel", "cc_term_refresh"];
const COMMON_WRITES = ["cc_create_turn", "cc_send", "cc_answer", "cc_deny", "cc_interrupt", "cc_session_rename", "cc_session_complete", "cc_term_start", "cc_term_stop", "cc_term_input", "cc_term_resize", "cc_term_prompt_answer"];
const READS: Record<Engine, ReadonlySet<string>> = {
  cc: new Set(COMMON_READS),
  codex: new Set([...COMMON_READS, "codex_observer_ack"]),
  cursor: new Set(["cursor_load_history", "cursor_refresh_sessions", "cursor_refresh_session_history", "cursor_follow_session", "cursor_get_usage", "cursor_list_models", "cursor_list_skills", "cursor_get_file", "cursor_file_stream_start", "cursor_file_stream_ack", "cursor_file_stream_cancel"]),
  grok: new Set(), scheduler: new Set(), ...agentEngineMap(() => new Set<string>()),
};
const WRITES: Record<Engine, ReadonlySet<string>> = {
  cc: new Set([...COMMON_WRITES, "cc_term_interrupt"]),
  codex: new Set([...COMMON_WRITES, "codex_session_rename", "codex_session_mutation", "codex_settings_request", "codex_goal_request", "codex_patch_action"]),
  cursor: new Set(["cursor_create_turn", "cursor_send", "cursor_cancel", "cursor_control_response", "cursor_set_config", "cursor_close", "cursor_scm_request"]),
  grok: new Set(["selfhost_grok_request"]), scheduler: new Set(["selfhost_grok_request"]), ...agentEngineMap(() => new Set(["selfhost_grok_request"])),
};
const CATALOG_READS = new Set(["cc_refresh_sessions", "cc_list_skills", "cc_get_usage", "cc_get_model_info", "cursor_refresh_sessions", "cursor_get_usage", "cursor_list_models", "cursor_list_skills", "gb_list_sessions", "gb_refresh_sessions", "gb_list_skills", "gb_get_usage", "gb_list_models"]);
export function operationKind(engine: Engine, type: string): "read" | "write" | null {
  if (READS[engine].has(type)) return "read";
  if (WRITES[engine].has(type)) return "write";
  return null;
}
export function requiresSession(type: string): boolean { return !CATALOG_READS.has(type); }
export function familyAllowed(engine: Engine, type: string): boolean {
  return usesAgentChannel(engine) ? type === "selfhost_grok_event" : engine === "cursor" ? type.startsWith("cursor_") : type.startsWith("cc_") || (engine === "codex" && type.startsWith("codex_"));
}
export function encryptedCommandValid(engine: Engine, frame: Json, deviceId: string): boolean {
  // Native CC/Codex/Cursor authenticate their own complete AAD-v2 manifest.
  // This server checks admission/routing only and never possesses a CEK.
  if (usesAgentChannel(engine) && (frame.type !== "selfhost_grok_request" || frame.sessionId !== "__grok_control__" || typeof frame.payload !== "string" || !frame.payload.startsWith("e2e:v1:"))) return false;
  return frame.e2eAadVersion === 2 && frame.e2eSenderDeviceId === deviceId &&
      typeof frame.e2eFrameId === "string" && Number.isSafeInteger(frame.e2eSequence) && Number(frame.e2eSequence) > 0 &&
      typeof frame.e2eFrameProof === "string" && frame.e2eFrameProof.startsWith("e2e:v1:");
}
