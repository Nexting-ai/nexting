import type { BillingRouteView, EngineTideView, OriginTransferFrame, SchedulerSnapshot, StepView, WorkView } from '../../../packages/bridge/cc-bridge/src/selfhost/scheduler-protocol.js';
import { AgentClient, ENGINE_LABELS, type Pairing } from './client.js';
import type { Frame } from './crypto.js';
import { mountLocalEvolutionSection } from './evolution-panel.js';

type OriginMessage = NonNullable<WorkView['report']>;
const ownedKey = (account: string, origin: string) => JSON.stringify(['scheduler-origin', account, origin]);
async function digestOf(text: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

function conversationMessages(address: string[], message?: OriginMessage, signal?: AbortSignal) {
  return new Promise<OriginMessage[]>((resolve, reject) => {
    const open = indexedDB.open('scheduler-conversations', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('messages');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (signal?.aborted) { db.close(); reject(signal.reason); return; }
      const tx = db.transaction('messages', message ? 'readwrite' : 'readonly');
      const store = tx.objectStore('messages');
      const read = store.getAll(address);
      const abort = () => {
        try { tx.abort(); } catch { /* A transaction already committed must report completion. */ }
      };
      signal?.addEventListener('abort', abort, { once: true });
      const close = () => { signal?.removeEventListener('abort', abort); db.close(); };
      read.onsuccess = () => {
        if (signal?.aborted) abort();
        else if (message && !read.result.length) store.add(message, address);
      };
      tx.onabort = () => { close(); reject(tx.error ?? signal?.reason); };
      tx.oncomplete = () => { close(); resolve(read.result); };
    };
  });
}

export function reportReceiver(account: string, key: string, save = conversationMessages, now = Date.now) {
  type Commit = { status: 'committing'; controller: AbortController; commitPromise: Promise<boolean>; cancelled: boolean };
  const transfers = new Map<string, { commit?: Commit; signature: string; chunks: string[]; at: number; started: number; text?: string; timer?: ReturnType<typeof setTimeout> }>();
  function discard(id: string) {
    clearTimeout(transfers.get(id)?.timer);
    transfers.delete(id);
  }
  return async (frame: Frame, client: Pick<AgentClient, "send">) => {
    const origin = frame.origin as OriginTransferFrame;
    if (!origin || !origin.reportId) return;
    const { transferId, originSessionKey, reportId, matterId, matterRevision, chunkIndex, chunkCount, totalLength, digest, chunk } = origin;
    if (originSessionKey !== key && localStorage.getItem(ownedKey(account, originSessionKey)) !== 'owned') return;
    const address = [account, originSessionKey, reportId];
    const reply = { type: 'scheduler_origin_result', requestId: frame.requestId, transferId, chunkIndex, originSessionKey, reportId };
    if (chunkCount) {
      const signature = JSON.stringify([address, matterId, matterRevision, chunkCount, totalLength, digest]);
      const at = now();
      for (const [id, buffer] of transfers)
        if (!buffer.commit && (at - buffer.at > 30000 || at - buffer.started > 600000)) discard(id);
      if (!Number.isSafeInteger(chunkCount) || chunkCount < 1 || chunkCount > 512 ||
          !Number.isSafeInteger(totalLength) || totalLength < 0 || chunkCount !== Math.max(1, Math.ceil(totalLength / 65536))) return;
      if (!origin.control && typeof chunk === 'string' && chunk.length === Math.min(65536, totalLength) && chunkIndex === 0 && !transfers.has(transferId) && transfers.size < 32)
        transfers.set(transferId, { signature, chunks: [], at, started: at });
      const buffer = transfers.get(transferId);
      if (!buffer || buffer.signature !== signature) return;
      if (origin.control === 'cancel') {
        const commit = buffer.commit;
        if (commit) {
          if (commit.cancelled) return;
          commit.cancelled = true;
          commit.controller.abort();
          if (await commit.commitPromise) return;
        }
        if (transfers.get(transferId) === buffer) discard(transferId);
        await client.send(reply);
        return;
      }
      if (buffer.commit || chunkIndex !== buffer.chunks.length) return;
      if (origin.control === 'commit') {
        if (chunkIndex !== chunkCount || buffer.text === undefined) return;
        clearTimeout(buffer.timer);
        const controller = new AbortController();
        const message = { originSessionKey, reportId, matterId, matterRevision, text: buffer.text };
        const commitPromise = Promise.resolve().then(() => save(address, message, controller.signal))
          .then(() => true, error => { if (controller.signal.aborted) return false; throw error; });
        buffer.commit = { status: 'committing', controller, commitPromise, cancelled: false };
        try {
          if (!await commitPromise) return;
        } finally { discard(transferId); }
      } else {
        if (chunkIndex >= chunkCount || typeof chunk !== 'string' ||
            chunk.length !== Math.min(65536, totalLength - chunkIndex * 65536)) return;
        buffer.at = at;
        clearTimeout(buffer.timer);
        buffer.timer = setTimeout(() => discard(transferId), Math.min(30000, buffer.started + 600000 - at));
        if (typeof buffer.timer === 'object') buffer.timer.unref();
        buffer.chunks.push(chunk);
        if (buffer.chunks.length === chunkCount) {
          const text = buffer.chunks.join('');
          if (text.length !== totalLength || await digestOf(text) !== digest) {
            discard(transferId);
            throw Error('Report digest mismatch');
          }
          if (transfers.get(transferId) !== buffer) return;
          buffer.text = text;
        }
      }
      await client.send(reply);
      return;
    }
    const messages = await save(address);
    const stored = messages[0];
    if (stored && (stored.originSessionKey !== originSessionKey || stored.reportId !== reportId || stored.matterId !== matterId ||
        stored.matterRevision !== matterRevision || stored.text.length !== totalLength)) throw Error('Wrong conversation message');
    await client.send({ ...reply, actualMessageCountForReportId: messages.length,
      ...(stored && { storedDigest: await digestOf(stored.text) }) });
  };
}

const quotaEngines = ['cc', 'codex', 'cursor', 'grok', 'kimi', 'opencode', 'pi', 'dsh'] as const;
type QuotaEngine = typeof quotaEngines[number];
const errorLabels = new Map([
  ['no_credentials', 'Account unavailable'],
  ['no_active_provider', 'No active provider'],
  ['account_ambiguous', 'Account needs confirmation'],
  ['account_changed', 'Waiting for the new account'],
  ['workspace_unavailable', 'Dispatch workspace unavailable'],
  ['vendor_reports_no_quota', 'Provider does not publish quotas'],
  ['provider_quota_unknown', 'Provider quotas unavailable'],
  ['fetch_failed', 'Provider request failed'],
  ['http_401', 'Account authentication failed'],
  ['http_403', 'Account access denied'],
  ['byok_quota_unavailable', 'Balance unavailable for this API account'],
  ['byok_key_missing', 'API key missing on the computer'],
  ['byok_keychain_unsupported', 'Local Keychain unavailable on this computer'],
  ['byok_keychain_unavailable', 'Unlock the computer’s Keychain and try again'],
  ['byok_account_changed', 'Waiting for the new API key'],
  ['byok_state_unavailable', 'Local API key configuration unavailable'],
  ['http_429', 'Provider rate limit reached'],
  ['byok_authentication_failed', 'The provider rejected the API key'],
  ['byok_quota_exhausted', 'The billing account ran out of quota'],
  ['byok_model_unconfirmed', 'The Agent could not confirm the configured model'],
  ['byok_runner_unavailable', 'The Agent could not use this account'],
]);

const workStatuses: Record<WorkView['status'], string> = {
  planning: 'Planning', planned: 'Planned', running: 'Running', queued: 'Queued',
  waiting_you: 'Waiting for approval', done: 'Completed', failed: 'Paused', cancelled: 'Cancelled',
};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function timeLabel(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(new Date(ms).getTime())) return '';
  return new Date(ms).toLocaleString();
}

