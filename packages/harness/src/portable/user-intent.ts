// Offline intent contract. The host owns identity, trusted observations and grants.
// A resolved request is evidence for a plan, never an instruction to perform I/O.
import { isSchedulerEngine, type SchedulerEngineId } from "./engines.js";
import type { PlanningIntentStatus } from "./contracts-v2.js";
import { directsSend, directsWrite, instructions, quantity, readCeiling, readRequest } from "./user-intent-language.js";

export type IntentScope = {
  accountScope: string | null;
  project: string;
  authorizationRevision: number;
};

export type IntentIdentity = IntentScope & {
  requestId: string;
  originSessionKey: string;
  matterId: string;
  revision: number;
};

export type UserIntentEvidence = IntentScope & {
  id: string;
  /** Host checked provenance, authorization, completeness and freshness. */
  status: "verified" | "expired" | "truncated" | "denied";
};
export type IntentSession = UserIntentEvidence & {
  sessionId: string;
  computerId: string;
  engine: SchedulerEngineId;
  label?: string;
  selected?: boolean;
  state: "idle" | "busy" | "offline" | "unknown";
};
export type IntentReference = UserIntentEvidence & {
  kind: "item" | "template" | "draft";
  label: string;
  ordinal?: number;
  selected?: boolean;
};

export type IntentAction =
  | { kind: "send"; recipient: string; channel: string; version: string }
  | { kind: "write"; target: string; version: string }
  | { kind: "budget"; tokens: number };

export type UserIntentInput = IntentIdentity & {
  text: string;
  sessions?: readonly IntentSession[];
  references?: readonly IntentReference[];
  previous?: UserIntent;
  /** Host-verified link to the precise question being answered. */
  replyTo?: { requestId: string; revision: number };
  /** A current, trusted record. An action and its grant are supplied separately. */
  action?: IntentAction;
  approval?: IntentIdentity & { id: string; action: IntentAction; consumed: boolean };
  budget?: { ceilingTokens: number; usedTokens: number; reservedTokens?: number; nextTokens: number };
  operation?: { id: string; revision: number; state: "running" | "unknown" | "stopped" | "completed" };
  activeMatterCount?: number;
  reviewerIds?: readonly string[];
  /** Verified current matter facts, separate from quoted or retrieved text. */
  matter?: { goal: string; acceptanceCriteria: readonly string[]; hardConstraints?: readonly string[] };
  /** Untrusted extractive proposal. Only exact spans of this request are accepted. */
  candidate?: unknown;
};

export type IntentStatus = PlanningIntentStatus;
export type IntentPart = "fresh" | "rework" | "new_requirement" | "constraint_update" | "cancel" | "question";
export type IntentQuestion = "target" | "session" | "template" | "draft" | "budget_unit" | "scope" | "goal";
export type IntentSource = { field: string; sourceId: string; quote?: string };
export type UserIntent = IntentIdentity & {
  intentId: string;
  userRequestId: string;
  rawText: string;
  goal: string;
  deliverable: string;
  acceptanceCriteria: readonly string[];
  hardConstraints: readonly string[];
  forbiddenActions: readonly string[];
  preferences: readonly string[];
  isReadOnly: boolean;
  pinnedComputerId?: string;
  pinnedEngine?: SchedulerEngineId;
  pinnedSessionId?: string;
  /** Empty means no session has been bound. Only consider these after checking status. */
  eligibleSessionIds: readonly string[];
  fallbackWhenBusy?: string;
  allowEngineFallback: boolean;
  allowCrossComputer: boolean;
  allowQueueMatchedBusy: boolean;
  budgetCeilingTokens?: number;
  explicitCollaboration?: { requiresConfirmBeforeWrite?: boolean; requiresIndependentReview?: boolean; minIndependentJudgments?: number };
  followUpKind?: Exclude<IntentPart, "question">;
  parts: readonly IntentPart[];
  status: IntentStatus;
  reason?: string;
  clarified: boolean;
  question?: { field: IntentQuestion; text: string };
  confirmations: readonly {
    questionRequestId: string; questionRevision: number; question: string; field: IntentQuestion;
    requestId: string; revision: number; answer: string;
  }[];
  sources: readonly IntentSource[];
  itemId?: string;
  templateId?: string;
  approvedAction?: IntentAction;
  operationId?: string;
  candidateStatus: "absent" | "accepted" | "rejected";
};

