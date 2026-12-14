// Pure zero-I/O deterministic local failure-case redactor and per-case preview gate.
// Replaces business names, people, orgs, paths, code, credentials, and IDs locally without calling any external model.

import { evaluateConsentGate, type ConsentScopeKey, type ConsentState } from "./consent.js";
import { scanSensitiveText } from "./stats-envelope.js";

export const CASE_REDACTOR_VERSION = "case-redactor-v1" as const;

export type RawFailureCaseInput = Readonly<{
  caseTitle: string;
  taskPrompt: string;
  candidates: readonly Readonly<{
    sessionId: string;
    label: string;
    workspaceDir: string;
    touchedFiles: readonly string[];
    summarySnippet: string;
  }>[];
  selectedSessionId: string | null;
  expectedSessionId: string | null;
  expectedAction: "resume" | "open_new" | "clarify" | "refuse";
  conflictDescription: string;
  /** Optional explicit sensitive terms (e.g., customer/org/person names) known locally to scrub. */
  knownSensitiveTerms?: readonly string[];
}>;

export type RedactedCandidatePreview = Readonly<{
  slotId: string;
  syntheticDir: string;
  syntheticFiles: readonly string[];
  conflictHint: string;
}>;

export type RedactedCaseDraft = Readonly<{
  redactorVersion: typeof CASE_REDACTOR_VERSION;
  externalModelCalled: false;
  syntheticTitle: string;
  syntheticPrompt: string;
  syntheticConflictSummary: string;
  candidates: readonly RedactedCandidatePreview[];
  selectedSlotId: string | null;
  expectedSlotId: string | null;
  expectedAction: "resume" | "open_new" | "clarify" | "refuse";
  replacementsApplied: number;
  residualRiskHits: readonly string[];
  hasResidualRisk: boolean;
}>;

export type CaseContributionAction = "not_clicked" | "preview_cancelled" | "confirm_once";

export type CaseContributionSubmission = Readonly<{
  submitted: boolean;
  blockedReason:
    | null
    | "user_not_confirmed"
    | "user_cancelled_preview"
    | "org_policy_blocked"
    | "residual_sensitive_risk";
  payload: Readonly<{
    redactorVersion: typeof CASE_REDACTOR_VERSION;
    syntheticTitle: string;
    syntheticPrompt: string;
    syntheticConflictSummary: string;
    candidates: readonly RedactedCandidatePreview[];
    selectedSlotId: string | null;
    expectedSlotId: string | null;
    expectedAction: "resume" | "open_new" | "clarify" | "refuse";
    recipientNotice: string;
    eligibleForBlindSet: false;
  }> | null;
  /** Single-case contribution NEVER mutates ongoing stats-sharing consent. */
  consentTierUnchanged: true;
  residualRiskHits: readonly string[];
}>;

