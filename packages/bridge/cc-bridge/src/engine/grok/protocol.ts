export const GB_HELLO = "gb_hello";
export const GB_SNAPSHOT = "gb_snapshot";
export const GB_EVENT = "gb_event";
export const GB_CONTROL_REQUEST = "gb_control_request";
export const GB_CONTROL_RESPONSE = "gb_control_response";
export const GB_LIST_DIR = "gb_list_dir";
export const GB_DIR_RESULT = "gb_dir_result";
export const GB_SESSION_RENAME = "gb_session_rename";
export const GB_SESSION_RENAME_RESULT = "gb_session_rename_result";
export const GB_SESSION_CANCEL = "gb_session_cancel";
export const GB_GET_USAGE = "gb_get_usage";
export const GB_USAGE_RESULT = "gb_usage_result";
export const GB_HISTORY = "gb_history";

export type GbEventKind =
  | "text"
  | "thought"
  | "tool_call"
  | "tool_call_update"
  | "plan"
  | "user"
  | "activity_status"
  | "error"
  | "unknown"
  | "send_receipt"
  | "history_snapshot"
  | "cancelled"
  | "turn_completed"
  | "turn_ended"
  | "done";

export type GbEvent = {
  type: typeof GB_EVENT;
  sessionId: string;
  kind: GbEventKind;
  payload: unknown;
};

export type GbControlRequest = {
  /** Local dispatch identity, independent of the permission request ID. */
  turnRequestId?: string;
  type: typeof GB_CONTROL_REQUEST;
  sessionId: string;
  promptId: string;
  payload: unknown;
};

export type GbControlResponse = {
  type: typeof GB_CONTROL_RESPONSE;
  sessionId: string;
  promptId: string;
  allow: boolean;
  payload?: unknown;
};
export const GB_SESSION_PERMISSION_MODE = "gb_session_permission_mode";