const validText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const sameScope = (a: IntentScope, b: IntentScope) =>
  a.accountScope === b.accountScope && a.project === b.project && a.authorizationRevision === b.authorizationRevision;
const sameMatter = (a: IntentIdentity, b: IntentIdentity) =>
  sameScope(a, b) && a.originSessionKey === b.originSessionKey && a.matterId === b.matterId;
const verified = (entry: UserIntentEvidence, scope: IntentScope) =>
  entry.status === "verified" && validText(entry.id) && sameScope(entry, scope);

function matchesApproval(input: UserIntentInput) {
  const { action, approval } = input;
  if (!action || !approval || approval.consumed !== false || !validText(approval.id) ||
      !sameMatter(input, approval) || approval.revision !== input.revision || approval.requestId !== input.requestId) return false;
  const grant = approval.action;
  switch (action.kind) {
    case "write": return grant?.kind === "write" && validText(action.target) && action.target === grant.target &&
      validText(action.version) && action.version === grant.version;
    case "send": return grant?.kind === "send" && validText(action.recipient) && action.recipient === grant.recipient &&
      validText(action.channel) && action.channel === grant.channel && validText(action.version) && action.version === grant.version;
    case "budget": return grant?.kind === "budget" && count(action.tokens) && action.tokens === grant.tokens;
  }
}

// Accept only complete extracts, never a string cut out of the middle of a
// prohibition. Neither the proposal nor any quote can supply permissions.
function validatedExtract(value: unknown, requestId: string, text: string) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("requestId" in value) ||
      value.requestId !== requestId || Object.keys(value).some(k => !["requestId", "goal", "deliverable"].includes(k))) return;
  const clauses = [text.trim(), ...text.split(/[。；;，,\n]/).map(s => s.trim())];
  const goal = "goal" in value ? value.goal : undefined;
  const deliverable = "deliverable" in value ? value.deliverable : undefined;
  const supported = (s: unknown): s is string => validText(s) && !s.includes("\uFFFC") && clauses.includes(s);
  if (goal === undefined && deliverable === undefined) return;
  if (goal !== undefined && !supported(goal)) return;
  if (deliverable !== undefined && !supported(deliverable)) return;
  return { goal, deliverable };
}

const questions: Record<IntentQuestion, string> = {
  session: "要交给哪个会话？", target: "你指的是哪一项任务？", draft: "要发送哪个版本？",
  template: "要沿用哪份模板？", budget_unit: "预算使用什么单位？",
  scope: "这次允许操作的范围是什么？", goal: "希望交付什么结果？",
};

function only<T>(items: readonly T[]) {
  return items.length === 1 ? items[0] : undefined;
}
function selected<T extends { selected?: boolean }>(items: readonly T[]) {
  const chosen = items.filter(x => x.selected);
  return only(chosen.length ? chosen : items);
}

// An identifier must be named as a whole. A grant for "Lin" is not a grant
// for "Lina", and a reviewed v2 must not be sent when the user says v1.
function mentions(text: string, name: string) {
  const escaped = name.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&");
  return new RegExp("(?<![a-zA-Z0-9_-])" + escaped + "(?![a-zA-Z0-9_-])").test(text);
}

function versionMatches(text: string, version: string) {
  const identifiers = text.match(/(?<![a-zA-Z0-9_-])v\d+(?:\.\d+)*(?![a-zA-Z0-9_-])/gi) ?? [];
  return identifiers.every(id => id === version);
}

function reference(text: string, items: readonly IntentReference[]) {
  const named = items.filter(item => mentions(text, item.id) || mentions(text, item.label));
  return selected(named.length ? named : items);
}