function quotaRow(engine: QuotaEngine, row?: EngineTideView): HTMLElement {
  const item = element('article');
  item.className = 'scheduler-row';
  item.append(element('h4', ENGINE_LABELS[engine]));
  if (!row) {
    item.append(element('p', 'Waiting for quota data'));
    return item;
  }
  const source = [...new Set([row.provider, row.plan, row.sourceMode === 'byok' ? 'BYOK' : ''].filter(Boolean))].join(' · ');
  if (source) item.append(element('p', source));
  if (row.error || row.freshness !== 'fresh') {
    const error = row.error ? errorLabels.get(row.error) ?? 'Latest reading unavailable' : '';
    const freshness = row.freshness === 'stale' ? 'Last known reading' : '';
    item.append(element('p', [freshness, error].filter(Boolean).join(' · ') || 'Quota unknown'));
  }
  for (const balance of row.balances ?? []) item.append(element('p', balance.currency + ' ' + balance.amount));
  for (const window of row.windows) {
    const remaining = window.refilled || window.remaining === null ? null : Math.max(0, Math.min(100, window.remaining));
    const percent = remaining === null ? '' : new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(remaining);
    const reset = timeLabel(window.resetsAt);
    const line = element('div');
    line.className = 'quota-window';
    line.append(element('span', window.label + ' · ' + (remaining === null ? 'Waiting for a new reading' : percent + '% remaining')));
    if (remaining !== null) {
      const meter = element('progress');
      meter.setAttribute('aria-label', window.label + ' quota remaining');
      meter.max = 100;
      meter.value = remaining;
      line.append(meter);
      if (window.held) line.append(element('small', window.held + ' points reserved for scheduled work'));
    }
    if (reset && !window.refilled) line.append(element('small', 'Resets ' + reset));
    item.append(line);
  }
  const observed = timeLabel(row.sourceAt);
  if (observed) item.append(element('small', 'Read ' + observed));
  return item;
}

function billingLabel(route: BillingRouteView): string {
  return [ENGINE_LABELS[route.engine], route.label, route.model].filter(Boolean).join(' · ');
}