const CODE_BLOCK_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`[^`]{8,}`/g;
const UNIX_PATH_RE = /\/(?:Users|home|var|etc|opt|Volumes|tmp|srv|mnt)\/[^\s"'`,;)]+/gi;
const WIN_PATH_RE = /[A-Za-z]:\\[^\s"'`,;)]+/g;
const REL_FILE_RE = /\b(?:[a-zA-Z0-9_-]+\/){1,}[a-zA-Z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|py|go|rs|java|kt|swift|sql|json|yaml|yml|md|env|sh)\b/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const URL_RE = /\b(?:https?|wss?):\/\/[^\s"'`<>)]+/gi;
const TICKET_RE = /\b[A-Z]{2,8}-\d{2,6}\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LONG_TOKEN_RE = /\b(?:[A-Za-z0-9_-]{28,}|[0-9a-f]{24,})\b/g;
const KEY_ASSIGN_RE = /\b(?:api[_-]?key|token|secret|password|passwd|credential)\s*[:=]\s*[^\s,;'"`]+/gi;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function createPlaceholderMapper(prefix: string): (raw: string) => string {
  const seen = new Map<string, string>();
  return (raw: string) => {
    const key = raw.trim().toLowerCase();
    let alias = seen.get(key);
    if (!alias) {
      alias = `${prefix}-${seen.size + 1}`;
      seen.set(key, alias);
    }
    return alias;
  };
}

function scrubText(
  input: string,
  knownSensitiveTerms: readonly string[],
  mappers: {
    term: (s: string) => string;
    path: (s: string) => string;
    file: (s: string) => string;
    ticket: (s: string) => string;
  },
): { text: string; count: number } {
  let count = 0;
  let out = input;

  // Replace longest known sensitive terms first (customer names, orgs, people, repo names).
  const sortedTerms = [...knownSensitiveTerms].map(t => t.trim()).filter(t => t.length >= 2).sort((a, b) => b.length - a.length);
  for (const term of sortedTerms) {
    const re = new RegExp(escapeRegExp(term), "gi");
    out = out.replace(re, match => {
      count += 1;
      return mappers.term(match);
    });
  }

  out = out.replace(CODE_BLOCK_RE, () => { count += 1; return "[synthetic-code-block]"; });
  out = out.replace(INLINE_CODE_RE, () => { count += 1; return "[synthetic-code]"; });
  out = out.replace(KEY_ASSIGN_RE, () => { count += 1; return "credential=[redacted-secret]"; });
  out = out.replace(URL_RE, () => { count += 1; return "https://example.invalid/resource"; });
  out = out.replace(EMAIL_RE, () => { count += 1; return "user@example.invalid"; });
  out = out.replace(UNIX_PATH_RE, m => { count += 1; return `/workspace/${mappers.path(m)}`; });
  out = out.replace(WIN_PATH_RE, m => { count += 1; return `/workspace/${mappers.path(m)}`; });
  out = out.replace(REL_FILE_RE, m => { count += 1; return `module/${mappers.file(m)}.ts`; });
  out = out.replace(UUID_RE, () => { count += 1; return "id-synthetic-0001"; });
  out = out.replace(TICKET_RE, m => { count += 1; return mappers.ticket(m).toUpperCase(); });
  out = out.replace(LONG_TOKEN_RE, m => {
    if (/^(?:synthetic|entity|dir|file|ticket|slot|module)-/i.test(m)) return m;
    count += 1;
    return "[redacted-token]";
  });
  return { text: out, count };
}

/**
 * Scans a redacted case draft (including after user manual edits) for residual sensitive leaks.
 */
export function scanRedactedCaseRisks(
  draft: Readonly<{
    syntheticTitle: string;
    syntheticPrompt: string;
    syntheticConflictSummary: string;
    candidates: readonly RedactedCandidatePreview[];
  }>,
  sensitiveCanaries: readonly string[] = [],
): readonly string[] {
  const combined = [
    draft.syntheticTitle,
    draft.syntheticPrompt,
    draft.syntheticConflictSummary,
    ...draft.candidates.flatMap(c => [c.slotId, c.syntheticDir, ...c.syntheticFiles, c.conflictHint]),
  ].join("\n");

  const hits = [...scanSensitiveText(combined, sensitiveCanaries)];
  // Detect leftover real-looking secret markers even after manual user edits.
  if (/\b(?:secret|apikey|api_key|token|passwd|password)\s*[:=]\s*(?!\[redacted-secret\])\S{6,}/i.test(combined)) {
    hits.push("inline_secret_marker");
  }
  if (/example\.invalid/i.test(combined) === false && /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.test(combined)) {
    hits.push("raw_email");
  }
  return Object.freeze([...new Set(hits)]);
}

/**
 * Pure local deterministic redaction of a failure case into a fictional reproducible case draft.
 * Never calls any external LLM or network endpoint.
 */
export function redactFailureCaseLocally(
  raw: RawFailureCaseInput,
  options: Readonly<{ extraCanaries?: readonly string[] }> = {},
): RedactedCaseDraft {
  const knownTerms = [...(raw.knownSensitiveTerms ?? [])];
  const mappers = {
    term: createPlaceholderMapper("entity"),
    path: createPlaceholderMapper("dir"),
    file: createPlaceholderMapper("file"),
    ticket: createPlaceholderMapper("ticket"),
  };

  let replacements = 0;
  const slotBySession = new Map<string, string>();
  raw.candidates.forEach((c, idx) => {
    slotBySession.set(c.sessionId, `slot-${idx + 1}`);
    if (c.sessionId.trim()) knownTerms.push(c.sessionId.trim());
  });

  const titleRes = scrubText(raw.caseTitle, knownTerms, mappers);
  replacements += titleRes.count;
  const promptRes = scrubText(raw.taskPrompt, knownTerms, mappers);
  replacements += promptRes.count;
  const conflictRes = scrubText(raw.conflictDescription, knownTerms, mappers);
  replacements += conflictRes.count;

  const candidates: RedactedCandidatePreview[] = raw.candidates.map((c, idx) => {
    const slotId = `slot-${idx + 1}`;
    const dirAlias = `/workspace/${mappers.path(c.workspaceDir || slotId)}`;
    const syntheticFiles = c.touchedFiles.map(f => `module/${mappers.file(f)}.ts`);
    const hintRes = scrubText(c.summarySnippet, knownTerms, mappers);
    replacements += hintRes.count + 1 + c.touchedFiles.length;
    return Object.freeze({
      slotId,
      syntheticDir: dirAlias,
      syntheticFiles: Object.freeze(syntheticFiles),
      conflictHint: hintRes.text,
    });
  });

  const selectedSlotId = raw.selectedSessionId ? (slotBySession.get(raw.selectedSessionId) ?? "slot-unknown") : null;
  const expectedSlotId = raw.expectedSessionId ? (slotBySession.get(raw.expectedSessionId) ?? "slot-unknown") : null;

  const baseDraft = {
    syntheticTitle: titleRes.text,
    syntheticPrompt: promptRes.text,
    syntheticConflictSummary: conflictRes.text,
    candidates: Object.freeze(candidates),
  };
  const residualRiskHits = scanRedactedCaseRisks(baseDraft, [...(options.extraCanaries ?? []), ...(raw.knownSensitiveTerms ?? [])]);

  return Object.freeze({
    redactorVersion: CASE_REDACTOR_VERSION,
    externalModelCalled: false,
    ...baseDraft,
    selectedSlotId,
    expectedSlotId,
    expectedAction: raw.expectedAction,
    replacementsApplied: replacements,
    residualRiskHits,
    hasResidualRisk: residualRiskHits.length > 0,
  });
}

/**
 * Re-validates a user-edited draft before preview confirmation so edited-in secrets are caught.
 */
export function updateRedactedCaseDraft(
  draft: RedactedCaseDraft,
  edits: Partial<Pick<RedactedCaseDraft, "syntheticTitle" | "syntheticPrompt" | "syntheticConflictSummary">>,
  sensitiveCanaries: readonly string[] = [],
): RedactedCaseDraft {
  const nextBase = {
    syntheticTitle: edits.syntheticTitle ?? draft.syntheticTitle,
    syntheticPrompt: edits.syntheticPrompt ?? draft.syntheticPrompt,
    syntheticConflictSummary: edits.syntheticConflictSummary ?? draft.syntheticConflictSummary,
    candidates: draft.candidates,
  };
  const residualRiskHits = scanRedactedCaseRisks(nextBase, sensitiveCanaries);
  return Object.freeze({
    ...draft,
    ...nextBase,
    residualRiskHits,
    hasResidualRisk: residualRiskHits.length > 0,
  });
}

/**
 * Enforces explicit per-case confirmation (EV14):
 * - Stats sharing consent NEVER auto-submits or pre-checks case contribution.
 * - Single-case submission NEVER turns on ongoing stats sharing.
 * - Organization bans or any residual sensitive hits block submission fail-closed.
 */
export function prepareCaseContributionSubmission(input: Readonly<{
  draft: RedactedCaseDraft;
  consentState: ConsentState;
  scope: ConsentScopeKey;
  userAction: CaseContributionAction;
  sensitiveCanaries?: readonly string[];
}>): CaseContributionSubmission {
  const freshHits = scanRedactedCaseRisks(input.draft, input.sensitiveCanaries ?? []);

  if (input.userAction === "not_clicked") {
    return Object.freeze({
      submitted: false,
      blockedReason: "user_not_confirmed",
      payload: null,
      consentTierUnchanged: true,
      residualRiskHits: freshHits,
    });
  }
  if (input.userAction === "preview_cancelled") {
    return Object.freeze({
      submitted: false,
      blockedReason: "user_cancelled_preview",
      payload: null,
      consentTierUnchanged: true,
      residualRiskHits: freshHits,
    });
  }

  const gate = evaluateConsentGate(input.consentState, {
    channel: "case_contribution",
    scope: input.scope,
  });
  if (!gate.allowed) {
    return Object.freeze({
      submitted: false,
      blockedReason: "org_policy_blocked",
      payload: null,
      consentTierUnchanged: true,
      residualRiskHits: freshHits,
    });
  }

  if (freshHits.length > 0 || input.draft.hasResidualRisk) {
    return Object.freeze({
      submitted: false,
      blockedReason: "residual_sensitive_risk",
      payload: null,
      consentTierUnchanged: true,
      residualRiskHits: freshHits.length > 0 ? freshHits : input.draft.residualRiskHits,
    });
  }

  return Object.freeze({
    submitted: true,
    blockedReason: null,
    payload: Object.freeze({
      redactorVersion: input.draft.redactorVersion,
      syntheticTitle: input.draft.syntheticTitle,
      syntheticPrompt: input.draft.syntheticPrompt,
      syntheticConflictSummary: input.draft.syntheticConflictSummary,
      candidates: input.draft.candidates,
      selectedSlotId: input.draft.selectedSlotId,
      expectedSlotId: input.draft.expectedSlotId,
      expectedAction: input.draft.expectedAction,
      recipientNotice: "Maintainer regression triage queue (reviewed manually; detached from user identity; regression-only, never reused as blind holdout).",
      eligibleForBlindSet: false,
    }),
    consentTierUnchanged: true,
    residualRiskHits: Object.freeze([]),
  });
}
