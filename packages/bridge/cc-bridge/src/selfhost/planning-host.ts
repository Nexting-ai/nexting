import { randomUUID } from "node:crypto";
import {
  arithmetic, arithmeticLead, extractCalculationExpression, fileRequirements, fileAction, locationHint, externalLocationHint, fileObjects, fileSubject, fileClauses, splitActionSegments, maskActionPaths, stripPathExamples, namedFiles, clauseBoundary, recipientSeparator, recipientNoun, sendChannel, copyPredicate, hiddenDelivery, addressedVerb, addressedSend, frontedDeliveryObject, unresolvedSend, externalSendVerb, externalActionVerb, reviewRole, planningLiterals, scopesConflict, computePortableUsage1x8x, canonicalJsonStringify, LIMITS, READONLY_CONFINED_ENGINES, SCHEDULER_ENGINES, ENGINE_NAME, type SchedulerEngineId, type PlanningPlannerContextFromHost as PlannerContextFromHost, sha256Hex, type ApprovalGrant, type PlanningAuthorizedStepExecutionContractV2 as AuthorizedStepExecutionContractV2,
  type BudgetOverrideGrant, type PlanningBudgetEventRecord as BudgetEventRecord, type HostPlanningRequest, type Ledger, type PlanningTaskBudgetPort as TaskBudgetPort, type PlanningPortableTokenReceipt as PortableTokenReceipt, type Work,
} from "../scheduler/index.js";

export function listRawBudgetEvents(ledger: Ledger, taskId: string): BudgetEventRecord[] {
  return structuredClone(ledger.all().filter(e => e.type === "local.budget")
    .map(e => e.event as BudgetEventRecord).filter(e => e.taskId === taskId));
}

// The local scheduler has a single ledger writer. Each admission and receipt is synchronously durable.
export function localBudget(ledger: Ledger, now: () => number, verifyOverride?: (grant: BudgetOverrideGrant) => boolean,
  verifyUsage?: (receipt: PortableTokenReceipt, dispatchId: string) => boolean,
  terminalReading?: (receipt: PortableTokenReceipt, dispatchId: string) => PortableTokenReceipt | undefined): TaskBudgetPort & {
  resolveIncompleteReceipt(receipt: PortableTokenReceipt): { duplicate: boolean; delta: number; dispatchId: string };
} {
  const corrections = new Map<string, PortableTokenReceipt>();
  const key = (r: PortableTokenReceipt) => JSON.stringify([r.taskId, r.receiptId]);
  for (const row of ledger.all()) if (row.type === "budget.receipt_resolved") {
    const receipt = row.receipt as PortableTokenReceipt;
    corrections.set(key(receipt), receipt);
  }
  const events: BudgetEventRecord[] = ledger.all().filter(e => e.type === "local.budget").map(e => e.event as BudgetEventRecord);
  const list = (taskId: string) => events.filter(e => e.taskId === taskId);
  function append(event: BudgetEventRecord) {
    ledger.append("local.budget", { event }, now(), () => events.push(event));
  }
  const stamp = () => ({ seq: events.length + 1, at: now(), budgetGeneration: 1 });
  const active = (task: string, operation: string, id: string) => list(task).some(e =>
    e.type === "budget.reserved" && e.operationId === operation && e.reservationId === id) &&
    !list(task).some(e => (e.type === "budget.released" || e.type === "budget.receipt") && e.reservationId === id);
  // Only a reservation without admission can be reclaimed after a restart.
  const uncertain = new Set<string>();
  for (const row of events.slice()) {
    if (row.type !== "budget.reserved" || !active(row.taskId, row.operationId, row.reservationId)) continue;
    if (events.some(e => e.type === "budget.send_admitted" && e.reservationId === row.reservationId))
      uncertain.add(row.reservationId);
    else append({ ...stamp(), type: "budget.released", taskId: row.taskId, operationId: row.operationId,
      reservationId: row.reservationId, reason: "queue_expired" });
  }
  function readonlyView(taskId: string) {
    const rows = list(taskId);
    const configured = rows.find(e => e.type === "budget.configured");
    if (!configured) throw Error("budget_not_configured");
    const override = rows.filter(e => e.type === "budget.resumed_approved").at(-1);
    const maxTokens = override?.newMaxTokens ?? configured.maxTokens;
    const budgetGeneration = override?.budgetGeneration ?? configured.budgetGeneration;
    let usedTokens = 0, reservedTokens = 0, incomplete = false;
    for (const e of rows) {
      if (e.type === "budget.receipt") {
        const receipt = corrections.get(key(e)) ?? e;
        if (!receipt.rawUsage || receipt.tokens === null || receipt.usageIncomplete) incomplete = true;
        if (receipt.tokens !== null) usedTokens += receipt.tokens;
      }
      if (e.type === "budget.reserved" && active(taskId, e.operationId, e.reservationId)) {
        reservedTokens += e.reservedTokens;
        if (uncertain.has(e.reservationId)) incomplete = true;
      }
    }
    const remainingTokens = Math.max(0, maxTokens - usedTokens - reservedTokens);
    const halted = incomplete || usedTokens >= maxTokens || rows.some(e => e.type === "budget.halted" && e.budgetGeneration === budgetGeneration);
    return { taskId, maxTokens, usedTokens, reservedTokens, remainingTokens, budgetGeneration, halted, hasUnresolvedRiskHold: incomplete };
  }
  return {
    listEvents(taskId) {
      return structuredClone(list(taskId).map(event => {
        if (event.type !== "budget.receipt") return event;
        const corrected = corrections.get(key(event));
        return corrected ? { ...corrected, seq: event.seq, type: event.type,
          admittedPostHaltLateSettlement: event.admittedPostHaltLateSettlement } : event;
      }));
    },
    readonlyView, verifyReservationActive: active,
    configureTask(taskId, maxTokens) {
      if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) throw Error("invalid_budget");
      if (!list(taskId).length) append({ ...stamp(), type: "budget.configured", taskId, maxTokens });
      const view = readonlyView(taskId);
      if (list(taskId).find(e => e.type === "budget.configured")?.maxTokens !== maxTokens) throw Error("immutable_budget");
      return view;
    },
    reserveBudget(taskId, operationId, estimatedTokens) {
      const v = readonlyView(taskId);
      if (!v.halted && Number.isSafeInteger(estimatedTokens) && estimatedTokens > v.maxTokens - v.usedTokens) {
        append({ ...stamp(), type: "budget.halted", taskId, budgetGeneration: v.budgetGeneration, haltSeq: events.length + 1,
          reason: "budget_exceeded", maxTokens: v.maxTokens, usedTokens: v.usedTokens });
      }
      if (v.halted || estimatedTokens > v.remainingTokens || !Number.isSafeInteger(estimatedTokens) || estimatedTokens <= 0)
        return { ...v, allowed: false, reason: v.halted ? "task_halted" : "budget_exceeded" };
      if (list(taskId).some(e => e.type === "budget.reserved" && e.operationId === operationId && active(taskId, operationId, e.reservationId)))
        throw Error("already_reserved");
      const reservationId = randomUUID(), reservedSeq = events.length + 1;
      append({ ...stamp(), type: "budget.reserved", budgetGeneration: v.budgetGeneration, taskId, operationId, reservationId, reservedSeq, reservedTokens: estimatedTokens });
      return { allowed: true, reservationId, reservedSeq, budgetGeneration: v.budgetGeneration, remainingAfterReserve: v.remainingTokens - estimatedTokens };
    },
    admitBridgeSend(taskId, operationId, dispatchId, reservationId, generation) {
      const v = readonlyView(taskId);
      const reservation = list(taskId).find(e => e.type === "budget.reserved" && e.reservationId === reservationId);
      if (!active(taskId, operationId, reservationId) || list(taskId).some(e => e.type === "budget.send_admitted" && e.reservationId === reservationId))
        return { admitted: false, reason: "reservation_missing_or_released" };
      if (generation !== v.budgetGeneration || reservation?.type !== "budget.reserved" || reservation.budgetGeneration !== generation
          || v.halted || v.usedTokens + v.reservedTokens > v.maxTokens) {
        append({ ...stamp(), type: "budget.released", taskId, operationId, reservationId, reason: "refused" });
        return { admitted: false, reason: generation !== v.budgetGeneration || reservation?.type !== "budget.reserved" || reservation.budgetGeneration !== generation
          ? "generation_mismatch" : v.halted ? "task_halted" : "budget_exceeded" };
      }
      const dispatchAdmittedSeq = events.length + 1;
      append({ ...stamp(), type: "budget.send_admitted", budgetGeneration: generation, taskId, operationId, dispatchId, reservationId, dispatchAdmittedSeq });
      return { admitted: true, dispatchAdmittedSeq, budgetGeneration: generation };
    },
    releaseReservation(taskId, operationId, reservationId, reason) {
      if (active(taskId, operationId, reservationId)) append({ ...stamp(), type: "budget.released", taskId, operationId, reservationId, reason });
    },
    settleBudget(receipt) {
      if (!receipt.rawUsage || receipt.tokens === null) receipt = { ...receipt, tokens: null, usageIncomplete: true };
      const { taskId, operationId, reservationId } = receipt;
      const rows = list(taskId);
      const priorReceipt = rows.find(e => e.type === "budget.receipt" && e.receiptId === receipt.receiptId);
      if (priorReceipt?.type === "budget.receipt") {
        const { seq, type, admittedPostHaltLateSettlement, ...recorded } = priorReceipt;
        const resolved = corrections.get(key(receipt));
        const value = canonicalJsonStringify(receipt);
        if (canonicalJsonStringify(recorded) !== value && (!resolved || canonicalJsonStringify(resolved) !== value))
          throw Error("receipt_mismatch");
        return { duplicate: true, haltedNow: false, settledAs: admittedPostHaltLateSettlement ? "admitted_late_in_flight" : "active" };
      }
      if (receipt.rawUsage && receipt.tokens !== null && (receipt.engine === "deterministic_rule" ||
          computePortableUsage1x8x(receipt.engine, receipt.rawUsage).budget1x !== receipt.tokens)) throw Error("receipt_usage_mismatch");
      const prior = readonlyView(taskId);
      const halt = rows.filter(e => e.type === "budget.halted").at(-1);
      const late = !!halt && halt.budgetGeneration === prior.budgetGeneration;
      const admission = rows.find(e => e.type === "budget.send_admitted" && e.reservationId === reservationId &&
        e.operationId === operationId && e.dispatchAdmittedSeq === receipt.dispatchAdmittedSeq && e.budgetGeneration === receipt.budgetGeneration);
      if (receipt.tokens !== null && (!Number.isSafeInteger(receipt.tokens) || receipt.tokens < 0)) throw Error("invalid_tokens");
      if (!reservationId || !active(taskId, operationId, reservationId) || !admission || (late && (!halt || halt.seq <= admission.seq)))
        return { duplicate: false, haltedNow: false, settledAs: "rejected_unreserved_or_unadmitted_post_halt" };
      append({ ...receipt, seq: events.length + 1, type: "budget.receipt", admittedPostHaltLateSettlement: late });
      // A terminal total already available at settlement belongs to this same turn.
      // Late evidence cannot undo a halt that was previously recorded.
      if (receipt.usageIncomplete && terminalReading && admission.type === "budget.send_admitted") {
        try {
          const reading = terminalReading(receipt, admission.dispatchId);
          if (reading) this.resolveIncompleteReceipt(reading);
        } catch { /* Unverified totals leave the receipt incomplete and block new sends. */ }
      }
      const view = readonlyView(taskId);
      const haltedNow = !late && view.halted;
      if (haltedNow) append({ ...stamp(), type: "budget.halted", budgetGeneration: view.budgetGeneration, taskId, haltSeq: events.length + 1, reason: "budget_exceeded",
        usedTokens: view.usedTokens, maxTokens: view.maxTokens });
      return { duplicate: false, haltedNow, settledAs: late ? "admitted_late_in_flight" : "active" };
    },
    resolveIncompleteReceipt(receipt) {
      const rows = list(receipt.taskId);
      const original = rows.find(e => e.type === "budget.receipt" && e.receiptId === receipt.receiptId);
      const admission = rows.find(e => e.type === "budget.send_admitted" && e.reservationId === receipt.reservationId &&
        e.operationId === receipt.operationId && e.dispatchAdmittedSeq === receipt.dispatchAdmittedSeq && e.budgetGeneration === receipt.budgetGeneration);
      if (original?.type !== "budget.receipt" || admission?.type !== "budget.send_admitted" ||
          (!original.usageIncomplete && original.tokens !== null && original.rawUsage) ||
          (["operationId", "reservationId", "dispatchAdmittedSeq", "budgetGeneration", "engine", "participantId", "stepId", "phaseTag", "category"] as const)
            .some(k => original[k] !== receipt[k]) ||
          !receipt.nativeSessionId?.trim() || !receipt.nativeUsageRef?.trim() ||
          (original.nativeSessionId && original.nativeSessionId !== receipt.nativeSessionId) ||
          (original.nativeUsageRef && original.nativeUsageRef !== receipt.nativeUsageRef) ||
          !receipt.rawUsage || typeof receipt.rawUsage.reasoningIncludedInOutput !== "boolean" ||
          !["cumulative_thread_delta", "message_or_turn_delta", "raw_event"].includes(receipt.rawUsage.dedupStrategy) ||
          receipt.usageIncomplete || receipt.tokens === null || !Number.isSafeInteger(receipt.tokens) ||
          receipt.tokens < (original.tokens ?? 0) || receipt.engine === "deterministic_rule" ||
          computePortableUsage1x8x(receipt.engine, receipt.rawUsage).budget1x !== receipt.tokens)
        throw Error("invalid_usage_correction");
      const prior = corrections.get(key(receipt));
      const { dispatchId } = admission;
      if (prior) {
        if (canonicalJsonStringify(prior) !== canonicalJsonStringify(receipt)) throw Error("receipt_mismatch");
        return { duplicate: true, delta: 0, dispatchId };
      }
      if ([...corrections.values()].some(r => r.engine === receipt.engine && r.nativeSessionId === receipt.nativeSessionId &&
          r.nativeUsageRef === receipt.nativeUsageRef) || verifyUsage?.(structuredClone(receipt), dispatchId) !== true)
        throw Error("unverified_usage_correction");
      const delta = receipt.tokens - (original.tokens ?? 0);
      const proof = structuredClone(receipt);
      ledger.append("budget.receipt_resolved", { originalReceiptId: original.receiptId, dispatchId, delta, receipt: proof },
        now(), () => corrections.set(key(proof), proof));
      return { duplicate: false, delta, dispatchId };
    },
    approveBudgetResume(taskId, grant, auth, at) {
      const v = readonlyView(taskId);
      if (!v.halted || !list(taskId).some(e => e.type === "budget.halted" && e.budgetGeneration === v.budgetGeneration)
          || list(taskId).some(e => e.type === "budget.receipt" && !corrections.has(key(e)) && (e.rawUsage === null || e.tokens === null || e.usageIncomplete))
          || v.reservedTokens || grant?.grantKind !== "budget_override" || grant.grantedBy !== "user"
          || grant.taskId !== taskId || grant.accountScope !== auth.accountScope || grant.approvedByUserId !== auth.userId
          || !grant.grantId || !grant.hostAuthAssertionRef || grant.budgetGeneration !== v.budgetGeneration
          || grant.oldMaxTokens !== v.maxTokens || !Number.isSafeInteger(grant.newMaxTokens) || grant.newMaxTokens <= Math.max(v.maxTokens, v.usedTokens)
          || !(grant.grantedAt <= at && (grant.expiresAt === null || at < grant.expiresAt))
          || events.some(e => e.type === "budget.resumed_approved" && e.overrideGrantId === grant.grantId)
          || !verifyOverride?.(grant)) return { ...v, resumed: false, reason: "invalid_override" };
      append({ ...stamp(), type: "budget.resumed_approved", taskId, budgetGeneration: v.budgetGeneration + 1,
        overrideGrantId: grant.grantId, oldMaxTokens: v.maxTokens, newMaxTokens: grant.newMaxTokens, approvedByUserId: auth.userId });
      return { ...readonlyView(taskId), resumed: true };
    },
  };
}

