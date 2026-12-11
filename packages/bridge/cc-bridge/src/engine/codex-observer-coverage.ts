import { readFileSync } from "node:fs";
import type { CodexCapabilityFlags, CodexNativePlacement } from "./codex-observer-contract.js";

export const INVENTORIED_SOURCE_IDS = [
  "hookPrompt",
  "agentMessage",
  "plan",
  "reasoning",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "subAgentActivity",
  "todo-list",
  "planImplementation",
  "error",
  "automaticApprovalReview",
  "strictReviewNotice",
  "remoteTaskCreated",
  "personalityChanged",
  "forkedFromConversation",
  "modelChanged",
  "modelRerouted",
  "autoReviewInterruptionWarning",
  "userInputResponse",
  "mcpServerElicitation",
  "permissionRequest",
  "webSearch",
  "contextCompaction",
  "worktreeInit",
  "userMessage",
  "steeringUserMessage",
  "steered",
  "imageGeneration",
  "imageView",
  "enteredReviewMode",
  "exitedReviewMode",
  "functionCallOutput",
  "sleep",
] as const;

export const INVENTORIED_DISPLAY_IDS = [
  "external-event",
  "realtime-transcript",
  "user-message",
  "assistant-message",
  "generated-image",
  "steered",
  "image-view",
  "web-search",
  "worked-for",
  "reasoning",
  "exec",
  "patch",
  "userInput",
  "user-input-response",
  "mcp-server-elicitation",
  "permission-request",
  "todo-list",
  "plan-implementation",
  "proposed-plan",
  "stream-error",
  "system-error",
  "auto-review-interruption-warning",
  "turn-diff",
  "remote-task-created",
  "personality-changed",
  "forked-from-conversation",
  "model-changed",
  "model-rerouted",
  "context-compaction",
  "worktree-init",
  "mcp-tool-call",
  "automation-update",
  "dynamic-tool-call",
  "automatic-approval-review",
  "strict-review-notice",
  "multi-agent-action",
  "subagent-activity",
] as const;

export const INVENTORIED_REQUEST_IDS = [
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/tool/requestUserInput",
  "item/tool/requestOptionPicker",
  "attestation/generate",
  "account/chatgptAuthTokens/refresh",
  "currentTime/read",
  "mcpServer/elicitation/request",
  "item/tool/call",
  "item/permissions/requestApproval",
  "applyPatchApproval",
  "execCommandApproval",
] as const;

export const INVENTORIED_PANEL_IDS = [
  "browser",
  "diff",
  "goal",
  "mcp-app",
  "plan",
  "sandbox",
  "thread-sources",
  "timeline",
  "digest",
] as const;

export const INVENTORIED_DYNAMIC_RENDERER_IDS = [
  "chrome_extension/getTabContext",
  "codex_app/read_settings",
  "codex_app/write_settings",
  "codex_app/fork_thread",
  "codex_app/create_thread",
  "codex_app/handoff_thread",
  "codex_app/get_handoff_status",
  "codex_app/list_threads",
  "codex_app/read_thread",
  "codex_app/send_message_to_thread",
  "codex_app/set_thread_pinned",
  "codex_app/set_thread_archived",
  "codex_app/set_thread_title",
] as const;

export type CoverageVerdict =
  | "pass-scoped"
  | "read-only-subset"
  | "fail"
  | "unverified"
  | "unsupported";

export type CoverageEntry = {
  capabilityId: string;
  sourceVersion: string;
  sourceKind: string;
  auditedSourceIds: string[];
  displayIds: string[];
  panelIds: string[];
  requestOrActionIds: string[];
  nativePlacement: CodexNativePlacement | string;
  intentionalIgnore: boolean;
  bridgeMapping: string;
  codec: string;
  cloud: string;
  ios: string;
  android: string;
  resourceActions: string[];
  lifecycleFixtureIds: string[];
  evidenceCommit: string;
  verdict: CoverageVerdict;
};

export type CoverageLedger = {
  entries: CoverageEntry[];
};