type Page = { stepId: string; digest: string; text: string; fullLength: number; offset: number };
function workRow(work: WorkView, active: boolean, send: (frame: Frame) => void, pages: Map<string, Page>, originSessionKey: string): HTMLElement {
  const item = element('article');
  item.className = 'scheduler-row';
  const recovery = work.billingRecovery;
  item.append(element('h4', work.title), element('p', recovery ? 'Paused for billing' : workStatuses[work.status]));
  if (work.used !== undefined && work.budget !== undefined) {
    const format = new Intl.NumberFormat();
    item.append(element('p', (work.used === null ? 'Unknown (at least ' + format.format(work.knownUsedTokens ?? 0) + ')' : format.format(work.used)) + ' of ' + format.format(work.budget) + ' budget tokens used'));
  }
  if (work.executionUsageIncomplete || work.pendingOperations?.length) {
    item.append(element('p', 'Usage is unknown until a native turn receipt is available.'),
      quietButton('Recheck native usage', active, () => send({ type: 'scheduler_usage_recheck', workId: work.id })));
  }
  if (work.error === 'report_pending') {
    const check = element('button', 'Check report delivery');
    check.disabled = !active;
    check.onclick = () => send({ type: 'scheduler_report_recheck', workId: work.id });
    item.append(check);
  }
  if (work.pendingReportId || work.reportTruncated) {
    const reportId = work.pendingReportId ?? work.report?.reportId;
    if (reportId) {
      const page = pages.get(reportId);
      if (page) item.append(element('pre', page.text));
      const fields = { workId: work.id, originSessionKey, reportId };
      if (!page || page.text.length < page.fullLength) item.append(quietButton(page ? 'Read next page' : 'Receive report', active, () =>
        send({ ...fields, type: 'scheduler_poll_origin_report', offset: page?.text.length ?? 0, limit: 16384 })));
    }
  }
  if (work.pendingBudgetRequest) {
    const { oldMaxTokens, suggestedNewMaxTokens, budgetGeneration, planId, matterRevision, challengeDigest } = work.pendingBudgetRequest;
    item.append(element('p', 'Budget revision ' + budgetGeneration + ' · Increase from ' + oldMaxTokens + ' to ' + suggestedNewMaxTokens + ' tokens?'));
    for (const decision of ['allow', 'deny'] as const) {
      const button = element('button', decision === 'allow' ? 'Increase and resume' : 'Cancel task');
      button.disabled = !active;
      button.onclick = () => send({ type: 'scheduler_budget_approve', workId: work.id, expectedPlanId: planId,
        expectedMatterRevision: matterRevision, expectedChallengeDigest: challengeDigest,
        decision, oldMaxTokens, newMaxTokens: suggestedNewMaxTokens, budgetGeneration });
      item.append(button);
    }
  }
  for (const route of work.billingRoutes ?? []) {
    if (route.engine !== recovery?.engine) item.append(element('p', billingLabel(route)));
  }
  if (!recovery) return item;

  const phase = recovery.phase === 'plan' ? 'Planning'
    : recovery.phase === 'pledge' ? 'Confirming the work order' : recovery.act || 'Scheduled step';
  item.append(element('p', phase + ' · ' + ENGINE_LABELS[recovery.engine]));
  if (recovery.original) item.append(element('p', 'Saved billing account · ' + billingLabel(recovery.original)));
  const sameLabel = recovery.original && recovery.replacement &&
    billingLabel(recovery.original) === billingLabel(recovery.replacement.route);
  const changed = recovery.code === 'byok_account_changed'
    ? (sameLabel ? 'The Key for the saved account changed on the computer' : 'Billing settings changed on the computer')
    : undefined;
  item.append(element('p', changed ?? errorLabels.get(recovery.code) ?? 'Check the billing account on the computer'));
  if (recovery.replacement) {
    item.append(element('p', 'Use for remaining work · ' + billingLabel(recovery.replacement.route)));
  }
  if (!recovery.canRetry) {
    item.append(element('p', 'Restore or select an account on the computer to resume this work.'));
    return item;
  }
  const retry = element('button', recovery.replacement ? 'Confirm billing and resume' : 'Retry this step');
  retry.className = 'quiet';
  retry.type = 'button';
  retry.disabled = !active;
  retry.onclick = () => send({
    type: 'scheduler_work_retry', workId: work.id,
    ...(recovery.stepId ? { stepId: recovery.stepId } : {}),
    ...(recovery.replacement ? { billingConfirmation: recovery.replacement.confirmation } : {}),
  });
  item.append(retry);
  return item;
}

// ---- tasks: hand work over, see who it went to and why, and say whether that was right ----------------------------

const SVG_NS = 'http://www.w3.org/2000/svg';
const THUMB_PATH = 'M7 10.5v9.5M7 10.5l4.2-7c1.5 0 2.6 1.2 2.4 2.7L13.1 9h5.1c1.3 0 2.3 1.2 2 2.5l-1.4 6.3c-.3 1.3-1.4 2.2-2.7 2.2H7M7 10.5H4.5A1.5 1.5 0 0 0 3 12v6.5A1.5 1.5 0 0 0 4.5 20H7';

function thumb(down: boolean): SVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  if (down) svg.setAttribute('transform', 'rotate(180)');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', THUMB_PATH);
  svg.append(path);
  return svg;
}

function quietButton(text: string, enabled: boolean, onclick: () => void): HTMLButtonElement {
  const button = element('button', text);
  button.className = 'quiet';
  button.type = 'button';
  button.disabled = !enabled;
  button.onclick = onclick;
  return button;
}

type FollowDraft = { matterRevision?: number; text: string; requestId?: string; submitting?: boolean; staleRevision?: boolean };
export type TaskCardState = { drafts: Map<string, FollowDraft>; pages?: Map<string, Page>; handing: Set<string>; replying: Set<string> };
type CardCommand = NonNullable<NonNullable<WorkView['card']>['cancel']>;

/** The frame a card's command becomes on the scheduler channel. A follow-up carries the words the user typed. */
export function commandFrame(command: CardCommand, text?: string): Frame {
  switch (command.type) {
    case 'go': return { type: 'scheduler_work_go', workId: command.workId };
    case 'cancel': return { type: 'scheduler_work_cancel', workId: command.workId };
    case 'follow_up': return { type: 'scheduler_work_followup', workId: command.workId, ...(command.matterId && { matterId: command.matterId, matterRevision: command.matterRevision }), text: text ?? '' };
    case 'give': return { type: 'scheduler_work_give', workId: command.workId, to: command.to };
    case 'rate': return { type: 'scheduler_work_rate', workId: command.workId, rating: command.rating, ...(command.want ? { want: command.want } : {}) };
  }
}

const gateLabels: Record<NonNullable<StepView['reason']>, string> = {
  accept: 'Accept this delivery?', budget: 'Increase the token budget', scope: 'Expand the file scope', dep: 'Continue with a pending dependency',
  redo_limit: 'Accept the current result despite review findings', bad_check: 'Accept without a successful check', timeout: 'Accept after a timeout',
};

