// Build UI actions from the authenticated native prompt. Keep wire values
// inside the protocol bundle, and expose only revision-bound buttons to iOS.
import { cursorControl, cursorControlResult } from "../src/cursor.js";
import { acpPermissionChoices, acpPermissionSummary, grokOnceOption } from "../src/grok-controls.js";
import { isAcpEngine } from "../../../packages/bridge/cc-bridge/src/selfhost/agent-engines.js";
import { codexControlDescriptorFromInput, normalizeCodexControlAnswer } from "../src/codex.js";
import { approvalFields } from "../src/approval-summary.js";

export function nativeApproval(engine, frame, row, capabilityRevision) {
  const { sessionId, sourceDeviceId } = row;
  if (frame.sessionId !== sessionId) return;
  const actions = [];
  const add = (label, response) => actions.push({ label, response });
  let id, title = frame.title || frame.toolName || "需要你的决定", hint, waiting = false;
  let detail = frame.input ?? frame.detail ?? frame.payload;
  // The readable lines; `detail` stays as the collapsed raw request.
  let source;
  if (engine === "cursor" && frame.type === "cursor_event") {
    const control = cursorControl(frame, row.capabilityRevision ?? capabilityRevision);
    if (!control) return;
    id = control.requestId; title = control.title; detail = control.detail;
    source = { kind: "cursor", detail: control.detail };
    const offer = (label, choice) => add(label, () => ({ type: "cursor_control_response", sessionId, sourceDeviceId,
      requestId: id, responseId: crypto.randomUUID(), capabilityRevision: control.capabilityRevision, result: cursorControlResult(control, choice) }));
    if (row.runtimeKind !== "desktop") {
      if (control.kind === "permission") for (const option of control.options) offer(option.label, { optionId: option.id });
      if (control.kind === "plan") { offer("接受计划", { accepted: true }); offer("拒绝计划", { accepted: false }); }
      offer("取消请求", { cancel: true });
    }
  } else if (isAcpEngine(engine) && frame.type === "gb_control_request") {
    // ACP agents: every option the agent offered, answered by its own ID.
    id = frame.promptId;
    if (!id) return;
    ({ title, detail } = acpPermissionSummary(frame));
    source = { kind: "acp", toolCall: frame.payload?.toolCall };
    // There is no computer-side screen for ACP requests: never send people there.
    // Until the details arrive the card only says so and offers the refusal.
    waiting = frame.detailsUnavailable === true;
    hint = waiting ? "正在读取请求详情…" : "";
    for (const choice of acpPermissionChoices(frame))
      add(choice.label, () => ({ type: "gb_control_response", sessionId, promptId: id, allow: choice.allow, ...(choice.optionId ? { payload: { optionId: choice.optionId } } : {}) }));
  } else if (engine === "grok" && frame.type === "gb_control_request") {
    id = frame.promptId;
    if (!id) return;
    const allow = grokOnceOption(frame, true), deny = grokOnceOption(frame, false);
    source = { kind: "acp", toolCall: frame.payload?.toolCall };
    if (frame.payload?.toolCall?.title && !frame.title) title = frame.payload.toolCall.title;
    const response = (allow, optionId) => ({ type: "gb_control_response", sessionId, promptId: id, allow, ...(optionId ? {payload:{optionId}} : {}) });
    if (allow) add("仅允许这一次", () => response(true, allow));
    add("拒绝", () => response(false, deny));
  } else if (engine === "cc" && frame.type === "cc_term_prompt") {
    id = frame.promptId; detail = frame.detail ?? frame.options;
    source = { kind: "terminal", detail: frame.detail };
    // Its text is the card; the options are already its buttons.
    if (typeof frame.detail === "string") detail = undefined;
    if (!id || !frame.termId || !Array.isArray(frame.options)) return;
    for (const option of frame.options) {
      if (typeof option.label === "string" && Number.isSafeInteger(option.index))
        add(option.label, () => ({ type: "cc_term_prompt_answer", sessionId, termId: frame.termId, promptId: id, optionIndex: option.index }));
    }
  } else if (["cc", "codex"].includes(engine) && frame.type === "cc_control_request") {
    id = frame.controlRequestId;
    if (!id) return;
    const base = () => ({ sessionId, controlRequestId: id, responseId: crypto.randomUUID(), ...(frame.routeEvidence ? {routeEvidence:frame.routeEvidence} : {}) });
    if (engine === "codex") {
      const control = codexControlDescriptorFromInput(frame.input);
      if (control) detail = control.params;
      source = { kind: "codex", params: control?.params ?? frame.input };
      if (control && ["item/commandExecution/requestApproval","item/fileChange/requestApproval"].includes(control.method)) {
        const offered = control.params.availableDecisions ?? ["accept","acceptForSession","decline"];
        for (const decision of Array.isArray(offered) ? offered : []) {
          if (!["accept","acceptForSession"].includes(decision)) continue;
          const answer = normalizeCodexControlAnswer(control, {decision});
          if (answer) add(decision === "accept" ? "仅允许这一次" : "本次会话允许", () => ({type:"cc_answer", ...base(), updatedInput:answer}));
        }
      }
    } else {
      source = { kind: "claude", toolName: frame.toolName, input: frame.input };
      if (frame.input && !Array.isArray(frame.input.questions)) add("仅允许这一次", () => ({type:"cc_answer", ...base(), updatedInput:frame.input}));
    }
    add("拒绝", () => ({type:"cc_deny", ...base(), message:"Denied by user"}));
  } else return;
  if (typeof id !== "string" || !id) return;
  const fields = waiting || !source ? [] : approvalFields(source);
  const raw = waiting || detail === undefined ? "" : JSON.stringify(detail, null, 2).slice(0, 20000);
  return { id, title: String(title), detail: raw, fields, actions, ...(hint !== undefined ? { hint } : {}) };
}