const VERDICTS = new Set<CoverageVerdict>([
  "pass-scoped",
  "read-only-subset",
  "fail",
  "unverified",
  "unsupported",
]);

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function parseEntry(raw: unknown, index: number): CoverageEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`coverage entry ${index} missing`);
  }
  const o = raw as Record<string, unknown>;
  const capabilityId = o.capabilityId;
  if (typeof capabilityId !== "string" || capabilityId.length === 0) {
    throw new Error(`coverage entry ${index} missing capabilityId`);
  }
  const verdict = o.verdict;
  if (typeof verdict !== "string" || !VERDICTS.has(verdict as CoverageVerdict)) {
    throw new Error(`coverage entry ${capabilityId} invalid verdict`);
  }
  if (typeof o.sourceVersion !== "string") throw new Error(`${capabilityId}.sourceVersion`);
  if (typeof o.sourceKind !== "string") throw new Error(`${capabilityId}.sourceKind`);
  if (!isStringArray(o.auditedSourceIds)) throw new Error(`${capabilityId}.auditedSourceIds`);
  if (!isStringArray(o.displayIds)) throw new Error(`${capabilityId}.displayIds`);
  if (!isStringArray(o.panelIds)) throw new Error(`${capabilityId}.panelIds`);
  if (!isStringArray(o.requestOrActionIds)) throw new Error(`${capabilityId}.requestOrActionIds`);
  if (typeof o.nativePlacement !== "string") throw new Error(`${capabilityId}.nativePlacement`);
  if (typeof o.intentionalIgnore !== "boolean") throw new Error(`${capabilityId}.intentionalIgnore`);
  if (typeof o.bridgeMapping !== "string") throw new Error(`${capabilityId}.bridgeMapping`);
  if (typeof o.codec !== "string") throw new Error(`${capabilityId}.codec`);
  if (typeof o.cloud !== "string") throw new Error(`${capabilityId}.cloud`);
  if (typeof o.ios !== "string") throw new Error(`${capabilityId}.ios`);
  if (typeof o.android !== "string") throw new Error(`${capabilityId}.android`);
  if (!isStringArray(o.resourceActions)) throw new Error(`${capabilityId}.resourceActions`);
  if (!isStringArray(o.lifecycleFixtureIds)) throw new Error(`${capabilityId}.lifecycleFixtureIds`);
  if (typeof o.evidenceCommit !== "string") throw new Error(`${capabilityId}.evidenceCommit`);
  return {
    capabilityId,
    sourceVersion: o.sourceVersion,
    sourceKind: o.sourceKind,
    auditedSourceIds: o.auditedSourceIds,
    displayIds: o.displayIds,
    panelIds: o.panelIds,
    requestOrActionIds: o.requestOrActionIds,
    nativePlacement: o.nativePlacement,
    intentionalIgnore: o.intentionalIgnore,
    bridgeMapping: o.bridgeMapping,
    codec: o.codec,
    cloud: o.cloud,
    ios: o.ios,
    android: o.android,
    resourceActions: o.resourceActions,
    lifecycleFixtureIds: o.lifecycleFixtureIds,
    evidenceCommit: o.evidenceCommit,
    verdict: verdict as CoverageVerdict,
  };
}

export function loadCoverageLedger(ledgerPath: string): CoverageLedger {
  const parsed: unknown = JSON.parse(readFileSync(ledgerPath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("coverage ledger missing entries");
  }
  const entriesRaw = (parsed as Record<string, unknown>).entries;
  if (!Array.isArray(entriesRaw)) throw new Error("coverage ledger missing entries");
  return { entries: entriesRaw.map(parseEntry) };
}

function collectIds(
  ledger: CoverageLedger,
  field: "auditedSourceIds" | "displayIds" | "panelIds" | "requestOrActionIds",
): Set<string> {
  const out = new Set<string>();
  for (const entry of ledger.entries) {
    for (const id of entry[field]) out.add(id);
  }
  return out;
}

export function assertCoverageComplete(ledger: CoverageLedger): void {
  const sources = collectIds(ledger, "auditedSourceIds");
  const displays = collectIds(ledger, "displayIds");
  const panels = collectIds(ledger, "panelIds");
  const requests = collectIds(ledger, "requestOrActionIds");

  for (const id of INVENTORIED_SOURCE_IDS) {
    if (!sources.has(id)) throw new Error(`missing inventoried source id: ${id}`);
  }
  for (const id of INVENTORIED_DISPLAY_IDS) {
    if (!displays.has(id)) throw new Error(`missing inventoried display id: ${id}`);
  }
  for (const id of INVENTORIED_PANEL_IDS) {
    if (!panels.has(id)) throw new Error(`missing inventoried panel id: ${id}`);
  }
  for (const id of INVENTORIED_REQUEST_IDS) {
    if (!requests.has(id)) throw new Error(`missing inventoried request id: ${id}`);
  }
  for (const id of INVENTORIED_DYNAMIC_RENDERER_IDS) {
    if (!requests.has(id)) throw new Error(`missing inventoried renderer id: ${id}`);
  }
}

/**
 * Read/observe alone must not promote a row to whole-item pass-scoped,
 * and must not be treated as granting action.
 */
export function assertReadDoesNotImplyPassScoped(
  flags: CodexCapabilityFlags,
  verdict: CoverageVerdict,
): void {
  if (flags.action !== true && flags.action !== false) {
    throw new Error("action must be boolean");
  }
  if (flags.read === true && flags.action !== true && verdict === "pass-scoped") {
    throw new Error("read true must not flip action or whole-item pass-scoped");
  }
}
