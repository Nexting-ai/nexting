import type { RoutingBudgetController } from "./routing-budget.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { DEFAULT_QUOTA_PRESSURE_PERCENT, validateUsageTokens, type TaskBudgetController } from "./budget.js";
import {
  computeCodexBillingTokens,
  evaluateCodexShadowAdvice,
  summarizeCodexShadowRecords,
  type CodexShadowAdvice,
  type CodexShadowSummary,
  type ContextHandoffMetadata,
  type DispatchOutcomeInput,
  type DispatchOutcomeRecord,
} from "./codex-shadow.js";
import type { Ledger } from "./scheduler/ledger.js";
import { ENGINE_NAME, SCHEDULER_ENGINES, type SchedulerEngineId, type Usage } from "./scheduler/types.js";
import { isSyntheticSession, normalizeWorkspacePath, type SessionCard, type SessionSnapshotReader } from "./snapshot.js";

import type { SessionSnapshotStoreV2 } from "./snapshot-v2.js";
import { constraintBody, markdownFenceLines, scopedConstraintLines, hasTrailingQualification, ambiguousBarePath, handoffBinding, introducesList, matchesEvidenceOwner, joinedCredentialSuffix, incompleteClause, incompleteList, cookieHeader, credentialBlock, credentialStart, credentialQuote, quotedCredential, unquoteCredential, scalarPrefix, protectionIndex, extractSessionCues } from "./snapshot-evidence.js";
import { getCardEligibilityDecision, isTrustedScopeAuthorizedForRef, sameSessionRef, type SessionRef, type SessionEvidenceResultV2, type HandoffSourceEvidenceBundle, type SessionSnapshotPortV2, type TrustedSnapshotAuthScope } from "./portable/contracts-v2.js";

const digestField = /[\w-]+[ \t]*=[ \t]*(?:"(?:\\.|[^"\\])*"|[\w.\/+:-]+)/.source;
const digestFields = "(?<=Digest[ \\t])" + digestField + "(?:[ \\t]*,[ \\t]*" + digestField + ")*";
const credentialLine = new RegExp(credentialStart, "iu");
const credentialAssignment = new RegExp("(" + credentialStart + ")(" + digestFields + "|" +
  quotedCredential + "|" + /\S+?(?=$|[\s,;，；。]|并且|而且|同时|以及|或者|或)/.source + ")", "giu");
const credentialToken = /\b(?:sk-|gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-)[\w-]{12,}(?![\w-]|\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|json|yml|yaml|toml|md|txt|env|sh|css|html)\b)/gu;
const variable = /^(?:\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\}|<[A-Za-z_][\w.-]*>)$/u;

const fileContext = /\s+(?:when|while|before|after)\s+(?:editing|changing|updating|reading|writing|opening|modifying)\s+[\w@./~ -]+(?:\.[\w-]+|\/)[.!]?$/iu;

const clauseSeparator = /^\s*(?:[,;，；。]\s*(?:(?:and|or|nor|but|then|while|plus)\s+|(?:并且|而且|同时|以及|或者|或)\s*)?|(?:and|or|nor|but|then|while|plus)\s+|(?:并且|而且|同时|以及|或者|或)\s*)(?:do\s+)?$/iu;

const connector = /\b(?:and|or|nor|but|then|while|plus)\b|并且|而且|同时|以及|或者|或/iu;
const sharedAction = /(?:\b(?:delete|remove|drop|edit|modify|change|update|overwrite|publish|share|upload|send|copy|move|rename|read|write|touch|alter|truncate|replace|open|commit|push)\s+|(?:删除|修改|编辑|发布|上传|移动|覆盖|读取|写入|提交)\s*)/iu;
const resource = /^(?:(?:the|table|file|database|bucket)\s+)*[\p{L}\p{N}_@./~-]+[.!]?\s*$/iu;

const embeddedLimit = /[\p{Script=Han}]|[\\/][\w.-]+[\\/]|(?:never|must|cannot|donot|avoid|keep|only)(?:delete|remove|drop|edit|touch|change|modify|use|publish|read|write)|\.(?:[cm]?[jt]sx?|py|go|rs|java|json|ya?ml|toml|md|txt|env|sh|css|html|db|sql)\b/iu;

function redactCookie(line: string): string | null {
  const header = cookieHeader.exec(line);
  if (!header) return line;
  const end = header.index + header[0].length;
  const body = line.slice(end).trim();
  if (body === "[redacted]") return line;
  if (!body || protectionIndex(body) !== Infinity || embeddedLimit.test(body)) return null;
  const parts = body.split(";");
  for (const [index, part] of parts.entries()) {
    const field = part.trim();
    if (index && /^(?:httponly|secure|partitioned)$/iu.test(field)) continue;
    if (!/^[\w.-]+[ \t]*=[ \t]*(?:"[^"\\]*"|[^\s;"\\]*)$/u.test(field)) return null;
  }
  return line.slice(0, end) + "[redacted]";
}

function redactAssignments(line: string): string | null {
  const assignments = [...line.matchAll(credentialAssignment)];
  let output = "", cursor = 0;
  for (const [index, match] of assignments.entries()) {
    const [full, prefix, value] = match;
    const start = match.index!;
    const end = start + full.length;
    const next = assignments[index + 1]?.index ?? line.length;
    const tail = line.slice(end, next);
    const quoted = credentialQuote.test(value[0]);
    const placeholder = variable.test(unquoteCredential(value)) || value === "[redacted]";
    output += line.slice(cursor, start) + prefix;
    cursor = end;
    if (value.endsWith("\\") || (quoted && joinedCredentialSuffix.test(line.slice(end)))) return null;
    if (!quoted && !placeholder && ambiguousBarePath(prefix, value)) return null;
    if (!quoted && !placeholder && (protectionIndex(value) !== Infinity || embeddedLimit.test(value))) return null;
    const plainScalar = !quoted && /[:：]/u.test(prefix) && scalarPrefix.test(line.slice(0, start));
    const context = !plainScalar && fileContext.exec(tail);
    if (/^\s+in\s+(?:the\s+)?logs?[.!]?$/iu.test(tail)) {
      output += placeholder ? value : "[redacted]";
      continue;
    }
    if (quoted && /^\s+https?:\/\/[^\s"'\x60“”‘’「」『』]+$/iu.test(tail) && URL.canParse(tail.trim())) {
      output += placeholder ? value : "[redacted]";
      continue;
    }
    const limit = protectionIndex(tail);
    if (limit !== Infinity && (!context || limit < context.index)) {
      // Keep an independently bounded instruction. Unclassified intervening words could be secret.
      if (!clauseSeparator.test(tail.slice(0, limit)) && !(quoted && /^\.\s+$/u.test(tail.slice(0, limit)))) return null;
      output += placeholder ? value : "[redacted]";
      continue;
    }
    const clause = context ? tail.slice(0, context.index) : tail;
    if (quoted && /^\s*[}\]]*[,.;!?，。；！？]?\s*$/u.test(clause)) {
      output += placeholder ? value : "[redacted]";
      continue;
    }
    const action = sharedAction.exec(clause);
    if (connector.test(clause) || (action && /[,;，；]/u.test(clause))) {
      if (action) {
        if (protectionIndex(line.slice(0, start)) === Infinity ||
            !clauseSeparator.test(tail.slice(0, action.index)) ||
            !resource.test(clause.slice(action.index + action[0].length)) || next < line.length) return null;
        output += placeholder ? value : "[redacted]";
        continue;
      }
      if (quoted) return null;
      // A comma-delimited list of literal words is a single credential value.
      if (!/^\s*[,，]\s*[\w-]+\s+and\s+[\w-]+\s*$/iu.test(clause)) return null;
    } else if (quoted || !plainScalar && /[^\s\p{P}]/u.test(clause)) {
      // Dropping unclassified prose could broaden the scope of a protected instruction.
      return null;
    }
    output += placeholder && !tail.trim() ? value : "[redacted]";
    if (plainScalar) {
      if (protectionIndex(line.slice(next)) !== Infinity) return null;
      return output;
    }
    output += context ? context[0] : next < line.length ? " " : "";
    cursor = next;
  }
  return output + line.slice(cursor);
}

// Protect a validated parameter separator from the prose assignment parser until the final pass.
const queryEquals = "\uE000";
const parameterPrefix = /(?:x(?:amz|goog|hub|slack|stripe|shopify|vercel)|aws|gcp|azure|oauth|hmac|webhook)?/.source;
const parameterSecret = /(?:key|apikey|accesskey(?:id)?|secret|secretkey|token|securitytoken|accesstoken|refreshtoken|idtoken|auth|authtoken|password|passwd|passphrase|session|sessionid|sid|credential|privatekey|clientsecret|sig|signature(?:256)?|jwt)/.source;
const sensitiveParameter = new RegExp("^" + parameterPrefix + parameterSecret + "$", "iu");

function ambiguousUrlTail(tail: string) {
  return /^[ \t]+\S/u.test(tail) &&
    !/^[ \t]+(?:[.,;!?，。；！？]|(?:and|or|but|if|when|unless|until|after|before|only|in|on|with|without|for|during)\b|[a-z][a-z0-9+.-]*:\/\/)/iu.test(tail);
}