function approval(work: WorkView, gate: StepView, revision: number, active: boolean, send: (frame: Frame) => void, page?: Page) {
  const panel = element('section');
  panel.className = 'approval dispatch-approval';
  const incomplete = gate.truncated && page?.text.length !== gate.fullLength;
  const tool = gate.id.startsWith('tool-');
  const next = work.steps.find(step => step.i === gate.i + 1 && step.kind === 'external');
  const attestation = gate.id.startsWith('attest-');
  const heading = attestation ? 'Independent verification required. Check the delivery and every reviewer claim before confirming.' : tool ? 'Allow this tool once?' : gate.reason ? gateLabels[gate.reason] : 'Approve external action?';
  panel.append(element('strong', heading));
  if (tool) {
    // Show the actual tool folder and complete arguments. Echo the original brief unchanged in the reply.
    let request;
    try { request = JSON.parse(gate.brief); } catch { /* Older or shortened request. */ }
    if (typeof request?.tool === 'string' && typeof request.engine === 'string' &&
        typeof request.cwd === 'string' && request.arguments !== undefined) {
      panel.append(element('p', request.engine + ' · ' + request.tool), element('p', 'Folder · ' + request.cwd));
      panel.append(element('pre', JSON.stringify(request.arguments, null, 2)));
    } else panel.append(element('pre', gate.brief));
  } else {
    if (work.cwd) panel.append(element('p', 'Folder · ' + work.cwd));
    panel.append(element('p', gate.reason ? gate.act : next?.act || gate.act));
    const details = gate.truncated ? undefined : gate.brief || next?.brief;
    if (details) panel.append(element(attestation || gate.reason === 'accept' ? 'pre' : 'p', details));
    if (gate.reason === 'budget' && work.used !== undefined && work.budget !== undefined) panel.append(element('p', 'Used ' + (work.used ?? 'unknown') + ' of ' + work.budget + ' tokens'));
  }
  if (incomplete) panel.append(quietButton('Read next page', active, () =>
      send({ type: 'scheduler_read_acceptance', workId: work.id, stepId: gate.id, acceptanceDigest: gate.acceptanceDigest,
        offset: page?.text.length ?? 0, limit: 16384 })));
  if (gate.truncated) panel.append(element('pre', page?.text ?? gate.brief));
  if (work.order) panel.append(element('p', 'Current scope · ' + (work.order.scope.join(', ') || 'Read only')));
  if (gate.outside?.length) panel.append(element('p', 'Additional access · ' + (gate.outside.includes('**') ? 'All files in this folder' : gate.outside.join(', '))));

  // Bind each answer to the exact request that was displayed, including its original revision.
  const answer = (decision: 'allow' | 'deny') => {
    if (!panel.isConnected) return;
    if (attestation) {
      send({ decision,
        type: 'scheduler_review_attest', workId: work.id, stepId: gate.id, expectedRevision: revision,
        expectedAcceptanceDigest: gate.acceptanceDigest, expectedMatterRevision: gate.matterRevision, expectedScope: work.order?.scope,
      });
      return;
    }
    send({
      type: 'scheduler_work_approve', workId: work.id, stepId: gate.id, expectedRevision: revision, decision,
      expectedScope: work.order?.scope, expectedReason: gate.reason, expectedOutside: gate.outside,
      expectedAcceptanceDigest: gate.acceptanceDigest, expectedMatterRevision: gate.matterRevision,
      expectedToolBrief: tool ? gate.brief : undefined,
    });
  };
  const buttons = element('div');
  buttons.className = 'dispatch-actions';
  const allow = quietButton(attestation ? 'I independently verified these checks' : tool ? 'Allow once' : 'Approve step', active && !incomplete, () => answer('allow'));
  allow.className = 'primary';
  const deny = quietButton(tool ? 'Deny tool' : 'Deny and cancel task', active, () => answer('deny'));
  buttons.append(allow, deny);
  panel.append(buttons);
  return panel;
}

const STEP_STATE = { done: 'done', working: 'working', failed: 'failed', waiting: 'waiting' } as const;

/**
 * Draws the card the scheduling core worked out. Which lines there are, which actions exist and what each one sends
 * all come with the card; this only lays them out. `active` is false while the page may only look.
 */
