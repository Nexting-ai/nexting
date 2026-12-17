import type { BillingRouteView, EngineTideView, SchedulerSnapshot, StepView, WorkView } from '../../../packages/bridge/cc-bridge/src/selfhost/scheduler-protocol.js';
import { AgentClient, ENGINE_LABELS, type Pairing } from './client.js';
import type { Frame } from './crypto.js';
import { mountLocalEvolutionSection } from './evolution-panel.js';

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

function workRow(work: WorkView, active: boolean, send: (frame: Frame) => void): HTMLElement {
  const item = element('article');
  item.className = 'scheduler-row';
  const recovery = work.billingRecovery;
  item.append(element('h4', work.title), element('p', recovery ? 'Paused for billing' : workStatuses[work.status]));
  if (work.used !== undefined && work.budget !== undefined) {
    const format = new Intl.NumberFormat();
    item.append(element('p', format.format(work.used) + ' of ' + format.format(work.budget) + ' budget tokens used'));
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

export type TaskCardState = { handing: Set<string>; replying: Set<string> };
type CardCommand = NonNullable<NonNullable<WorkView['card']>['cancel']>;

/** The frame a card's command becomes on the scheduler channel. A follow-up carries the words the user typed. */
export function commandFrame(command: CardCommand, text?: string): Frame {
  switch (command.type) {
    case 'go': return { type: 'scheduler_work_go', workId: command.workId };
    case 'cancel': return { type: 'scheduler_work_cancel', workId: command.workId };
    case 'follow_up': return { type: 'scheduler_work_followup', workId: command.workId, text: text ?? '' };
    case 'give': return { type: 'scheduler_work_give', workId: command.workId, to: command.to };
    case 'rate': return { type: 'scheduler_work_rate', workId: command.workId, rating: command.rating, ...(command.want ? { want: command.want } : {}) };
  }
}

const gateLabels: Record<NonNullable<StepView['reason']>, string> = {
  budget: 'Increase the token budget', scope: 'Expand the file scope', dep: 'Continue with a pending dependency',
  redo_limit: 'Accept the current result despite review findings', bad_check: 'Accept without a successful check', timeout: 'Accept after a timeout',
};

function approval(work: WorkView, gate: StepView, revision: number, active: boolean, send: (frame: Frame) => void) {
  const panel = element('section');
  panel.className = 'approval dispatch-approval';
  const tool = gate.id.startsWith('tool-');
  const next = work.steps.find(step => step.i === gate.i + 1 && step.kind === 'external');
  const heading = tool ? 'Allow this tool once?' : gate.reason ? gateLabels[gate.reason] : 'Approve external action?';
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
    const details = gate.brief || next?.brief;
    if (details) panel.append(element('p', details));
    if (gate.reason === 'budget' && work.used !== undefined && work.budget !== undefined) panel.append(element('p', 'Used ' + work.used + ' of ' + work.budget + ' tokens'));
  }
  if (work.order) panel.append(element('p', 'Current scope · ' + (work.order.scope.join(', ') || 'Read only')));
  if (gate.outside?.length) panel.append(element('p', 'Additional access · ' + (gate.outside.includes('**') ? 'All files in this folder' : gate.outside.join(', '))));

  // Bind each answer to the exact request that was displayed, including its original revision.
  const answer = (decision: 'allow' | 'deny') => {
    if (!panel.isConnected) return;
    send({
      type: 'scheduler_work_approve', workId: work.id, stepId: gate.id, expectedRevision: revision, decision,
      expectedScope: work.order?.scope, expectedReason: gate.reason, expectedOutside: gate.outside,
      expectedToolBrief: tool ? gate.brief : undefined,
    });
  };
  const buttons = element('div');
  buttons.className = 'dispatch-actions';
  const allow = quietButton(tool ? 'Allow once' : 'Approve step', active, () => answer('allow'));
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
      if (step.status === 'you') item.append(approval(work, step, revision, active, send));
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
  if (card.followUp) actions.append(quietButton(replying ? 'Never mind' : 'Follow up', active, () => { replying ? state.replying.delete(work.id) : state.replying.add(work.id); rerender(); }));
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
    const submit = element('button', 'Send');
    submit.type = 'submit';
    submit.disabled = !active;
    form.append(input, submit);
    form.onsubmit = event => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      state.replying.delete(work.id);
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
  const taskText = document.querySelector<HTMLTextAreaElement>('#dispatch-text')!;
  const taskCwd = document.querySelector<HTMLInputElement>('#dispatch-cwd')!;
  const taskSend = document.querySelector<HTMLButtonElement>('#dispatch-send')!;
  const taskRows = document.querySelector<HTMLElement>('#dispatch-rows')!;
  const cardState: TaskCardState = { handing: new Set(), replying: new Set() };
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
  let pending: { id: string; timer: ReturnType<typeof setTimeout> } | undefined;
  const preferenceKey = (pair: Pairing) => 'scheduler-quotas:' + JSON.stringify([pair.serverUrl, pair.accountScope, pair.web.deviceId]);

  function clearPending() {
    if (pending) clearTimeout(pending.timer);
    pending = undefined;
  }

  function render() {
    const active = client?.canExecute === true && !pending;
    refresh.disabled = !active;
    const schedulerWorks = snapshot?.works ?? [];
    taskSend.disabled = !active || snapshot?.mode === 'dryrun' || !snapshot;
    // Keep the focused input attached while refreshing approvals on other tasks.
    const editing = active && document.activeElement instanceof HTMLInputElement && taskRows.contains(document.activeElement)
      ? document.activeElement.closest<HTMLElement>('[data-work-id]') : null;
    const tasks = schedulerWorks.filter(work => !work.billingRecovery).sort((a, b) => b.createdAt - a.createdAt);
    const waiting = tasks.filter(work => work.status === 'waiting_you');
    const other = tasks.filter(work => work.status !== 'waiting_you');
    const shown = [...waiting, ...other.filter((work, i) => i < 12 || work.id === editing?.dataset.workId)];
    const cards = shown.map(work => {
      if (editing && editing.dataset.workId === work.id && work.card?.followUp && work.status !== 'waiting_you') return editing;
      return taskCard(work, active, send, cardState, render, revision);
    });
    const index = editing ? cards.indexOf(editing) : -1;
    if (editing && index !== -1) {
      for (const child of Array.from(taskRows.children)) if (child !== editing) child.remove();
      editing.before(...cards.slice(0, index));
      editing.after(...cards.slice(index + 1));
    } else taskRows.replaceChildren(...cards);
    const paused = schedulerWorks.filter(work => work.billingRecovery);
    const recent = schedulerWorks.filter(work => !work.billingRecovery && work.billingRoutes?.length).slice(0, 8);
    workSection.hidden = paused.length === 0 && recent.length === 0;
    workRows.replaceChildren(...[...paused, ...recent].map(work => workRow(work, active && snapshot?.mode !== 'dryrun', send)));
    quotas.replaceChildren(...quotaEngines.filter(engine => visible.has(engine)).map(engine =>
      quotaRow(engine, snapshot?.tide.find(row => row.engine === engine))));
    const queued = schedulerWorks.flatMap(work => {
      if (work.status !== 'queued') return [];
      const next = work.steps.find(step => step.status === 'wait' || step.status === 'queued');
      return next?.kind === 'review' && next.status === 'queued' ? [{ work, next }] : [];
    });
    reviewSection.hidden = queued.length === 0;
    reviews.replaceChildren(...queued.map(({ work, next }) => {
      const item = element('article');
      item.className = 'scheduler-row';
      item.append(element('h4', work.title), element('p', next.why || 'Waiting for a reviewer'));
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
    const text = taskText.value.trim();
    if (!text || taskSend.disabled) return;
    const cwd = taskCwd.value.trim();
    send({ type: 'scheduler_work_create', text, ...(cwd ? { cwd } : {}) });
    taskText.value = '';
  };

  function send(frame: Frame) {
    if (!client?.canExecute || pending) return;
    const id = crypto.randomUUID();
    pending = { id, timer: setTimeout(() => {
      clearPending();
      status.textContent = 'Update not confirmed. Check the current state before trying again.';
      render();
    }, 25_000) };
    status.textContent = 'Updating…';
    render();
    void client.send({ ...frame, requestId: id }).catch(error => {
      if (pending?.id !== id) return;
      clearPending();
      status.textContent = error instanceof Error ? error.message : 'Update could not be sent';
      render();
    });
  }

  function renderFilters() {
    filters.replaceChildren(...quotaEngines.map(engine => {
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
    cardState.handing.clear();
    cardState.replying.clear();
    taskRows.replaceChildren();
    clearPending();
  }

  open.onclick = () => {
    if (!pairing?.web.bridges.scheduler || dialog.open) return;
    dialog.showModal();
    status.textContent = 'Connecting to your scheduler…';
    const connection = new AgentClient(pairing, 'scheduler', {
      state: (state, detail) => {
        if (client !== connection) return;
        if (state !== 'ready') {
          clearPending();
          revision = undefined;
        }
        if (!pending) status.textContent = state === 'ready' ? '' : detail;
        render();
      },
      unknown: () => { if (client === connection) clearPending(); },
      frame: frame => {
        if (client !== connection) return;
        const next = frame.snapshot as SchedulerSnapshot | undefined;
        if (next?.version === 1 && Array.isArray(next.tide) && Array.isArray(next.works)) {
          snapshot = next;
          revision = typeof frame.revision === 'number' ? frame.revision : undefined;
        }
        if (pending && frame.type === 'scheduler_event' && frame.requestId === pending.id) {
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
  refresh.onclick = () => send({ type: 'scheduler_tide_refresh', engines: [...quotaEngines] });

  return {
    setPairing(next?: Pairing) {
      if (dialog.open) dialog.close();
      stop();
      pairing = next;
      open.hidden = !next?.web.bridges.scheduler;
      visible = new Set(quotaEngines);
      if (next?.web.bridges.scheduler) {
        try {
          const saved: unknown = JSON.parse(localStorage.getItem(preferenceKey(next)) ?? 'null');
          if (Array.isArray(saved)) visible = new Set(quotaEngines.filter(engine => saved.includes(engine)));
        } catch { /* Storage may be disabled. */ }
      }
      renderFilters();
    },
  };
}