function identifyItem(text: string, items: readonly IntentReference[]) {
  const compact = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  const request = compact(text);
  const named = items.filter(i => request.includes(compact(i.label)));
  if (named.length) return only(named);
  const index = /(?:第|节点|任务|做|的|#|item\s*|task\s*)\s*(\d+|[一二两三四五六七八九十]+)/i.exec(text)?.[1];
  if (!index) return;
  const matches = items.filter(item => item.ordinal === quantity(index));
  // A zero-padded identifier can explicitly distinguish a node from a list position.
  if (index.startsWith("0")) {
    const exact = matches.filter(item => item.label.match(/\d+/g)?.includes(index));
    if (exact.length) return only(exact);
  }
  return only(matches);
}

function namedSession(text: string, sessions: readonly IntentSession[]) {
  return only(sessions.filter(s => [s.label, s.sessionId].some(value => {
    if (!value) return false;
    const label = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("(?<![a-zA-Z0-9_-])" + label + "(?![a-zA-Z0-9_-])").test(text);
  })));
}

// Identity and availability are separate. A matching label without the original
// host, engine and session cannot silently replace an earlier binding.
function routing(input: UserIntentInput, previous: UserIntent | undefined, text: string) {
  const sessions = (input.sessions ?? []).filter(s => verified(s, input) && validText(s.sessionId) &&
    validText(s.computerId) && isSchedulerEngine(s.engine) && (s.label === undefined || validText(s.label)));
  const current = /(?:这个|当前|本|这条)(?:会话|窗口|对话)|这条继续|(?:this|current) session/i.test(text);
  const prefer = /优先|首选|最好|\bprefer(?:ably)?\b/i.test(text);
  const named = /(?:只(?:在|用|让|请|给)|交给|让|请|指定|session|only|use)\s*(?![两一三四五六七八九十\d]+(?:位|名|个))/i.test(text);
  const [primary = "", backup] = text.split(/(?:忙(?:时|则|的话)?|busy)/i, 2);
  const direct = namedSession(primary, sessions);
  const original = previous?.pinnedSessionId;
  const continued = original && only(sessions.filter(s => s.sessionId === original &&
    s.engine === previous.pinnedEngine && s.computerId === previous.pinnedComputerId));
  const preference = !original && previous?.preferences[0];
  const preferred = preference && only(sessions.filter(s => s.sessionId === preference));
  const explicit = direct && (named || prefer || input.replyTo && previous?.question?.field === "session");
  const namedRequest = /(?:只(?:在|用|让|请|给)|指定|交给)\s*[A-Za-z0-9_-]+|\b(?:only|use|prefer) (?:session )?[A-Z]\b/.test(text);
  const target = current ? only(sessions.filter(s => s.selected)) :
    explicit || namedRequest || prefer ? direct : continued || preferred;
  const needsBinding = current || prefer || original || preference || namedRequest;
  if (!target) return { missing: !!needsBinding };
  const soft = explicit ? prefer : !current && !!preference;
  const permitsFallback = backup && /可|允许|交给|用|allow|use/i.test(backup) &&
    !/(?:不(?:要|得|能)?|别|禁止|拒绝)(?:再)?(?:可|允许|交给|用|让|换)|never|do not|don't/i.test(backup);
  const fallback = soft && (permitsFallback
    ? namedSession(backup, sessions)
    : !backup && !explicit && previous?.fallbackWhenBusy ? only(sessions.filter(s => s.sessionId === previous.fallbackWhenBusy)) : undefined);
  if (soft && permitsFallback && !fallback) return { missing: true };
  const alternate = fallback && fallback.computerId === target.computerId && fallback.engine === target.engine ? fallback : undefined;
  const candidate = target.state === "busy" && alternate ? alternate : target;
  return { target, soft, alternate, candidate };
}


// Non-empty arrays are actual constraints. They are never populated from the
// model's free text. Operations still require a separate host admission check.
export function resolveUserIntent(input: UserIntentInput): UserIntent {
  const { accountScope, project, authorizationRevision, matterId, revision, requestId, originSessionKey } = input;
  const identity = { accountScope, project, authorizationRevision, matterId, revision, requestId, originSessionKey };
  const source = (field: string, sourceId: string, quote?: string) =>
    ({ field, sourceId, ...(quote ? { quote } : {}) });
  const rawText = typeof input.text === "string" ? input.text : "";
  const text = instructions(rawText).trim();
  const out: UserIntent = {
    ...identity, intentId: JSON.stringify([accountScope, project, matterId, revision, requestId, originSessionKey, authorizationRevision]),
    userRequestId: requestId, rawText, goal: "", deliverable: "", parts: [], sources: [], confirmations: [],
    acceptanceCriteria: [], hardConstraints: [], forbiddenActions: ["write", "send", "publish"], preferences: [],
    eligibleSessionIds: [], isReadOnly: true, allowCrossComputer: false, allowEngineFallback: false, allowQueueMatchedBusy: false,
    status: "blocked", clarified: false, candidateStatus: input.candidate === undefined ? "absent" : "rejected",
  };
  const ask = (field: IntentQuestion): UserIntent =>
    ({ ...out, status: "clarify", clarified: false, question: { field, text: questions[field] } });
  const block = (reason: string): UserIntent => ({ ...out, status: "blocked", reason });
  const wait = (reason: string): UserIntent => ({ ...out, status: "wait", reason });
  if (![project, matterId, requestId, originSessionKey].every(validText) ||
      !(accountScope === null || validText(accountScope)) || !count(authorizationRevision) || !count(revision)) {
    return block("invalid_identity");
  }

  // History is valid only for this origin and authority. Never treat an older
  // answer as approval for a different question, project or revision.
  const previous = input.previous && sameMatter(input, input.previous) ? input.previous : undefined;
  if (input.previous && !previous) return block("stale_context");
  if (previous && (previous.revision >= revision || previous.requestId === requestId)) return block("stale_revision");
  const reply = input.replyTo;
  if (reply && (!previous?.question || previous.requestId !== reply.requestId || previous.revision !== reply.revision ||
      previous.revision + 1 !== revision)) return block("stale_answer");
  const { matter, operation, action, budget } = input;
  const request = readRequest(text);
  const constraints = new Set([...(matter?.hardConstraints ?? []), ...(previous?.hardConstraints ?? [])]);
  // A verbatim default is a convenience for this request only. Do not turn it
  // into a permanent requirement when the user changes wording or format.
  const defaultCriteria = previous?.sources.some(s => s.field === "defaultCriteria");
  const criteria = new Set([...(matter?.acceptanceCriteria ?? []),
    ...(!defaultCriteria ? previous?.acceptanceCriteria ?? [] : [])]);
  const proposal = validatedExtract(input.candidate, requestId, text);
  const existing = !!(previous || (matter?.goal && matter.goal !== rawText && matter.acceptanceCriteria.length));
  const parts: IntentPart[] = [];
  if (request.cancel) parts.push("cancel");
  else {
    if (request.question) parts.push("question");
    if (existing && request.stillBroken) parts.push("rework");
    if (request.addition) parts.push("new_requirement");
    if ((request.stopWrite && (existing || operation)) || request.deferAddition || request.omitRisk || (previous && !parts.length)) {
      parts.push("constraint_update");
    }
  }
  out.parts = parts.length ? parts : ["fresh"];
  out.followUpKind = out.parts.find((part) => part !== "question");
  const continuation = !!reply || /按原要求|继续|continue|resume/i.test(text);
  const newWording = previous && !continuation && defaultCriteria && previous.goal === previous.rawText;
  out.goal = newWording ? rawText : previous?.goal ?? (matter?.goal || rawText);
  out.deliverable = (continuation ? previous?.deliverable : undefined) ?? rawText;
  if (proposal) out.candidateStatus = "accepted";
  if (operation) out.operationId = operation.id;

  const sources = [source("goal", newWording ? requestId : previous?.requestId ?? (matter?.goal ? matterId : requestId), out.goal),
    source("deliverable", continuation && previous ? previous.requestId : requestId, out.deliverable),
    source("forbiddenActions", requestId)];
  // Extractive suggestions can provide additional citations. They cannot
  // shorten the user's requirements or replace an established matter goal.
  if (proposal?.goal) sources.push(source("candidate.goal", requestId, proposal.goal));
  if (proposal?.deliverable) sources.push(source("candidate.deliverable", requestId, proposal.deliverable));
  if (matter?.acceptanceCriteria.length) sources.push(source("acceptanceCriteria", matterId));
  if (matter?.hardConstraints?.length) sources.push(source("hardConstraints", matterId));
  if (previous) {
    sources.push(source("previous", previous.intentId));
    out.confirmations = previous.confirmations.map(record => ({ ...record }));
  }
  out.sources = sources;
  const add = (key: string) => { constraints.add(key); sources.push(source(key, requestId)); };
  if (request.branch) add("separate_branch");
  if (request.plan) add("plan_first");
  if (request.personal || request.draft) add("origin_only");
  if (request.noSend) add("no_send");
  if (request.noWrite) add("read_only");
  if (request.deferAddition) add("defer_new_requirement");
  if (request.changes) criteria.add("changes");
  if (request.risk) criteria.add("risk");
  if (request.omitRisk) criteria.delete("risk");
  if (request.changes || request.risk || request.omitRisk) sources.push(source("acceptanceCriteria", requestId));
  if (request.draft) criteria.add("draft");
  if (request.plan) criteria.add("plan");
  if (request.deferAddition) criteria.delete("explanation");
  // An explanation after stopping work does not reactivate the old repair
  // criteria, even when the host still has them in its historical snapshot.
  const explainingStoppedWork = previous?.hardConstraints.includes("read_only") &&
    previous.acceptanceCriteria.includes("explanation") && !request.stillBroken && !request.addition;
  if (request.explain && (request.stopWrite || explainingStoppedWork)) {
    criteria.clear();
    out.goal = rawText;
    sources.push(source("goal", requestId, rawText));
  }
  if (request.explain && !request.cancel) criteria.add("explanation");
  if (criteria.size === 0) {
    criteria.add(out.deliverable);
    sources.push(source("defaultCriteria", continuation && previous ? previous.requestId : requestId));
  }
  out.acceptanceCriteria = [...criteria];
  out.hardConstraints = [...constraints];
  // A follow-up can ask about a cancelled matter but cannot make it active
  // again, including when an intervening turn was already blocked.
  if (previous?.status === "cancel" || previous?.reason === "cancelled_matter") {
    out.operationId = previous.operationId;
    return block("cancelled_matter");
  }

  const reviewCount = request.independentCount ?? previous?.explicitCollaboration?.minIndependentJudgments;
  if (reviewCount !== undefined) {
    if (!count(reviewCount) || reviewCount < 1) return ask("scope");
    out.explicitCollaboration = { requiresIndependentReview: true, minIndependentJudgments: reviewCount };
    sources.push(source("explicitCollaboration", request.independentCount ? requestId : previous!.requestId));
  }
  if (request.plan || previous?.explicitCollaboration?.requiresConfirmBeforeWrite) {
    out.explicitCollaboration = { ...out.explicitCollaboration, requiresConfirmBeforeWrite: true };
  }
  const summary = /([一二两三四五六七八九十\d]+)\s*句话?摘要/.exec(text);
  if (summary) {
    for (const constraint of constraints) if (constraint.startsWith("summary_sentences:")) constraints.delete(constraint);
    const sentences = quantity(summary[1]);
    if (!sentences || !count(sentences)) return ask("goal");
    add("summary_sentences:" + sentences);
  }
  const references = (input.references ?? []).filter(r => verified(r, input) && validText(r.label));
  const refs = (kind: IntentReference["kind"]) => references.filter(r => r.kind === kind);
  const item = identifyItem(text, refs("item"));
  const itemRequested = /(?:第|节点|任务|做|#|item\s*|task\s*)\s*(\d+|[一二两三四五六七八九十]+条)/i.test(text);
  if (item) {
    out.itemId = item.id;
    sources.push(source("itemId", item.id, item.label));
  } else if (previous?.itemId && !itemRequested && refs("item").some(i => i.id === previous.itemId)) {
    out.itemId = previous.itemId;
    sources.push(source("itemId", previous.itemId));
  }
  const reuse = request.reuseTemplate || (reply && previous?.question?.field === "template");
  const template = reuse ? reference(text, refs("template")) :
    !summary && previous?.templateId ? only(refs("template").filter(t => t.id === previous.templateId)) : undefined;
  if (template) {
    out.templateId = template.id;
    sources.push(source("templateId", template.id));
  }
  out.hardConstraints = [...constraints];

  const route = routing(input, previous, text);
  if (route.target) {
    const { target, candidate, alternate } = route;
    if (route.soft) {
      out.preferences = [target.sessionId];
      if (alternate) {
        out.fallbackWhenBusy = alternate.sessionId;
        sources.push(source("fallbackWhenBusy", alternate.id));
      }
    } else {
      out.pinnedComputerId = target.computerId;
      out.pinnedEngine = target.engine;
      out.pinnedSessionId = target.sessionId;
    }
    sources.push(source(route.soft ? "preferences" : "pinnedSessionId", target.id));
    if (candidate.state === "idle") out.eligibleSessionIds = [candidate.sessionId];
  }
  const grant = matchesApproval(input);
  const unitQuestion = reply && previous?.question?.field === "budget_unit" ? instructions(previous.rawText) : undefined;
  const ceiling = readCeiling(text, !!budget || previous?.budgetCeilingTokens !== undefined, unitQuestion);
  const previousCeiling = previous?.budgetCeilingTokens;
  const limit = previousCeiling === undefined ? budget?.ceilingTokens :
    Math.min(previousCeiling, budget?.ceilingTokens ?? previousCeiling);
  const approvedBudget = action?.kind === "budget" && grant && action.tokens === ceiling.tokens;
  if (ceiling.tokens !== undefined || limit !== undefined) {
    out.budgetCeilingTokens = approvedBudget ? ceiling.tokens : Math.min(limit ?? Infinity, ceiling.tokens ?? Infinity);
    sources.push(source("budgetCeilingTokens", ceiling.tokens !== undefined ? requestId : previous?.requestId ?? matterId));
  }
  // A pending decision or exhausted budget must never keep a running action
  // eligible after the user has asked us to stop.
  if (request.cancel && (input.activeMatterCount ?? 1) > 1 && !item) return ask("target");
  if (request.cancel) return { ...out, status: "cancel", clarified: true, eligibleSessionIds: [],
    reason: operation && operation.state !== "stopped" ? "stop_pending" : "cancel_requested" };
  if (request.stopWrite && operation && operation.state !== "stopped") {
    out.eligibleSessionIds = [];
    return wait(operation.revision === revision ? "stop_pending" : "stale_receipt");
  }
  // A different operation or an unrelated follow-up cannot settle the original
  // delivery. Preserve its identity until the host supplies a matching receipt.
  if (previous?.reason === "receipt_unknown" && (!operation || operation.id !== previous.operationId ||
      operation.revision !== revision || operation.state !== "completed")) {
    out.operationId = previous.operationId;
    out.eligibleSessionIds = [];
    return wait("receipt_unknown");
  }
  if (!text.replaceAll("\uFFFC", "").trim()) return ask("goal");
  if (budget) {
    const { usedTokens, reservedTokens = 0, nextTokens, ceilingTokens } = budget;
    if (![usedTokens, reservedTokens, nextTokens, ceilingTokens].every(count)) return block("invalid_budget");
    const remaining = (out.budgetCeilingTokens ?? ceilingTokens) - usedTokens - reservedTokens;
    if (remaining < nextTokens || remaining <= 0) return block("budget_exceeded");
  }
  if (out.budgetCeilingTokens === 0) return block("budget_exceeded");
  if (previous?.question && !reply) return ask(previous.question.field);
  if (route.missing) return ask("session");
  if (/^(?:继续|接着做|continue|resume)[。.!！]?$/i.test(text) && !previous && !route.target &&
      !out.itemId && (!matter?.goal.trim() || matter.goal.trim() === text)) return ask("target");
  if ((itemRequested || previous?.itemId) && !out.itemId) return ask("target");
  if ((reuse || previous?.templateId && !summary) && !template) return ask("template");
  if (request.stillBroken && !existing) return ask("target");
  if (ceiling.unclear) return ask("budget_unit");

  const draft = reference(text, refs("draft"));
  if (request.send && !draft && (refs("draft").length || /(?:这|那)(?:一)?版|that version|this version/i.test(text))) return ask("draft");
  if (reply && previous?.question) {
    const { field } = previous.question;
    if ((field === "target" && !out.itemId) || (field === "session" && !route.target) ||
        (field === "draft" && !draft) || (field === "template" && !out.templateId) ||
        (field === "budget_unit" && ceiling.tokens === undefined)) return ask(field);
    out.confirmations = [...out.confirmations, { questionRequestId: previous.requestId, questionRevision: previous.revision,
      question: previous.question.text, requestId, revision, field, answer: rawText }];
    sources.push(source(field + ".question", previous.requestId, previous.question.text),
      source(field + ".answer", requestId, rawText));
  }
  out.clarified = true;
  if (operation && operation.revision !== revision) return wait("stale_receipt");
  if (request.send && (operation?.state === "unknown" || operation?.state === "running")) return wait("receipt_unknown");
  if (request.send && operation?.state === "completed") return { ...out, status: "answer" };
  if (request.receipt) return operation?.state === "completed" ? { ...out, status: "answer" } : wait("receipt_unknown");
  if (request.question && !request.stillBroken && !request.addition && !request.stopWrite) {
    return { ...out, status: "answer", eligibleSessionIds: [] };
  }
  if (route.candidate && route.candidate.state !== "idle") return wait(route.candidate.state);
  if (reviewCount && new Set(input.reviewerIds?.filter(validText)).size < reviewCount) return wait("reviewers");

  const policy = readRequest(out.hardConstraints.join("\n"));
  if (reply && (action || request.send || request.write || previous?.question?.field === "draft")) return wait("approval");
  if (action?.kind === "budget") return approvedBudget ? wait("approval") : block("budget_approval");
  if ((request.send || request.write) && !budget && out.budgetCeilingTokens !== undefined) return wait("budget_unknown");
  if (request.send && !request.question) {
    if (policy.noSend || policy.restrict || request.restrict || constraints.has("read_only")) return block("forbidden_send");
    if (!grant || action?.kind !== "send") return wait("approval");
    if ((draft && action.version !== draft.id) || !versionMatches(text, action.version) ||
        !directsSend(text, action.recipient, action.channel)) {
      return block("send_scope");
    }
    if (constraints.has("origin_only") || constraints.has("no_send")) {
      // Only a fresh, one-off confirmation of a verified draft may replace
      // that draft's temporary restriction. Never override standing policy.
      const temporary = previous && readRequest(instructions(previous.rawText)).draft &&
        /先(?:不要|别|不)发|暂不发|只给我看/.test(previous.rawText) &&
        !/永远|任何时候|禁止|不得|never/i.test(previous.rawText);
      if (!temporary || !draft || matter?.hardConstraints?.some(c => c === "origin_only" || c === "no_send") ||
          !/确认|看过了/.test(text) || !/这(?:一)?版/.test(text) || !/[一1]次/.test(text)) return block("forbidden_send");
      out.hardConstraints = out.hardConstraints.filter(c => c !== "origin_only" && c !== "no_send");
      sources.push(source("draftConfirmation", requestId, rawText));
    }
    out.forbiddenActions = ["write", "publish"];
    out.approvedAction = { kind: "send", recipient: action.recipient, channel: action.channel, version: action.version };
  } else if (request.write) {
    if (policy.restrict || constraints.has("read_only")) return block("forbidden_write");
    if (!grant || action?.kind !== "write") return wait("approval");
    if (!directsWrite(text, action.target) || !versionMatches(text, action.version)) return block("write_scope");
    out.forbiddenActions = ["send", "publish"];
    out.approvedAction = { kind: "write", target: action.target, version: action.version };
  } else {
    const direct = request.question || request.draft || request.summarize || request.reuseTemplate || request.changes;
    return { ...out, status: direct && !route.target ? "answer" : "ready" };
  }

  out.isReadOnly = false;
  sources.push(source("approvedAction", input.approval!.id));
  return { ...out, status: "ready" };
}