export function taskCard(work: WorkView, active: boolean, send: (frame: Frame) => void, state: TaskCardState, rerender: () => void, revision?: number): HTMLElement {
  const item = element('article');
  item.className = 'scheduler-row dispatch-card';
  item.dataset.workId = work.id;
  item.dataset.status = work.status;
  const card = work.card;
  item.append(element('h4', card?.title || work.title || work.text), element('p', workStatuses[work.status]));
  if (work.status === 'waiting_you' && revision !== undefined) {
    for (const step of work.steps) {
      if (step.status === 'you') item.append(approval(work, step, revision, active, send, state.pages?.get(step.acceptanceDigest ?? '')));
    }
  }
  if (!card) return item;

  if (card.owner) {
    const given = element('p', 'Given to ' + card.owner.name);
    given.className = 'dispatch-owner';
    item.append(given);
    if (card.owner.why) {
      const why = element('small', card.owner.why);
      why.className = 'dispatch-why';
      item.append(why);
    }
  }
  if (card.error) item.append(element('p', card.error));
  if (card.steps.length) {
    const list = element('ol');
    list.className = 'dispatch-steps';
    for (const step of card.steps) list.append(element('li', step.act + ' · ' + (step.live || STEP_STATE[step.state])));
    item.append(list);
  }
  if (card.result) {
    const result = element('p', card.result.text);
    result.className = 'dispatch-result';
    item.append(result);
    if (card.result.changed.length) item.append(element('small', card.result.changed.join(', ')));
  }

  const actions = element('div');
  actions.className = 'dispatch-actions';
  const handing = state.handing.has(work.id);
  const replying = state.replying.has(work.id);
  if (card.go && work.order) item.append(element('p', 'Planned files · ' + (work.order.scope.join(', ') || 'Read only')));
  if (card.go) { const go = card.go; actions.append(Object.assign(quietButton('Do it this way', active, () => send(commandFrame(go))), { className: 'dispatch-go' })); }
  const denialCancels = revision !== undefined && work.status === 'waiting_you' &&
    work.steps.some(step => step.status === 'you' && !step.id.startsWith('tool-'));
  if (card.cancel && !denialCancels) { const cancel = card.cancel; actions.append(quietButton('Cancel', active, () => send(commandFrame(cancel)))); }
  if (card.followUp) actions.append(quietButton(replying ? 'Never mind' : 'Follow up', active, () => { if (replying) {
    state.replying.delete(work.id);
    state.drafts.delete(work.id);
  } else state.replying.add(work.id);
  rerender(); }));
  if (card.giveTo.length) actions.append(quietButton(handing ? 'Keep it there' : 'Hand to someone else', active, () => { handing ? state.handing.delete(work.id) : state.handing.add(work.id); rerender(); }));
  if (actions.childElementCount) item.append(actions);

  if (handing && card.giveTo.length) {
    const row = element('div');
    row.className = 'dispatch-choice';
    row.append(element('span', 'Hand to'));
    for (const agent of card.giveTo) {
      const choice = quietButton(agent.name, active, () => { state.handing.delete(work.id); send(commandFrame(agent.command)); });
      choice.dataset.give = agent.id;
      row.append(choice);
    }
    item.append(row);
  }

  if (replying && card.followUp) {
    const followUp = card.followUp;
    const form = element('form');
    form.className = 'dispatch-reply';
    const input = element('input');
    input.type = 'text';
    input.required = true;
    input.placeholder = 'Say what to change or add';
    input.setAttribute('aria-label', 'Follow-up');
    input.className = 'dispatch-followup';
    const draft = state.drafts.get(work.id);
    input.value = draft?.text ?? '';
    input.readOnly = !!draft?.submitting;
    if (draft && draft.matterRevision !== work.matterRevision) draft.staleRevision = true;
    const warning = element('p', 'Task revised — review follow-up before sending. Edit the draft to confirm.');
    warning.hidden = !draft?.staleRevision;
    const submit = element('button', 'Send');
    submit.type = 'submit';
    submit.disabled = !active || !!draft?.staleRevision;
    input.oninput = () => {
      state.drafts.set(work.id, { matterRevision: work.matterRevision, text: input.value });
      warning.hidden = true;
      submit.disabled = !active;
    };
    form.append(input, submit, warning);
    form.onsubmit = event => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text || submit.disabled || !form.isConnected || state.drafts.get(work.id)?.staleRevision) return;
      send(commandFrame(followUp, text));
    };
    item.append(form);
  }

  // The user's say on who it was given to (not on the result): one tap, nothing to fill in.
  if (card.rating) {
    const rating = card.rating;
    const rate = element('div');
    rate.className = 'dispatch-rate';
    if (!rating.value) rate.append(element('span', 'Right agent for this?'));
    for (const value of ['up', 'down'] as const) {
      const button = element('button');
      button.type = 'button';
      button.className = 'dispatch-thumb' + (rating.value === value ? ' on' : '');
      button.dataset.rate = value;
      button.setAttribute('aria-label', value === 'up' ? 'Right agent' : 'Wrong agent');
      button.setAttribute('aria-pressed', String(rating.value === value));
      button.disabled = !active;
      button.append(thumb(value === 'down'));
      button.onclick = () => send(commandFrame(rating[value]));
      rate.append(button);
    }
    item.append(rate);
    if (rating.wantChoices.length) {
      const want = element('div');
      want.className = 'dispatch-choice';
      want.append(element('span', 'Would rather have had'));
      for (const agent of rating.wantChoices) {
        const choice = quietButton(agent.name, active, () => send(commandFrame(agent.command)));
        choice.dataset.want = agent.id;
        choice.setAttribute('aria-pressed', String(agent.chosen));
        if (agent.chosen) choice.classList.add('on');
        want.append(choice);
      }
      item.append(want);
    }
    if (rating.value === 'up' || rating.want) {
      const noted = element('small', rating.value === 'up' ? 'Noted.' : 'Noted: you would rather have had ' + rating.want!.name + ' for this.');
      noted.className = 'dispatch-noted';
      item.append(noted);
    }
  }
  return item;
}

