// Encode bridge actions into NDJSON lines the `claude` stream-json child reads on stdin.
// Shapes per claude-code-source controlSchemas.ts (StdinMessage / control_response).

/** Register the bridge as the stdio permission/question consumer. Sent ONCE on
 * start. Without this `initialize` control_request the CLI auto-dismisses
 * `requiresUserInteraction` tools (AskUserQuestion) instead of routing them out
 * over `control_request{can_use_tool}`. `hooks:{}` = we register no hook
 * callbacks; we only want the can_use_tool channel. */
export function buildInitializeLine(requestId: string): string {
  return (
    JSON.stringify({
      type: "control_request",
      request_id: requestId,
      request: { subtype: "initialize", hooks: {} },
    }) + "\n"
  );
}

/** A user turn → SDKUserMessage line (cc_send). */
export function buildUserMessageLine(content: string): string {
  return (
    JSON.stringify({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
    }) + "\n"
  );
}

/** Answer an option menu (cc_answer) — allow with the phone-built updatedInput. */
export function buildControlAllowLine(
  requestId: string,
  updatedInput: unknown,
): string {
  return (
    JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: requestId,
        response: { behavior: "allow", updatedInput },
      },
    }) + "\n"
  );
}

/** Decline an option menu. */
export function buildControlDenyLine(
  requestId: string,
  message: string,
): string {
  return (
    JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: requestId,
        response: { behavior: "deny", message },
      },
    }) + "\n"
  );
}

/** /model 等价：Agent SDK 的 set_model 控制帧。 */
export function buildSetModelLine(requestId: string, model: string): string {
  return (
    JSON.stringify({
      type: "control_request",
      request_id: requestId,
      request: { subtype: "set_model", model },
    }) + "\n"
  );
}