const fileVerb = new RegExp(fileAction.source + "|执行|\\brun\\b", "iu");
function actionText(value: string) {
  return stripPathExamples(value).replace(/"[^"]*"|'[^']*'|\x60[^\x60]*\x60|「[^」]*」|“[^”]*”/g, " ")
    .replace(/(?:内容(?:必须)?[为是]|精确写入|content must be)\uE000+\d+\uE001/gi, " ")
    .replace(/(?:内容为|内容是|输出示例|示例|举例|注明|讨论|描述|修改方案|展示|作为示例|引用|例如|参考)[^\n，,。；;]*/g, " ");
}

// A coordinated object may inherit its neighbour's verb, never its path.
function writeTargets(value: string, inherited = false) {
  const paths: string[] = [];
  let ambiguous = false;
  for (const clause of fileClauses(actionText(value))) {
    const verb = fileVerb.exec(maskActionPaths(clause));
    if (!verb && !inherited) continue;
    const objects = fileObjects(fileSubject(verb ? clause.slice(verb.index + verb[0].length) : clause).replace(/并把?\s*$/, ""), verb ? clause.slice(0, verb.index) : "");
    inherited = false;
    paths.push(...objects.paths);
    ambiguous ||= objects.unresolved;
  }
  return { paths: [...new Set(paths)], ambiguous };
}

// Identify the predicate before looking for a channel. Neither the
// audience nor the attachment or quoted message determines the action.
const externalPredicates = new RegExp(externalActionVerb.source, "gi");
const negativeLead = /(?:禁止|不要|不得|不许|别|勿|不可|不能|排除)/;
const copyModifier = /(?:同时|再行|再|顺便|私下|单独|另外|继续|直接|统一|还|也)/;
const copyLead = "(?:" + copyModifier.source + "\\s*)*";
const copyMarker = new RegExp("(?:[，,；;\\n]\\s*|\\s+)?(?:并且?)?" + copyLead + "(" + copyPredicate.source + ")\\s*", "gi");
const copyBan = new RegExp("^(?:请\\s*)?(?:" + negativeLead.source + "|不再|取消|撤销|停止)\\s*" +
  copyLead + "(?=" + copyPredicate.source + ")", "i");
const startsCopy = new RegExp("^" + copyPredicate.source, "i");
const copyChannel = (marker: string) => /^(?:密|b)/i.test(marker) ? "bcc" : "cc";
const universalRecipient = /^(?:(?:所有|全部|全体|任何|各位|全)\s*(?:收件人|收信人|收件方|成员|人员|员工|同事|用户|客户|人)|全员|全体|大家|任何人|anyone|everyone|anybody|everybody|all(?:\s+(?:recipients|members|users|people))?)$/i;