export function mountSchedulerPanel() {
  let originSessionKey: string = crypto.randomUUID();
  const pages = new Map<string, Page>();
  const open = document.querySelector<HTMLButtonElement>('#open-scheduler')!;
  const dialog = document.querySelector<HTMLDialogElement>('#scheduler-dialog')!;
  const close = document.querySelector<HTMLButtonElement>('#close-scheduler')!;
  const refresh = document.querySelector<HTMLButtonElement>('#refresh-quotas')!;
  const status = document.querySelector<HTMLElement>('#scheduler-status')!;
  const filters = document.querySelector<HTMLElement>('#quota-display-options')!;
  const quotas = document.querySelector<HTMLElement>('#quota-rows')!;
  const workSection = document.querySelector<HTMLElement>('#scheduler-work')!;
  const workRows = document.querySelector<HTMLElement>('#scheduler-work-rows')!;
  const taskForm = document.querySelector<HTMLFormElement>('#dispatch-form')!;
  const viewOnly = element('p');
  viewOnly.id = 'scheduler-view-only';
  viewOnly.hidden = true;
  viewOnly.setAttribute('role', 'status');
  taskForm.before(viewOnly);
  const taskText = document.querySelector<HTMLTextAreaElement>('#dispatch-text')!;
  const taskCwd = document.querySelector<HTMLInputElement>('#dispatch-cwd')!;
  const taskSend = document.querySelector<HTMLButtonElement>('#dispatch-send')!;
  const taskRows = document.querySelector<HTMLElement>('#dispatch-rows')!;
  const navigation = element('nav');
  navigation.setAttribute('aria-label', 'Task pages');
  taskRows.before(navigation);
  let directory: SchedulerSnapshot['workIndex'];
  let selected: string | undefined;
  let inspecting: string | undefined;
  let picked: string | undefined;
  const cardState: TaskCardState = { drafts: new Map(), pages, handing: new Set(), replying: new Set() };
  const reviewSection = document.querySelector<HTMLElement>('#review-queue')!;
  const reviews = document.querySelector<HTMLElement>('#review-rows')!;
  const evolutionHost = dialog.querySelector<HTMLElement>('.scheduler-body') ?? dialog;
  if (evolutionHost && !dialog.querySelector('#evolution-local-section')) {
    mountLocalEvolutionSection(evolutionHost);
  }
  let pairing: Pairing | undefined;
  let client: AgentClient | undefined;
  let snapshot: SchedulerSnapshot | undefined;
  let revision: number | undefined;
  let visible = new Set<QuotaEngine>(quotaEngines);
  let pendingCreate: { requestId: string; text: string; cwd: string; originSessionKey: string } | undefined;
  let pendingKey: string | undefined;
  const unconfirmed = 'Unconfirmed task. Retry to check the original request.';
  function rememberCreate(draft?: typeof pendingCreate) {
    pendingCreate = draft;
    if (!pendingKey) return;
    try {
      if (draft) sessionStorage.setItem(pendingKey, JSON.stringify(draft));
      else sessionStorage.removeItem(pendingKey);
    } catch { /* Still retain the in-memory request when storage is disabled. */ }
  }
  function restoreCreate() {
    if (!pendingKey) return;
    try {
      const draft = JSON.parse(sessionStorage.getItem(pendingKey) ?? 'null');
      if (!draft || draft.originSessionKey !== originSessionKey || typeof draft.requestId !== 'string' ||
          !draft.requestId || typeof draft.text !== 'string' || typeof draft.cwd !== 'string') return;
      pendingCreate = draft;
      taskText.value = draft.text;
      taskCwd.value = draft.cwd;
      status.textContent = unconfirmed;
    } catch { /* Ignore corrupt or unavailable storage. */ }
  }
  const invalidateDraft = () => {
    if (pendingCreate && (pendingCreate.text !== taskText.value || pendingCreate.cwd !== taskCwd.value.trim()))
      rememberCreate();
  };
  taskText.addEventListener('input', invalidateDraft);
  taskCwd.addEventListener('input', invalidateDraft);
  let pending: { id: string; timer: ReturnType<typeof setTimeout> } | undefined;
  const preferenceKey = (pair: Pairing) => 'scheduler-quotas:' + JSON.stringify([pair.serverUrl, pair.accountScope, pair.web.deviceId]);

  function clearPending() {
    if (pending) {
      clearTimeout(pending.timer);
      for (const draft of cardState.drafts.values()) {
        if (draft.requestId === pending.id) draft.submitting = false;
      }
    }
    pending = undefined;
  }

  function render() {
    const active = client?.canExecute === true && !pending;
    const canPlan = snapshot?.scope?.canPlan !== false;
    const hasQuotas = !snapshot?.scope || quotaEngines.some(allowed);
    refresh.disabled = !active || !hasQuotas;
    if (refresh.parentElement?.classList.contains('scheduler-heading')) refresh.parentElement.hidden = !hasQuotas;
    const display = filters.closest('details');
    if (display) display.hidden = !hasQuotas;
    viewOnly.hidden = canPlan;
    viewOnly.textContent = canPlan ? '' : navigator.language.startsWith('zh')
      ? '当前只能查看任务。请在电脑上安装并登录 Claude Code 或 Codex，在社区版设置中启用，再重新启动电脑桥。'
      : 'View only. Set up Claude Code or Codex on the computer, then enable it in Community settings and restart the bridge.';
    taskForm.hidden = !canPlan;
    const schedulerWorks = snapshot?.works ?? [];
    if (!directory && schedulerWorks.filter(work => !work.billingRecovery && work.status !== 'waiting_you').length > 12)
      directory = { offset: 0, ids: schedulerWorks.map(work => work.id), total: schedulerWorks.length };
    navigation.replaceChildren();
    if (directory) {
      const { offset, ids, total } = directory;
      const control = (label: string, request: { workOffset: number; workId?: string }) => {
        const button = element('button', label);
        button.type = 'button';
        button.disabled = !active;
        button.onclick = () => {
          inspecting = typeof request.workId === 'string' ? request.workId : undefined;
          send({ type: 'scheduler_get_snapshot', ...request });
        };
        navigation.append(button);
      };
      navigation.append(element('p', 'Tasks ' + (offset + 1) + '–' + (offset + ids.length) + ' of ' + total));
      if (selected) control('Back to tasks', { workOffset: offset });
      if (offset) control('Previous tasks', { workOffset: Math.max(0, offset - 200) });
      if (offset + ids.length < total) control(ids.length ? 'Next tasks' : 'List tasks', { workOffset: offset + ids.length });
      const picker = element('select');
      picker.setAttribute('aria-label', 'Task ID');
      for (const id of ids) picker.add(new Option(id, id, false, id === (picked ?? selected)));
      picker.onchange = () => { picked = picker.value; };
      navigation.append(picker);
      const load = element('button', 'Inspect task');
      load.type = 'button';
      load.disabled = !active || !ids.length;
      load.onclick = () => { inspecting = picker.value; send({ type: 'scheduler_get_snapshot', workId: inspecting }); };
      navigation.append(load);
    }
    taskSend.disabled = !active || !canPlan || snapshot?.mode === 'dryrun' || !snapshot;
    // Keep the focused input attached while refreshing approvals on other tasks.
    const focused = document.activeElement instanceof HTMLInputElement && taskRows.contains(document.activeElement)
      ? document.activeElement : undefined;
    const editing = focused?.closest<HTMLElement>('[data-work-id]');
    const cursor = focused && [focused.selectionStart, focused.selectionEnd] as const;
    const tasks = schedulerWorks.filter(work => !work.billingRecovery).sort((a, b) => b.createdAt - a.createdAt);
    const waiting = tasks.filter(work => work.status === 'waiting_you');
    const other = tasks.filter(work => work.status !== 'waiting_you');
    const shown = [...waiting, ...other.filter((work, i) => i < 12 || work.id === editing?.dataset.workId)];
    const cards = shown.map(work => taskCard(work, active, send, cardState, render, revision));
    taskRows.replaceChildren(...cards);
    if (editing && cursor) {
      const input = cards.find(card => card.dataset.workId === editing.dataset.workId)?.querySelector<HTMLInputElement>('.dispatch-followup');
      input?.focus({ preventScroll: true });
      input?.setSelectionRange(cursor[0], cursor[1]);
    }
    const paused = schedulerWorks.filter(work => work.billingRecovery || work.pendingBudgetRequest || work.error === 'report_pending');
    const recent = schedulerWorks.filter(work => !paused.includes(work) && (work.billingRoutes?.length || work.usageIncomplete || work.reportTruncated)).slice(0, 8);
    workSection.hidden = paused.length === 0 && recent.length === 0;
    workRows.replaceChildren(...[...paused, ...recent].map(work => {
      let origin = originSessionKey;
      const previous = work.report?.originSessionKey;
      try {
        if (previous && pairing && localStorage.getItem(ownedKey(preferenceKey(pairing), previous)) === 'owned') origin = previous;
      } catch { /* Only the current tab can receive reports without storage. */ }
      return workRow(work, active && snapshot?.mode !== 'dryrun', send, pages, origin);
    }));
    quotas.replaceChildren(...quotaEngines.filter(engine => allowed(engine) && visible.has(engine)).map(engine =>
      quotaRow(engine, snapshot?.tide.find(row => row.engine === engine))));
    const queued = schedulerWorks.flatMap(work => {
      if (work.error === 'review_pending') {
        const next = work.steps.find(step => step.kind === 'review' && step.status === 'done' && !step.superseded);
        return next ? [{ work, next }] : [];
      }
      if (work.status !== 'queued') return [];
      const next = work.steps.find(step => step.status === 'wait' || step.status === 'queued');
      return next?.kind === 'review' && next.status === 'queued' ? [{ work, next }] : [];
    });
    reviewSection.hidden = queued.length === 0;
    reviews.replaceChildren(...queued.map(({ work, next }) => {
      const item = element('article');
      item.className = 'scheduler-row';
      item.append(element('h4', work.title), element('p', work.error === 'review_pending' ? 'Waiting for independent verification' : next.why || 'Waiting for a reviewer'));
      const wake = timeLabel(next.queuedUntil);
      if (wake) item.append(element('small', 'Next check ' + wake));
      for (const step of work.steps) {
        if (step.status !== 'done' || step.superseded || step.kind === 'review' || step.kind === 'gate') continue;
        if (step.out) item.append(element('p', step.out));
        if (step.changed?.length) item.append(element('small', step.changed.join(', ')));
      }
      const retry = element('button', 'Check reviewer again');
      retry.className = 'quiet';
      retry.type = 'button';
      retry.disabled = !active || snapshot?.mode === 'dryrun';
      retry.onclick = () => send({ type: 'scheduler_review_recheck', workId: work.id, stepId: next.id });
      item.append(retry);
      return item;
    }));
  }

  taskForm.onsubmit = event => {
    event.preventDefault();
    const text = taskText.value;
    if (!text.trim() || taskSend.disabled) return;
    const cwd = taskCwd.value.trim();
    invalidateDraft();
    if (!pendingCreate || pendingCreate.originSessionKey !== originSessionKey)
      rememberCreate({ requestId: crypto.randomUUID(), text, cwd, originSessionKey });
    send({ type: 'scheduler_work_create', originSessionKey, text, ...(cwd ? { cwd } : {}) }, pendingCreate!.requestId);
  };

  function send(frame: Frame, id: string = crypto.randomUUID()) {
    if (!client?.canExecute || pending) return;
    if (frame.type === 'scheduler_work_followup' && typeof frame.workId === 'string') {
      const draft = cardState.drafts.get(frame.workId);
      if (!draft || draft.staleRevision || draft.submitting || draft.matterRevision !== frame.matterRevision) return;
      id = draft.requestId ?? id;
      draft.requestId = id;
      draft.submitting = true;
    }
    pending = { id, timer: setTimeout(() => {
      inspecting = undefined;
      clearPending();
      status.textContent = 'Update not confirmed. Check the current state before trying again.';
      render();
    }, 25_000) };
    status.textContent = 'Updating…';
    render();
    void client.send({ ...frame, requestId: id }).catch(error => {
      if (pending?.id !== id) return;
      inspecting = undefined;
      clearPending();
      status.textContent = error instanceof Error ? error.message : 'Update could not be sent';
      render();
    });
  }

  function allowed(engine: QuotaEngine) { return snapshot?.scope?.engines.includes(engine) ?? true; }
  function renderFilters() {
    filters.replaceChildren(...quotaEngines.filter(allowed).map(engine => {
      const label = element('label');
      const input = element('input');
      input.type = 'checkbox';
      input.checked = visible.has(engine);
      input.onchange = () => {
        if (input.checked) visible.add(engine);
        else visible.delete(engine);
        if (pairing) {
          try { localStorage.setItem(preferenceKey(pairing), JSON.stringify([...visible])); } catch { /* Storage may be disabled. */ }
        }
        render();
      };
      label.append(input, document.createTextNode(ENGINE_LABELS[engine]));
      return label;
    }));
  }

  function stop() {
    client?.stop();
    client = undefined;
    snapshot = undefined;
    revision = undefined;
    pages.clear();
    cardState.handing.clear();
    directory = undefined;
    selected = undefined;
    inspecting = undefined;
    picked = undefined;
    cardState.replying.clear();
    taskRows.replaceChildren();
    clearPending();
  }

  open.onclick = () => {
    if (!pairing?.web.bridges.scheduler || dialog.open) return;
    restoreCreate();
    dialog.showModal();
    status.textContent = 'Connecting to your scheduler…';
    const receiveReport = reportReceiver(preferenceKey(pairing), originSessionKey);
    const connection = new AgentClient(pairing, 'scheduler', {
      state: (state, detail) => {
        if (client !== connection) return;
        if (state !== 'ready') {
          pages.clear();
          clearPending();
          revision = undefined;
        }
        if (!pending) status.textContent = state === 'ready' ? pendingCreate ? unconfirmed : '' : detail;
        render();
      },
      unknown: () => { if (client === connection) { clearPending(); render(); } },
      frame: frame => {
        if (client !== connection) return;
        if (frame.kind === 'origin_report' && pairing) {
          void receiveReport(frame, connection).catch(() => {
            if (client === connection) status.textContent = 'Report not confirmed. Recheck delivery after reconnecting.';
          });
          return;
        }
        const next = frame.snapshot as SchedulerSnapshot | undefined;
        if (next?.version === 1 && Array.isArray(next.tide) && Array.isArray(next.works)) {
          if (next.omittedWorks && !next.workIndex) {
            directory = { offset: 0, ids: [], total: next.works.length + next.omittedWorks };
            selected = undefined;
          } else if (next.workIndex && (next.omittedWorks || next.workIndex.total > next.works.length || directory)) {
            directory = next.workIndex;
            selected = undefined;
          } else if (inspecting && next.works.length === 1 && next.works[0]?.id === inspecting) {
            selected = inspecting;
            inspecting = undefined;
          } else if (!selected || next.works.length !== 1 || next.works[0]?.id !== selected) {
            directory = undefined;
            selected = undefined;
          }
          const filtersChanged = snapshot?.scope?.engines.join(',') !== next.scope?.engines.join(',');
          snapshot = next;
          if (filtersChanged) renderFilters();
          revision = typeof frame.revision === 'number' ? frame.revision : undefined;
        }
        if (frame.type === 'scheduler_event' && typeof frame.requestId === 'string') {
          for (const [workId, draft] of cardState.drafts) {
            if (draft.requestId !== frame.requestId) continue;
            if (frame.ok === true) {
              cardState.drafts.delete(workId);
              cardState.replying.delete(workId);
            } else if (frame.ok === false) {
              draft.submitting = false;
              draft.requestId = undefined;
              if (frame.error === 'stale_matter') draft.staleRevision = true;
              cardState.replying.add(workId);
            }
          }
        }
        if (pendingCreate && frame.type === 'scheduler_event' && frame.requestId === pendingCreate.requestId &&
            typeof frame.ok === 'boolean' && pendingCreate.originSessionKey === originSessionKey) {
          if (frame.ok && pendingCreate.text === taskText.value && pendingCreate.cwd === taskCwd.value.trim()) taskText.value = '';
          rememberCreate();
        }
        if (pending && frame.type === 'scheduler_event' && frame.requestId === pending.id) {
          inspecting = undefined;
          const page = frame.page as Page | undefined;
          if (frame.ok && page) {
            const key = snapshot?.works.some(work => work.pendingReportId === page.stepId || work.report?.reportId === page.stepId) ? page.stepId : page.digest;
            const previous = pages.get(key);
            if (!page.offset) pages.set(key, page);
            else if (previous?.digest === page.digest && previous.stepId === page.stepId &&
              previous.fullLength === page.fullLength && previous.text.length === page.offset)
              pages.set(key, { ...page, text: previous.text + page.text });
          }
          clearPending();
          const error = frame.error === 'approval_snapshot_stale_or_truncated' || frame.error === 'step_not_waiting_approval'
            ? 'This request changed or expired. Review the current task before answering.'
            : frame.error === 'review_not_queued' ? 'This review is no longer queued'
            : frame.error === 'billing_choice_changed' ? 'The billing choice changed. Check the latest account before resuming.'
              : 'The scheduler could not complete the update';
          status.textContent = frame.ok === true ? '' : error;
        }
        render();
      },
    });
    client = connection;
    render();
    void connection.start();
  };
  close.onclick = () => dialog.close();
  dialog.addEventListener('close', () => { if (!dialog.open) stop(); });
  refresh.onclick = () => send({ type: 'scheduler_tide_refresh', engines: quotaEngines.filter(allowed) });

  return {
    setPairing(next?: Pairing) {
      if (dialog.open) dialog.close();
      stop();
      cardState.drafts.clear();
      pendingKey = undefined;
      pendingCreate = undefined;
      taskText.value = taskCwd.value = '';
      pairing = next;
      open.hidden = !next?.web.bridges.scheduler;
      visible = new Set(quotaEngines);
      originSessionKey = crypto.randomUUID();
      if (next?.web.bridges.scheduler) {
        try {
          const account = preferenceKey(next);
          const binding = 'scheduler-origin:' + account;
          originSessionKey = sessionStorage.getItem(binding) || crypto.randomUUID();
          sessionStorage.setItem(binding, originSessionKey);
          sessionStorage.setItem('scheduler-origin', originSessionKey);
          pendingKey = 'scheduler-pending-create:' + account + ':' + originSessionKey;
          restoreCreate();
          localStorage.setItem(ownedKey(account, originSessionKey), 'owned');
          const saved: unknown = JSON.parse(localStorage.getItem(preferenceKey(next)) ?? 'null');
          if (Array.isArray(saved)) visible = new Set(quotaEngines.filter(engine => saved.includes(engine)));
        } catch { /* Storage may be disabled. */ }
      }
      renderFilters();
    },
  };
}