function redactUrlParameters(text: string): string | null {
  const urls = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\/)[^\s?#]*([?#][^\s]*)/giu;
  let output = "", cursor = 0;
  for (const match of text.matchAll(urls)) {
    const end = match.index! + match[0].length;
    const query = match[1];
    const tail = text.slice(end);
    if (/[?#&;]$/u.test(query) && /^[ \t]+\S+[ \t]*=/u.test(tail)) return null;
    if (query === "?" || query === "#") continue;
    const parts = query.split(/([?#&;])/u);
    let sensitive = false, endsWithSecret = false;
    for (let i = 2; i < parts.length; i += 2) {
      const field = parts[i];
      endsWithSecret = false;
      const equals = field.indexOf("=");
      if (sensitive && parts[i - 1] !== "#" && equals <= 0) return null;
      const name = equals < 0 ? field : field.slice(0, equals);
      let decoded: string;
      try { decoded = decodeURIComponent(name); } catch { return null; }
      if (/[=&?#;:\s\\\p{Cc}]/u.test(decoded)) return null;
      if (!sensitiveParameter.test(decoded.replace(/[-_]/gu, "")) && !credentialLine.test(decoded + "=")) continue;
      const value = field.slice(equals + 1);
      if (equals < 0 || !value || /%(?![\da-f]{2})/iu.test(value)) return null;
      const placeholder = variable.test(value) || value === "[redacted]";
      if (!placeholder && /[\\+"'\x60“”‘’「」『』$<>{}|\p{Cc}\p{Script=Han}]/u.test(value)) return null;
      parts[i] = name + queryEquals + (placeholder ? value : "[redacted]");
      sensitive = true;
      endsWithSecret = !placeholder;
    }
    if (!sensitive) continue;
    if (/[?&;]$/u.test(query) || /^\s*(?:[+&|\\$"'\x60“”‘’「」『』]|\.\s+\S)/u.test(tail)) return null;
    if (endsWithSecret && ambiguousUrlTail(tail)) return null;
    output += text.slice(cursor, end - query.length) + parts.join("");
    cursor = end;
  }
  return output + text.slice(cursor);
}

// The entire suffix is a capability on webhook endpoints, including tenant and workflow ids.
function redactWebhookPaths(text: string): string | null {
  const hooks = /(?:\bhooks\.slack(?:-gov)?\.com(?::\d+)?\/(?:services|workflows)\/|\bhooks\.zapier\.com(?::\d+)?\/hooks\/catch\/|\/(?:webhooks?|webhookb2|incomingwebhook)\/|\/bot(?=\d+(?::|%3a)))(\S*)/giu;
  let output = "", cursor = 0;
  for (const match of text.matchAll(hooks)) {
    const secret = match[1];
    // A repository directory named webhook is not an endpoint. Keep host-like
    // prefixes and opaque capability paths on the redaction path.
    if (/^\/webhooks?\//iu.test(match[0])) {
      const prefix = /[^\s"'\x60(<>]*$/u.exec(text.slice(0, match.index))![0];
      const endpoint = /\/\/|^(?:localhost\b|[^/]+\.\w+\b|[^/]+:\d+)/iu.test(prefix);
      if (!endpoint && /^(?:[\w.-]+\/)*[\w.-]+\.[a-z]\w{0,11}[.,;。"'\x60)]*$/iu.test(secret)) continue;
    }
    const end = match.index! + match[0].length;
    const tail = text.slice(end);
    if (!secret || /^[?#]/u.test(secret) || /^\d+(?::|%3a)(?:$|[/?#])/iu.test(secret) ||
        !/[\p{L}\d]/u.test(secret) || /[\\+"'$\x60“”‘’「」『』<>{}|\p{Cc}\p{Script=Han}]|%(?![\da-f]{2})/iu.test(secret) ||
        /^[ \t]*(?:[+&|\\$"'\x60“”‘’「」『』]|\.\s+\S)/u.test(tail) ||
        ambiguousUrlTail(tail)) return null;
    output += text.slice(cursor, end - secret.length) + "[redacted]";
    cursor = end;
  }
  return output + text.slice(cursor);
}

function redactUrlCredentials(text: string): string | null {
  if (text.includes(queryEquals)) return null;
  const urls = /(\b[a-z][a-z0-9+.-]*:\/\/|(?<![\w:/])\/\/)([^/?#\\\s\p{Cc}]*)/giu;
  let output = "", cursor = 0;
  for (const match of text.matchAll(urls)) {
    const [full, scheme, authority] = match;
    const end = match.index! + full.length;
    const tail = text.slice(end);
    if (/^(?![\r\n])[\\\p{Cc}]/u.test(tail) || /^\s+[^/?#\s]*@/u.test(tail)) return null;
    const at = authority.lastIndexOf("@");
    if (at < 0) {
      if (authority.includes(":") && !URL.canParse("https://" + authority)) return null;
      continue;
    }
    if (/^[ \t]+[^/?#\r\n]*@/u.test(tail)) return null;
    const host = authority.slice(at + 1);
    if (!at || !host || !URL.canParse("https://" + host)) return null;
    output += text.slice(cursor, match.index) + scheme + "[redacted]@" + host;
    cursor = end;
  }
  const masked = redactWebhookPaths(output + text.slice(cursor));
  return masked === null ? null : redactUrlParameters(masked);
}

function redactHandoff(text: string): string | null {
  const sanitized = redactUrlCredentials(text);
  if (sanitized === null) return null;
  const lines = sanitized
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/gu, "[redacted]")
    .replace(/\bwhsec_[\w-]+/gu, "[redacted]")
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gu, "[redacted]")
    .split(/\r?\n/u);
  if (lines.some(line => /\\[ \t]*$/u.test(line) && credentialLine.test(line))) return null;
  const output: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (cookieHeader.test(lines[i])) {
      const masked = redactCookie(lines[i]);
      const next = lines[i + 1];
      if (masked === null || (next && (/^\s+\S/u.test(next) || /[;\\]\s*$/u.test(lines[i])))) return null;
      lines[i] = masked;
    }
    const block = credentialBlock(lines, i);
    if (!block) {
      output.push(lines[i]);
      continue;
    }
    if (block.end === i || ("ambiguous" in block && block.ambiguous)) return null;
    if ("masked" in block && block.masked !== undefined) {
      output.push(block.masked);
      i = block.end;
      continue;
    }
    if (lines.slice(i + 1, block.end + 1).some(line => protectionIndex(line) !== Infinity)) return null;
    const header = lines[i].replace(/([:：=])[ \t]*(?:[|>][+\-\d]*)?[ \t]*(?:#.*)?$/u, "$1");
    const value = lines[i + 1];
    if (!block.explicit && block.end === i + 1 && variable.test(unquoteCredential(value.trim()))) {
      output.push(header, value);
    } else if (block.explicit) {
      output.push(header + " [redacted]");
    } else {
      output.push(header, value.match(/^\s*/u)![0] + "[redacted]");
    }
    i = block.end;
  }
  const safe: string[] = [];
  for (const line of output) {
    const masked = redactAssignments(line);
    if (masked === null) return null;
    safe.push(masked.replace(credentialToken, "[redacted]"));
  }
  return safe.join("\n").replaceAll(queryEquals, "=");
}

function mergeProtectedConstraints(prompt: string, rules: readonly string[]) {
  if (!rules.length) return prompt;
  const lines = prompt.split("\n");
  const { fenced, unclosedAt } = markdownFenceLines(lines);
  if (unclosedAt !== undefined) return null;
  const scoped = scopedConstraintLines(lines.map((line, i) => fenced.has(i) ? "~~~" : line));
  const coverage = lines.map((line, i) => fenced.has(i) ? " ".repeat(line.length) : line).join("\n");
  // Keep quoted operands inside a real rule matchable, but ignore rules starting inside quotes.
  const quotes = [...coverage.matchAll(new RegExp(quotedCredential, "gu"))];
  const present: { index: number; start: number; end: number; task?: string }[] = [];
  for (const [index, rule] of rules.entries()) {
    if (!rule) return null;
    let found = false;
    for (let start = coverage.indexOf(rule); start >= 0; start = coverage.indexOf(rule, start + rule.length)) {
      if (scoped.size && scoped.has(coverage.slice(0, start).split("\n").length - 1)) continue;
      if (quotes.some(match => match.index! < start && start < match.index! + match[0].length)) continue;
      const end = start + rule.length;
      if (hasTrailingQualification(prompt.slice(end))) continue;
      // Match whole clauses only. A rule quoted inside another instruction is not coverage.
      const prefix = prompt.slice(0, start).trimEnd();
      // A colon can introduce text to manipulate. Only explicit governing labels count.
      if (/[:：]$/u.test(prefix) &&
          !/(?:^|[\n。！？；;])\s*(?:(?:任务|task)\s*[\p{L}\p{N}_-]+|rules?|constraints?|requirements?|规则|约束|要求)\s*[:：]$/iu.test(prefix)) continue;
      if (prefix && !/[:：。！？；;.!?]$/u.test(prefix) && !prompt.slice(prefix.length, start).includes("\n")) {
        if (rules.length > 1 && /\s/u.test(prompt[start - 1])) return null;
        continue;
      }
      const terminated = /[。！？；;.!?]$/u.test(rule) && (end === prompt.length || /\s/u.test(prompt[end]));
      if (!terminated && !/^[ \t\r]*(?:$|\n|[。！？；;!?]|\.(?:\s|$))/u.test(prompt.slice(end))) {
        if (rules.length > 1 && /\s/u.test(prompt[end])) return null;
        continue;
      }
      if (found) return null;
      found = true;
      const label = /(?:^|[\n。！？；;])\s*(?:任务|task)\s*([\p{L}\p{N}_-]+)[ \t]*(?:[:：]\s*|\n[ \t]*)$/iu.exec(prompt.slice(0, start));
      present.push({ index, start, end, task: label?.[1].toLowerCase() });
    }
  }
  if (!present.length) return prompt + "\n\n" + rules.join("\n");
  const first = present[0].index, last = present.at(-1)!.index;
  let merged = prompt;
  if (present.some((entry, i) => i > 0 && present[i - 1].end > entry.start)) {
    // Independent labelled tasks keep their own scopes. Never insert history inside a task.
    if (last - first + 1 !== present.length || present.some(entry => !entry.task) ||
        new Set(present.map(entry => entry.task)).size !== present.length) return null;
  } else {
    for (let i = present.length - 1; i > 0; i--) {
      const prev = present[i - 1], next = present[i];
      if (prev.index + 1 === next.index) continue;
      const lineStart = prompt.lastIndexOf("\n", next.start - 1) + 1;
      if (prev.task || next.task || lineStart < prev.end || prompt.slice(lineStart, next.start).trim() ||
          !/^[ \t\r]*\n/u.test(prompt.slice(prev.end))) return null;
      merged = merged.slice(0, lineStart) + rules.slice(prev.index + 1, next.index).join("\n") + "\n" + merged.slice(lineStart);
    }
  }
  return [rules.slice(0, first).join("\n"), merged, rules.slice(last + 1).join("\n")].filter(Boolean).join("\n\n");
}

function safeConstraint(text: string) {
  const body = constraintBody(text);
  const [heading, ...lines] = body.split(/\r?\n/u);
  const list = introducesList(heading, lines);
  if (!list && incompleteClause(body)) return "";
  if (list && (!lines.some(line => /[\p{L}\p{N}]/u.test(line)) || incompleteList(lines, !introducesList(heading), heading))) return "";
  const safe = redactHandoff(text);
  if (!safe || introducesList(safe)) return "";
  if (safe === text && !safe.includes("[redacted]")) return safe;
  // A masked endpoint cannot serve as the sole file target of an edit rule.
  if (/\/webhooks?\/\[redacted\]/iu.test(safe) &&
      /\b(?:change|edit|modify|delete|remove|update|touch|overwrite|write|replace)\b|修改|编辑|删除|替换/iu.test(body)) return "";
  const meaning = safe.replace(/\[redacted\]/gu, "")
    .replace(/\b(?:never|no|not|do|must|only|should|always|please|constraints?|this|that|these|those|the|a|an|to|any|it)\b|禁止|不得|不要|必须|严禁|请勿|仅限/giu, "");
  const object = meaning.replace(/\b(?:edit|change|alter|modify|update|touch|delete|remove|overwrite|write|read|share|expose|publish|send|use|copy|reveal|disclose|keep|preserve|print|log|commit|push|upload|replace|leak)\b|修改|编辑|删除|替换|保留|泄露|分享|发送|发布|使用/giu, "");
  if (!/\p{L}/u.test(object)) return "";
  // A bare assignment identifies a category but conveys no instruction.
  if (/^\s*[\w-]+\s*[:：=]\s*$/u.test(meaning)) return "";
  return safe;
}

export function evaluateHandoffSourceEvidence(
  bundle: HandoffSourceEvidenceBundle,
  options?: { auth?: TrustedSnapshotAuthScope; expectedSnapshotDigest?: string },
) {
  if (bundle.evidenceStatus === "not_applicable_open_new_no_prior_history") return { allowed: true, protectedConstraints: [] } as const;
  const auth = options?.auth;
  if (!auth) return { allowed: false, reason: "missing_auth" } as const;
  const scope = isTrustedScopeAuthorizedForRef(auth, bundle.sourceRef);
  if (!scope.ok) return { allowed: false, reason: scope.reason } as const;
  const checkSlice = (result: SessionEvidenceResultV2) => {
    if (result.status !== "ok") return { allowed: false, reason: result.status } as const;
    const { slice } = result;
    if (!matchesEvidenceOwner(slice, auth.userId, options?.expectedSnapshotDigest) || !sameSessionRef(slice.ref, bundle.sourceRef) ||
        slice.authorizationRevision !== auth.currentAuthorizationRevision ||
        (options?.expectedSnapshotDigest !== undefined && slice.snapshotDigest !== options.expectedSnapshotDigest)) {
      return { allowed: false, reason: "source_mismatch" } as const;
    }
    const ordered = slice.items.filter(item => item.protected)
      .sort((a, b) => (a.turnIndex ?? 0) - (b.turnIndex ?? 0));
    const protectedConstraints = [...new Set(ordered.map(item => safeConstraint(item.text.trim())))];
    if (protectedConstraints.includes("") || slice.unreadableNotice || slice.protectedItemsOmitted || protectedConstraints.length < bundle.sourceTotalConstraintsCount) {
      return { allowed: false, reason: "protected_evidence_incomplete" } as const;
    }
    return { allowed: true, protectedConstraints } as const;
  };
  const initial = checkSlice(bundle.evidenceResult);
  if (!initial.allowed && initial.reason === "protected_evidence_incomplete" &&
      bundle.snapshotPort && options?.expectedSnapshotDigest) {
    return checkSlice(bundle.snapshotPort.getEvidenceSlice(auth, bundle.sourceRef,
      { accountScope: auth.accountScope, ...bundle.retrievalHint, maxEvidenceTokens: Math.min(1500, bundle.retrievalHint?.maxEvidenceTokens ?? 1500) },
      options.expectedSnapshotDigest, auth.currentAuthorizationRevision));
  }
  return initial;
}

type PartialDispatchSession = Omit<SessionCard, "contextTokens" | "turnCount" | "lastActivityAt" | "cacheState"> & {
  readStatus: "partial"; hasReliableRuntimeLifecycle: true; truncated?: boolean;
  contextTokens: number | null; turnCount: number | null; lastActivityAt: number | null;
  cacheState: "hot" | "cold" | "unknown";
};
type DispatchSession = (SessionCard | PartialDispatchSession) & {
  accountScope?: SessionRef["accountScope"]; snapshotRef?: SessionRef; authorizationRevision?: number; activityVersion?: number; snapshotEpoch?: string; runtimeAdvanced?: boolean;
};

const cardOwners = new WeakMap<object, string>();
const visibleDigests = new WeakMap<object, string>();

function sameAuthority(a: TrustedSnapshotAuthScope, b: TrustedSnapshotAuthScope) {
  return a.userId === b.userId && a.accountScope === b.accountScope &&
    a.currentAuthorizationRevision === b.currentAuthorizationRevision;
}

function matchesOwner(card: DispatchSession, auth?: TrustedSnapshotAuthScope) {
  // A snapshot copy without its private binding cannot be treated as a legacy card.
  if (card.snapshotRef !== undefined || card.authorizationRevision !== undefined || cardOwners.has(card)) {
    if (!auth || !cardOwners.has(card) || cardOwners.get(card) !== auth.userId) return false;
  }
  if ("userId" in card && card.userId !== undefined && card.userId !== auth?.userId) return false;
  return true;
}

function matchesScope(card: DispatchSession, auth?: TrustedSnapshotAuthScope) {
  if (!matchesOwner(card, auth)) return false;
  if (!auth) return true;
  if (card.accountScope !== undefined && card.accountScope !== auth.accountScope) return false;
  if (card.authorizationRevision !== undefined && card.authorizationRevision !== auth.currentAuthorizationRevision) return false;
  const ref = { ...card, accountScope: auth.accountScope };
  return isTrustedScopeAuthorizedForRef(auth, ref).ok && (!card.snapshotRef ||
    (sameSessionRef(card.snapshotRef, ref) && card.authorizationRevision === auth.currentAuthorizationRevision));
}
type SelectionMode = "auto_select" | "explicit_pin";
export type DispatchReader = Pick<SessionSnapshotReader, "list"> & {
  stateEpoch?(): number;
  get(id: string, mode?: SelectionMode): DispatchSession | undefined;
  needsRefresh?(ref: SessionRef, auth: TrustedSnapshotAuthScope): boolean;
  authScope?: () => TrustedSnapshotAuthScope;
};
const isPartial = (card: DispatchSession): card is PartialDispatchSession =>
  "readStatus" in card && card.readStatus === "partial";

// The legacy queue is keyed by session id. Refuse ambiguous ids instead of aliasing two targets.
export function authorizedDispatchReader(port: SessionSnapshotPortV2 & Partial<Pick<SessionSnapshotStoreV2, "readDispatchCards">>, scope: () => TrustedSnapshotAuthScope): DispatchReader {
  function snapshot(auth: TrustedSnapshotAuthScope, sessionId?: string) {
    const local = port.readDispatchCards?.(auth, sessionId);
    const { cards, accountScope, authorizationRevision } = local ?? port.enumerateAuthorizedSnapshots(auth, { includeArchived: true });
    if (accountScope !== auth.accountScope || authorizationRevision !== auth.currentAuthorizationRevision) return;
    return { cards, authorizationRevision, snapshotEpoch: local?.snapshotEpoch, runtimeAdvances: local?.runtimeAdvances, activityVersions: local?.activityVersions, digests: local?.visibleDigests };
  }

  function needsRefresh(ref: SessionRef, expected: TrustedSnapshotAuthScope) {
    const auth = snapshotAuth(scope());
    if (!auth || !sameAuthority(auth, expected) ||
        !isTrustedScopeAuthorizedForRef(auth, ref).ok) return false;
    const matches = snapshot(auth, ref.sessionId)?.cards.filter(c => c.ref.sessionId === ref.sessionId);
    if (matches?.length !== 1 || !sameSessionRef(matches[0].ref, ref)) return false;
    const card = matches[0];
    if (card.lifecycle === "archived") return false;
    return card.readStatus === "stale" || (card.readStatus === "partial" && card.degradedReason === "stale_runtime_only");
  }

  function read(mode: SelectionMode, filter?: Parameters<SessionSnapshotReader["list"]>[0], sessionId?: string) {
    const auth = snapshotAuth(scope());
    if (!auth) return [];
    const resultSet = snapshot(auth, sessionId);
    if (!resultSet) return [];
    const { cards, authorizationRevision, activityVersions } = resultSet;
    const ids = new Set<string>(), duplicates = new Set<string>();
    for (const { ref } of cards) {
      if (ids.has(ref.sessionId)) duplicates.add(ref.sessionId);
      ids.add(ref.sessionId);
    }
    const result: DispatchSession[] = [];
    for (const [index, c] of cards.entries()) {
      if (!isTrustedScopeAuthorizedForRef(auth, c.ref).ok || getCardEligibilityDecision(c, mode) !== "allow" ||
          c.readStatus === "unreadable" || c.lifecycle === "unknown" || duplicates.has(c.ref.sessionId) ||
          (!filter?.includeArchived && c.lifecycle === "archived") ||
          (filter?.engines && !filter.engines.includes(c.ref.engine)) ||
          (filter?.workspaceDir && c.workspaceDir !== filter.workspaceDir) ||
          (filter?.lifecycles && !filter.lifecycles.includes(c.lifecycle))) continue;
      const { engine, computerId, sessionId } = c.ref;
      const base = { engine, computerId, sessionId, snapshotRef: c.ref, authorizationRevision, activityVersion: activityVersions?.[index],
        snapshotEpoch: resultSet.snapshotEpoch, runtimeAdvanced: resultSet.runtimeAdvances?.[index],
        workspaceDir: c.workspaceDir, lifecycle: c.lifecycle,
        gitContext: c.gitContext, lastHumanMessage: c.lastHumanMessage, model: c.model ?? undefined,
        workItemId: c.workItemId, activeTurnId: c.activeTurnId, touchedFiles: [...c.touchedFiles],
        linkedPullRequests: [...c.linkedPullRequests], retrievalCues: c.compressedSummary ?? undefined };
      if (c.readStatus === "partial") {
        result.push({ ...base, readStatus: "partial", hasReliableRuntimeLifecycle: true, contextTokens: c.contextTokens,
          truncated: c.degradedReason === "truncated_trailing_line",
          turnCount: c.turnCount, lastActivityAt: c.lastActivityAt, cacheState: c.cacheState });
      } else {
        result.push({ ...base, contextTokens: c.contextTokens, turnCount: c.turnCount,
          lastActivityAt: c.lastActivityAt, cacheState: c.cacheState });
      }
      const digest = resultSet.digests?.[index];
      if (digest) visibleDigests.set(result[result.length - 1], digest);
    }
    for (const card of result) cardOwners.set(card, auth.userId);
    return result;
  }
  return { authScope: scope, needsRefresh, list: filter => read("auto_select", filter).filter((c): c is SessionCard => !isPartial(c)),
    get: (id, mode = "explicit_pin") => read(mode, { includeArchived: true }, id).find(c => c.sessionId === id) };
}

export const MAX_DISPATCH_CANDIDATES = 5;
const HOT_CACHE_WEIGHT = 0.1, NEW_SESSION_BOOTSTRAP_TOKENS = 1_200, DEFAULT_OUTPUT_TOKENS = 600;

export type DispatchAction = "resume_hot" | "resume_cold" | "open_new";
export type DispatchAdmission = "dispatch_now" | "enqueue" | "none";
export type DispatchStatus = "dispatched" | "queued" | "target_unavailable" | "delivery_uncertain" | "budget_exceeded";

export type DispatchCostEstimate = {
  action: DispatchAction; estimatedTokens: number; contextReadTokens: number; promptTokens: number; expectedOutputTokens: number;
};
export type DispatchCandidate = {
  session: SessionCard; score: number; matchedFiles: string[]; matchedKeywords: string[]; estimate: DispatchCostEstimate;
};
/** Copy of one ranked candidate as seen by the decision, so the record stays auditable after the snapshot moves on. */
export type DispatchCandidateSnapshot = Readonly<{
  sessionId: string; engine: SchedulerEngineId; computerId: string; lifecycle: SessionCard["lifecycle"]; cacheState: SessionCard["cacheState"];
  contextTokens: number; turnCount: number; lastActivityAt: number; score: number;
  matchedFiles: readonly string[]; matchedKeywords: readonly string[]; action: DispatchAction; estimatedTokens: number;
}>;
type DispatchBinding = { userId?: string; accountScope?: SessionRef["accountScope"]; targetRef?: SessionRef; authorizationRevision?: number; sourceRef?: SessionRef };
export type DispatchRecord = Readonly<DispatchBinding & {
  dispatchId: string; taskId: string; createdAt: number; snapshotDigest: string;
  /** Candidate cards (≤ MAX_DISPATCH_CANDIDATES) used by this decision. */
  candidates: readonly DispatchCandidateSnapshot[];
  /** Pinned session / engine from the request; unchanged by availability so a refusal still names the original target. */
  requestedSessionId: string | null; requestedEngine: SchedulerEngineId | null;
  selectedSessionId: string | null; computerId: string | null; engine: SchedulerEngineId; action: DispatchAction;
  admission: DispatchAdmission; status: DispatchStatus; reasonCode: DispatchReasonCode; unavailableCause?: import("./dispatch.js").UnavailableCause; reason: string;
  estimatedTokens: number | null; estimate: DispatchCostEstimate | null;
  actualTokens: number | null;
  /** Codex billing-equivalent actual tokens (U + 0.1R + W + 8O) when reconciled with raw Usage on codex; null otherwise. */
  actualBillingTokens: number | null;
  /** (estimated − actual) / actual after reconcileTokens; positive = over-estimate. null until reconciled or when actual is 0. */
  estimateRelativeError: number | null;
  /** Non-invasive Codex shadow-mode comparison (never alters routing in shadow v1); null for non-Codex or fresh dispatches. */
  shadowAdvice: CodexShadowAdvice | null;
  /** Post-run acceptance & rework telemetry recorded via recordOutcome; null until recorded. */
  outcome: DispatchOutcomeRecord | null;
  provenanceBanner: string; decoratedPrompt?: string; evidenceBinding?: string; revoked?: true;
}>;
function snapshotAuth(auth: TrustedSnapshotAuthScope | undefined): TrustedSnapshotAuthScope | undefined {
  return auth && Object.freeze({
    ...auth,
    authorizedComputerIds: Object.freeze([...auth.authorizedComputerIds]),
    authorizedEngines: Object.freeze([...auth.authorizedEngines]),
  });
}

// Keep a withdrawn reservation scoped without exposing its owner in the refusal.
const refusalScopes = new WeakMap<DispatchRecord, string>();
function refusalScope(auth: TrustedSnapshotAuthScope, dispatchId: string) {
  return createHash("sha256").update(JSON.stringify([dispatchId, auth.userId, auth.accountScope,
    auth.currentAuthorizationRevision, [...auth.authorizedComputerIds].sort(), [...auth.authorizedEngines].sort()])).digest("hex");
}

function isRecordAuthorized(record: DispatchRecord, auth?: TrustedSnapshotAuthScope): boolean {
  if (record.revoked) return false;
  if (refusalScopes.has(record)) return !!auth && record.status === "target_unavailable" &&
    refusalScopes.get(record) === refusalScope(auth, record.dispatchId);
  if (!auth) return record.userId === undefined && record.accountScope === undefined &&
    record.authorizationRevision === undefined && !record.sourceRef && !record.targetRef;
  return record.userId === auth.userId && record.accountScope === auth.accountScope && record.authorizationRevision === auth.currentAuthorizationRevision &&
    Array.isArray(record.candidates) && record.candidates.every(candidate => candidate &&
      isTrustedScopeAuthorizedForRef(auth, { accountScope: auth.accountScope, computerId: candidate.computerId,
        engine: candidate.engine, sessionId: candidate.sessionId }).ok) &&
    (!record.sourceRef || isTrustedScopeAuthorizedForRef(auth, record.sourceRef).ok) &&
    (!record.targetRef || isTrustedScopeAuthorizedForRef(auth, record.targetRef).ok) &&
    (!record.computerId || auth.authorizedComputerIds.includes(record.computerId)) &&
    auth.authorizedEngines.includes(record.engine);
}

export type QueuedDispatchItem = Readonly<DispatchBinding & {
  dispatchId: string; taskId: string; sessionId: string; engine: SchedulerEngineId;
  availableEngines?: readonly SchedulerEngineId[];
  prompt: string; decoratedPrompt: string; enqueuedAt: number; record: DispatchRecord;
  promptTokens?: number; expectedOutputTokens?: number;
  expectedFollowupSteps?: number; contextHandoff?: ContextHandoffMetadata;
}>;
/**
 * Result of handing a decorated prompt to a native session. `delivered` may name what actually received it (the new
 * session for `open_new`, the computer it ran on, a transport delivery id) so run records can show it; the decision
 * engine itself does not act on those fields.
 */
export type DeliveryOutcome =
  | { status: "delivered"; sessionId?: string; computerId?: string; deliveryId?: string }
  | { status: "target_unavailable"; detail?: string }
  | { status: "delivery_uncertain"; detail?: string };

/** What `deliver` is asked to hand over; `computerId` is the session's computer, or the requested one for `open_new`. */
export type DeliveryTarget = {
  dispatchId: string; taskId: string; sessionId: string | null; computerId: string | null;
  engine: SchedulerEngineId; action: DispatchAction; decoratedPrompt: string;
};
/** Delivery callback that may await real bridge or native CLI acknowledgement. */
export type AsyncDeliveryFn = (target: DeliveryTarget) => Promise<DeliveryOutcome> | DeliveryOutcome;

export type DispatchRequest = {
  handoffEvidence?: HandoffSourceEvidenceBundle;
  handoffAuth?: TrustedSnapshotAuthScope;
  expectedSnapshotDigest?: string;
  dispatchId?: string; taskId: string; prompt: string; workspaceDir: string;
  /** Computer to open a new session on when no existing session is chosen; recorded as the dispatch's computerId. */
  computerId?: string;
  targetFiles?: readonly string[]; workItemId?: string; targetSessionId?: string;
  engine?: SchedulerEngineId; allowEngineFallback?: boolean; availableEngines?: readonly SchedulerEngineId[];
  /** Utilization % above which fallback-enabled requests route away from a pressured engine. */
  quotaPressureThreshold?: number;
  promptTokens?: number; expectedOutputTokens?: number;
  /** Optional shadow-mode hints for Codex resume-vs-fresh cost comparison (does not change actual routing). */
  expectedFollowupSteps?: number; contextHandoff?: ContextHandoffMetadata;
  deliver?: (target: DeliveryTarget) => DeliveryOutcome;
};
export type AsyncDispatchRequest = Omit<DispatchRequest, "deliver"> & { deliver?: AsyncDeliveryFn };
export type DispatchDecision = {
  status: DispatchStatus; admission: DispatchAdmission; selectedSession: DispatchSession | null;
  engine: SchedulerEngineId; action: DispatchAction; candidates: DispatchCandidate[];
  decoratedPrompt: string; reason: string; record: DispatchRecord;
};

// ---------------------------------------------------------------------------------------------
// Reason sentences: the single place where user-facing wording lives (one sentence per outcome).
// ---------------------------------------------------------------------------------------------
export type DispatchReasonLocale = "en" | "zh";
export type DispatchReasonCode = "resume" | "queued" | "drained" | "open_new" | "target_unavailable" | "delivery_uncertain" | "budget_exceeded";
export type DispatchEvidence =
  | { kind: "files"; items: readonly string[] } | { kind: "keywords"; items: readonly string[] }
  | { kind: "work_item" } | { kind: "workspace" } | { kind: "explicit" };
export type UnavailableCause = "missing" | "context_unknown" | "archived" | "engine" | "computer" | "engine_mismatch" | "no_engine" | "transport";
export type UncertainCause = "in_progress" | "unconfirmed" | "threw" | "drain_error";
export type DispatchTarget = { sessionId: string | null; engine: SchedulerEngineId };
export type DispatchReasonInput =
  | { code: "resume"; target: DispatchTarget; evidence: DispatchEvidence; cache: "hot" | "cold" | "unknown"; tokens: number | null; substitutedFrom?: SchedulerEngineId; substitutedQuotaPercent?: number }
  | { code: "queued"; target: DispatchTarget; busy: "working" | "waiting_user" | "pending"; tokens: number | null }
  | { code: "drained"; target: DispatchTarget; cache: "hot" | "cold" | "unknown"; tokens: number | null }
  | {
      code: "open_new";
      target: DispatchTarget;
      tokens: number;
      substitutedFrom?: SchedulerEngineId;
      substitutedQuotaPercent?: number;
      overrideFromSessionId?: string;
      overrideBoundaryTier?: string;
      overrideSavingsPct?: number;
    }
  | { code: "target_unavailable"; target: DispatchTarget; cause: UnavailableCause; detail?: string }
  | { code: "delivery_uncertain"; target: DispatchTarget; cause: UncertainCause; detail?: string }
  | { code: "budget_exceeded"; target: DispatchTarget; taskId: string; maxTokens: number; usedTokens: number; tokens: number };

const list2 = (items: readonly string[]) => items.slice(0, 2).join(", ");
const fmt = (n: number | null) => n === null ? "?" : Math.round(n).toLocaleString("en-US");

export const DISPATCH_REASON_TEMPLATES: Record<DispatchReasonLocale, (r: DispatchReasonInput) => string> = {
  en: r => {
    const E = ENGINE_NAME[r.target.engine];
    const target = r.target.sessionId ? `${r.target.sessionId} on ${E}` : `a new ${E} session`;
    const subPct = "substitutedQuotaPercent" in r && typeof r.substitutedQuotaPercent === "number" ? `${Math.round(r.substitutedQuotaPercent)}% quota used, ` : "";
    const sub = "substitutedFrom" in r && r.substitutedFrom ? ` instead of ${ENGINE_NAME[r.substitutedFrom]} (${subPct}fallback allowed)` : "";
    const cache = (c: "hot" | "cold" | "unknown") => c === "unknown" ? "cache state unknown" : (c === "hot" ? "its cache is still hot" : "its cache has gone cold so the context will be re-read");
    if ((r.code === "resume" || r.code === "queued" || r.code === "drained") && r.tokens === null) {
      return `${r.code === "queued" ? "Queued for" : "Resuming"} ${target}, context size unknown`;
    }
    switch (r.code) {
      case "resume": {
        const ev = r.evidence.kind === "files" ? `it recently touched ${list2(r.evidence.items)}`
          : r.evidence.kind === "keywords" ? `its recent work mentions ${list2(r.evidence.items)}`
          : r.evidence.kind === "work_item" ? "it is working on the same work item"
          : r.evidence.kind === "workspace" ? "it works in the same folder" : "you picked this session";
        return `Resume ${target}${sub}: ${ev}, ${cache(r.cache)}, about ${fmt(r.tokens)} tokens`;
      }
      case "queued": {
        const busy = r.busy === "working" ? "in the middle of a turn" : r.busy === "waiting_user" ? "waiting for your reply" : "about to start Next's previous dispatch";
        return `Queued for ${target}: it is ${busy}, so this will be sent once it is idle (about ${fmt(r.tokens)} tokens)`;
      }
      case "drained": return `Sent the queued task to ${target}: it is idle now, ${cache(r.cache)}, about ${fmt(r.tokens)} tokens`;
      case "open_new": {
        if (r.overrideFromSessionId) {
          const pct = typeof r.overrideSavingsPct === "number" && r.overrideSavingsPct > 0 ? ` (~${Math.round(r.overrideSavingsPct)}% cheaper)` : "";
          const tier = r.overrideBoundaryTier ? ` [${r.overrideBoundaryTier}]` : "";
          return `Open ${target}${sub}: existing session ${r.overrideFromSessionId} is too cold or bloated${tier}, so starting fresh is estimated better${pct} (about ${fmt(r.tokens)} tokens)`;
        }
        return `Open ${target}${sub}: no existing session matches this folder, about ${fmt(r.tokens)} tokens`;
      }
      case "target_unavailable": {
        const cause = { missing: "session not found", context_unknown: "context size unknown so budget cannot be verified", archived: "session archived", engine: "engine not ready or out of quota", computer: "computer offline",
          engine_mismatch: "the session runs a different engine than requested", no_engine: "no engine is ready or has quota", transport: r.detail ?? "offline" }[r.cause];
        const head = r.cause === "no_engine" ? `Not sent: ${cause}` : `Not sent: ${r.target.sessionId ? target : E} is unavailable (${cause})`;
        return `${head}, and Next will not switch to another session, engine, or computer`;
      }
      case "delivery_uncertain": {
        const cause = r.cause === "in_progress" ? "delivery in progress" : r.detail ?? (r.cause === "threw" ? "transport error" : "unconfirmed");
        return `Not confirmed: ${target} has not acknowledged delivery (${cause}), and Next will not resend or switch targets`;
      }
      case "budget_exceeded":
        return `Not sent: task ${r.taskId} would exceed its ${fmt(r.maxTokens)}-token budget (${fmt(r.usedTokens)} used, about ${fmt(r.tokens)} more needed)`;
    }
  },
  zh: r => {
    const E = ENGINE_NAME[r.target.engine];
    const target = r.target.sessionId ? `${r.target.sessionId}（${E}）` : `新的 ${E} 会话`;
    const subPct = "substitutedQuotaPercent" in r && typeof r.substitutedQuotaPercent === "number" ? `额度已用 ${Math.round(r.substitutedQuotaPercent)}%，` : "";
    const sub = "substitutedFrom" in r && r.substitutedFrom ? `，代替 ${ENGINE_NAME[r.substitutedFrom]}（${subPct}你允许替换）` : "";
    const cache = (c: "hot" | "cold" | "unknown") => c === "unknown" ? "缓存状态未知" : (c === "hot" ? "缓存还热" : "缓存已冷，需要重读上下文");
    if ((r.code === "resume" || r.code === "queued" || r.code === "drained") && r.tokens === null) {
      return `${r.code === "queued" ? "排队等" : "继续"}${target}，上下文大小未知`;
    }
    switch (r.code) {
      case "resume": {
        const ev = r.evidence.kind === "files" ? `它刚改过 ${list2(r.evidence.items)}`
          : r.evidence.kind === "keywords" ? `它最近的工作提到 ${list2(r.evidence.items)}`
          : r.evidence.kind === "work_item" ? "它在做同一个工作项"
          : r.evidence.kind === "workspace" ? "它在同一个文件夹里工作" : "你指定了这个会话";
        return `接 ${target}${sub}：${ev}，${cache(r.cache)}，预计约 ${fmt(r.tokens)} Token`;
      }
      case "queued": {
        const busy = r.busy === "working" ? "正在干活" : r.busy === "waiting_user" ? "在等你回复" : "刚收到 Next 上一条派发、还没开始";
        return `排队等 ${target}：它${busy}，空闲后再发，预计约 ${fmt(r.tokens)} Token`;
      }
      case "drained": return `把排队任务发给 ${target}：它现在空闲，${cache(r.cache)}，预计约 ${fmt(r.tokens)} Token`;
      case "open_new": {
        if (r.overrideFromSessionId) {
          const pct = typeof r.overrideSavingsPct === "number" && r.overrideSavingsPct > 0 ? `（预计省约 ${Math.round(r.overrideSavingsPct)}%）` : "";
          const tier = r.overrideBoundaryTier ? `，命中 ${r.overrideBoundaryTier}` : "";
          return `新开${target}${sub}：旧会话 ${r.overrideFromSessionId} 缓存已冷或上下文膨胀${tier}，改用新开更省${pct}，预计约 ${fmt(r.tokens)} Token`;
        }
        return `新开${target}${sub}：没有匹配这个文件夹的会话，预计约 ${fmt(r.tokens)} Token`;
      }
      case "target_unavailable": {
        const cause = { missing: "找不到这个会话", context_unknown: "上下文大小未知，无法校验任务预算", archived: "会话已归档", engine: "引擎未就绪或额度用完", computer: "电脑离线",
          engine_mismatch: "会话的引擎与指定的不同", no_engine: "没有就绪且有额度的引擎", transport: r.detail ?? "离线" }[r.cause];
        const head = r.cause === "no_engine" ? `没有发出：${cause}` : `没有发出：${r.target.sessionId ? target : E} 不可用（${cause}）`;
        return `${head}，Next 不会改派到其他会话、引擎或电脑`;
      }
      case "delivery_uncertain": {
        const cause = r.cause === "in_progress" ? "正在发送" : r.detail ?? (r.cause === "threw" ? "传输出错" : "未确认");
        return `未确认送达：${target} 还没回执（${cause}），Next 不会重发或改派`;
      }
      case "budget_exceeded":
        return `没有发出：任务 ${r.taskId} 会超出 ${fmt(r.maxTokens)} Token 预算（已用 ${fmt(r.usedTokens)}，还需约 ${fmt(r.tokens)}）`;
    }
  },
};

function singleSentence(raw: string, locale: DispatchReasonLocale): string {
  if (locale === "zh") {
    const cleaned = raw.replace(/\s+/g, " ").replace(/[。！？]+(?=\S)|[.!?]+(?=\s+\S)/g, "；").trim().replace(/[.!?。！？;；]+$/, "");
    return `${cleaned || "已记录派发决定"}。`;
  }
  const cleaned = raw.replace(/\s+/g, " ").replace(/[.!?。！？]+(?=\s+\S)/g, ";").trim().replace(/[.!?。！？;；]+$/, "");
  return `${cleaned || "Dispatch decision recorded"}.`;
}

/** Builds the one-sentence, never-empty reason for a dispatch outcome from DISPATCH_REASON_TEMPLATES. */
export function formatDispatchReason(input: DispatchReasonInput, locale: DispatchReasonLocale = "en"): string {
  return singleSentence(DISPATCH_REASON_TEMPLATES[locale](input), locale);
}

function requireNonNegFinite(val: number, name: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) throw new RangeError(`${name} must be a finite non-negative number`);
  return Math.round(val);
}

/**
 * Cache rule: resume_hot reads the cached context at HOT_CACHE_WEIGHT, resume_cold re-reads (re-writes the cache for) the
 * full context, open_new pays only a fresh bootstrap prompt. All three add the task prompt and the expected output.
 */
export function estimateDispatchCost(
  action: DispatchAction, contextTokens: number, prompt: string,
  overrides: { promptTokens?: number; expectedOutputTokens?: number } = {},
): DispatchCostEstimate {
  const clampedCtx = requireNonNegFinite(contextTokens, "contextTokens");
  const promptTokens = overrides.promptTokens !== undefined ? requireNonNegFinite(overrides.promptTokens, "promptTokens") : Math.max(1, Math.ceil(prompt.length / 4));
  const expectedOutputTokens = overrides.expectedOutputTokens !== undefined ? requireNonNegFinite(overrides.expectedOutputTokens, "expectedOutputTokens") : DEFAULT_OUTPUT_TOKENS;
  const contextReadTokens = action === "resume_hot" ? Math.round(clampedCtx * HOT_CACHE_WEIGHT)
    : action === "resume_cold" ? clampedCtx : NEW_SESSION_BOOTSTRAP_TOKENS;
  return { action, estimatedTokens: contextReadTokens + promptTokens + expectedOutputTokens, contextReadTokens, promptTokens, expectedOutputTokens };
}

export const DISPATCH_PROVENANCE_LABEL = "Dispatched by Next";
export function formatProvenanceBanner(meta: { dispatchId: string; taskId: string; engine: SchedulerEngineId; action: DispatchAction; sessionId: string | null }): string {
  return `[${DISPATCH_PROVENANCE_LABEL} | id=${meta.dispatchId} | task=${meta.taskId} | engine=${meta.engine} | action=${meta.action} | target=${meta.sessionId ?? "new"}]`;
}

const extractKeywords = (text: string): string[] => [...new Set(text.toLowerCase().match(/[a-z0-9_/-]{3,}|[\u3400-\u9fff]{2,}/g) ?? [])].slice(0, 32);

function dirsCompatible(sessionDir: string, requestDir: string): boolean {
  const a = normalizeWorkspacePath(sessionDir), b = normalizeWorkspacePath(requestDir);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function computeSnapshotDigest(cards: readonly SessionCard[]): string {
  const rows = [...cards].sort((a, b) => a.sessionId.localeCompare(b.sessionId))
    .map(c => `${c.sessionId}:${c.engine}:${c.lifecycle}:${c.cacheState}:${c.turnCount}:${c.contextTokens}:${c.lastActivityAt}`);
  return createHash("sha256").update(rows.join("|"), "utf8").digest("hex").slice(0, 16);
}

type DeliveryHold = { sessionId: string; signature: string; activityVersion?: number; snapshotEpoch?: string; visibleDigest?: string };

function resumeAdvice(session: DispatchSession | null, action: DispatchAction, now: number, pinned: boolean,
  input: Pick<DispatchRequest, "expectedFollowupSteps" | "contextHandoff">) {
  if (!session || session.engine !== "codex" || isPartial(session) || action === "open_new") return null;
  return evaluateCodexShadowAdvice({ session, actualAction: action, now, explicitTargetSession: pinned,
    ...(input.expectedFollowupSteps !== undefined ? { expectedFollowupSteps: input.expectedFollowupSteps } : {}),
    ...(input.contextHandoff !== undefined ? { contextHandoff: input.contextHandoff } : {}) });
}

function activitySignature(card: DispatchSession) {
  // Both V2 readers expose the same passive lifecycle, even without local activity counters.
  const lifecycle = card.snapshotRef && card.lifecycle === "closed_recoverable" ? "idle_open" : card.lifecycle;
  return [card.turnCount ?? "null", lifecycle, card.lastActivityAt ?? "null", card.activeTurnId ?? ""].join(":");
}

const deliveryHold = (card: DispatchSession | null): DeliveryHold | undefined => card ? {
  sessionId: card.sessionId, signature: activitySignature(card), activityVersion: card.activityVersion, snapshotEpoch: card.snapshotEpoch,
  ...(isPartial(card) && card.truncated ? { visibleDigest: visibleDigests.get(card) } : {}),
} : undefined;

function hasNewActivity(held: DeliveryHold, card: DispatchSession) {
  if (card.lifecycle === "archived" || typeof held.signature !== "string") return false;
  if (isPartial(card) && card.truncated) return false;
  const base = activitySignature(card);
  const prior = card.snapshotRef ? held.signature.replace(/^([^:]+):closed_recoverable:/u, "$1:idle_open:") : held.signature;
  const [turns, lifecycle, timestamp] = prior.split(":");
  const oldTurns = turns === "null" ? null : Number(turns);
  const oldTime = timestamp === "null" ? null : Number(timestamp);
  // Older ledgers appended the local version to the four common fields.
  const suffix = prior.startsWith(base + ":") ? prior.slice(base.length + 1) : "";
  const version = held.activityVersion ?? (/^\d+$/u.test(suffix) ? Number(suffix) : undefined);
  const currentVersion = card.activityVersion;
  const versioned = version !== undefined && currentVersion !== undefined;
  if (held.snapshotEpoch && card.snapshotEpoch && held.snapshotEpoch !== card.snapshotEpoch) {
    // Rebuilding the index resets its counter. Reject regressions on either transcript clock.
    if ((oldTurns !== null && (card.turnCount === null || card.turnCount < oldTurns)) ||
        (oldTime !== null && (card.lastActivityAt === null || card.lastActivityAt < oldTime))) return false;
    if (card.turnCount !== null && card.turnCount > (oldTurns ?? 0)) return true;
    if (card.lastActivityAt !== null && (oldTime === null || card.lastActivityAt > oldTime)) return true;
    // Replaying transcript history can also advance the counter. Require a real runtime transition.
    return card.runtimeAdvanced === true && currentVersion !== undefined && currentVersion > 1;
  }
  // A restored checkpoint can raise both counters without any new activity.
  if (versioned && card.snapshotRef) {
    // Completing a torn metadata line can confirm the same turn a pinned dispatch already saw.
    if (held.visibleDigest && currentVersion === version + 1 && held.visibleDigest === visibleDigests.get(card)) return false;
    return currentVersion > version;
  }
  if ((oldTurns !== null && card.turnCount === null) || (oldTime !== null && card.lastActivityAt === null)) return false;
  // A new transcript can start at one turn. Require independent progress before accepting a lower count.
  if (versioned && currentVersion > version) return true;
  if (card.lastActivityAt !== null && (oldTime === null || card.lastActivityAt > oldTime)) return true;
  if ((oldTime !== null && card.lastActivityAt !== null && card.lastActivityAt < oldTime) ||
      (oldTurns !== null && card.turnCount !== null && card.turnCount < oldTurns)) return false;
  if (card.turnCount !== null && (oldTurns === null || card.turnCount > oldTurns)) return true;
  // The legacy lifecycle stream reports process exit as an explicit completion event.
  if (!card.snapshotRef && lifecycle !== card.lifecycle) return true;
  if (versioned) return false;
  if (card.lifecycle === "working" || card.lifecycle === "waiting_user") {
    return lifecycle !== card.lifecycle || (!!card.activeTurnId && prior !== base && !suffix);
  }
  // A pending prompt can disappear or revert without any new turn.
  return false;
}

const snapshotCandidate = (c: DispatchCandidate): DispatchCandidateSnapshot => Object.freeze({
  sessionId: c.session.sessionId, engine: c.session.engine, computerId: c.session.computerId, lifecycle: c.session.lifecycle,
  cacheState: c.session.cacheState, contextTokens: c.session.contextTokens, turnCount: c.session.turnCount, lastActivityAt: c.session.lastActivityAt,
  score: c.score, matchedFiles: Object.freeze([...c.matchedFiles]), matchedKeywords: Object.freeze([...c.matchedKeywords]),
  action: c.estimate.action, estimatedTokens: c.estimate.estimatedTokens,
});

type Commit = { record: DispatchRecord; refusalScope?: string; enqueue?: QueuedDispatchItem; restoreHead?: boolean; dequeue?: { sessionId: string; dispatchId: string }; hold?: DeliveryHold };
const DISPATCH_LEDGER_EVENT = "dispatch.commit";
const HOLD_RELEASED = "dispatch.hold_released";

function holdKey(ref: SessionRef) {
  return JSON.stringify([ref.accountScope, ref.computerId, ref.engine, ref.sessionId]);
}

function legacyHoldKey(computerId: string, engine: SchedulerEngineId, sessionId: string) {
  return JSON.stringify([computerId, engine, sessionId]);
}

function sessionKey(card: DispatchSession, auth?: TrustedSnapshotAuthScope) {
  return holdKey(card.snapshotRef ?? { ...card, accountScope: auth?.accountScope ?? card.accountScope ?? null });
}

/**
 * Idle-only admission: a session accepts a dispatch only when it is not working / waiting_user, no delivery to it is in
 * flight, and it has shown activity since Next's last confirmed delivery. Automatic ranking never offers a busy session;
 * an explicitly pinned busy session gets the task queued (never interrupted) and drained once it is idle.
 */
export type CodexRoutingPolicy = import("./dispatch.js").CodexRoutingPolicy;

export class DispatchDecisionEngine {
  private readonly records = new Map<string, DispatchRecord>();
  private readonly inFlightIds = new Set<string>();
  private readonly drainingHeads = new Map<string, string>();
  private readonly deliveringSessions = new Map<string, string>();
  private readonly holds = new Map<string, DeliveryHold>();
  private readonly queues = new Map<string, QueuedDispatchItem[]>();
  private seq = 0n;
  private readonly snapshots: DispatchReader;
  private readonly authScope?: () => TrustedSnapshotAuthScope;
  private readonly budget: TaskBudgetController | RoutingBudgetController | null;
  private readonly isEngineReady: ((engine: SchedulerEngineId) => boolean) | null;
  private readonly isComputerReady: ((computerId: string) => boolean) | null;
  private readonly ledger: Ledger | null;
  private readonly locale: DispatchReasonLocale;
  private readonly quotaPressureThreshold: number;
  private readonly codexRoutingPolicy: CodexRoutingPolicy;
  private readonly now: () => number;

  constructor(options: {
    snapshots: DispatchReader; authScope?: () => TrustedSnapshotAuthScope; budget?: TaskBudgetController | RoutingBudgetController | null; isEngineReady?: (engine: SchedulerEngineId) => boolean;
    isComputerReady?: (computerId: string) => boolean; ledger?: Ledger | null; reasonLocale?: DispatchReasonLocale;
    quotaPressureThreshold?: number; codexRoutingPolicy?: CodexRoutingPolicy; now?: () => number;
  }) {
    this.authScope = options.authScope ?? options.snapshots.authScope;
    this.snapshots = options.snapshots; this.budget = options.budget ?? null;
    this.isEngineReady = options.isEngineReady ?? null; this.isComputerReady = options.isComputerReady ?? null;
    this.ledger = options.ledger ?? null; this.locale = options.reasonLocale ?? "en";
    this.quotaPressureThreshold = options.quotaPressureThreshold ?? DEFAULT_QUOTA_PRESSURE_PERCENT;
    this.codexRoutingPolicy = options.codexRoutingPolicy ?? "shadow";
    this.now = options.now ?? Date.now;
    for (const entry of this.ledger?.all() ?? []) {
      if (entry.type === DISPATCH_LEDGER_EVENT) this.replay(entry as unknown as Commit);
      else if (entry.type === HOLD_RELEASED && typeof entry.key === "string") this.holds.delete(entry.key);
    }
  }

  // A mismatched reader is not a legacy, unscoped reader.
  private currentScope(): TrustedSnapshotAuthScope | null | undefined {
    if (!this.authScope) return undefined;
    const auth = snapshotAuth(this.authScope());
    if (!auth) return null;
    const reader = this.snapshots.authScope;
    if (!reader || reader === this.authScope) return auth;
    const other = reader();
    if (!other || !sameAuthority(auth, other)) return null;
    return { ...auth,
      authorizedComputerIds: auth.authorizedComputerIds.filter(id => other.authorizedComputerIds.includes(id)),
      authorizedEngines: auth.authorizedEngines.filter(engine => other.authorizedEngines.includes(engine)) };
  }

  private scopeStillValid(expected?: TrustedSnapshotAuthScope) {
    if (!this.authScope) return true;
    const current = this.currentScope();
    return !!current && !!expected && sameAuthority(current, expected) &&
      expected.authorizedComputerIds.every(id => current.authorizedComputerIds.includes(id)) &&
      expected.authorizedEngines.every(engine => current.authorizedEngines.includes(engine));
  }

  private authorizedCards(auth: TrustedSnapshotAuthScope | undefined, filter?: Parameters<SessionSnapshotReader["list"]>[0]) {
    const cards = this.snapshots.list(filter);
    if (!this.scopeStillValid(auth)) return null;
    const allowed = cards.filter(card => matchesScope(card, auth));
    if (!allowed.length && cards.some(card => !matchesOwner(card, auth))) return null;
    return allowed;
  }

  private authorizedCard(id: string, auth?: TrustedSnapshotAuthScope, mode?: SelectionMode) {
    const card = this.snapshots.get(id, mode);
    if (!this.scopeStillValid(auth) || (card && !matchesOwner(card, auth))) return null;
    return card && matchesScope(card, auth) ? card : undefined;
  }

  private targetCard(id: string | null, computerId: string | null, engine: SchedulerEngineId,
    auth?: TrustedSnapshotAuthScope, targetRef?: SessionRef, mode?: SelectionMode) {
    const card = id ? this.authorizedCard(id, auth, mode) : undefined;
    if (!card || card.sessionId !== id || card.computerId !== computerId || card.engine !== engine) return null;
    if (targetRef && (!auth || !sameSessionRef(targetRef, { ...card, accountScope: auth.accountScope }))) return null;
    return card;
  }

  private requestScope({ handoffAuth: submitted, handoffEvidence, expectedSnapshotDigest }:
    Pick<DispatchRequest, "handoffAuth" | "handoffEvidence" | "expectedSnapshotDigest">, existing?: DispatchRecord) {
    const current = this.authScope ? this.currentScope() : submitted;
    if (!current) return this.authScope ? null : undefined;
    if (submitted && !sameAuthority(submitted, current)) return null;
    if (handoffEvidence?.evidenceStatus === "from_source_snapshot") {
      const result = handoffEvidence.evidenceResult;
      if (existing?.sourceRef) {
        if (!isRecordAuthorized(existing, current) || !handoffEvidence.sourceRef ||
            !sameSessionRef(existing.sourceRef, handoffEvidence.sourceRef) ||
            result?.status !== "ok" || !result.slice?.ref || !sameSessionRef(existing.sourceRef, result.slice.ref) ||
            result.slice.authorizationRevision !== current.currentAuthorizationRevision ||
            (expectedSnapshotDigest !== undefined && expectedSnapshotDigest !== result.slice.snapshotDigest)) return null;
        if (existing.evidenceBinding && existing.evidenceBinding ===
            handoffBinding(existing.dispatchId, current.userId, handoffEvidence, expectedSnapshotDigest)) return current;
        // Only a refusal can be revisited with freshly issued evidence from the same owner.
        if (existing.status !== "budget_exceeded" && existing.status !== "target_unavailable") return null;
      }
      if (!result || (result.status === "ok" && !matchesEvidenceOwner(result.slice, current.userId, expectedSnapshotDigest))) return null;
    }
    return current;
  }

  private engineScopeDenied(req: Omit<DispatchRequest, "deliver">, auth?: TrustedSnapshotAuthScope) {
    return !!auth && (!!req.engine && !auth.authorizedEngines.includes(req.engine) || !req.availableEngines?.length);
  }

  private authorizedRequest(req: DecisionContext["req"], auth?: TrustedSnapshotAuthScope) {
    if (!auth) return req;
    return { ...req, availableEngines: (req.availableEngines ?? SCHEDULER_ENGINES)
      .filter(engine => auth.authorizedEngines.includes(engine)) };
  }

  private sanitizeRequest(req: DecisionContext["req"]) {
    const handoffEvidence = req.handoffEvidence?.evidenceStatus === "from_source_snapshot"
      ? { ...req.handoffEvidence, sourceRef: Object.freeze({ ...req.handoffEvidence.sourceRef }) } : req.handoffEvidence;
    const sanitized = handoffEvidence?.evidenceStatus === "from_source_snapshot" ? redactHandoff(req.prompt) : req.prompt;
    return { req: { ...req, handoffEvidence, prompt: sanitized ?? "" }, sanitized };
  }

  private prepareDispatch(input: ReturnType<DispatchDecisionEngine["sanitizeRequest"]>, auth?: TrustedSnapshotAuthScope) {
    const { sanitized } = input;
    let req = this.authorizedRequest(input.req, auth);
    const handoff = sanitized === null ? { allowed: false, reason: "protected_evidence_incomplete" } as const :
      req.handoffEvidence && evaluateHandoffSourceEvidence(req.handoffEvidence,
      { auth, expectedSnapshotDigest: req.expectedSnapshotDigest });
    // Match the current task only. Estimate and deliver the complete protected payload.
    const intent = req.prompt;
    if (handoff?.allowed) {
      const prompt = mergeProtectedConstraints(req.prompt, handoff.protectedConstraints);
      if (prompt === null) return { req, intent, refusal: { allowed: false, reason: "protected_evidence_incomplete" } as const };
      const added = Math.max(0, prompt.length - req.prompt.length);
      req = { ...req, prompt,
        ...(req.promptTokens !== undefined ? { promptTokens: req.promptTokens + Math.ceil(added / 4) } : {}) };
    }
    return { req, intent, refusal: handoff && !handoff.allowed ? handoff : undefined };
  }

  selectCandidates(req: Omit<DispatchRequest, "deliver">): DispatchCandidate[] {
    const id = req.dispatchId?.trim();
    if (id && this.inFlightIds.has(id)) return [];
    if (id) this.inFlightIds.add(id);
    try {
      const auth = this.requestScope(req);
      if (auth === null || (!auth && req.handoffEvidence?.evidenceStatus === "from_source_snapshot")) return [];
      const scope = snapshotAuth(auth);
      const prepared = this.prepareDispatch(this.sanitizeRequest(req), scope);
      if (prepared.refusal) return [];
      const cards = this.authorizedCards(scope, { includeArchived: false });
      if (!cards) return [];
      const candidates = this.rankCandidates(prepared.req, cards, scope, prepared.intent);
      return this.scopeStillValid(scope) ? candidates : [];
    } finally {
      if (id) this.inFlightIds.delete(id);
    }
  }

  private rankCandidates(req: Omit<DispatchRequest, "deliver">, cards: readonly SessionCard[], auth?: TrustedSnapshotAuthScope, intent = req.prompt): DispatchCandidate[] {
    if (req.promptTokens !== undefined) requireNonNegFinite(req.promptTokens, "promptTokens");
    if (req.expectedOutputTokens !== undefined) requireNonNegFinite(req.expectedOutputTokens, "expectedOutputTokens");
    if (this.engineScopeDenied(req, auth)) return [];
    const targetFiles = (req.targetFiles ?? []).map(f => f.replace(/\\/g, "/").trim()).filter(Boolean);
    const cues = extractSessionCues(intent);
    const keywords = extractKeywords(intent), restrictEngine = req.engine && !req.allowEngineFallback ? req.engine : null;
    const threshold = req.quotaPressureThreshold ?? this.quotaPressureThreshold;
    const pool = req.availableEngines ?? SCHEDULER_ENGINES;
    const avoidPressured = Boolean(req.allowEngineFallback) && this.hasUnpressuredAlternative(pool, req.availableEngines, threshold);
    const scored: DispatchCandidate[] = [];
    for (const session of cards) {
      if (session.lifecycle === "archived" || this.busyState(session, auth) !== null) continue;
      if (isSyntheticSession({ sessionId: session.sessionId, workspaceDir: session.workspaceDir, humanMessage: session.lastHumanMessage })) continue;
      if ((restrictEngine && session.engine !== restrictEngine) || this.unusableCause(session, req.availableEngines)) continue;
      if (avoidPressured && this.enginePressured(session.engine, threshold)) continue;
      const sameWorkspace = dirsCompatible(session.workspaceDir, req.workspaceDir);
      const isAbs = (p: string) => p.startsWith("/") || /^[a-zA-Z]:\//.test(p);
      const matchedFiles = targetFiles.filter(tf => session.touchedFiles.some(sf => {
        if (sameWorkspace) return sf === tf || sf.endsWith(`/${tf}`) || tf.endsWith(`/${sf}`);
        // Across different worktrees/folders, relative file paths refer to different files and must never match.
        return isAbs(tf) && isAbs(sf) && sf === tf;
      }));
      const sameWorkItem = Boolean(req.workItemId && session.workItemId === req.workItemId);
      if (!sameWorkspace && !sameWorkItem && matchedFiles.length === 0) continue;
      const haystack = [session.lastHumanMessage ?? "", session.gitContext?.branch ?? "", ...session.touchedFiles].join(" ").toLowerCase();
      const availableCues = extractSessionCues(haystack + " " + (session.retrievalCues ?? ""));
      const matchedCues = cues.filter(cue => availableCues.includes(cue));
      const matchedKeywords = [...new Set([...keywords.filter(kw => haystack.includes(kw)), ...matchedCues])];
      const action: DispatchAction = session.cacheState === "hot" ? "resume_hot" : "resume_cold";
      const estimate = estimateDispatchCost(action, session.contextTokens, req.prompt, req);
      const lifecycleScore = session.lifecycle === "idle_open" ? 18 : session.lifecycle === "closed_recoverable" ? 12 : 4;
      const score = (sameWorkItem ? 50 : 0) + (sameWorkspace ? 25 : 0) + matchedFiles.length * 20 + matchedKeywords.length * 6 + matchedCues.length * 24 + lifecycleScore + (session.cacheState === "hot" ? 15 : 0);
      scored.push({ session, score, matchedFiles, matchedKeywords, estimate });
    }
    return scored.sort((a, b) => b.score - a.score || a.estimate.estimatedTokens - b.estimate.estimatedTokens || a.session.sessionId.localeCompare(b.session.sessionId)).slice(0, MAX_DISPATCH_CANDIDATES);
  }

  // Claim the id before reading snapshots. Releasing a hold can synchronously invoke another decision.
  private beginDecision(req: DecisionContext["req"]) {
    const { id, existing } = this.resolveDispatchId(req.dispatchId);
    if (!existing && this.inFlightIds.has(id)) {
      const reason = "in_progress";
      const record = Object.freeze({ ...this.refusal(id, reason), status: "delivery_uncertain" as const,
        reasonCode: "delivery_uncertain" as const });
      const pending: DispatchDecision = { status: record.status, admission: record.admission, selectedSession: null,
        engine: record.engine, action: record.action, candidates: [], decoratedPrompt: "", reason, record };
      return { pending };
    }
    if (!existing) this.inFlightIds.add(id);
    return { id, existing };
  }

  private lockDelivery(card: DispatchSession | null, auth: TrustedSnapshotAuthScope | undefined, dispatchId: string) {
    if (!card) return;
    const key = sessionKey(card, auth);
    // Admission checked the same key synchronously. Never overwrite a different reservation.
    if (this.deliveringSessions.has(key)) throw new Error("session_already_reserved");
    this.deliveringSessions.set(key, dispatchId);
    return key;
  }

  decide(req: DispatchRequest): DispatchDecision {
    const claim = this.beginDecision(req);
    if (claim.pending) return claim.pending;
    let locked: string | undefined;
    try {
      const planned = this.planDecision(req, claim.id, claim.existing);
      if (planned.kind === "settled") return planned.decision;
      locked = this.lockDelivery(planned.selectedSession, planned.ctx.auth, claim.id);
      return this.deliverImmediate(planned.ctx, planned.selectedSession, planned.engine, planned.action, planned.estimate, planned.success, req.deliver);
    } finally {
      if (locked) this.deliveringSessions.delete(locked);
      if (!claim.existing) this.inFlightIds.delete(claim.id);
    }
  }

  /** Async counterpart to decide for transports whose delivery confirmation takes time. */
  async decideAsync(req: AsyncDispatchRequest): Promise<DispatchDecision> {
    const claim = this.beginDecision(req);
    if (claim.pending) return claim.pending;
    let locked: string | undefined;
    try {
      const planned = this.planDecision(req, claim.id, claim.existing);
      if (planned.kind === "settled") return planned.decision;
      locked = this.lockDelivery(planned.selectedSession, planned.ctx.auth, claim.id);
      return await this.deliverImmediateAsync(planned.ctx, planned.selectedSession, planned.engine, planned.action, planned.estimate, planned.success, req.deliver);
    } finally {
      if (locked) this.deliveringSessions.delete(locked);
      if (!claim.existing) this.inFlightIds.delete(claim.id);
    }
  }

  private refusal(dispatchId: string, reason: string, req?: Pick<DispatchRequest, "taskId" | "targetSessionId" | "engine">,
    auth?: TrustedSnapshotAuthScope): DispatchRecord {
    const engine = req?.engine && (!auth || auth.authorizedEngines.includes(req.engine)) ? req.engine : auth?.authorizedEngines[0] ?? "cc";
    return Object.freeze({
      dispatchId, taskId: req?.taskId ?? "", createdAt: this.now(), snapshotDigest: "", candidates: Object.freeze([]),
      requestedSessionId: req?.targetSessionId ?? null, requestedEngine: req?.engine ?? null, selectedSessionId: null,
      computerId: null, engine, action: req?.targetSessionId ? "resume_cold" : "open_new",
      admission: "none", status: "target_unavailable", reasonCode: "target_unavailable", reason,
      estimatedTokens: null, estimate: null, actualTokens: null, actualBillingTokens: null, estimateRelativeError: null,
      shadowAdvice: null, outcome: null, provenanceBanner: "", decoratedPrompt: "",
    });
  }

  private planDecision(req: DecisionContext["req"], dispatchId: string, existing?: DispatchRecord): PlannedDispatch {
    if (req.promptTokens !== undefined) requireNonNegFinite(req.promptTokens, "promptTokens");
    if (req.expectedOutputTokens !== undefined) requireNonNegFinite(req.expectedOutputTokens, "expectedOutputTokens");
    const scope = this.requestScope(req, existing);
    const refuseScope = (): PlannedDispatch => {
      // Never bind a stale request to the new owner, even as a persisted refusal.
      const record = this.refusal(dispatchId, "source_mismatch");
      return { kind: "settled", decision: { status: record.status, admission: record.admission, selectedSession: null,
        engine: record.engine, action: record.action, candidates: [], decoratedPrompt: "", reason: record.reason, record } };
    };
    if (scope === null) return refuseScope();
    const auth = snapshotAuth(scope);
    const sanitizedRequest = this.sanitizeRequest(req);
    req = sanitizedRequest.req;
    const { handoffEvidence } = req;
    if (existing) {
      // A retry must not reveal a stored handoff after its authority has expired.
      const missingAuth = !auth && req.handoffEvidence?.evidenceStatus === "from_source_snapshot";
      if (missingAuth || !isRecordAuthorized(existing, auth)) {
        const reason = auth ? "source_mismatch" : "missing_auth";
        const record = this.refusal(dispatchId, reason, req);
        return { kind: "settled", decision: { status: "target_unavailable", admission: "none", selectedSession: null,
          engine: record.engine, action: record.action, candidates: [], decoratedPrompt: "", reason, record } };
      }
      const selectedSession = this.targetCard(existing.selectedSessionId, existing.computerId, existing.engine, auth, existing.targetRef);
      const afterAuth = this.requestScope(req, existing);
      if (afterAuth === null || (auth && (!afterAuth || !sameAuthority(auth, afterAuth))) ||
          !isRecordAuthorized(existing, afterAuth) ||
          (existing.sourceRef && handoffEvidence?.evidenceStatus !== "from_source_snapshot")) return refuseScope();
      return {
        kind: "settled",
        decision: {
          status: existing.status, admission: existing.admission, selectedSession,
          engine: existing.engine, action: existing.action, candidates: [],
          decoratedPrompt: existing.decoratedPrompt ?? `${existing.provenanceBanner}\n\n${req.prompt}`, reason: existing.reason, record: existing,
        },
      };
    }
    const evidenceBinding = auth && handoffEvidence &&
      handoffBinding(dispatchId, auth.userId, handoffEvidence, req.expectedSnapshotDigest);
    const availableEngines = req.availableEngines;
    const prepared = this.prepareDispatch(sanitizedRequest, auth);
    req = prepared.req;
    const { intent, refusal: handoff } = prepared;
    if (handoff) {
      const record = Object.freeze({ ...this.refusal(dispatchId, handoff.reason, req, auth),
        ...(auth ? { userId: auth.userId, accountScope: auth.accountScope, authorizationRevision: auth.currentAuthorizationRevision } : {}) });
      if (handoff.reason !== "source_mismatch") this.commit({ record });
      return { kind: "settled", decision: { status: record.status, admission: record.admission, selectedSession: null,
        engine: record.engine, action: record.action, candidates: [], decoratedPrompt: "", reason: record.reason, record } };
    }
    const cards = this.authorizedCards(auth, { includeArchived: false });
    if (!cards) return refuseScope();
    const snapshotDigest = computeSnapshotDigest(cards);
    const candidates = this.rankCandidates(req, cards, auth, intent);
    if (!this.scopeStillValid(auth)) return refuseScope();
    const ctx: DecisionContext = { dispatchId, req: { ...req, availableEngines }, snapshotDigest, candidates, decisionAt: this.now(), auth, evidenceBinding };

    const fallbackEngine = auth?.authorizedEngines[0] ?? "cc";
    if (this.engineScopeDenied(req, auth)) {
      const engine = req.engine && auth?.authorizedEngines.includes(req.engine) ? req.engine : fallbackEngine;
      const target = { sessionId: req.targetSessionId ?? null, engine };
      return { kind: "settled", decision: this.finalize(ctx, target, null, target.sessionId ? "resume_cold" : "open_new",
        "none", "target_unavailable", null, { code: "target_unavailable", target, cause: req.engine ? "engine" : "no_engine" }) };
    }
    if (req.targetSessionId) {
      const explicit = this.authorizedCard(req.targetSessionId, auth);
      if (explicit === null) return refuseScope();
      const cause: UnavailableCause | null = !explicit ? "missing" :
        explicit.lifecycle === "archived" ? "archived"
        : req.engine && !req.allowEngineFallback && explicit.engine !== req.engine ? "engine_mismatch" : this.unusableCause(explicit, req.availableEngines);
      if (!this.scopeStillValid(auth)) return refuseScope();
      if (cause) {
        const eng = explicit?.engine ?? req.engine ?? fallbackEngine;
        const target = { sessionId: req.targetSessionId, engine: eng };
        return {
          kind: "settled",
          decision: this.finalize(ctx, target, explicit?.computerId ?? null, "resume_cold", "none", "target_unavailable", null,
            { code: "target_unavailable", target, cause }),
        };
      }
      const action: DispatchAction = explicit!.cacheState === "hot" ? "resume_hot" : "resume_cold";
      return this.planAdmitSession(ctx, explicit!, explicit!.contextTokens === null ? null : estimateDispatchCost(action, explicit!.contextTokens, req.prompt, req), { kind: "explicit" });
    }

    if (req.engine && !req.allowEngineFallback && this.engineUnusable(req.engine, req.availableEngines)) {
      const target = { sessionId: null, engine: req.engine };
      return {
        kind: "settled",
        decision: this.finalize(ctx, target, req.computerId?.trim() || null, "open_new", "none", "target_unavailable", null,
          { code: "target_unavailable", target, cause: "engine" }),
      };
    }

    const best = candidates[0];
    let activeShadowOverride: CodexShadowAdvice | null = null;
    if (best) {
      if (this.codexRoutingPolicy === "codex_smart_v1" && best.session.engine === "codex") {
        const evaluated = evaluateCodexShadowAdvice({
          session: best.session,
          actualAction: best.estimate.action,
          now: this.now(),
          explicitTargetSession: false,
          ...(req.expectedFollowupSteps !== undefined ? { expectedFollowupSteps: req.expectedFollowupSteps } : {}),
          ...(req.contextHandoff !== undefined ? { contextHandoff: req.contextHandoff } : {}),
        });
        if (evaluated.safeForAutoSwitch && (!auth || auth.authorizedEngines.includes("codex"))) {
          activeShadowOverride = Object.freeze({ ...evaluated, mode: "active", actualAction: "open_new" });
        }
      }
      if (!activeShadowOverride) {
        const evidence: DispatchEvidence = best.matchedFiles.length > 0 ? { kind: "files", items: best.matchedFiles }
          : best.matchedKeywords.length > 0 ? { kind: "keywords", items: best.matchedKeywords }
          : req.workItemId && best.session.workItemId === req.workItemId ? { kind: "work_item" } : { kind: "workspace" };
        return this.planAdmitSession(ctx, best.session, best.estimate, evidence);
      }
    }
    const ctxWithOverride: DecisionContext = activeShadowOverride ? { ...ctx, activeShadowOverride } : ctx;

    const pool = req.availableEngines ?? SCHEDULER_ENGINES;
    const threshold = req.quotaPressureThreshold ?? this.quotaPressureThreshold;
    const chosenEngine = activeShadowOverride ? "codex" : this.chooseNewSessionEngine(req, pool, threshold);
    if (!chosenEngine) {
      const target = { sessionId: null, engine: req.engine ?? pool[0] ?? fallbackEngine };
      return {
        kind: "settled",
        decision: this.finalize(ctxWithOverride, target, req.computerId?.trim() || null, "open_new", "none", "target_unavailable", null,
          { code: "target_unavailable", target, cause: "no_engine" }),
      };
    }
    const target = { sessionId: null, engine: chosenEngine };
    let newComputer = req.computerId?.trim() || (activeShadowOverride ? best!.session.computerId : null);
    if (!newComputer && auth && !activeShadowOverride) {
      const devices = auth.authorizedComputerIds.filter(id => id && id.trim() === id);
      newComputer = devices.find(id => !this.isComputerReady || this.isComputerReady(id)) ?? devices[0] ?? null;
    }
    if ((auth && (!newComputer || newComputer !== newComputer.trim() || !auth.authorizedComputerIds.includes(newComputer))) ||
        (newComputer && this.isComputerReady && !this.isComputerReady(newComputer))) {
      return {
        kind: "settled",
        decision: this.finalize(ctxWithOverride, target, newComputer, "open_new", "none", "target_unavailable", null,
          { code: "target_unavailable", target, cause: "computer" }),
      };
    }
    const newEst = estimateDispatchCost("open_new", 0, req.prompt, req);
    const gate = this.budget?.canDispatch(req.taskId, newEst.estimatedTokens);
    if (gate && !gate.allowed) {
      return {
        kind: "settled",
        decision: this.finalize(ctxWithOverride, target, newComputer, "open_new", "none", "budget_exceeded", newEst,
          { code: "budget_exceeded", target, taskId: req.taskId, maxTokens: gate.maxTokens, usedTokens: gate.usedTokens, tokens: newEst.estimatedTokens }),
      };
    }
    if (!this.scopeStillValid(auth)) return refuseScope();
    const substitutedFrom = req.engine && req.engine !== chosenEngine ? req.engine : undefined;
    const substitutedQuotaPercent = substitutedFrom ? (this.budget?.quotaUtilizationPercent(substitutedFrom) ?? undefined) : undefined;
    return {
      kind: "deliver",
      ctx: newComputer ? { ...ctxWithOverride, req: { ...ctxWithOverride.req, computerId: newComputer } } : ctxWithOverride,
      selectedSession: null,
      engine: chosenEngine,
      action: "open_new",
      estimate: newEst,
      success: {
        code: "open_new", target, tokens: newEst.estimatedTokens,
        ...(substitutedFrom ? { substitutedFrom } : {}),
        ...(substitutedQuotaPercent !== undefined ? { substitutedQuotaPercent } : {}),
        ...(activeShadowOverride && best ? {
          overrideFromSessionId: best.session.sessionId,
          overrideBoundaryTier: activeShadowOverride.boundaryTier,
          overrideSavingsPct: activeShadowOverride.estimatedBudgetSavingsPct,
        } : {}),
      },
    };
  }

  private chooseNewSessionEngine(
    req: Omit<DispatchRequest, "deliver">,
    pool: readonly SchedulerEngineId[],
    threshold: number,
  ): SchedulerEngineId | undefined {
    const usable = (eng: SchedulerEngineId) => !this.engineUnusable(eng, req.availableEngines);
    const healthy = (eng: SchedulerEngineId) => usable(eng) && !this.enginePressured(eng, threshold);
    if (req.engine && usable(req.engine)) {
      if (!req.allowEngineFallback || !this.enginePressured(req.engine, threshold)) return req.engine;
      return pool.find(eng => eng !== req.engine && healthy(eng)) ?? req.engine;
    }
    return pool.find(healthy) ?? pool.find(usable);
  }

  queuedForSession(sessionId: string): readonly QueuedDispatchItem[] {
    const auth = this.currentScope();
    if (auth === null) return [];
    return (this.queues.get(sessionId) ?? []).filter(item => item.userId === auth?.userId && isRecordAuthorized(item.record, auth));
  }

  drainNextIfIdle(sessionId: string, deliver?: DispatchRequest["deliver"]): { item: QueuedDispatchItem; status: DispatchStatus; record: DispatchRecord } | null {
    const item = this.queues.get(sessionId)?.[0];
    if (!item || this.drainingHeads.has(sessionId) || this.inFlightIds.has(item.dispatchId)) return null;
    // Ledger and snapshot callbacks can re-enter before the transport reservation exists.
    this.drainingHeads.set(sessionId, item.dispatchId);
    this.inFlightIds.add(item.dispatchId);
    try {
      return this.drainHead(sessionId, item, deliver);
    } finally {
      this.inFlightIds.delete(item.dispatchId);
      this.drainingHeads.delete(sessionId);
    }
  }

  private drainHead(sessionId: string, item: QueuedDispatchItem, deliver?: DispatchRequest["deliver"]) {
    const current = this.records.get(item.dispatchId) ?? item.record;
    const scope = this.currentScope();
    const auth = scope ?? undefined;
    const bound = item.targetRef;
    const authorized = scope !== null && item.userId === auth?.userId && isRecordAuthorized(current, auth) && isRecordAuthorized(item.record, auth) &&
      (bound ? !!auth && item.authorizationRevision === auth.currentAuthorizationRevision &&
        isTrustedScopeAuthorizedForRef(auth, bound).ok && bound.sessionId === sessionId &&
        bound.engine === item.engine && bound.computerId === current.computerId &&
        (!item.sourceRef || isTrustedScopeAuthorizedForRef(auth, item.sourceRef).ok) : !auth);
    const card = authorized ? this.authorizedCard(sessionId, auth) : undefined;
    if (authorized && card === undefined && bound && auth && this.snapshots.needsRefresh?.(bound, auth)) return null;
    const reject = (persist: boolean) => {
      const visibleId = authorized && card !== null && this.scopeStillValid(auth) ? item.dispatchId : "unauthorized_redacted";
      const record = this.refusal(visibleId, "target_unavailable");
      const settlement = Object.freeze({ ...record, dispatchId: item.dispatchId, taskId: current.taskId, engine: current.engine, revoked: true as const,
        userId: current.userId, accountScope: current.accountScope, authorizationRevision: current.authorizationRevision });
      if (persist) this.commit({ record: settlement, dequeue: { sessionId, dispatchId: item.dispatchId } });
      const rejected = Object.freeze({ dispatchId: record.dispatchId, taskId: "", sessionId: "", engine: record.engine,
        enqueuedAt: record.createdAt, prompt: "", decoratedPrompt: "", record });
      return { item: rejected, status: record.status, record };
    };
    if (!authorized || card === null || (bound && (!auth || !card || !sameSessionRef(bound, { ...card, accountScope: auth.accountScope }))) ||
        (card && (card.engine !== item.engine || card.computerId !== current.computerId))) {
      return reject(scope !== null && card !== null);
    }
    const target = { sessionId, engine: item.engine };
    let nextAction: DispatchAction = current.action;
    let nextEstimate: DispatchCostEstimate | null = current.estimate;
    let nextBanner = current.provenanceBanner, nextPrompt = item.decoratedPrompt;
    let nextShadow: CodexShadowAdvice | null = current.shadowAdvice;
    let dequeued = false;
    const settle = (status: DispatchStatus, admission: DispatchAdmission, reasonInput: DispatchReasonInput, hold?: Commit["hold"]) => {
      const record: DispatchRecord = Object.freeze({
        ...current, action: nextAction, estimate: nextEstimate, estimatedTokens: nextEstimate?.estimatedTokens ?? null,
        shadowAdvice: nextShadow,
        provenanceBanner: nextBanner, ...(current.sourceRef ? { decoratedPrompt: nextPrompt } : {}), computerId: current.computerId,
        status, admission, reasonCode: reasonInput.code, reason: formatDispatchReason(reasonInput, this.locale),
      });
      this.commit({ record, ...(dequeued ? {} : { dequeue: { sessionId, dispatchId: item.dispatchId } }), ...(hold ? { hold } : {}) });
      dequeued = true;
      return { item: Object.freeze({ ...item, decoratedPrompt: nextPrompt, record }), status, record };
    };

    let locked: string | undefined;
    try {
      if (card && this.busyState(card, auth, item.dispatchId) !== null) return null;
      if (this.queues.get(sessionId)?.[0]?.dispatchId !== item.dispatchId) return null;
      const cause: UnavailableCause | null = !card ? "missing" : card.lifecycle === "archived" ? "archived" : this.unusableCause({ ...card, engine: item.engine }, item.availableEngines);
      if (!this.scopeStillValid(auth)) return null;
      if (cause) return settle("target_unavailable", "none", { code: "target_unavailable", target, cause });
      let live = card!;
      locked = this.lockDelivery(live, auth, item.dispatchId);
      let hold = deliveryHold(live);
      nextAction = live.cacheState === "hot" ? "resume_hot" : "resume_cold";
      nextEstimate = live.contextTokens === null ? null : estimateDispatchCost(nextAction, live.contextTokens, item.prompt, {
        ...(item.promptTokens !== undefined ? { promptTokens: item.promptTokens } : {}),
        ...(item.expectedOutputTokens !== undefined ? { expectedOutputTokens: item.expectedOutputTokens } : {}),
      });
      const decisionAt = this.now();
      nextShadow = resumeAdvice(live, nextAction, decisionAt, !!current.requestedSessionId, item);
      nextBanner = formatProvenanceBanner({ dispatchId: item.dispatchId, taskId: item.taskId, engine: item.engine, action: nextAction, sessionId });
      nextPrompt = `${nextBanner}\n\n${item.prompt}`;

      if (!nextEstimate && this.budget) return settle("target_unavailable", "none", { code: "target_unavailable", target, cause: "context_unknown" });
      const gate = nextEstimate && this.budget?.canDispatch(item.taskId, nextEstimate.estimatedTokens);
      if (gate && !gate.allowed) {
        return settle("budget_exceeded", "none",
          { code: "budget_exceeded", target, taskId: item.taskId, maxTokens: gate.maxTokens, usedTokens: gate.usedTokens, tokens: nextEstimate!.estimatedTokens });
      }
      if (!this.scopeStillValid(auth)) return null;
      if (deliver) {
        const reservation = settle("delivery_uncertain", "none", { code: "delivery_uncertain", target, cause: "in_progress" });
        const check = this.recheckReservation(reservation.record, auth, live, live, item, decisionAt);
        if (!check) return reject(true);
        if (check.cause) return settle("target_unavailable", "none", { code: "target_unavailable", target, cause: check.cause });
        if (check.waitForRefresh) {
          // Transport has not started. Restore the original FIFO position on disk and in memory.
          this.commit({ record: current, enqueue: item, restoreHead: true });
          return null;
        }
        nextEstimate = check.estimate;
        nextAction = check.action;
        if (check.latestSession) live = check.latestSession;
        nextShadow = check.shadowAdvice;
        if (nextAction !== reservation.record.action) {
          nextBanner = formatProvenanceBanner({ dispatchId: item.dispatchId, taskId: item.taskId, engine: item.engine, action: nextAction, sessionId });
          nextPrompt = nextBanner + "\n\n" + item.prompt;
        }
        if (check.gate && nextEstimate) return settle("budget_exceeded", "none", { code: "budget_exceeded", target,
          taskId: item.taskId, maxTokens: check.gate.maxTokens, usedTokens: check.gate.usedTokens, tokens: nextEstimate.estimatedTokens });
        if (!check.latestSession) return reject(true);
        hold = deliveryHold(live);
        try {
          const res = deliver({
            dispatchId: item.dispatchId, taskId: item.taskId, sessionId, computerId: card?.computerId ?? current.computerId,
            engine: item.engine, action: nextAction, decoratedPrompt: nextPrompt,
          });
          if (res.status === "delivery_uncertain") return settle(res.status, "none", { code: "delivery_uncertain", target, cause: "unconfirmed", ...(res.detail ? { detail: res.detail } : {}) });
          if (res.status !== "delivered") return settle(res.status, "none", { code: "target_unavailable", target, cause: "transport", ...(res.detail ? { detail: res.detail } : {}) });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return settle("delivery_uncertain", "none", { code: "delivery_uncertain", target, cause: "threw", ...(msg ? { detail: msg } : {}) });
        }
      }
      return settle("dispatched", "dispatch_now", { code: "drained", target, cache: live.cacheState, tokens: nextEstimate?.estimatedTokens ?? null },
        hold);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return settle("delivery_uncertain", "none", { code: "delivery_uncertain", target, cause: "drain_error", ...(msg ? { detail: msg } : {}) });
    } finally {
      if (locked) this.deliveringSessions.delete(locked);
    }
  }

  reconcileTokens(dispatchId: string, actual: Usage | number): DispatchRecord | undefined {
    const existing = this.getRecord(dispatchId);
    if (!existing) return undefined;
    const actualTokens = typeof actual === "number" ? requireNonNegFinite(actual, "actualTokens") : validateUsageTokens(actual);
    const actualBillingTokens = typeof actual === "number"
      ? existing.actualBillingTokens
      : (existing.engine === "codex" ? computeCodexBillingTokens(actual) : null);
    const estimateRelativeError = actualTokens > 0 && existing.estimatedTokens !== null ? (existing.estimatedTokens - actualTokens) / actualTokens : null;
    const outcome = existing.outcome
      ? Object.freeze({ ...existing.outcome, totalTokensWithRework: actualTokens + existing.outcome.reworkTokens })
      : null;
    const updated: DispatchRecord = Object.freeze({ ...existing, actualTokens, actualBillingTokens, estimateRelativeError, outcome });
    this.commit({ record: updated, refusalScope: refusalScopes.get(existing) });
    return updated;
  }

  /**
   * Records post-run acceptance and rework telemetry (plus optional token usage) durably on the dispatch record,
   * enabling shadow-mode evaluation of accepted-task cost without altering routing.
   */
  recordOutcome(dispatchId: string, input: DispatchOutcomeInput): DispatchRecord | undefined {
    const existing = this.getRecord(dispatchId);
    if (!existing) return undefined;
    const reworkTokens = input.reworkTokens !== undefined ? requireNonNegFinite(input.reworkTokens, "reworkTokens") : 0;
    const reworkRequired = input.reworkRequired ?? (!input.accepted || reworkTokens > 0);
    const reworkReason = typeof input.reworkReason === "string" && input.reworkReason.trim() ? input.reworkReason.trim() : null;
    let actualTokens = existing.actualTokens;
    let actualBillingTokens = existing.actualBillingTokens;
    let estimateRelativeError = existing.estimateRelativeError;
    if (input.actual !== undefined) {
      actualTokens = typeof input.actual === "number"
        ? requireNonNegFinite(input.actual, "actualTokens")
        : validateUsageTokens(input.actual);
      actualBillingTokens = typeof input.actual === "number"
        ? existing.actualBillingTokens
        : (existing.engine === "codex" ? computeCodexBillingTokens(input.actual) : null);
      estimateRelativeError = actualTokens > 0 && existing.estimatedTokens !== null ? (existing.estimatedTokens - actualTokens) / actualTokens : null;
    }
    const outcome: DispatchOutcomeRecord = Object.freeze({
      accepted: Boolean(input.accepted),
      reworkRequired,
      reworkTokens,
      totalTokensWithRework: actualTokens !== null ? actualTokens + reworkTokens : null,
      reworkReason,
      recordedAt: this.now(),
    });
    const updated: DispatchRecord = Object.freeze({ ...existing, actualTokens, actualBillingTokens, estimateRelativeError, outcome });
    this.commit({ record: updated, refusalScope: refusalScopes.get(existing) });
    return updated;
  }

  summarizeCodexShadow(): CodexShadowSummary { return summarizeCodexShadowRecords(this.listRecords()); }

  getRecord(dispatchId: string): DispatchRecord | undefined {
    const record = this.records.get(dispatchId);
    const auth = this.currentScope();
    return auth !== null && record && isRecordAuthorized(record, auth) ? record : undefined;
  }

  listRecords(): DispatchRecord[] {
    const auth = this.currentScope();
    if (auth === null) return [];
    return [...this.records.values()].filter(record => isRecordAuthorized(record, auth));
  }
  listRecordsForTask(taskId: string): DispatchRecord[] { return this.listRecords().filter(r => r.taskId === taskId); }

  private resolveDispatchId(requested?: string): { id: string; existing?: DispatchRecord } {
    if (requested !== undefined) {
      const id = requested.trim();
      if (!id) throw new RangeError("dispatchId must be non-empty");
      return { id, existing: this.records.get(id) };
    }
    let id = "";
    do {
      this.seq += 1n;
      id = `dsp_${this.seq}`;
    } while (this.records.has(id) || this.inFlightIds.has(id));
    return { id };
  }

  private planAdmitSession(ctx: DecisionContext, session: DispatchSession, estimate: DispatchCostEstimate | null, evidence: DispatchEvidence): PlannedDispatch {
    const { req } = ctx, action = estimate?.action ?? (session.cacheState === "hot" ? "resume_hot" : "resume_cold");
    const target = { sessionId: session.sessionId, engine: session.engine };
    if (ctx.auth && !matchesScope(session, ctx.auth)) return { kind: "settled", decision: this.finalize(ctx, target, session.computerId, action,
      "none", "target_unavailable", null, { code: "target_unavailable", target, cause: "missing" }) };
    if (!estimate && this.budget) return { kind: "settled", decision: this.finalize({ ...ctx, preDispatchSession: session },
      target, session.computerId, action, "none", "target_unavailable", null,
      { code: "target_unavailable", target, cause: "context_unknown" }) };
    const gate = estimate && this.budget?.canDispatch(req.taskId, estimate.estimatedTokens);
    if (gate && !gate.allowed) {
      return {
        kind: "settled",
        decision: this.finalize(ctx, target, session.computerId, action, "none", "budget_exceeded", estimate,
          { code: "budget_exceeded", target, taskId: req.taskId, maxTokens: gate.maxTokens, usedTokens: gate.usedTokens, tokens: estimate!.estimatedTokens }),
      };
    }
    const substitutedFrom = req.engine && req.engine !== session.engine ? req.engine : undefined;
    const substitutedQuotaPercent = substitutedFrom ? (this.budget?.quotaUtilizationPercent(substitutedFrom) ?? undefined) : undefined;
    const busy = this.busyState(session, ctx.auth);
    if (busy && ctx.auth && !this.authScope) {
      return { kind: "settled", decision: this.finalize(ctx, target, session.computerId, action, "none",
        "target_unavailable", null, { code: "target_unavailable", target, cause: "computer" }) };
    }
    if (busy) {
      const decision = this.finalize(ctx, target, session.computerId, action, "enqueue", "queued", estimate,
        { code: "queued", target, busy, tokens: estimate?.estimatedTokens ?? null }, record => Object.freeze({
          dispatchId: ctx.dispatchId, taskId: req.taskId, sessionId: session.sessionId, engine: session.engine,
          ...(record.userId !== undefined ? { userId: record.userId } : {}),
          ...(record.targetRef ? { targetRef: record.targetRef, accountScope: record.accountScope, authorizationRevision: record.authorizationRevision } : {}),
          ...(record.sourceRef ? { sourceRef: record.sourceRef } : {}),
          ...(req.availableEngines ? { availableEngines: Object.freeze([...req.availableEngines]) } : {}),
          prompt: req.prompt, decoratedPrompt: `${record.provenanceBanner}\n\n${req.prompt}`, enqueuedAt: record.createdAt, record,
          ...(req.promptTokens !== undefined ? { promptTokens: req.promptTokens } : {}),
          ...(req.expectedOutputTokens !== undefined ? { expectedOutputTokens: req.expectedOutputTokens } : {}),
          ...(req.expectedFollowupSteps !== undefined ? { expectedFollowupSteps: req.expectedFollowupSteps } : {}),
          ...(req.contextHandoff !== undefined ? { contextHandoff: req.contextHandoff } : {}),
        }));
      return { kind: "settled", decision };
    }
    return {
      kind: "deliver",
      ctx,
      selectedSession: session,
      engine: session.engine,
      action,
      estimate,
      success: {
        code: "resume", target, evidence, cache: session.cacheState, tokens: estimate?.estimatedTokens ?? null,
        ...(substitutedFrom ? { substitutedFrom } : {}),
        ...(substitutedQuotaPercent !== undefined ? { substitutedQuotaPercent } : {}),
      },
    };
  }

  private recheckReservation(record: DispatchRecord, auth: TrustedSnapshotAuthScope | undefined,
    selected: DispatchSession | null, reserved: DispatchSession | null, input: QueuedDispatchItem | DecisionContext["req"],
    decisionAt: number) {
    // A corrected reservation can itself invoke subscribers. Never send against a moving target.
    for (let attempt = 0; attempt < 2; attempt++) {
      const check = this.checkTarget(record, auth, selected, reserved, input);
      if (!check) return null;
      const { action, estimate, latestSession } = check;
      const shadowAdvice = latestSession
        ? resumeAdvice(latestSession, action, decisionAt, !!record.requestedSessionId, input) : record.shadowAdvice;
      if (check.cause || check.gate || check.waitForRefresh || (record.action === action && isDeepStrictEqual(record.estimate, estimate) &&
          isDeepStrictEqual(record.shadowAdvice, shadowAdvice))) return { ...check, shadowAdvice };
      if (attempt) return null;
      const provenanceBanner = formatProvenanceBanner({ dispatchId: record.dispatchId, taskId: record.taskId,
        engine: record.engine, action, sessionId: record.selectedSessionId });
      record = Object.freeze({ ...record, action, estimate, estimatedTokens: estimate?.estimatedTokens ?? null,
        shadowAdvice, provenanceBanner, ...(record.sourceRef ? { decoratedPrompt: provenanceBanner + "\n\n" + input.prompt } : {}) });
      this.commit({ record });
    }
    return null;
  }

  private checkTarget(record: DispatchRecord, auth: TrustedSnapshotAuthScope | undefined,
    selected: DispatchSession | null, reserved: DispatchSession | null, input: QueuedDispatchItem | DecisionContext["req"]) {
    const automatic = !record.requestedSessionId;
    const eligible = (card: DispatchSession | null) => card && matchesScope(card, auth) &&
      (!automatic || (!isPartial(card) && card.contextTokens !== null)) &&
      (card.lifecycle === "idle_open" || card.lifecycle === "closed_recoverable");
    if (selected && (!eligible(selected) || !eligible(reserved))) return null;
    const latest = selected ? this.targetCard(record.selectedSessionId, record.computerId, record.engine, auth, record.targetRef,
      automatic ? "auto_select" : "explicit_pin") : null;
    const waitForRefresh = "record" in input && (latest
      ? matchesScope(latest, auth) && (latest.lifecycle === "working" || latest.lifecycle === "waiting_user") &&
        (!isPartial(latest) || latest.hasReliableRuntimeLifecycle)
      : !!auth && !!record.targetRef && this.snapshots.needsRefresh?.(record.targetRef, auth) === true);
    if (selected && !eligible(latest) && !waitForRefresh) return null;
    const current = "record" in input ? this.currentScope() : this.requestScope(input);
    if (current === null || (auth && (!current || !sameAuthority(auth, current) || !record.computerId)) ||
        !isRecordAuthorized(record, current)) return null;

    let { action, estimate } = record;
    const latestSession = latest ?? reserved ?? selected;
    if (latestSession && !waitForRefresh) {
      action = latestSession.cacheState === "hot" ? "resume_hot" : "resume_cold";
      estimate = latestSession.contextTokens === null ? null :
        estimateDispatchCost(action, latestSession.contextTokens, input.prompt, input);
    }
    // Ledger subscribers can consume budget even when the estimate has not changed.
    if (this.budget && !estimate) return null;
    // A transient busy context must never latch a budget halt. Only check existing spend.
    const gate = estimate && this.budget?.canDispatch(record.taskId, waitForRefresh ? 0 : estimate.estimatedTokens);
    if (selected) {
      const key = sessionKey(selected, auth);
      if (this.deliveringSessions.get(key) !== record.dispatchId || this.holds.has(key) ||
          this.holds.has(legacyHoldKey(selected.computerId, selected.engine, selected.sessionId)) ||
          (latest && sessionKey(latest, auth) !== key)) return null;
    }
    const cause = this.unusableCause(record, input.availableEngines);
    if (!this.scopeStillValid(auth)) return null;
    const denied = gate && !gate.allowed ? gate : null;
    return { action, estimate, latestSession, waitForRefresh: waitForRefresh && !denied, cause, gate: denied };
  }

  private reserveDelivery(ctx: DecisionContext, target: DispatchTarget, computerId: string | null,
    action: DispatchAction, estimate: DispatchCostEstimate | null, success: DispatchReasonInput) {
    const reserved = this.finalize(ctx, target, computerId, action, "none", "delivery_uncertain", estimate,
      { code: "delivery_uncertain", target, cause: "in_progress" });
    // Reading the target and writing the reservation can both call back into the host.
    const check = this.recheckReservation(reserved.record, ctx.auth, ctx.preDispatchSession ?? null, reserved.selectedSession, ctx.req, ctx.decisionAt);
    if (check) {
      const { gate, action, estimate } = check;
      if (check.cause) return { stopped: this.finalize(ctx, target, computerId, action, "none", "target_unavailable", estimate,
        { code: "target_unavailable", target, cause: check.cause }) };
      if (gate && estimate) return { stopped: this.finalize(ctx, target, computerId, action, "none", "budget_exceeded", estimate,
        { code: "budget_exceeded", target, taskId: ctx.req.taskId, maxTokens: gate.maxTokens, usedTokens: gate.usedTokens,
          tokens: estimate.estimatedTokens }) };
      const banner = formatProvenanceBanner({ dispatchId: ctx.dispatchId, taskId: ctx.req.taskId, engine: target.engine,
        action, sessionId: target.sessionId });
      if (success.code === "resume") success = { ...success, tokens: estimate?.estimatedTokens ?? null,
        cache: !estimate ? "unknown" : action === "resume_hot" ? "hot" : "cold" };
      return { action, estimate, success, latestSession: check.latestSession, decoratedPrompt: banner + "\n\n" + ctx.req.prompt };
    }

    const refusal = this.refusal(ctx.dispatchId, "target_unavailable");
    const current = this.requestScope(ctx.req);
    const authorized = current !== null && isRecordAuthorized(reserved.record, current);
    const record = Object.freeze(authorized ? { ...refusal, taskId: ctx.req.taskId, engine: target.engine, action,
      ...(ctx.auth ? { userId: ctx.auth.userId, accountScope: ctx.auth.accountScope,
        authorizationRevision: ctx.auth.currentAuthorizationRevision } : {}) } :
      { ...refusal, taskId: "unauthorized_redacted" });
    this.commit({ record, ...(!authorized && ctx.auth ? { refusalScope: refusalScope(ctx.auth, ctx.dispatchId) } : {}) });
    return { stopped: { status: record.status, admission: record.admission, selectedSession: null, engine: record.engine,
      action: record.action, candidates: [], decoratedPrompt: "", reason: record.reason, record } };
  }

  private deliverImmediate(
    ctx: DecisionContext, selectedSession: DispatchSession | null, engine: SchedulerEngineId, action: DispatchAction,
    estimate: DispatchCostEstimate | null, success: DispatchReasonInput, deliver?: DispatchRequest["deliver"],
  ): DispatchDecision {
    const dctx: DecisionContext = selectedSession ? { ...ctx, preDispatchSession: selectedSession } : ctx;
    const { req, dispatchId } = dctx, computerId = selectedSession ? selectedSession.computerId : (req.computerId?.trim() || null);
    const target = { sessionId: selectedSession?.sessionId ?? null, engine };
    let hold = deliveryHold(selectedSession);
    if (deliver) {
      const reserved = this.reserveDelivery(dctx, target, computerId, action, estimate, success);
      if (reserved.stopped) return reserved.stopped;
      ({ action, estimate, success, latestSession: selectedSession } = reserved);
      hold = deliveryHold(selectedSession);
      if (selectedSession) dctx.preDispatchSession = selectedSession;
      try {
        const res = deliver({ dispatchId, taskId: req.taskId, sessionId: target.sessionId, computerId, engine, action, decoratedPrompt: reserved.decoratedPrompt });
        if (res.status === "delivery_uncertain") {
          return this.finalize(dctx, target, computerId, action, "none", res.status, estimate, { code: "delivery_uncertain", target, cause: "unconfirmed", ...(res.detail ? { detail: res.detail } : {}) });
        }
        if (res.status !== "delivered") {
          return this.finalize(dctx, target, computerId, action, "none", res.status, estimate, { code: "target_unavailable", target, cause: "transport", ...(res.detail ? { detail: res.detail } : {}) });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return this.finalize(dctx, target, computerId, action, "none", "delivery_uncertain", estimate, { code: "delivery_uncertain", target, cause: "threw", ...(msg ? { detail: msg } : {}) });
      }
    }
    return this.finalize(dctx, target, computerId, action, "dispatch_now", "dispatched", estimate, success, undefined, hold);
  }

  private async deliverImmediateAsync(
    ctx: DecisionContext, selectedSession: DispatchSession | null, engine: SchedulerEngineId, action: DispatchAction,
    estimate: DispatchCostEstimate | null, success: DispatchReasonInput, deliver?: AsyncDeliveryFn,
  ): Promise<DispatchDecision> {
    const dctx: DecisionContext = selectedSession ? { ...ctx, preDispatchSession: selectedSession } : ctx;
    const { req, dispatchId } = dctx, computerId = selectedSession ? selectedSession.computerId : (req.computerId?.trim() || null);
    const target = { sessionId: selectedSession?.sessionId ?? null, engine };
    let hold = deliveryHold(selectedSession);
    if (deliver) {
      const reserved = this.reserveDelivery(dctx, target, computerId, action, estimate, success);
      if (reserved.stopped) return reserved.stopped;
      ({ action, estimate, success, latestSession: selectedSession } = reserved);
      hold = deliveryHold(selectedSession);
      if (selectedSession) dctx.preDispatchSession = selectedSession;
      try {
        const res = await deliver({ dispatchId, taskId: req.taskId, sessionId: target.sessionId, computerId, engine, action, decoratedPrompt: reserved.decoratedPrompt });
        if (res.status === "delivery_uncertain") {
          return this.finalize(dctx, target, computerId, action, "none", res.status, estimate, { code: "delivery_uncertain", target, cause: "unconfirmed", ...(res.detail ? { detail: res.detail } : {}) });
        }
        if (res.status !== "delivered") {
          return this.finalize(dctx, target, computerId, action, "none", res.status, estimate, { code: "target_unavailable", target, cause: "transport", ...(res.detail ? { detail: res.detail } : {}) });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return this.finalize(dctx, target, computerId, action, "none", "delivery_uncertain", estimate, { code: "delivery_uncertain", target, cause: "threw", ...(msg ? { detail: msg } : {}) });
      }
    }
    return this.finalize(dctx, target, computerId, action, "dispatch_now", "dispatched", estimate, success, undefined, hold);
  }

  private finalize(
    ctx: DecisionContext, target: DispatchTarget, computerId: string | null, action: DispatchAction, admission: DispatchAdmission,
    status: DispatchStatus, estimate: DispatchCostEstimate | null, reasonInput: DispatchReasonInput,
    toQueueItem?: (record: DispatchRecord) => QueuedDispatchItem, hold?: Commit["hold"],
  ): DispatchDecision {
    const { dispatchId, req, snapshotDigest, candidates } = ctx;
    const createdAt = this.now();
    const provenanceBanner = formatProvenanceBanner({ dispatchId, taskId: req.taskId, engine: target.engine, action, sessionId: target.sessionId });
    const decoratedPrompt = `${provenanceBanner}\n\n${req.prompt}`;
    const reason = formatDispatchReason(reasonInput, this.locale);
    const selectedSession = status === "target_unavailable" ? null :
      this.targetCard(target.sessionId, computerId, target.engine, ctx.auth, undefined, req.targetSessionId ? "explicit_pin" : "auto_select");
    const estimateSession = ctx.preDispatchSession ?? selectedSession;
    const shadowSession = status !== "target_unavailable" ? estimateSession : null;
    const shadowAdvice = ctx.activeShadowOverride ??
      resumeAdvice(shadowSession, action, ctx.decisionAt, !!req.targetSessionId, req);
    const record: DispatchRecord = Object.freeze({
      dispatchId, taskId: req.taskId, createdAt, snapshotDigest, candidates: Object.freeze(candidates.map(snapshotCandidate)),
      requestedSessionId: req.targetSessionId ?? null, requestedEngine: req.engine ?? null,
      selectedSessionId: target.sessionId, computerId, engine: target.engine, action, admission, status, reasonCode: reasonInput.code, reason,
      ...(ctx.auth ? {
        ...(target.sessionId && computerId ? {
          targetRef: Object.freeze({ accountScope: ctx.auth.accountScope, computerId, engine: target.engine, sessionId: target.sessionId }),
        } : {}),
        userId: ctx.auth.userId, accountScope: ctx.auth.accountScope, authorizationRevision: ctx.auth.currentAuthorizationRevision,
        ...(req.handoffEvidence?.evidenceStatus === "from_source_snapshot" ? { sourceRef: Object.freeze({ ...req.handoffEvidence.sourceRef }), evidenceBinding: ctx.evidenceBinding } : {}),
      } : {}),
      estimatedTokens: estimate?.estimatedTokens ?? (estimateSession && isPartial(estimateSession) ? null : 0), estimate, actualTokens: null, actualBillingTokens: null,
      estimateRelativeError: null, shadowAdvice, outcome: null, provenanceBanner,
      ...(req.handoffEvidence?.evidenceStatus === "from_source_snapshot" ? { decoratedPrompt } : {}),
    });
    this.commit({ record, ...(toQueueItem ? { enqueue: toQueueItem(record) } : {}), ...(hold ? { hold } : {}) });
    return { status, admission, selectedSession, engine: target.engine, action, candidates, decoratedPrompt, reason, record };
  }

  /** Writes the transition to the ledger (if any) before mutating memory, so a crash never forgets a reservation. */
  private commit(change: Commit): void {
    this.ledger?.append(DISPATCH_LEDGER_EVENT, change as unknown as Record<string, unknown>, this.now());
    this.apply(change);
  }

  private apply(change: Commit): void {
    if (change.refusalScope !== undefined) refusalScopes.set(change.record, change.refusalScope);
    this.records.set(change.record.dispatchId, change.record);
    if (change.enqueue) {
      const list = this.queues.get(change.enqueue.sessionId) ?? [];
      if (!list.some(i => i.dispatchId === change.enqueue!.dispatchId)) {
        if (change.restoreHead) list.unshift(change.enqueue);
        else list.push(change.enqueue);
      }
      this.queues.set(change.enqueue.sessionId, list);
    }
    if (change.dequeue) {
      const list = this.queues.get(change.dequeue.sessionId)?.filter(i => i.dispatchId !== change.dequeue!.dispatchId) ?? [];
      if (list.length) this.queues.set(change.dequeue.sessionId, list); else this.queues.delete(change.dequeue.sessionId);
    }
    // Older ledger entries have the session id on the hold and the device on the record.
    const { record, hold } = change;
    if (hold && record.computerId) {
      const ref = record.targetRef ?? { accountScope: record.accountScope ?? null, computerId: record.computerId,
        engine: record.engine, sessionId: hold.sessionId };
      const key = record.targetRef || record.accountScope !== undefined
        ? holdKey(ref) : legacyHoldKey(record.computerId, record.engine, hold.sessionId);
      this.holds.set(key, hold);
    }
  }

  private replay(raw: Commit): void {
    const r = raw?.record as Record<string, unknown> | undefined;
    if (!r || typeof r.dispatchId !== "string" || typeof r.taskId !== "string" || typeof r.status !== "string") return;
    const { decoratedPrompt, ...rec } = r as unknown as Partial<DispatchRecord>;
    const replayPrompt = rec.sourceRef ? decoratedPrompt ?? raw.enqueue?.decoratedPrompt :
      decoratedPrompt === "" ? "" : undefined;
    const record = Object.freeze({
      ...(rec as DispatchRecord),
      ...(replayPrompt === undefined ? {} : { decoratedPrompt: replayPrompt }),
      actualBillingTokens: rec.actualBillingTokens ?? null,
      shadowAdvice: rec.shadowAdvice ?? null,
      outcome: rec.outcome ?? null,
    });
    const enqueue = raw.enqueue && typeof raw.enqueue.sessionId === "string" ? Object.freeze({ ...raw.enqueue, record }) : undefined;
    this.apply({ record, refusalScope: raw.refusalScope, ...(enqueue ? { enqueue, restoreHead: raw.restoreHead } : {}), ...(raw.dequeue ? { dequeue: raw.dequeue } : {}), ...(raw.hold ? { hold: raw.hold } : {}) });
  }

  private busyState(card: DispatchSession, auth?: TrustedSnapshotAuthScope, drainingId?: string): "working" | "waiting_user" | "pending" | null {
    const key = sessionKey(card, auth);
    const draining = this.drainingHeads.get(card.sessionId);
    if (draining !== undefined && draining !== drainingId) return "pending";
    const legacyKey = legacyHoldKey(card.computerId, card.engine, card.sessionId);
    for (const heldKey of [key, legacyKey]) {
      const held = this.holds.get(heldKey);
      if (!held || !hasNewActivity(held, card)) continue;
      this.holds.delete(heldKey);
      try {
        this.ledger?.append(HOLD_RELEASED, { key: heldKey, sessionId: card.sessionId }, this.now());
      } catch (err) {
        if (!this.holds.has(heldKey)) this.holds.set(heldKey, held);
        throw err;
      }
    }
    if (card.lifecycle === "working" || card.lifecycle === "waiting_user") return card.lifecycle;
    return this.deliveringSessions.has(key) || this.holds.has(key) || this.holds.has(legacyKey) ? "pending" : null;
  }

  private unusableCause(card: { engine: SchedulerEngineId; computerId: string | null }, available?: readonly SchedulerEngineId[]): UnavailableCause | null {
    if (this.engineUnusable(card.engine, available)) return "engine";
    return card.computerId && this.isComputerReady && !this.isComputerReady(card.computerId) ? "computer" : null;
  }

  private engineUnusable(engine: SchedulerEngineId, available?: readonly SchedulerEngineId[]): boolean {
    if (available && !available.includes(engine)) return true;
    if (this.isEngineReady && !this.isEngineReady(engine)) return true;
    return this.budget ? !this.budget.hasAvailableQuota(engine) : false;
  }

  private enginePressured(engine: SchedulerEngineId, threshold: number): boolean {
    return this.budget ? this.budget.isQuotaPressured(engine, threshold) : false;
  }

  private hasUnpressuredAlternative(pool: readonly SchedulerEngineId[], available: readonly SchedulerEngineId[] | undefined, threshold: number): boolean {
    return pool.some(eng => !this.engineUnusable(eng, available) && !this.enginePressured(eng, threshold));
  }
}

type DecisionContext = {
  dispatchId: string; req: Omit<DispatchRequest, "deliver">; snapshotDigest: string; candidates: DispatchCandidate[];
  decisionAt: number; auth?: TrustedSnapshotAuthScope; evidenceBinding?: string;
  preDispatchSession?: DispatchSession;
  activeShadowOverride?: CodexShadowAdvice;
};
type PlannedDispatch =
  | { kind: "settled"; decision: DispatchDecision }
  | {
    kind: "deliver"; ctx: DecisionContext; selectedSession: DispatchSession | null; engine: SchedulerEngineId;
    action: DispatchAction; estimate: DispatchCostEstimate | null; success: DispatchReasonInput;
  };