// Split the protected view so that a quoted organization stays one name.
type Restriction = { allowOrUnion: boolean };
function recipientList(value: string, restore: (text: string) => string, mode?: Restriction) {
  if (mode?.allowOrUnion) value = value.replace(/或者?/g, "、");
  const names = new Set<string>();
  let ambiguous = false;
  for (const part of value.split(recipientSeparator)) {
    // Normalize syntax outside quotes. Internal dots in addresses, domains
    // and filenames, and punctuation inside a quoted name remain intact.
    const recipient = part.trim().replace(/[。；;！!?？.]+$/, "").trimEnd()
      .replace(/^(?:[给至到向对：:]\s*)+/, "");
    const name = restore(recipient).replace(/^["“「']|["”」']$/g, "").trim();
    if (!name || /或|并且?|还有|[\/：:；;\n]|\b(?:or|and)\b|[&+]/i.test(recipient)) ambiguous = true;
    else if (!universalRecipient.test(name) && /^(?:所有|全部|全体|任何|各位|all\b)/i.test(name)) ambiguous = true;
    else names.add(name);
  }
  const universal = [...names].some(name => universalRecipient.test(name));
  return { names: [...names].sort(), universal, ambiguous };
}

// Extract copies independently of the subject and primary audience. Read
// markers on the masked view, but retain the original names and quoting.
function copyRecipients(text: string, mode?: Restriction) {
  const literals = planningLiterals(text);
  const quoted = literals.quote(text).trim().replace(/[，,。；;！!?？]+$/, "");
  const markers = [...maskActionPaths(quoted).matchAll(copyMarker)];
  const cc = new Set<string>(), bcc = new Set<string>();
  const universal = { cc: false, bcc: false };
  let ambiguous = false;
  for (const [i, marker] of markers.entries()) {
    const key = copyChannel(marker[1]);
    const group = key === "cc" ? cc : bcc;
    const names = quoted.slice(marker.index! + marker[0].length, markers[i + 1]?.index);
    const list = recipientList(names, literals.restore, mode);
    ambiguous ||= list.ambiguous;
    universal[key] ||= list.universal;
    for (const name of list.names) group.add(name);
  }
  return { source: quoted.slice(0, markers[0]?.index).trimEnd(), literals,
    cc: [...cc].sort(), bcc: [...bcc].sort(), universal, ambiguous };
}

const deliveryTypes = new Set(["email", "sms", "notify", "message", "private", "announcement", "news"]);
function externalIdentity(text: string, restriction?: Restriction) {
  const { source, literals, cc, bcc, universal: universalCopy, ambiguous: ambiguousCopies } = copyRecipients(text, restriction);
  const action = maskActionPaths(source);
  // A colon introduces a subject, not another predicate or recipient.
  const colon = action.search(/(?<![给至到向对])[：:]/);
  const head = colon < 0 ? action : action.slice(0, colon);
  const subject = colon < 0 ? "" : source.slice(colon + 1).trim();
  const address = /[向给为致对]\s*/.exec(head);
  const addressedAt = addressedVerb.exec(head)?.index;
  const addressedForm = addressedAt === undefined ? undefined : addressedSend(source.slice(0, head.length));
  const candidates = [...head.matchAll(externalPredicates)].filter(m => {
    // In 把通知发给… the channel noun is not a second predicate.
    if (addressedForm?.channel && addressedAt !== undefined && m.index! < addressedAt && m[0] === "通知" && /(?:把|将)/.test(head.slice(0, m.index))) return false;
    // The same word may name an organization inside an addressed phrase.
    if (!address || m.index! < address.index) return true;
    return !recipientNoun.test(head.slice(m.index! + m[0].length).trimStart());
  });
  const start = candidates[0]?.index ?? 0;
  const leading = address && address.index < start
    ? source.slice(address.index + address[0].length, start).trim() : "";
  const predicate = head.slice(start);
  const verb = candidates[0]?.[0] ?? /^(?:邮件|发信|email|短信|sms|公告)/i.exec(predicate)?.[0];
  if (!verb) return;
  const addressed = addressedVerb.test(verb) ? addressedForm : undefined;
  const channel = addressed?.channel ?? verb;
  const type = /公告/.test(channel) && (addressed || externalSendVerb.test(verb)) ? "announcement" :
    /新闻/.test(channel) ? "news" : /发布|公告|publish/i.test(channel) ? "publish" : /支付/.test(channel) ? "pay" :
    /提交|commit/i.test(channel) ? "commit" : /电邮|邮件|email|(?<![短私])信$/i.test(channel) ? "email" :
    /短信|sms/i.test(channel) ? "sms" : /私信/.test(channel) ? "private" : /信息|消息/.test(channel) ? "message" : /通知|notify|同步外部/i.test(channel) ? "notify" : "send";
  const tail = predicate.slice(verb.length).trimStart();
  const after = /(?:给|向|到|至|对|收件人|\bto\b)\s*([:：]?[^。；;！!?？：:\n]*)/i.exec(tail);
  // Match on the masked view but recover exact names and objects from
  // the source. Both "发送周报给客户" and "发送给客户：周报" retain 周报.
  const rawTail = source.slice(head.length - tail.length, head.length);
  const implicit = verb === "通知" && !leading && !after;
  const recipient = implicit ? rawTail : addressed?.recipient ?? (leading || (after && rawTail.slice(after.index + after[0].length - after[1].length,
    after.index + after[0].length).trim()));
  const object = implicit ? "" : addressed ? addressed.object : rawTail.slice(0, after?.index).trim();
  const audience = recipient ?? "";
  const primary = recipientList(audience, literals.restore, restriction);
  const to = primary.names;
  const allRecipients = [...new Set([...to, ...cc, ...bcc])];
  const target = literals.restore([object, subject].filter(Boolean).join("：")) || undefined;
  const universal = { to: primary.universal, ...universalCopy };
  const bareRestriction = restriction && addressed && !addressed.channel && !addressed.object;
  const predicates = addressed?.channel?.endsWith("通知") ? candidates.filter(m => m.index !== head.length - 2) : candidates;
  const needsAudience = type === "send" || deliveryTypes.has(type);
  const ambiguous = !restriction && needsAudience && !to.length || implicit && !!rawTail && primary.ambiguous || ambiguousCopies || !!addressed?.ambiguous || !!addressed && (primary.ambiguous || !!leading) ||
    (!bareRestriction && unresolvedSend(action)) || predicates.length > 1 || !!(leading && after) ||
    !!(after || address && address.index < start) && primary.ambiguous || colon >= 0 && !subject;
  return { type, to, cc, bcc, allRecipients, universal, anyUniversal: Object.values(universal).some(Boolean), target, ambiguous };
}

function externalType(text: string) {
  return externalIdentity(text)?.type;
}

type ExternalIdentity = NonNullable<ReturnType<typeof externalIdentity>>;
function sameAction(request: ExternalIdentity, actual: ExternalIdentity) {
  return (request.type === actual.type ||
    request.type === "send" && deliveryTypes.has(actual.type)) &&
    (!request.target || request.target === actual.target);
}

function matchesExternal(request: ExternalIdentity, actual: ExternalIdentity | undefined) {
  const equal = (a: string[], b: string[]) => a.length === b.length && a.every((name, i) => name === b[i]);
  return !!actual && !request.ambiguous && !actual.ambiguous && sameAction(request, actual) &&
    (!request.to.length || equal(request.to, actual.to)) && equal(request.cc, actual.cc) && equal(request.bcc, actual.bcc);
}

// A filter must account for every channel. An unparsed sibling invalidates
// the entire selection, even if another sibling was a valid send.
const bareChannel = new RegExp("^" + sendChannel.source + "$");
function externalIdentities(clause: string, mode: Restriction) {
  if (!mode.allowOrUnion && /或/.test(roleView(planningLiterals(clause).quote(clause)))) return undefined;
  const channels = clause.split(/\s*(?:以及|和|与|及|或者?|[、，,])\s*/);
  if (channels.every(channel => bareChannel.test(channel))) clause = "发" + channels.join("和");
  const parts = splitActionSegments(clause, undefined, mode);
  const requests: ExternalIdentity[] = [];
  for (const part of parts) {
    const request = externalIdentity(part.text.trim(), mode);
    if (part.ambiguous || request?.ambiguous || !request && (parts.length > 1 || unresolvedSend(part.text))) return undefined;
    if (request) requests.push(request);
  }
  return requests;
}

function cancellation(object: string) {
  const [rule, extra] = fileRequirements(object);
  const paths = rule?.paths ?? [];
  const kind = rule?.actionKind;
  const file = !!kind || paths.length > 0 || !externalActionVerb.test(object) && /文件/.test(object);
  const unresolved = !!extra || !!rule?.unresolved && !/^(?:删除|修改|创建|写入)文件$/.test(object.trim());
  const external = file ? [] : externalIdentities(object, { allowOrUnion: true });
  return { kind, paths, file, unresolved: unresolved || !external, external };
}

function forbiddenConstraints(rule: string) {
  const blocked: { kind: "external_send" | "file_write"; targets: string[] }[] = [];
  const actions = maskActionPaths(actionText(rule));
  if (/邮件|短信|通知|发信/i.test(actions) || externalSendVerb.test(actions)) blocked.push({ kind: "external_send", targets: [] });
  if (fileVerb.test(rule) || /文件/.test(rule))
    blocked.push({ kind: "file_write", targets: writeTargets(rule).paths });
  return blocked;
}

export function contradictsForbiddenConstraints(forbidden: readonly string[], external: string, targets: readonly string[], criteria: readonly string[] = []) {
  const predicates = maskActionPaths(actionText(external));
  return forbidden.some(rule => {
    const copyRule = copyBan.test(rule);
    if (!copyRule && negativeLead.test(rule) && copyPredicate.test(maskActionPaths(actionText(rule))) &&
        !engineProhibition.test(rule)) return true;
    if (copyRule) {
      const copies = rule.replace(copyBan, "");
      const markers = [...copies.matchAll(copyMarker)];
      const recipients = splitActionSegments(external).map(part => copyRecipients(part.text));
      return !markers.length || markers.some((marker, i) => {
        const key = copyChannel(marker[1]);
        const raw = copies.slice(marker.index! + marker[0].length, markers[i + 1]?.index).trim();
        const names = markers[i + 1] ? raw.replace(/(?:以及|并且|并|和|与|及|或者?|、|and)$/i, "").trim() : raw;
        const denied = copyRecipients(marker[1] + " " + names, { allowOrUnion: true });
        if (names && denied.ambiguous) return true;
        const all = !names || denied.universal[key];
        return recipients.some(actual => actual[key].length > 0 &&
          (all || actual.universal[key] && denied[key].length > 0 || denied.ambiguous || actual.ambiguous || denied[key].some(name => actual[key].includes(name))));
      });
    }
    // An action-specific cancellation must have the same meaning at
    // planning, approval and dispatch. Keep broad prohibitions fail-closed.
    const audienceBan = new RegExp("^" + negativeLead.source + "(.+)$").exec(rule);
    if (audienceBan) {
      const requests = cancellation(audienceBan[1].trim()).external;
      if (!requests) return !!external;
      if (requests.length) return splitActionSegments(external).some(part => {
        const actual = externalIdentity(part.text);
        if (!actual) return true;
        return requests.some(request => {
          const unspecified = actual.type === "send" && deliveryTypes.has(request.type);
          if (request.anyUniversal && request.type === "send") return true;
          return (sameAction(request, actual) || unspecified) && (request.anyUniversal || !request.allRecipients.length ||
            actual.ambiguous || actual.anyUniversal || request.allRecipients.some(name => actual.allRecipients.includes(name)));
        });
      });
    }
    const cancelled = /^(?:取消|撤销|不再|停止)(.+)$/.exec(rule);
    if (cancelled) {
      const block = cancellation(cancelled[1].trim());
      const requests = block.external;
      if (!requests) return !!external;
      if (requests.length) return splitActionSegments(external).some(part =>
        requests.some(request => matchesExternal(request, externalIdentity(part.text))));
      if (block.kind && targets.length && criteria.length) {
        const writes = criteria.flatMap(fileRequirements).filter(r => r.actionKind);
        if (writes.length) return writes.some(r => r.actionKind === block.kind &&
          (!block.paths.length || scopesConflict(block.paths, r.paths)));
      }
    }
    if (predicates && [/发布|publish/i, /提交|commit/i, /支付/].some(action => action.test(maskActionPaths(actionText(rule))) && action.test(predicates))) return true;
    return forbiddenConstraints(rule).some(block => block.kind === "external_send" ? externalSendVerb.test(predicates) :
      targets.length > 0 && (!block.targets.length || scopesConflict(block.targets, targets)));
  });
}

const engineNames = SCHEDULER_ENGINES.flatMap(id => [id, ENGINE_NAME[id]]).concat("Claude")
  .sort((a, b) => b.length - a.length).join("|");
const agent = "(?:" + engineNames + ")(?![a-z])";
const agentJoin = /(?:或者|以及|和|与|及|或|、|，|,|[&\/]|\band\b|\bor\b)/i;
const engineList = (token: string) => token + "(?:\\s*" + agentJoin.source + "\\s*" + token + ")*";
const agentList = engineList(agent);
const engineProhibition = new RegExp("^" + negativeLead.source + "\\s*(?:使用|用)?\\s*" + agentList + "$", "i");
const designation = "(?:指定|使用|交给|交由|由|让|用|\\buse\\s+)\\s*";
const reviewVerb = "(?:异构\\s*)?(?:独立\\s*)?(?:(?:复核|审查|评审)(?:者|人)?|\\breview(?:er)?\\b)";
const roleModifier = "(?:对(?:结果|输出|交付物|答案)|作为|作|为|担任|做|当|进行|负责|来|as\\b|to\\b)";
const reviewAssignment = new RegExp(
  "(?:请\\s*)?(?:" + designation + ")?(" + agentList + ")\\s*(?:" + roleModifier + "\\s*){0,4}(" + reviewVerb + ")" +
  "|(" + reviewVerb + ")\\s*(?:(?:由|交给|使用|用|指定|作为|为|[:：]|by|with)\\s*){1,3}(" + agentList + ")", "gi");
const reviewCount = /([一两二三四五六七八九十\d]+)\s*[位名人个]\s*/;
const reviewControl = new RegExp(
  "^(?:并且?\\s*)?(?:(?:请|特别要求|仅|只)\\s*){0,3}(?:" + designation + ")?" +
  "(?:(" + agentList + ")\\s*(?:" + roleModifier + "\\s*){0,4})?" +
  "(?:" + reviewCount.source + ")?" + reviewVerb +
  "(?:\\s*(?:由|交给|交由|使用|用|指定|作为|为|[:：]|by|with)\\s*(" + agentList + "))?(?:（异构）)?$", "i");
// The prefix identifies a possible operand, not a grammar for the expression.
// Only the verifier decides whether the full operand is valid.
const arithmeticReview = new RegExp(reviewControl.source.slice(0, -1) +
  "(?=\\s*(?:" + arithmeticLead.source + ")?[-（(\\d])", "i");
const calculationStart = new RegExp("^" + arithmeticLead.source, "i");
function invalidCalculation(body: string) {
  const expression = extractCalculationExpression(body);
  const calculation = calculationStart.test(body.trim()) && /^[-+（(\d]/.test(expression);
  const symbols = /^[\d.\s再加上减去乘除以+*/×÷()（）-]+$/.test(expression) && /[再加减乘除+*/×÷()（）-]/.test(expression);
  return (calculation || symbols) && !namedFiles(body).length && !arithmeticBody(body);
}
function arithmeticBody(body: string) {
  return arithmetic(extractCalculationExpression(body));
}

function roleView(text: string) {
  // Protect arithmetic before a slash can swallow a review prefix as a
  // directory. Preserve offsets for all subsequent edits to the source.
  const lexical = !text.includes("/") ? text : text.replace(/[^，,。；;！!?？：:\r\n]+/g, clause => {
    const part = clause.trim();
    const prefix = arithmeticReview.exec(part)?.[0] ?? "";
    const body = part.slice(prefix.length).trim();
    if (!body.includes("/")) return clause;
    if (arithmeticBody(body)) return clause.replaceAll("/", "+");
    // A trailing reviewer may share the same clause with the expression.
    for (const space of body.matchAll(/\s+/g)) {
      if (reviewControl.test(body.slice(space.index).trim()) && arithmeticBody(body.slice(0, space.index)))
        return clause.replaceAll("/", "+");
    }
    return clause;
  });
  // Masked qualifiers must not turn into whitespace consumed by a control.
  return maskActionPaths(lexical).replace(/[ +]/g, (c, i) => c === " " && !/\s/.test(text[i]) ? "_" : text[i]);
}

// Commas between recipients are list separators, not the end of a
// prohibition. Change only the matching view, preserving source offsets.
function prohibitionView(text: string) {
  const view = roleView(text).replace(/[^，,。；;！!?？\r\n]+/g, (clause, offset) => {
    // A dotted address may share a token with the negation. Mask the
    // delivery separately so only the routing syntax is visible.
    const raw = text.slice(offset, offset + clause.length);
    const lead = /^(?:请)?(?:禁止|不得|不要|不许|勿|取消|撤销|不再|停止)\s*/.exec(raw)?.[0];
    if (lead && raw.includes(".") && !raw.includes("/")) {
      const delivery = roleView(raw.slice(lead.length));
      if (startsCopy.test(delivery) || externalSendVerb.test(delivery)) clause = lead + delivery;
    }
    const delimiter = /[:：]|内容(?:必须)?[为是]/.exec(clause);
    if (!delimiter || !externalActionVerb.test(clause.slice(0, delimiter.index))) return clause;
    const start = delimiter.index + delimiter[0].length;
    return clause.slice(0, start) + "_".repeat(clause.length - start);
  });
  return view.replace(/(?:禁止|不得|不要|不许|勿|取消|撤销|不再|停止)[^。；;！!?？\n]*/g, rule => {
    // A comma inside a complete fronted channel list belongs to the ban,
    // not to a second positive action. Preserve the original source offsets.
    const address = addressedVerb.exec(rule);
    if (address && /^(?:禁止|不得|不要|不许|勿|取消|撤销|不再|停止)\s*[把将]/.test(rule)) {
      const prefix = rule.slice(0, address.index);
      const front = frontedDeliveryObject(prefix);
      if (front?.channels || front?.ambiguous) rule = prefix.replace(/[，,]/g, "、") + rule.slice(address.index);
    }
    const parts = rule.split(/([，,])/);
    const addressed = copyBan.test(parts[0]) || /[向给至到]/.test(parts[0]);
    for (let i = 1; i < parts.length; i += 2) {
      const next = parts[i + 1].trim();
      if (/^(?:请|再|然后|仅|只|改为|禁止|不得|不要|不许|勿|取消|撤销|停止|先确认|指定|使用|交给|交由|让|由)/.test(next) || startsCopy.test(next) ||
          fileAction.test(next) || reviewRole.test(next) || calculationStart.test(next)) break;
      if (bareChannel.test(next) && (externalSendVerb.test(parts[0]) || sendChannel.test(parts[0]))) {
        parts[i] = "、";
        continue;
      }
      if (!addressed) break;
      const predicate = externalActionVerb.exec(next);
      if (predicate && (!predicate.index || externalActionVerb.test(parts[0]) || copyBan.test(parts[0]))) break;
      parts[i] = "、";
    }
    return parts.join("");
  });
}

function stripRoles(text: string, pattern: RegExp, onMatch?: (match: RegExpMatchArray) => void, view = roleView(text)) {
  let start = 0, result = "";
  for (const match of view.matchAll(pattern)) {
    onMatch?.(match);
    result += text.slice(start, match.index);
    start = match.index! + match[0].length;
  }
  return result + text.slice(start);
}

function peelReviewControl(text: string) {
  const view = roleView(text);
  if (!reviewRole.test(view)) return;
  function parse(part: string, body: string) {
    const match = reviewControl.exec(part.trim().replace(/\.$/, "").trimEnd());
    if (!match) return;
    const count = match[2];
    const number = !count ? undefined : /^\d+$/.test(count) ? Number(count) : "〇一二三四五六七八九十".indexOf(count.replace("两", "二"));
    const invalid = number !== undefined && (!Number.isSafeInteger(number) || number < 1);
    return { agents: match[1] ?? match[3], count: invalid ? undefined : number, body: body.trim(),
      conflict: invalid || !!match[1] && !!match[3] };
  }
  const whole = parse(view, "");
  if (whole) return whole;
  // Only split a colon when one side is a complete review control. This
  // leaves reviewer labels (复核者: Claude) and business punctuation intact.
  for (const sep of view.matchAll(/[：:]/g)) {
    const i = sep.index!;
    const control = parse(view.slice(0, i), text.slice(i + 1)) ?? parse(view.slice(i + 1), text.slice(0, i));
    if (control) return control;
  }
  const prefix = arithmeticReview.exec(view);
  if (prefix && arithmeticBody(text.slice(prefix[0].length))) return parse(prefix[0], text.slice(prefix[0].length));
  for (const sep of view.matchAll(/\s+/g)) {
    const i = sep.index!;
    const control = parse(view.slice(i), text.slice(0, i));
    if (control) return control;
  }
}

function parseReviewControl(text: string) {
  let body = text.trim(), count: number | undefined, conflict = false;
  const agents: string[] = [];
  let peeled = false;
  while (body) {
    const control = peelReviewControl(body);
    if (!control) break;
    peeled = true;
    conflict ||= control.conflict || count !== undefined && control.count !== undefined && count !== control.count;
    count ??= control.count;
    if (control.agents) agents.push(control.agents);
    body = control.body;
  }
  if (!peeled) return;
  // Inline assignments left between business terms must not be seen by
  // executor selection. Unclassified review language requires clarification.
  if (reviewRole.test(roleView(body))) {
    body = stripRoles(body, reviewAssignment, ([, before, , , after]) => agents.push(before ?? after)).trim();
    conflict ||= reviewRole.test(roleView(body));
  }
  return { body, count, agents: agents.join(" "), conflict };
}

const clauses = new RegExp(clauseBoundary.source + "|并且?(?=(?:请)?(?:让|用|指定|交给|交由|由|使用))", "g");
function roleClauses(text: string) {
  const pieces: string[] = [];
  let start = 0;
  for (const match of roleView(text).matchAll(clauses)) {
    pieces.push(text.slice(start, match.index), match[0]);
    start = match.index! + match[0].length;
  }
  return [...pieces, text.slice(start)];
}
const revokeReview = /(?:取消|撤回|去掉|停止|不再|cancel)\s*(?:独立|异构)?\s*(?:复核|审查|评审|review)/gi;
const reviewModifier = /(?:请\s*)?(?:(?:绝对|坚决|肯定|一定|万万|千万|完全|根本|实在|真的|暂且|暂时|还是|总)\s*)?(?:绝不|决不|切勿|切忌|千万(?:别|不要?)|无需|无须|不必|不用|不需要|不要|别|勿|不得|不可|不能|不许|不准|不允许|禁止|拒绝|保留|避免|avoid\b|never\b|don't\b|do\s+not\b|不(?!是|再))/i;

const conditionSuffix = /的?(?:情况下|情形下|前提下|条件下)|的时候|的话|之后|以后|完后|之前|以前/;
const conditionLead = /如果|若|假如|假设|要是|倘若|万一|一旦|除非|只要|只有|前提|当|遇到|出现|发现|等到?(?!于)(?=\s*[\p{L}\p{N}])/u;
const conditional = new RegExp(
  "[仅只]?(?:" + conditionLead.source + "|(?<![现正存])在(?=[^，,、。；;！!?？\\r\\n/]*?(?:" + conditionSuffix.source + "|[时后前])))|" +
  conditionSuffix.source + "|(?<!然)[时后前](?=[，,、\\s]|$|(?:再|就|请)?(?:" + revokeReview.source + "))|\\b(?:if|unless|when|in case)\\b", "iu");
const availability = "(?:如果|若|假如|假设|要是|倘若|万一|一旦|只要|只有|[仅只]?(?:当|在)|if\\s+|when\\s+|in case\\s+)\\s*(" +
  agent + ")\\s*(?:is\\s+)?(不可用|可用|unavailable|available)(?:的话|的时候|时)?";
const conditionalCancel = new RegExp("^(?:" + availability + "[，,、\\s]*(?:就|则)?请?" + revokeReview.source +
  "|" + revokeReview.source + "[，,、\\s]*" + availability + ")$", "i");

// Review controls can be discarded only as whole clauses. In particular,
// a path containing 复核 or review must survive a reviewer replacement.
function withoutReview(value: string, standaloneOnly = false) {
  return value.split("\n补充要求：").map(part => {
    const pieces = roleClauses(part);
    for (let i = 0; i < pieces.length; i += 2) {
      const control = parseReviewControl(pieces[i]);
      if (!control || standaloneOnly && control.body) continue;
      if (control.body) { pieces[i] = control.body; continue; }
      pieces[i] = "";
      if (i) pieces[i - 1] = "";
      else if (pieces.length > 1) pieces[1] = "";
    }
    return pieces.join("").trim();
  }).filter(Boolean).join("\n补充要求：");
}

function fileIntent(criteria: readonly string[], frozen = false) {
  return JSON.stringify(criteria.flatMap(fileRequirements).filter(rule => rule.action || rule.paths.length && namedFiles(rule.subject).length)
    .map(rule => [rule.actionKind, rule.paths, frozen && rule.unresolved]));
}

function reviewChanges(value: string, available: (name: string) => boolean, follow = false) {
  let revoke = false, preserve = false, uncertain = false;
  // Resolve only a complete, isolated availability branch. Never detach
  // an action from a runtime condition or a compound condition.
  let conditionalRevoke = false;
  // Link a condition to the adjacent cancellation before splitting sentences.
  // Keep semicolons separating a business task from a complete branch.
  const parts = value.split(/([；;。！!]+)/);
  for (let i = 1; i < parts.length; i += 2) {
    if (!/^[；;]+$/.test(parts[i])) continue;
    const left = parts[i - 1], right = parts[i + 1];
    if (left.search(revokeReview) < 0 && conditional.test(left) && right.search(revokeReview) >= 0 ||
        right.search(revokeReview) < 0 && conditional.test(right) && left.search(revokeReview) >= 0)
      parts[i] = "，";
  }
  value = parts.join("");
  let resetAt = 0, removed = 0;
  value = value.replace(/[^。；;！!]+/g, (sentence, offset: number) => {
    const cancel = sentence.search(revokeReview);
    const condition = sentence.search(conditional);
    if (cancel < 0 || condition < 0) return sentence;
    // A direct prohibition such as 不要在计算后再取消复核 still preserves review.
    if (condition < cancel && reviewModifier.test(sentence.slice(0, condition)) &&
        !/[，,、\r\n]/.test(sentence.slice(0, cancel))) return sentence;
    const start = Math.min(cancel, condition);
    const leading = sentence.slice(0, start);
    const branch = conditionalCancel.exec(sentence.slice(start).trim());
    if (!branch || (follow && (fileVerb.test(leading) || externalActionVerb.test(leading))) || !/(?:^|[，,、\r\n])\s*请?$/.test(leading) || conditional.test(leading)) {
      uncertain = true;
      return sentence;
    }
    const [, first, state, last, after] = branch;
    const satisfied = available(first ?? last) === /^(?:可用|available)$/i.test(state ?? after);
    conditionalRevoke ||= satisfied;
    preserve ||= !satisfied;
    const kept = leading.replace(/[，,、\s]*请?$/, "");
    if (satisfied) resetAt = offset - removed + kept.length;
    removed += sentence.length - kept.length;
    return kept;
  });
  // For an initial request only the part preceding a satisfied cancellation
  // can be historical. A follow-up supplies its history separately.
  if (!follow && resetAt) value = withoutReview(value.slice(0, resetAt)) + value.slice(resetAt);
  // Scan the original sentence so empty fragments between pauses cannot hide a question.
  const stripped = value.replace(/[^，,、。；;！!?？\r\n]+/g, (clause, offset: number) => {
    let start = 0, kept = "";
    for (const match of roleView(clause).matchAll(revokeReview)) {
      const prefix = clause.slice(start, match.index);
      // Only a completed action can start a new negation scope. In particular
      // the 并 in 合并 and the 再 in 不要再 are not independent predicates.
      // Mask subordinate time clauses without changing the offsets in the original text.
      const scope = prefix.replace(/(?:在|等|完成)[^，,。；;！!?\n]*?(?:之后|以后|后|时)/g, phrase => " ".repeat(phrase.length));
      let boundary = 0;
      for (const link of scope.matchAll(/(?<![合兼一归吞])并(?![列非存行排蒂])且?|然后|再/g)) {
        const preceding = scope.slice(boundary, link.index);
        if (reviewModifier.test(preceding)) break;
        if (fileVerb.test(preceding) || externalActionVerb.test(preceding) || /改为|只改/.test(preceding))
          boundary = link.index + link[0].length;
      }
      const local = scope.slice(boundary);
      const negative = reviewModifier.exec(local);
      const end = match.index + match[0].length;
      const tail = clause.slice(end).trim();
      const sentenceTail = /^[^。；;！!]*/.exec(value.slice(offset + end))![0];
      const following = sentenceTail.replace(/^[，,、\s]+/, "");
      const question = /[?？]/.test(sentenceTail) ||
        /^(?:这样)?(?:行|可以|成|好|对|妥|中|吗|呢|么|是不是|可不可以)/.test(following) ||
        /是否|要不要|需不需要|能不能|可不可以|能否|可否|是不是|或许|考虑/.test(prefix) ||
        /^(?:行|可以|对|好)?[吗呢么]/.test(tail);
      if (question) uncertain = true;
      if (negative) {
        const modifier = local.slice(negative.index + negative[0].length);
        uncertain ||= fileVerb.test(modifier) || externalActionVerb.test(modifier) || /[\\/]/.test(modifier);
      }
      if (negative) preserve = true;
      else if (!question && /^(?:请|现在|本轮|这次|立即|直接|确认|决定|明确|帮我|麻烦|please|\s)*$/i.test(local) &&
          (!tail || /^(?:并且?|然后|且|再)/.test(tail))) revoke = true;
      else uncertain = true;
      // Politeness and timing words modifying cancellation are not business criteria.
      const before = prefix.slice(0, boundary + (negative?.index ?? 0));
      kept += before.trimEnd().replace(/(?:并且?|然后|且|再)?\s*请?$/, "").trimEnd();
      start = match.index + match[0].length;
    }
    const suffix = clause.slice(start);
    return kept + (start && !kept ? suffix.replace(/^\s*(?:并且?|然后|且)\s*/, "") : suffix);
  });
  const conflict = uncertain || (revoke || conditionalRevoke) && preserve || revoke && reviewRole.test(roleView(stripped));
  return { stripped, resetReview: (revoke || conditionalRevoke) && !conflict, cancelReview: revoke && !conflict, conflict };
}

function normalizeFollowUp(text: string, selector = false) {
  const normalized = text.replace(/^(?:(?:本轮|此轮|现在|如今|目前|这次|本次|这回|接下来|当前|下面|那还是|请|帮忙|帮我|替我|给我|麻烦您?|烦请|劳驾您?)[，,、\s]*)+/, "");
  return selector || /^(?:改为|换成|替换为|仅|只|取消|停止|不再|不用|禁止|先确认)/.test(normalized) ? normalized : text;
}

const changeLead = /^(?:改为|换成|替换为)\s*/;
const exclusiveAction = /^(?:改为|换成|替换为|仅|只(?:需要|要|给(?!数字)|保留|输出|修改|编辑|创建|删除|[改写做交发读打]))/;
const executorAssignment = new RegExp(designation + agent, "gi");
const executorControl = new RegExp("^(?:请\\s*)?" + designation + agent + "\\s*(?:负责)?(?:执行|处理)?$", "i");

function businessText(value: string) {
  return value.split("\n补充要求：").map(part => {
    let result = "", separator = "";
    for (const segment of roleClauses(part)) {
      if (!segment) continue;
      if (clauseBoundary.test(segment) || /^并且?$/.test(segment)) { separator = segment; continue; }
      if (executorControl.test(roleView(segment.trim()))) continue;
      const control = parseReviewControl(segment);
      let body = stripRoles(control?.body ?? segment, executorAssignment).trim()
        .replace(/^(?:并且?)?(?:请|特别要求)?(?:先确认|确认后)$/i, "")
        .replace(/^(?:请)?(?:先确认再|确认后|先确认)[：:\s]*/i, "");
      body = stripRoles(body, /^(?:请)?(?:独立复核|异构复核|复核|review)(?!人员|人选|名单)[：:\s]*/gi);
      if (!body || /^(?:请|并且?请?)$/.test(body)) continue;
      result += (result ? separator : "") + body;
      separator = "";
    }
    return result;
  }).filter(Boolean).join("\n");
}

export function createPlanningHost(ledger: Ledger, now: () => number, verifyOverride?: (grant: BudgetOverrideGrant) => boolean,
  health?: (engine: SchedulerEngineId) => PlannerContextFromHost["availablePlannerEngines"][number],
  pledges?: (work: Work) => PlannerContextFromHost["activePledges"], externalEnabled = false, prefs?: () => { order: readonly SchedulerEngineId[]; off: readonly SchedulerEngineId[] },
  verifyUsage?: (receipt: PortableTokenReceipt, dispatchId: string) => boolean,
  terminalReading?: (receipt: PortableTokenReceipt, dispatchId: string) => PortableTokenReceipt | undefined) {
  const budget = localBudget(ledger, now, verifyOverride, verifyUsage, terminalReading);
  const revisions = new Map<string, number>();
  for (const event of ledger.all()) if (event.type === "local.approval") revisions.set(String(event.workId), Number(event.revision));
  function planning(work: Work, update?: string): HostPlanningRequest {
    const initial = budget.listEvents(work.id).find(e => e.type === "budget.configured");
    budget.configureTask(work.id, initial?.maxTokens ?? work.budget ?? LIMITS.budget);
    const plan = work.executionPlan;
    const follow = update !== undefined;
    const cancel = follow && /^(取消|停止|cancel|stop)[。.!！]?$/i.test(update.trim());
    const literals = planningLiterals(work.text, update ?? "");
    // Unwrap only exact engine names in role clauses. Paths, quoted
    // messages and literal outputs remain opaque throughout planning.
    const engineOnly = new RegExp("^" + agent + "$", "i");
    const completeList = new RegExp("^" + agentList + "$", "i");
    // Only check unconsumed tokens inside the role clause. A quoted
    // payload after an assignment is never another engine designation.
    const businessBoundary = new RegExp([fileAction.source, externalActionVerb.source,
      "精确输出|只输出|精确写入|内容(?:必须)?[为是]|正文|exactly\\b|content must be"].join("|"), "iu");
    const controlTail = (value: string) => {
      const end = value.search(businessBoundary);
      return end < 0 ? value : value.slice(0, end);
    };
    const engineFragment = new RegExp("(?<![a-z])" + agent, "i");
    let incompleteControl = false;
    let splitDelivery = false;
    const engineName = (key: string) => {
      const literal = literals.restore(key);
      return /^["'“‘「\x60]/.test(literal) ? literal.slice(1, -1).trim() : literal;
    };
    // A quote slot can represent a complete list. Validate it before
    // expanding any item, so a partial match cannot weaken a prohibition.
    const expandEngines = (key: string): string[] => {
      const value = engineName(key);
      if (completeList.test(value)) return value.match(new RegExp(agent, "gi"))!;
      if (engineFragment.test(value) && !namedFiles(value).length) incompleteControl = true;
      return [value];
    };
    // Scan whole negative clauses on a protected view. The words between
    // the negation and an engine list are not part of the list grammar.
    function normalizeProhibitions(text: string) {
      const bans = new RegExp(negativeLead.source + "(?:[^，,。；;！!?？\\r\\n]|[，,](?=\\s*(?:\\uE000|" + agent + ")))*", "gi");
      return text.replace(bans, (rule, offset) => {
        const before = text.slice(0, offset).split(clauseBoundary).at(-1)!;
        if (/[:：/\\]|内容(?:必须)?[为是]/.test(before) || /(?:特|分|区)$/.test(before) && rule.startsWith("别")) return rule;
        if (/^(?:不可用|不能用)$/.test(rule) || /(?:解除|取消)\s*$/.test(before)) return rule;
        const negative = negativeLead.exec(rule)![0];
        const rest = rule.slice(negative.length);
        const prefix = /^(?:别|不可|不能|排除)$/.test(negative) ? "禁止" : negative;
        const masked = roleView(rule);
        if (!masked.startsWith(negative) && !/^\s*$/.test(before)) return rule;
        if (copyBan.test(rule)) return prefix + rest;
        const body = controlTail(rest);
        const expanded = body.replace(/\uE000+\d+\uE001/g, key => {
          const engines = expandEngines(key);
          return engines.every(name => engineOnly.test(name)) ? " " + engines.join("和") + " " : key;
        });
        // Normalize only complete engine groups, leaving quoted payloads
        // and path tokens opaque. Preserve any other prohibited action.
        const group = new RegExp("(?<![a-z])" + agentList + "(?![./\\\\])", "gi");
        const normalized = expanded.replace(group, (list, at) => {
          if (/[./\\]$/.test(expanded.slice(0, at))) return list;
          return list.match(new RegExp(agent, "gi"))!.join("和");
        });
        const first = engineFragment.exec(normalized);
        if (first && !namedFiles(normalized).length) {
          const lead = normalized.slice(0, first.index);
          const list = normalized.slice(first.index).trimEnd().replace(/[.]$/, "");
          // A partial slash group can otherwise be hidden by the path
          // masker. Only a fully consumed list may grant a remaining engine.
          if (/[/&+|~\\、]$/.test(lead.trimEnd()) ||
              !completeList.test(list) && (agentJoin.test(list) || /[+|~\\]/.test(list))) incompleteControl = true;
          if (completeList.test(list) && body === rest && !copyPredicate.test(lead))
            return "禁止使用 " + list;
        }
        if (normalized === body && !engineFragment.test(roleView(body)) && !copyPredicate.test(rest)) return rule;
        return prefix + normalized + rest.slice(body.length);
      });
    }
    function protectControls(value: string) {
      const protectedText = normalizeProhibitions(literals.protect(value));
      // Scan before control removal can separate the halves of a line-broken ban.
      if (/[\r\n]/.test(protectedText)) splitDelivery ||= hiddenDelivery(maskActionPaths(actionText(protectedText)));
      let visible: string | undefined;
      const slot = /\uE000+\d+\uE001/g;
      const token = "(?:" + slot.source + "|" + agent + ")";
      const list = engineList(token);
      const control = new RegExp("((?:禁止|禁用|不得|不要|不许|勿|不)\\s*(?:使用|用)?|指定|交给|交由|由|让|使用|用)\\s*[:：]?\\s*(" + list + ")", "gi");
      const normalized = protectedText.replace(control, (whole, lead, names, offset) => {
        visible ??= roleView(protectedText);
        const before = protectedText.slice(0, offset).split(clauseBoundary).at(-1)!;
        const standalone = /^(?:请|改为|仅|只|务必|\s)*$/.test(before);
        if (!standalone && (/[：:/\\]/.test(before) && !reviewRole.test(before) ||
            visible.slice(offset, offset + lead.length) !== lead)) return whole;
        const engines: string[] = names.match(new RegExp(token, "gi")).flatMap(expandEngines);
        // An engine following an unknown connector must not escape a ban.
        // A separate role assignment starts a fresh list of its own.
        const end = offset + whole.length;
        const rawTail = protectedText.slice(end).split(clauseBoundary, 1)[0];
        // The path masker can hide a malformed list such as Claude/unknown.
        // Check only the immediate separator on the original control, never
        // scan a subsequent business path for extra engine names.
        if (/^\s*[/\\]/.test(rawTail) || /^\.[a-z0-9]/i.test(rawTail)) {
          if (standalone && engines.some(name => engineOnly.test(name)) &&
              !namedFiles(literals.restore(names + rawTail)).length) incompleteControl = true;
          return whole;
        }
        const suffix = visible.slice(end);
        const tail = suffix.split(clauseBoundary, 1)[0].trim();
        const remainder = controlTail(tail.split(/禁止|不得|不要|指定|交给|交由|由|让|使用|用/, 1)[0]);
        const extra = [...remainder.matchAll(new RegExp(token, "gi"))]
          .some(match => expandEngines(match[0]).some(name => engineOnly.test(name)));
        const known = engines.filter(name => engineOnly.test(name)).length;
        if (known || extra) incompleteControl ||= extra || known !== engines.length ||
          /^[，,]\s*(?:或者?|和|与|及|以及|、|[，,]|\band\b|\bor\b)/i.test(suffix) ||
          new RegExp("^" + agentJoin.source, "i").test(tail) || /^[+|~^=\\]/.test(tail) ||
          standalone && /^(?:禁止|不得|禁用|不要|勿|不许)/.test(lead) && !!tail && !/^(?:执行|复核|参与|负责|作为|担任|进行|独立复核|[.。])/.test(tail);
        if (known !== engines.length) return whole;
        if (!/[：:，,\uE000]/.test(whole) && engines.length === 1) return whole;
        return lead + " " + engines.join("和");
      }).replace(/(^|[，,。；;！!?？\n])(\s*)(\uE000+\d+\uE001)(?=\s*(?:执行|负责|独立复核|复核))/g,
        (whole, sep, space, key) => {
          const names = expandEngines(key);
          return names.every(name => engineOnly.test(name)) ? sep + space + names.join("和") : whole;
        });
      // A malformed first item may have prevented the list matcher from
      // starting at all. Never let a surviving engine literal become payload.
      if (normalized.includes("\uE000") || normalized.includes("/")) {
        for (const raw of normalized.split(clauseBoundary)) {
          const clause = /^(?:请)?(?:禁止|禁用|不得|不要|不许|勿|指定|交给|交由|由|让|使用)/.test(raw.trim()) ? raw : roleView(raw);
          const lead = /(?:禁止|禁用|不得|不要|不许|勿|指定|交给|交由|由|让|使用)/.exec(clause);
          if (!lead || /[：:/\\]/.test(clause.slice(0, lead.index))) continue;
          const rest = controlTail(clause.slice(lead.index + lead[0].length));
          if ((agentJoin.test(rest) || /[+|~^=\\]/.test(rest)) && [...rest.matchAll(slot)].some(m => expandEngines(m[0]).some(name => engineOnly.test(name))))
            incompleteControl = true;
        }
      }
      return normalized;
    }
    const rawInstruction = protectControls(update ?? "");
    const mentions = (value: string, prefix: string) => SCHEDULER_ENGINES.filter(engine =>
      [engine, ENGINE_NAME[engine], ...(engine === "cc" ? ["Claude"] : [])].some(name =>
        new RegExp(prefix + name + "(?![a-z])", "i").test(value)));
    // Only an entire, explicit unlock clause can remove a prior single-engine
    // prohibition. New restrictions in this turn are never filtered out.
    const released = new Set<SchedulerEngineId>();
    const release = new RegExp("^(?:请)?(?:解除|取消)\\s*(?:(?:禁用|禁止使用)\\s*(" + agent +
      ")|对\\s*(" + agent + ")\\s*的禁用)$", "i");
    const singleBan = new RegExp("^(?:禁止(?:使用)?|禁用|不使用|不要用|不用)\\s*(" + agent + ")$", "i");
    const instruction = roleClauses(rawInstruction).map(part => {
      const match = release.exec(roleView(part.trim()));
      if (!match) return part;
      for (const engine of mentions(match[1] ?? match[2], "^")) released.add(engine);
      return "";
    }).join("");
    const stillActive = (rule: string) => {
      const name = singleBan.exec(rule.trim())?.[1];
      return !name || !mentions(name, "^").some(engine => released.has(engine));
    };
    const original = roleClauses(protectControls(work.text)).filter(stillActive).join("");
    const priorIntent = ledger.all().filter(e => e.type === "work.planned" && e.id === work.id && e.constraints).at(-1)?.constraints as
      Pick<HostPlanningRequest["intent"], "pinnedEngine" | "explicitCollaboration" | "forbiddenActions" | "hardConstraints"> | undefined;
    const preference = prefs?.();
    const status = new Map(SCHEDULER_ENGINES.map(engine => [engine, health?.(engine) ?? { engine, healthy: true, authStatus: "ok" as const }]));
    const excluded = [...(priorIntent?.forbiddenActions ?? []).filter(stillActive), ...(plan?.steps[0]?.forbiddenActions ?? []).filter(stillActive),
      ...(prohibitionView(original + "\n" + instruction).match(/(?:禁用|不使用|不要|不得|不许|勿|禁止|不用)[^，,。；;\n]+/gi) ?? [])];
    const deniedByName = mentions(roleView(excluded.join("\n")), "");
    const available = (name: string) => {
      const [engine] = mentions(name, "^");
      const current = status.get(engine);
      return !!current?.healthy && current.authStatus === "ok" && !preference?.off.includes(engine) && !deniedByName.includes(engine);
    };
    const { stripped, resetReview: revokedReview, cancelReview, conflict: conflictingReview } = reviewChanges(follow ? instruction : original, available, follow);
    const updateBody = normalizeFollowUp((follow && !conflictingReview ? stripped : "").replace(/^[\s，,、。；;！!?]+|[\s，,、。；;！!?]+$/g, "")
      .replace(/^[\s.]+$/, ""))
      .replace(/(邮件|短信|通知)取消/g, (part, kind, index, value) =>
        roleView(value).startsWith(part, index) ? "取消" + kind : part);
    // A replacement restricted to review controls supersedes the old
    // reviewer selection, not the deliverable or its acceptance criteria.
    const changed = updateBody.replace(changeLead, "");
    const changes = roleClauses(changed).filter((part, i) => i % 2 === 0 && part.trim());
    const reviewOnly = changes.length > 0 && changes.every(part => parseReviewControl(part)?.body === "");
    const resetReview = revokedReview || (reviewOnly && changed !== updateBody);
    const updateText = reviewOnly ? changed : updateBody;
    const teamControl = /(?:(?:双人|两人)?(?:分工|并行|协作)|(?:双人|两[人位名]|两个(?:\s*Agent|人|助手|(?=分别|各自|合作|分工|并行|\s|$))|[2-9]\s*(?:人|位|名|个\s*Agent))(?!\s*(?:独立)?(?:复核|审查))(?:各自|完成|合作)?|team)/i;
    function constraints(value: string) {
      const { stripped: instructions, conflict } = reviewChanges(value, available);
      const forbidden: string[] = [];
      const positive = stripRoles(instructions, /(?:避免|禁用|不使用|不要|不得|禁止|不许|勿|不发(?=邮件|短信)|(?<![^，,。；;\s])(?:请)?别(?!的|人|处)|不用|停止|avoid\b|never\b|do not\b|don't\b)[^，,。；;\n]+|(?:取消|不再|撤销|去掉)[^，,。；;\n]*?(?=只(?:要|给|交|保留|读)|改为|[，,。；;\n]|$)/gi,
        match => forbidden.push(instructions.slice(match.index, match.index! + match[0].length)), prohibitionView(instructions));
      const namedReviewers = new Set<SchedulerEngineId>();
      let uncertain = conflict, namedHeterogeneous = false, requestedReview = false;
      let count: number | undefined;
      const controls = positive.split("\n补充要求：").map(part => roleClauses(part).map(clause => {
        const view = roleView(clause);
        // Invalid division or unmatched parentheses can look like a path
        // and mask the entire request. Never drop an explicit review prefix.
        const compact = arithmeticReview.exec(clause.trim());
        if (compact && !reviewRole.test(view)) uncertain = true;
        if (!reviewRole.test(view)) return clause;
        requestedReview = true;
        const control = parseReviewControl(clause);
        // A suffix can still parse when a malformed quotient hid the
        // leading control. Validate the remaining operand after both ends.
        if (compact && (!control || !arithmeticBody(control.body))) uncertain = true;
        if (control && invalidCalculation(control.body)) uncertain = true;
        if (!control && /(?:复核|审查|评审)(?:人员|人选|名单)/.test(view)) uncertain = true;
        if (!control?.count && /[位名人个]\s*(?:异构\s*)?(?:独立\s*)?(?:复核|审查|评审|review)/i.test(view))
          uncertain = true;
        if (control) {
          uncertain ||= control.conflict || count !== undefined && control.count !== undefined && count !== control.count;
          count = control.count ?? count;
          namedHeterogeneous ||= /异构/.test(view);
          if (control.agents) for (const engine of mentions(control.agents, "\\b")) namedReviewers.add(engine);
          return clause;
        }
        const parsed = stripRoles(clause, reviewAssignment, ([, before, forward, reverse, after]) => {
          for (const engine of mentions(before ?? after, "\\b")) namedReviewers.add(engine);
          namedHeterogeneous ||= /异构/.test(forward ?? reverse);
        });
        if (mentions(roleView(parsed), "\\b").length) uncertain = true;
        return parsed.trim();
      }).join("")).join("\n补充要求：");
      const namedExecutors = uncertain ? [] : mentions(roleView(withoutReview(controls)), designation + "(?:" + agent + "\\s*和\\s*)*");
      const controlView = roleView(positive);
      const confirm = /先确认|确认后|确认再|before writing/i.test(controlView);
      const team = teamControl.test(withoutReview(controlView));
      return { forbidden, uncertain, namedHeterogeneous, requestedReview, count, confirm, team, beforeRoles: positive, positive: controls, namedExecutors, namedReviewers: [...namedReviewers] };
    }
    const previous = constraints(original);
    // Parse the live instruction before choosing a business branch. A
    // narrowed plan may discard text, never its authorization constraints.
    const current = constraints(follow ? updateText.replace(changeLead, "") : stripped);
    const unlock = /取消点名|解除锁定/.test(roleView(updateText));
    const revocations: { text: string; object: string }[] = [];
    const activeUpdate = stripRoles(updateText, /(?:不发(?=邮件|短信)|禁用|不使用|避免|不得|勿|停止|不用|不要|取消|不再|去掉|撤销|(?<![^，,。；;\s])(?:请)?别(?!的|人|处)|不许|禁止)([^，,。；;！!\n]+?)(?=只(?:要|给|交|保留|读)|改为|[，,。；;！!\n]|$)/g, match => {
      const end = match.index! + match[0].length;
      revocations.push({ text: updateText.slice(match.index, end), object: updateText.slice(end - match[1].length, end) });
    }, prohibitionView(updateText));
    const withdrawals = revocations.flatMap(m => {
      const block = cancellation(literals.restore(m.object).trim());
      const requests: (ExternalIdentity | undefined)[] = block.file || !block.external ? [undefined] : block.external;
      return requests.map(external => ({ ...block, external }));
    });
    const revokedAction = withdrawals.length > 0;
    // Keep controls out of the frozen message identity and its payload.
    const addedControls: string[] = [];
    const selection = roleClauses(activeUpdate).map((part, index) => {
      if (index % 2) return part;
      if (executorControl.test(roleView(part.trim()))) return "";
      if (parseReviewControl(part)?.body === "" || /^(?:请)?(?:先确认|确认后|异构复核)$/.test(part.trim())) {
        addedControls.push(part.trim());
        return "";
      }
      return part;
    }).join("").replace(/^[，,。；;！!\s]+|[，,。；;！!\s]+$/g, "");
    const only = /^(?:仅|只)\s*(保留|留下|要|选|用)?\s*([\s\S]+)$/.exec(normalizeFollowUp(selection));
    const selector = normalizeFollowUp(only?.[2] ?? "", true);
    const retention = /[仅只]\s*(?:保留|留下|选)/.test(roleView(selection)) &&
      plan?.steps.some(step => step.kind === "external");
    const selectorView = roleView(selector);
    // An explicit retention request always filters frozen actions, even
    // when polite words or a reference to the plan precede the verb.
    const externalLimit = !!only && (externalActionVerb.test(selectorView) || unresolvedSend(selectorView) ||
      new RegExp("^" + sendChannel.source + "(?=和|与|以及|及|或|、|$)").test(selectorView));
    const onlyExternal = externalLimit ? externalIdentities(literals.restore(selector), { allowOrUnion: false }) : undefined;
    const exclusive = follow && !reviewOnly && exclusiveAction.test(updateText);
    const unclearReplacement = follow && !reviewOnly && ((exclusive && !updateText.replace(exclusiveAction, "").replace(/[，,。！!\s]/g, "")) ||
      (!exclusive && /(?:仅修改|只修改|只交|替换为)/.test(updateText) && !revocations.length));
    const narrowed = follow && (exclusive || !!onlyExternal || revocations.length > 0 && (revokedAction || /只(?:需要|输出|要|给|交|保留|读)|改为/.test(updateText)));
    const replacement = narrowed ? activeUpdate
      .replace(/^[，,。；;！!\s]+/, "").replace(changeLead, "") : "";
    const keepOriginal = externalLimit || narrowed && revokedAction && !replacement;
    const prior = plan?.steps.find(s => s.requiredForAcceptance);
    // Select whole actions from the original plan. A partially matched
    // multi-object step needs clarification rather than losing a sibling.
    const historyActions = keepOriginal ? splitActionSegments(
      literals.expandLocations(businessText(previous.positive)), literals.expandPaths) : [];
    const matched = new Map<typeof withdrawals[number], Set<string>>();
    const selected = new Map<ExternalIdentity, number>();
    let selectionConflict = (!!retention || externalLimit) && (!onlyExternal?.length || reviewRole.test(roleView(selector)));
    const survivors = historyActions.filter(segment => {
      const text = literals.restore(segment.text);
      const identity = segment.kind === "external" ? externalIdentity(text) : undefined;
      selectionConflict ||= segment.kind === "external" && (!identity || identity.ambiguous);
      const rules = segment.kind === "file" ? fileRequirements(text).filter(r => r.actionKind) : [];
      let removed = false;
      for (const request of withdrawals) {
        const paths = matched.get(request) ?? new Set<string>();
        if (request.external) {
          if (!matchesExternal(request.external, identity)) continue;
          if ((request.external.allRecipients.length || request.external.target) && matched.has(request)) selectionConflict = true;
        } else {
          const hits = rules.filter(r => (!request.kind || request.kind === r.actionKind) &&
            (!request.paths.length || r.paths.some(path => request.paths.includes(path))));
          if (!hits.length) continue;
          for (const hit of hits) for (const path of hit.paths) paths.add(path);
          selectionConflict ||= hits.length !== rules.length || request.paths.length > 0 &&
            hits.some(r => r.paths.some(path => !request.paths.includes(path)));
        }
        matched.set(request, paths);
        removed = true;
      }
      if (removed || !onlyExternal) return !removed;
      const hits = onlyExternal.filter(request => matchesExternal(request, identity));
      for (const hit of hits) selected.set(hit, (selected.get(hit) ?? 0) + 1);
      selectionConflict ||= hits.length > 1;
      return hits.length === 1;
    });
    if (keepOriginal) {
      selectionConflict ||= !!onlyExternal?.some(request => !selected.has(request) ||
        !!(request.target || request.allRecipients.length) && selected.get(request) !== 1);
      selectionConflict ||= matched.size !== withdrawals.length || !survivors.length ||
        withdrawals.some(r => r.unresolved || r.paths.some(path => !matched.get(r)?.has(path))) ||
        historyActions.some(segment => segment.ambiguous);
    }
    const nextBusiness = keepOriginal ? survivors.map(segment => segment.text.trim()).join("，") : replacement;
    const inherited = priorIntent?.explicitCollaboration;
    const retained = narrowed ? [
      ...(keepOriginal ? addedControls : []),
      ...(!unlock ? (priorIntent?.pinnedEngine ? [priorIntent.pinnedEngine] : previous.namedExecutors).map(engine => "指定 " + engine) : []),
      ...(!resetReview ? previous.namedReviewers.map(engine => "交给 " + engine + " 独立复核") : []),
      ...(inherited?.requiresConfirmBeforeWrite || prior?.requiresConfirmBeforeSideEffect && /先确认|确认后|确认再/.test(original) ? ["先确认"] : []),
      ...(priorIntent?.forbiddenActions ?? prior?.forbiddenActions ?? previous.forbidden).filter(stillActive).map(protectControls),
      ...((inherited?.requiresIndependentReview || plan?.requiresIndependentReview) && !resetReview
        ? ["请" + Math.max(inherited?.minIndependentJudgments ?? 1, ...(plan?.acceptanceSteps ?? []).map(s => s.minIndependentJudgments)) + "位独立复核" + (inherited?.requiresHeterogeneousReviewer ? "（异构）" : "")] : []),
    ] : [];
    const fillsMissingPath = plan?.topology === "clarify_needed" && fileVerb.test(original) &&
      !writeTargets(literals.expandPaths(original)).paths.length && writeTargets(literals.expandPaths(updateText)).paths.length > 0;
    const history = resetReview ? withoutReview(previous.positive) : fillsMissingPath ? original.replace(fileVerb, "") : original;
    const masked = !follow ? (cancelReview ? history : stripped) : cancel ? instruction : narrowed
      ? [nextBusiness, ...retained].join("\n") : history + (updateText ? "\n补充要求：" + updateText : "");
    const text = literals.restore(masked);
    const merged = constraints(masked);
    const { beforeRoles, positive } = merged;
    const namedExecutors = unlock ? current.namedExecutors : [...new Set([...merged.namedExecutors, ...current.namedExecutors])];
    const namedReviewers = [...new Set([...merged.namedReviewers, ...current.namedReviewers])];
    const requestedReview = merged.requestedReview || current.requestedReview;
    const count = current.count ?? merged.count;
    const namedHeterogeneous = merged.namedHeterogeneous || current.namedHeterogeneous;
    const uncertain = merged.uncertain || current.uncertain ||
      current.count !== undefined && merged.count !== undefined && current.count !== merged.count;
    const forbiddenActions = [...new Set([
      ...(priorIntent?.forbiddenActions ?? []).filter(stillActive), ...(prior?.forbiddenActions ?? []).filter(stillActive),
      ...[...previous.forbidden, ...current.forbidden, ...merged.forbidden].map(literals.restore),
      ...revocations.map(rule => literals.restore(rule.text)),
    ])];
    if (exclusive && plan?.steps.some(s => s.requiredForAcceptance && s.kind === "external") && !externalType(nextBusiness))
      forbiddenActions.push("禁止发送邮件");
    const denied = mentions(roleView(forbiddenActions.filter(rule => !copyBan.test(rule) || singleBan.test(rule)).map(protectControls).join("\n")), "");
    const locked = !unlock && work.prefer.length === 1 ? work.prefer[0] : undefined;
    const pinnedEngine = locked ?? (!unlock ? priorIntent?.pinnedEngine : undefined) ?? namedExecutors[0];
    const candidates = work.prefer.length > 1 ? work.prefer : [
      ...namedExecutors, ...work.prefer, ...(preference?.order ?? []).filter(e => READONLY_CONFINED_ENGINES.includes(e)), ...READONLY_CONFINED_ENGINES,
    ];
    const engines = [...new Set(candidates)].filter(e => !denied.includes(e) && !preference?.off.includes(e) &&
      (!work.prefer.length || work.prefer.length === 1 || READONLY_CONFINED_ENGINES.includes(e)));
    const business = businessText(positive);
    const criterion = /^(?:请)?(?:精确输出|只输出|exactly)/i.test(business) || /内容(?:必须)?[为是]/.test(business)
      ? business : business.replace(/^[，,。；;\s]+|[，,。；;\s]+$/g, "");
    const segments = splitActionSegments(literals.expandLocations(business), literals.expandPaths).map(segment => {
      // Exclude descriptive mentions (注明发送邮件的时间) inside this segment only.
      const predicates = maskActionPaths(actionText(segment.text));
      const kind = segment.kind === "external" && !externalActionVerb.test(predicates) ? "file" as const : segment.kind;
      // Consume the same file requirements as execution, including inherited
      // directories. Only legacy run commands lack a file action.
      const rules = kind === "file" && fileAction.test(predicates) ? fileRequirements(literals.restore(segment.text)) : [];
      const target = rules.length ? { paths: rules.flatMap(rule => rule.paths), ambiguous: rules.some(rule => rule.unresolved) } :
        kind === "file" && fileVerb.test(predicates) ? writeTargets(literals.expandPaths(segment.text)) : { paths: [], ambiguous: false };
      return { ...segment, kind, predicates, target };
    });
    const external = segments.some(s => s.kind === "external");
    const fileWrite = segments.some(s => s.kind === "file" && fileVerb.test(s.predicates));
    const externalSegments = segments.filter(s => s.kind === "external");
    const stepAction = (segment: typeof segments[number]) => segment.text.replace(/[，,；;。、\s]+$/, "");
    const write = external || fileWrite;
    const keepReview = !!inherited?.requiresIndependentReview && !resetReview;
    const review = !cancelReview && (keepReview || requestedReview);
    const team = current.team || teamControl.test(business) || (inherited?.requestedTopology === "team" && !narrowed && !/取消分工|改为单人/.test(update ?? ""));
    const minIndependentJudgments = count ?? (keepReview ? inherited?.minIndependentJudgments : undefined);
    const confirm = !!inherited?.requiresConfirmBeforeWrite || current.confirm || merged.confirm;
    // Confirmation gates execution independently of write authority.
    const readOnly = !write;
    const assignmentText = business.trim()
      .replace(new RegExp("^(?:请)?" + teamControl.source + "[，,：:\\s]*", "i"), "")
      .replace(new RegExp("[，,；;\\s]+(?:请)?" + teamControl.source + "[。！!]?$", "i"), "");
    const files = segments.filter(s => s.kind === "file");
    const scopedTeam = team && !external && fileWrite && files.length > 1 && files.every(s => fileVerb.test(s.predicates));
    const parts = scopedTeam ? files.map(s => s.text) : team ? assignmentText.split(/(?:分别|以及|并且|和|、|；|;|\band\b)/i).map(v => businessText(v).replace(/^[，,\s]+|[，,\s]+$/g, "")).filter(v => /[\p{L}\p{N}]/u.test(v)) : [];
    const targets = team && !external && !scopedTeam ? parts.map(act => writeTargets(literals.expandPaths(act), fileWrite)) :
      files.map(s => s.target);
    const rules = fileWrite ? fileRequirements(literals.restore(business)) : [];
    const targetScope = rules.some(rule => rule.unresolved) || segments.some(s => s.ambiguous) ? [] :
      [...new Set(targets.flatMap(t => t.paths))];
    const ambiguousPattern = targetScope.some(path => /[*?]/.test(path)) &&
      /(?:展示|示例|举例|引用|参考)[^，,。；;\n]*[*?]|[*?][\w.*?/-]*\s*作为示例/.test(business);
    const missingTarget = rules.some(rule =>
      rule.unresolved || rule.action && rule.paths.some(file => !targetScope.includes(file)));
    // A standalone reviewer clause is not a second object of a directory
    // qualifier. Keep every business clause intact for the source comparison,
    // before stripping inline roles. Check the frozen history separately.
    const sourceFiles = (value: string) => fileIntent([literals.restore(withoutReview(value, true))]);
    const finalCriteria = [literals.restore(criterion)];
    // Replacements have a new source of authority, not an exemption from
    // the scope check. Compare before any executor or reviewer is removed.
    const sourceBusiness = narrowed ? nextBusiness : beforeRoles;
    // Match both the frozen request and the reassembled selection,
    // including order, recipients, file actions and exact object names.
    function identities(parts: readonly { kind: string; text: string }[]) {
      return JSON.stringify(parts.map(part => {
        const text = literals.restore(part.text).trim();
        return [part.kind, text, part.kind === "external" ? externalType(text) : fileIntent([text])];
      }));
    }
    if (keepOriginal) {
      const frozen = (items: readonly string[]) => identities(items.flatMap(item =>
        splitActionSegments(literals.expandLocations(literals.protect(item)), literals.expandPaths)));
      const originalActions = identities(historyActions);
      const active = plan?.steps.filter(step => step.requiredForAcceptance && step.role !== "reviewer");
      selectionConflict ||= !!plan && frozen(plan.workOrder.done) !== originalActions ||
        !!active && frozen(active.flatMap(step => step.acceptanceCriteria)) !== originalActions ||
        identities(survivors) !== identities(segments);
    }
    const fileIntentChanged = sourceFiles(sourceBusiness) !== fileIntent(finalCriteria) ||
      !narrowed && follow && plan && plan.topology !== "clarify_needed" && (
        fileIntent(plan.workOrder.done) !== sourceFiles(previous.beforeRoles) ||
        resetReview && fileIntent(plan.workOrder.done, true) !== fileIntent(finalCriteria, true));
    const conflict = external && /[，,]\s*[，,]/.test(roleView(follow ? updateText : original)) || selectionConflict || fileIntentChanged || missingTarget || ambiguousPattern || contradictsForbiddenConstraints(forbiddenActions, "", targetScope, finalCriteria) ||
      externalSegments.some(segment => contradictsForbiddenConstraints(forbiddenActions, literals.restore(stepAction(segment)), [], finalCriteria));
    const ambiguousAction = segments.some(segment => {
      if (segment.ambiguous || unresolvedSend(segment.predicates) || readOnly && externalActionVerb.test(segment.predicates)) return true;
      const text = literals.expandPaths(segment.text).trim();
      if (segment.kind === "file") {
        const orphan = copyPredicate.exec(segment.predicates);
        if (orphan && !/^cc$/i.test(orphan[0])) return true;
        // A plain message brief can belong to the send. A separate file
        // deliverable must never disappear into that single external step.
        if (external && !fileWrite && (fileVerb.test(text) || namedFiles(text).length ||
            /文件|目录|文件夹|[\p{L}\p{N}_.*?-]+\/|内容(?:必须)?[为是]/u.test(text))) return true;
        if (locationHint.test(text) && !segment.target.paths.length && fileWrite) return true;
        // Compact action-prefixed directory objects need explicit disambiguation (quote the path).
        return /^(?:请)?(?:删除|移除|修改|编辑|创建|新建)[\p{L}\p{N}_-]+(?:\.[a-z]|\/)/iu.test(text) ||
          segment.target.paths.some(name => name.includes("/") && fileAction.exec(name)?.index === 0);
      }
      const identity = externalIdentity(literals.restore(segment.text));
      if (!identity || identity.ambiguous) return true;
      const attachment = namedFiles(text);
      const predicate = maskActionPaths(text);
      if (fileVerb.test(predicate) || externalLocationHint(text)) return true;
      if (!attachment.length) return false;
      const audience = /给|向|至|到|\bto\b/i.test(text);
      return !audience || attachment.length > 1 || /[，,。;；]\s*[^，,。;；]*\.[a-z]/i.test(text);
    });
    const separate = external && (fileWrite || externalSegments.length > 1);
    const ordered = (separate ? segments : []).map(segment => {
      const act = stepAction(segment);
      const send = segment.kind === "external";
      return { act, brief: send ? "仅执行指定外部动作，不修改文件" : "仅完成文件交付，禁止执行外部动作",
        acceptanceCriteria: [act], kind: send ? "external" as const : "write" as const,
        touchScope: send ? ["(external)"] : segment.target.paths };
    });
    const unresolvedSequence = separate && (!ordered.some(job => job.kind === "external") ||
      ordered.some(job => !job.touchScope.length) || targetScope.some(path => !ordered.some(job => job.touchScope.includes(path))));
    const assignments = external ? separate ? ordered : [
      { act: stepAction(externalSegments[0]), acceptanceCriteria: [criterion], brief: "仅执行指定外部动作，不修改文件", kind: "external" as const, touchScope: ["(external)"] },
    ] : team ? parts.map((act, i) => ({ act, brief: act, acceptanceCriteria: [/^检查结果$/.test(act) ? parts[0] : act], touchScope: targets[i].paths }))
      : undefined;
    const reviewerConflict = review && invalidCalculation(criterion) || uncertain || conflictingReview || (namedReviewers.length > 0 && cancelReview) || namedReviewers.length > (review ? minIndependentJudgments ?? 1 : 0) ||
      namedReviewers.some(e => e === pinnedEngine || denied.includes(e) || !engines.includes(e));
    const ambiguous = splitDelivery || incompleteControl || (follow && !cancel && !criterion.trim()) || ambiguousAction || unresolvedSequence || reviewerConflict || unclearReplacement || conflict || targets.some(t => t.ambiguous) || (narrowed && !nextBusiness) || (locked && namedExecutors.some(e => e !== locked)) || (external && (!externalEnabled || (fileWrite && !targetScope.length))) || !engines.length || (pinnedEngine && denied.includes(pinnedEngine)) || namedExecutors.length > 1 || namedExecutors.some(e => e !== pinnedEngine) || (write && /只读|read.only/i.test(positive))
      || /指定电脑|指定会话|在.{1,20}(?:电脑|会话)上|resume session/i.test(positive)
      || (team && (parts.length < 2 || new Set(parts).size !== parts.length));
    const source = ledger.all().find(e => e.type === "work.created" && e.id === work.id);
    return {
      intent: {
        intentId: sha256Hex(text), originSessionKey: String(source?.originSessionKey ?? "scheduler-local"),
        userRequestId: String(source?.requestId ?? work.id), rawText: text, goal: text, deliverable: text,
        acceptanceCriteria: [literals.restore(criterion)], hardConstraints: [...new Set([...(priorIntent?.hardConstraints ?? []).filter(stillActive), ...forbiddenActions])], forbiddenActions,
        clarified: !ambiguous && text.trim().length > 0, accountScope: null, isReadOnly: readOnly,
        allowEngineFallback: !pinnedEngine, pinnedEngine,
        followUpKind: cancel ? "cancel" : follow ? "constraint_update" : "fresh",
        ...(review || team || confirm ? { explicitCollaboration: { requiresConfirmBeforeWrite: confirm,
          requiresIndependentReview: review, requiresHeterogeneousReviewer: (keepReview && !!inherited?.requiresHeterogeneousReviewer) || namedHeterogeneous || /异构/.test(positive), minIndependentJudgments,
          ...(team ? { requestedTopology: "team" as const } : {}) } } : {}),
      },
      inputs: { targetScope, executionEngines: engines, reviewerEngines: namedReviewers,
        assignments: assignments?.map(job => ({ ...job, act: literals.restore(job.act), brief: literals.restore(job.brief),
          acceptanceCriteria: job.acceptanceCriteria?.map(literals.restore) })) },
      context: {
        taskId: work.id, budget, reworkCount: plan?.reworkCount ?? 0, maxRedoLimit: LIMITS.maxRedo, activePledges: pledges?.(work) ?? [],
        currentMatter: plan && { matterId: plan.matterId, currentRevision: plan.matterRevision, activePlanId: plan.planId,
          activeStepIds: plan.steps.filter(s => s.requiredForAcceptance).map(s => s.stepId) },
        hostAuth: { userId: "local", projectKey: work.workdir, accountScope: null, defaultComputerId: "local",
          authorizedComputerIds: ["local"], authorizedEngines: engines, learningConsentMode: "off",
          currentAuthorizationRevision: revisions.get(work.id) ?? 1, currentLearningRevocationVersion: 0 },
        engineCapabilities: { schedulerEngines: engines, deliverableEngines: engines, snapshotEngines: [], supportsTurnEndBrief: () => false },
        availablePlannerEngines: engines.map(engine => status.get(engine)!),
      },
    };
  }
  function issueApproval(workId: string, step: AuthorizedStepExecutionContractV2, prior: readonly ApprovalGrant[]) {
    if (contradictsForbiddenConstraints(step.forbiddenActions, step.kind === "external" ? step.act : "", step.readOnly || step.kind === "external" ? [] : step.touchScope, step.acceptanceCriteria))
      throw Error("forbidden_action");
    const revision = (revisions.get(workId) ?? 1) + 1;
    const at = now();
    if (prior.some(g => g.expiresAt !== null && g.expiresAt <= at)) throw Error("expired_batch");
    const grants: ApprovalGrant[] = [...prior.map(g => ({ ...g, grantId: randomUUID(), authorizationRevision: revision })), {
      grantKind: "step_execution", grantedByUserId: "local", hostAuthAssertionRef: randomUUID(), grantId: randomUUID(), accountScope: null, operationId: step.operationId,
      matterId: step.matterId, matterRevision: step.matterRevision, allowedScope: [...step.touchScope],
      authorizationRevision: revision, grantedBy: "user", grantedAt: at, expiresAt: null,
    }];
    ledger.append("local.approval", { workId, revision, grants }, at);
    revisions.set(workId, revision);
    return grants;
  }
  return { planning, budget, issueApproval, followUpRequest: planning };
}
