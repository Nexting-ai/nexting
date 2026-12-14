import type { BillingRouteView, EngineTideView, SchedulerSnapshot, StepView, WorkView } from '../../../packages/bridge/cc-bridge/src/selfhost/scheduler-protocol.js';
import { AgentClient, ENGINE_LABELS, ENGINES as quotaEngines, type Pairing } from './client.js';
import type { Frame } from './crypto.js';

type QuotaEngine = typeof quotaEngines[number];
const errorLabels = new Map([
  ['no_credentials', 'Account unavailable'],
  ['account_unconfirmed', 'Confirming the current account'],
  ['codex_account_unverified', 'Codex account could not be verified'],
  ['token_expired', 'Sign in again on the computer'],
  ['login_expired', 'Sign in again on the computer'],
  ['quota_config_unreadable', 'Could not read the local account settings'],
  ['cli_not_found', 'Agent CLI not found on the computer'],
  ['cli_unavailable', 'Agent CLI unavailable on the computer'],
  ['cli_invalid_origin', 'Could not verify the local CLI service'],
  ['quota_unsupported', 'No quota reader for this provider'],
  ['free_tier_no_quota', 'This free model has no published quota'],
  ['local_model_no_quota', 'Local model with no provider quota'],
  ['unresolved_credential', 'Could not resolve the local credential'],
  ['empty_payload', 'The provider returned no usage data'],
  ['parse_failed', 'Unrecognized provider response'],
  ['egress_unresolved', 'Could not determine how to reach the provider'],
  ['fetch_timeout', 'Provider request timed out'],
  ['network_error', 'Could not reach the provider'],
  ['proxy_error', 'Proxy connection failed'],
  ['tls_error', 'Secure connection failed'],
  ['quota_refresh_failed', 'Quota refresh failed'],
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

const accountStates = {
  identified: 'Identified', credential_only: 'Credential found, identity unconfirmed',
  signed_out: 'Signed out', login_expired: 'Login expired', unverified: 'Identity unverified',
  ambiguous: 'Multiple possible accounts', local: 'Local model', not_checked: 'Not checked',
};
const identitySources = { provider: 'provider', cli: 'CLI', cache: 'local cache' };
const planSources = { account: 'account', session: 'session', cache: 'local cache', cli: 'CLI' };
const usageSources = { event: 'agent event', session: 'session', cli: 'CLI', provider: 'provider' };
const subscriptions = { active: 'Active', past_due: 'Past due', trialing: 'Trial', expired: 'Expired', canceled: 'Canceled' };
const channels = { web: 'Web', google: 'Google Play', apple: 'App Store', organization: 'Organization' };
const billingModels = { unified: 'Unified billing', legacy: 'Legacy billing', prepaid: 'Prepaid billing' };
const windowLabels = {
  '5 小时': '5 hours', '本周': 'Weekly', '本月': 'Monthly', '点数': 'Credits', '总额度': 'Total',
  '本期': 'Current period', '本周期（7 天）': 'Current period (7 days)',
};

function knownLabel(labels: Record<string, string>, value?: string): string | undefined {
  return typeof value === 'string' && Object.hasOwn(labels, value) ? labels[value] : undefined;
}

function quotaDetail(label: string, ...values: (string | undefined)[]) {
  const line = element('p');
  line.append(element('strong', label));
  for (const value of values) if (value) line.append(' · ', element('span', value));
  return line;
}

function accountDetail(row?: EngineTideView) {
  const state = knownLabel(accountStates, row?.accountState) ?? (row ? 'Identity not reported' : 'Not checked');
  if (row?.accountState !== 'identified') return quotaDetail('Account', state);
  // The paired client can receive a snapshot from a different bridge version.
  // Only a short, anonymized reference may leave the transport for display.
  const ref = typeof row.accountRef === 'string' && /^acct-[a-f0-9]{8}$/.test(row.accountRef) ? row.accountRef : undefined;
  const source = knownLabel(identitySources, row.identitySource);
  return quotaDetail('Account', state, ref, source && 'From ' + source);
}

function subscriptionDetail(row?: EngineTideView) {
  if (!row || row.subscriptionState === 'not_checked') return quotaDetail('Subscription', 'Not checked');
  const billing = knownLabel(billingModels, row.billingModel);
  if (row.subscriptionState === 'not_applicable') return quotaDetail('Subscription', 'Not applicable', billing);
  const tier = typeof row.planTier === 'number' && Number.isInteger(row.planTier) && row.planTier >= 0 && row.planTier <= 65535
    ? 'Tier ' + row.planTier : undefined;
  const status = knownLabel(subscriptions, row.subscriptionStatus);
  const channel = knownLabel(channels, row.purchaseChannel);
  const renewal = row.autoRenew === false || row.subscriptionStatus === 'canceled' || row.subscriptionStatus === 'expired'
    ? '' : timeLabel(row.renewsAt);
  // A tier, a payment method or a quota window alone does not identify a plan.
  const missing = row.plan ? undefined : tier || status || billing ? 'Plan name unavailable' : 'Plan not reported';
  const details = row.plan || tier || status ? [row.plan, tier, status, missing, billing] : [billing, missing];
  const issue = knownLabel({ rate_limited: 'Plan lookup rate limited', unavailable: 'Plan lookup unavailable',
    not_reported: 'No recognized plan in profile' }, row.subscriptionIssue);
  return quotaDetail('Subscription', ...details, issue,
    channel && 'Purchased through ' + channel,
    typeof row.autoRenew === 'boolean' ? 'Auto-renewal ' + (row.autoRenew ? 'on' : 'off') : undefined,
    renewal && 'Renewal date ' + renewal);
}

function quotaRow(engine: QuotaEngine, row?: EngineTideView, off = false): HTMLElement {
  const item = element('article');
  item.className = 'scheduler-row';
  item.append(element('h4', ENGINE_LABELS[engine]));
  if (off) item.append(element('small', 'Disabled for scheduling'));
  const source = [row?.provider, row?.sourceMode === 'byok' ? 'BYOK' : ''].filter(Boolean).join(' · ');
  if (source) item.append(element('p', source));
  item.append(accountDetail(row), subscriptionDetail(row));
  if (!row) {
    item.append(quotaDetail('Quota', 'Waiting for quota data'));
    return item;
  }
  const planSource = knownLabel(planSources, row.planSource);
  const usageSource = knownLabel(usageSources, row.usageSource);
  const evidence = [
    row.plan && planSource && 'Plan from ' + planSource,
    usageSource && 'Usage from ' + usageSource,
  ].filter(Boolean);
  if (evidence.length) item.append(element('small', evidence.join(' · ')));
  const error = row.error ? errorLabels.get(row.error) ??
    (/^http_[45]\d\d$/.test(row.error) ? 'Provider returned HTTP ' + row.error.slice(5) : 'Latest reading unavailable') : '';
  const hasQuota = row.windows.length > 0 || !!row.balances?.length;
  const freshness = row.freshness === 'stale' && hasQuota ? 'Last known reading' : '';
  item.append(quotaDetail('Quota', freshness, error || (!hasQuota ? 'No reading available' : '')));
  if (row.displayOnly) item.append(element('small', 'For reference only · excluded from scheduling'));
  for (const balance of row.balances ?? []) item.append(element('p', balance.currency + ' ' + balance.amount));
  for (const window of row.windows) {
    // The bridge supplies period names next to provider-specific model names.
    const label = window.label.split(' · ').map(part => knownLabel(windowLabels, part) ?? part).join(' · ');
    const remaining = window.refilled || window.remaining === null ? null : Math.max(0, Math.min(100, window.remaining));
    const percent = remaining === null ? '' : new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(remaining);
    const reset = timeLabel(window.resetsAt);
    const line = element('div');
    line.className = 'quota-window';
    line.append(element('span', label + ' · ' + (remaining === null ? 'Waiting for a new reading' : percent + '% remaining')));
    if (window.displayOnly && !row.displayOnly) line.append(element('small', 'For reference only · excluded from scheduling'));
    if (remaining !== null) {
      const meter = element('progress');
      meter.setAttribute('aria-label', label + ' quota remaining');
      meter.max = 100;
      meter.value = remaining;
      line.append(meter);
      if (window.held && !row.displayOnly && !window.displayOnly) line.append(element('small', window.held + ' points reserved for scheduled work'));
    }
    if (reset && !window.refilled) line.append(element('small', 'Resets ' + reset));
    item.append(line);
  }
  const reading = hasQuota ? timeLabel(row.sourceAt ?? row.observedAt) : '';
  const attempted = timeLabel(row.lastAttemptAt ?? (hasQuota ? null : row.observedAt));
  const retry = timeLabel(row.retryAt);
  if (reading) item.append(element('small', 'Last reading · ' + reading));
  if (attempted) item.append(element('small', 'Last check · ' + attempted));
  if (retry) item.append(element('small', 'Retry available · ' + retry));
  return item;
}

function showDispatch(item: HTMLElement, dispatch: WorkView['dispatch']) {
  if (!dispatch) return;
  const names = (ids: QuotaEngine[]) => ids.map(id => ENGINE_LABELS[id]).join(', ');
  if (dispatch.planner) item.append(element('small', 'Planner · ' + ENGINE_LABELS[dispatch.planner]));
  if (dispatch.running) item.append(element('p', 'Executing now · ' + ENGINE_LABELS[dispatch.running]));
  const reviewer = dispatch.attempts.find(a => a.role === 'review' && a.status === 'running');
  if (reviewer) item.append(element('p', 'Review in progress · ' + ENGINE_LABELS[reviewer.engine]));
  if (dispatch.completedBy.length) item.append(element('p', 'Executed by ' + names(dispatch.completedBy)));
  if (dispatch.reviewedBy.length) item.append(element('p', 'Reviewed by ' + names(dispatch.reviewedBy)));
  if (dispatch.fallback) {
    const preferred = dispatch.preferred.length ? ' · Preferred ' + names(dispatch.preferred) : '';
    item.append(element('p', 'A fallback agent was dispatched' + preferred));
  }
  const attempts = dispatch.attempts.filter(a => a.role === 'execution');
  if (attempts.length > 1 || attempts.some(a => a.status !== 'done' && a.status !== 'running') || dispatch.attemptsTruncated) {
    const details = element('details');
    details.append(element('summary', 'Execution history'));
    if (dispatch.attemptsTruncated) details.append(element('small', 'Earlier attempts omitted'));
    for (const attempt of attempts) {
      details.append(element('small', [timeLabel(attempt.startedAt), ENGINE_LABELS[attempt.engine], attempt.status].join(' · ')));
    }
    item.append(details);
  }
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
  showDispatch(item, work.dispatch);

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
  const budget = gate.reason === 'budget' ? gate.budgetProposal : undefined;
  const canIncrease = budget && Number.isSafeInteger(budget.used) && Number.isSafeInteger(budget.current) &&
    Number.isSafeInteger(budget.proposed) && budget.current > 0 && budget.used >= budget.current &&
    budget.proposed > budget.used && (work.budget === undefined || work.budget === budget.current) &&
    (work.used === undefined || work.used === budget.used);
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
    if (gate.reason === 'budget') {
      const format = new Intl.NumberFormat();
      panel.append(element('p', canIncrease
        ? 'Used ' + format.format(budget.used) + ' tokens · Raise the limit from ' + format.format(budget.current) + ' to ' + format.format(budget.proposed)
        : 'No verified budget increase is available. This task is paused.'));
    }
  }
  if (work.order) panel.append(element('p', 'Current scope · ' + (work.order.scope.join(', ') || 'Read only')));
  if (gate.outside?.length) panel.append(element('p', 'Additional access · ' + (gate.outside.includes('**') ? 'All files in this folder' : gate.outside.join(', '))));

  // Bind each answer to the exact request that was displayed, including its original revision.
  const answer = (decision: 'allow' | 'deny') => {
    if (!panel.isConnected || (decision === 'allow' && gate.reason === 'budget' && !canIncrease)) return;
    send({
      type: 'scheduler_work_approve', workId: work.id, stepId: gate.id, expectedRevision: revision, decision,
      expectedScope: work.order?.scope, expectedReason: gate.reason, expectedOutside: gate.outside,
      expectedToolBrief: tool ? gate.brief : undefined,
      ...(budget ? { expectedBudget: budget } : {}),
    });
  };
  const buttons = element('div');
  buttons.className = 'dispatch-actions';
  const allow = quietButton(tool ? 'Allow once' : gate.reason === 'budget' ? 'Increase budget' : 'Approve step',
    active && (gate.reason !== 'budget' || !!canIncrease), () => answer('allow'));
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
  showDispatch(item, work.dispatch);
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
  const canGive = card.giveTo.length > 0 && (work.budget === undefined || work.used === undefined || work.used < work.budget);
  if (canGive) actions.append(quietButton(handing ? 'Keep it there' : 'Hand to someone else', active, () => { handing ? state.handing.delete(work.id) : state.handing.add(work.id); rerender(); }));
  if (actions.childElementCount) item.append(actions);

  if (handing && canGive) {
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
  let pairing: Pairing | undefined;
  let client: AgentClient | undefined;
  let snapshot: SchedulerSnapshot | undefined;
  let revision: number | undefined;
  let visible = new Set<QuotaEngine>(quotaEngines);
  type RequestKind = 'action' | 'refresh';
  const pending = new Map<RequestKind, { id: string; timer: ReturnType<typeof setTimeout> }>();
  let supportsUsageUpdates = false;
  let usageTimer: ReturnType<typeof setInterval> | undefined;
  const preferenceKey = (pair: Pairing) => 'scheduler-quotas:' + JSON.stringify([pair.serverUrl, pair.accountScope, pair.web.deviceId]);

  function clearPending(kind?: RequestKind) {
    for (const [key, request] of pending) {
      if (kind && key !== kind) continue;
      clearTimeout(request.timer);
      pending.delete(key);
    }
  }

  // Renew interest separately from commands. Snapshot replies and repeated
  // readiness events must never trigger another immediate subscription.
  function canFollowUsage() {
    return supportsUsageUpdates && client?.canExecute && dialog.open && document.visibilityState === 'visible';
  }

  function renewUsage() {
    const connection = client;
    if (!connection || !canFollowUsage()) return;
    void connection.send({ type: 'scheduler_get_snapshot', requestId: crypto.randomUUID(), followUsage: true }).catch(() => {
      if (connection === client && canFollowUsage() && !pending.size) status.textContent = 'Could not request usage updates.';
    });
  }

  function syncUsage() {
    if (!canFollowUsage()) {
      clearInterval(usageTimer);
      usageTimer = undefined;
    } else if (usageTimer === undefined) {
      usageTimer = setInterval(renewUsage, 5 * 60_000);
      renewUsage();
    }
  }
  document.addEventListener('visibilitychange', syncUsage);

  function render() {
    const active = client?.canExecute === true && !pending.has('action');
    refresh.disabled = !active || pending.has('refresh');
    refresh.textContent = pending.has('refresh') ? 'Refreshing…' : 'Refresh';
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
      quotaRow(engine, snapshot?.tide.find(row => row.engine === engine), snapshot?.prefs.off.includes(engine))));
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
    const kind = frame.type === 'scheduler_tide_refresh' && frame.concurrent === true ? 'refresh' : 'action';
    if (!client?.canExecute || pending.has(kind)) return;
    const id = crypto.randomUUID();
    const fail = (message: string) => {
      if (pending.get(kind)?.id !== id) return;
      clearPending(kind);
      if (!pending.has('action')) status.textContent = message;
      render();
    };
    pending.set(kind, { id, timer: setTimeout(() =>
      fail('Update not confirmed. Check the current state before trying again.'), 25_000) });
    if (kind === 'action') status.textContent = 'Updating…';
    render();
    void client.send({ ...frame, requestId: id }).catch(error => {
      fail(error instanceof Error ? error.message : 'Update could not be sent');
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
    supportsUsageUpdates = false;
    syncUsage();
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
          supportsUsageUpdates = false;
          revision = undefined;
        }
        if (!pending.has('action')) status.textContent = state === 'ready' ? '' : detail;
        syncUsage();
        render();
      },
      unknown: () => { if (client === connection) clearPending(); },
      frame: frame => {
        if (client !== connection) return;
        const next = frame.snapshot as SchedulerSnapshot | undefined;
        if (next?.version === 1 && Array.isArray(next.tide) && Array.isArray(next.works)) {
          snapshot = next;
          supportsUsageUpdates = next.supportsUsageUpdates === true;
          revision = typeof frame.revision === 'number' ? frame.revision : undefined;
        }
        syncUsage();
        const kind = frame.type === 'scheduler_event'
          ? [...pending].find(([, request]) => request.id === frame.requestId)?.[0] : undefined;
        if (kind) {
          clearPending(kind);
          const error = frame.error === 'approval_snapshot_stale_or_truncated' || frame.error === 'step_not_waiting_approval'
            ? 'This request changed or expired. Review the current task before answering.'
            : frame.error === 'budget_limit_reached' ? 'The token limit has been reached. Check the budget before continuing.'
            : frame.error === 'review_not_queued' ? 'This review is no longer queued'
            : frame.error === 'billing_choice_changed' ? 'The billing choice changed. Check the latest account before resuming.'
              : 'The scheduler could not complete the update';
          if (kind === 'action' || (!pending.has('action') && frame.ok !== true)) status.textContent = frame.ok === true ? '' : error;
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
  refresh.onclick = () => send({
    type: 'scheduler_tide_refresh', engines: [...quotaEngines], ...(supportsUsageUpdates ? { concurrent: true } : {}),
  });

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
