import { isAcpEngine, usesAgentChannel } from "../../../packages/bridge/cc-bridge/src/selfhost/agent-engines.js";
import { AgentClient, ENGINES, ENGINE_LABELS as LABELS, validatePairing, type Pairing, type Engine, type ConnectionState } from './client.js';
import { unbase64, type Frame } from './crypto.js';
import { historyMessages, messageText, receiptState, type Message, type Media } from './model.js';
import { GrokProjection } from './grok.js';
import { GrokControls, grokOnceOption } from './grok-controls.js';
import { appendCodexControls } from './codex.js';
import { CodexLiveProjection } from './codex-live.js';
import { CodexControl } from './codex-control.js';
import { cursorContent, cursorMessages, cursorControl, cursorControlResult, type CursorControlAction } from './cursor.js';
import { CursorReplayWindow } from './cursor-replay.js';
import { bindSessionRowIdentity, sessionRowIdentity } from './session-identity.js';
import * as storage from './storage.js';
import { HistoryWindow, HistoryBudget, historyFailureMessage, captureHistoryAnchor, restoreHistoryAnchor } from './history.js';
import { refusalMessage, sessionCapabilities, type CapabilityState } from './session-capabilities.js';
import { NativeControlState, type NativeControlIdentity } from './native-control-state.js';
import { mountSchedulerPanel } from './scheduler-panel.js';

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing interface element: ${id}`);
  return value as T;
}
function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const value = document.createElement(tag);
  if (text !== undefined) value.textContent = text;
  if (className) value.className = className;
  return value;
}
let pairing: Pairing | undefined;
const schedulerPanel = mountSchedulerPanel();
let pairingIntent = 0;
let workspaceGeneration = 0;
let engine: Engine = 'codex';
let client: AgentClient | undefined;
let state: ConnectionState = 'offline';
const codexControl = new CodexControl();
const grokControls = new GrokControls();
const nativeControl = new NativeControlState();
let nativeConnection = '';
const computerSources = new Map<Engine, string>();
const executionRestrictions = new Map<Engine, string>();
const acceptedCodexContinuations = new Set<string>();
const codexSubmissions = new Map<string, { connection: string; identity: string }>();
let approvalSupport: CapabilityState = 'unknown';
let sessions: Frame[] = [];
let selected: Frame | undefined;
let messages: Message[] = [];
let pending = new Map<string, Message>();
let approvals = new Map<string, Frame>();
let approvalSending = new Set<string>();
type ImageAttachment = { name: string; file?: File; marker?: string; uploading: boolean; error?: string; attempt: number };
type AttachmentDraft = { items: ImageAttachment[] };
let attachmentDraft: AttachmentDraft = { items: [] };
let terminalId = '';
let terminalReady = false;
let terminalOpening = false;
let terminalRefusal = '';
let sendBusy = false;
let creatingSession: string | undefined;
let creationReceiptReceived = false;
let terminalText = '';
let firstTurn: { request: string; text: string; cwd: string } | undefined;
let viewGeneration = 0;
let readRequest = '';
const historyWindows = new Map<string, HistoryWindow>();
const historyBudget = new HistoryBudget();
function currentHistory(): HistoryWindow | undefined {
  if (!selected) return;
  const key = viewKey(selected.sessionId); let history = historyWindows.get(key);
  if (!history) { history = new HistoryWindow(engine, historyBudget); historyWindows.set(key, history); }
  return history;
}
function renderHistoryControls(): void {
  const history = currentHistory(); const button = element<HTMLButtonElement>('load-earlier');
  button.hidden = !history?.hasOlder; button.disabled = Boolean(history?.busy) || !client?.canSend;
  button.textContent = history?.busy ? 'Loading earlier records…' : 'Load earlier records';
  element('history-status').textContent = history?.loaded && !history.hasOlder ? history.atBeginning ? 'Beginning of available history' : 'Earlier records are not available from this history source' : '';
}
type CursorHistoryRead = { requestIds: Set<string>; sequence: number; messages: Message[]; streaming?: Message; bytes: number; events: number; exceeded: boolean };
const cursorHistoryReads = new Map<string, CursorHistoryRead>();
const cursorReplay = new CursorReplayWindow();
const cursorReadRequests = new Map<string, { sessionId: string; sequence: number }>();
let cursorReadSequence = 0;
const CURSOR_HISTORY_TOO_LARGE = 'Cursor history exceeds the browser read limit. Your previous messages are kept.';
function selectedCursorReplay(): CursorHistoryRead | undefined { return engine === 'cursor' && selected ? cursorHistoryReads.get(String(selected.sessionId)) : undefined; }
const imageUrls = new Map<string, string>();
function clearImages(): void { for (const url of imageUrls.values()) URL.revokeObjectURL(url); imageUrls.clear(); }
function renderImage(media: Media): HTMLElement {
  const holder = node('div'); const source = media.thumbUrl ?? media.url ?? '';
  const cached = imageUrls.get(source);
  if (cached) { const image = node('img'); image.src = cached; image.alt = media.filename ?? 'Conversation image'; image.className = 'conversation-image'; holder.append(image); return holder; }
  const button = node('button', `View ${media.filename ?? 'image'}`); button.type = 'button';
  button.onclick = () => {
    if (!client || !selected) return;
    const current = client; const sessionId = String(selected.sessionId); const generation = viewGeneration; button.disabled = true; button.textContent = 'Decrypting image…';
    void current.readImage(media, sessionId).then(blob => {
      if (generation !== viewGeneration || current !== client) return;
      if (imageUrls.size >= 16) { const first = imageUrls.keys().next().value!; URL.revokeObjectURL(imageUrls.get(first)!); imageUrls.delete(first); }
      imageUrls.set(source, URL.createObjectURL(blob)); renderMessages();
    }).catch(error => { if (generation !== viewGeneration || current !== client) return; button.disabled = false; button.textContent = 'Retry image'; report(error); });
  }; holder.append(button); return holder;
}
let streaming: Message | undefined;
let grokProjection = new GrokProjection();
let codexProjection = new CodexLiveProjection();
const draft = element<HTMLTextAreaElement>('draft');
type ConversationView = { selected: Frame; messages: Message[]; pending: Map<string, Message>; attachments: AttachmentDraft; draft: string; terminalId: string; terminalText: string; terminalReady: boolean; creatingSession?: string; creationReceiptReceived: boolean; grokProjection: GrokProjection; codexProjection: CodexLiveProjection };
const views = new Map<string, ConversationView>();
const engineViews = new Map<Engine, { selected?: Frame; sessions: Frame[] }>();
type ConversationControls = { approvals: Map<string, Frame>; sending: Set<string> };
const controlsByView = new Map<string, ConversationControls>();
function viewKey(id: unknown): string { return JSON.stringify([engine, id]); }
function controlsFor(id: string): ConversationControls {
  const key = viewKey(id); let controls = controlsByView.get(key);
  if (!controls) { controls = { approvals: new Map(), sending: new Set() }; controlsByView.set(key, controls); }
  return controls;
}
function bindControls(): void {
  const controls = selected ? controlsFor(String(selected.sessionId)) : { approvals: new Map<string, Frame>(), sending: new Set<string>() };
  approvals = controls.approvals; approvalSending = controls.sending;
}
function promoteSavedView(oldId: string, canonicalId: string, updates: Frame = {}): void {
  if (oldId === canonicalId) return;
  const oldKey = viewKey(oldId); const newKey = viewKey(canonicalId); const saved = views.get(oldKey);
  if (saved) {
    saved.selected = { ...saved.selected, ...updates, sessionId: canonicalId }; saved.creatingSession = undefined;
    views.delete(oldKey); views.set(newKey, saved);
  }
  const controls = controlsByView.get(oldKey);
  if (controls) {
    const target = controlsFor(canonicalId);
    for (const [id, frame] of controls.approvals) target.approvals.set(id, { ...frame, sessionId: canonicalId });
    for (const id of controls.sending) target.sending.add(id);
    controlsByView.delete(oldKey);
  }
}
function saveView(): void {
  if (selected) views.set(viewKey(selected.sessionId), { selected, messages, pending, attachments: attachmentDraft, draft: draft.value, terminalId, terminalText, terminalReady, creatingSession, creationReceiptReceived, grokProjection, codexProjection });
  engineViews.set(engine, { selected, sessions });
}
function restoreView(row?: Frame): void {
  const saved = row ? views.get(viewKey(row.sessionId)) : undefined;
  creatingSession = saved?.creatingSession; grokProjection = saved?.grokProjection ?? new GrokProjection();
  creationReceiptReceived = saved?.creationReceiptReceived ?? false;
  codexProjection = saved?.codexProjection ?? new CodexLiveProjection(saved?.messages);
  selected = row; messages = saved?.messages ?? []; pending = saved?.pending ?? new Map();
  attachmentDraft = saved?.attachments ?? { items: [] }; draft.value = saved?.draft ?? '';
  terminalId = saved?.terminalId ?? ''; terminalText = saved?.terminalText ?? ''; terminalReady = saved?.terminalReady ?? false;
  terminalOpening = false; bindControls(); streaming = undefined; readRequest = '';
  renderAttachments();
  element('terminal-output').textContent = terminalText; element('terminal-panel').hidden = !terminalId;
  element('title').textContent = String(row?.title ?? row?.summary ?? 'Choose a conversation');
  renderControlStatus();
}
function connectionLost(): void {
  nativeConnection = crypto.randomUUID(); nativeControl.connectionChanged(nativeConnection);
  acceptedCodexContinuations.clear(); codexSubmissions.clear();
  currentHistory()?.cancel();
  if (engine === 'codex') { codexControl.invalidate(); renderCodexControl(); }
  if (usesAgentChannel(engine)) grokControls.clear();
  // The native producer may continue while disconnected. Keep its quarantine
  // until its receipt or a later request-bound snapshot proves it has ended.
  readRequest = '';
  for (const message of [...messages, ...pending.values()]) if (message.state === 'sending' || message.state === 'received') message.state = 'unknown';
  terminalReady = terminalOpening = false; firstTurn = undefined; approvals.clear(); approvalSending.clear();
  for (const [key, controls] of controlsByView) if (key.startsWith(`["${engine}",`)) { controls.approvals.clear(); controls.sending.clear(); }
  for (const [key, view] of views) if (key.startsWith(`["${engine}",`)) { view.terminalReady = false; for (const message of [...view.messages, ...view.pending.values()]) if (message.state === 'sending' || message.state === 'received') message.state = 'unknown'; }
  renderMessages(); renderApprovals(); renderControlStatus();
}

function resetWorkspace(): void {
  client?.stop(); client = undefined; viewGeneration++; workspaceGeneration++;
  cursorReplay.clear(); historyWindows.clear(); historyBudget.clear();
  codexControl.clear();
  nativeControl.clear(); computerSources.clear(); executionRestrictions.clear(); acceptedCodexContinuations.clear(); codexSubmissions.clear(); approvalSupport = 'unknown'; nativeConnection = '';
  grokControls.clear();
  clearImages(); views.clear(); engineViews.clear(); controlsByView.clear(); selected = undefined; sessions = []; messages = []; pending = new Map(); approvals.clear(); approvalSending.clear();
  attachmentDraft = { items: [] }; terminalId = terminalText = ''; terminalReady = terminalOpening = false;
  creationReceiptReceived = false;
  firstTurn = undefined; creatingSession = undefined; streaming = undefined; grokProjection = new GrokProjection(); codexProjection = new CodexLiveProjection(); draft.value = ''; readRequest = ''; cursorHistoryReads.clear(); cursorReadRequests.clear(); cursorReadSequence = 0;
  // Pairing storage is asynchronous. Erase the previous grant's rendered
  // content now, before that await can leave stale visible or hidden DOM.
  state = 'offline'; sendBusy = false; restoreView();
  element('connection').textContent = 'Disconnected'; notice('');
  element('engine-label').textContent = 'AGENT CONTROL'; element('engines').replaceChildren();
  element<HTMLInputElement>('search').value = '';
  element<HTMLInputElement>('pairing-file').value = ''; element<HTMLInputElement>('image-file').value = '';
  element<HTMLFormElement>('terminal-form').reset(); element<HTMLFormElement>('create-form').reset();
  element<HTMLDialogElement>('create-dialog').close();
  element('create-form').querySelector<HTMLButtonElement>('.primary')!.disabled = false;
  element('create-error').textContent = ''; element('pairing-error').textContent = ''; element('send-status').textContent = '';
  document.body.classList.remove('reading');
  renderSessions(); renderMessages(); renderApprovals(); updateControls();
}
function notice(message: string): void {
  element('notice').textContent = message;
  element('notice').hidden = !message;
}
function report(error: unknown): void { notice(error instanceof Error ? error.message : 'The operation could not be completed.'); }
function executionNotice(): string {
  return executionRestrictions.has(engine)
    ? `You can view ${LABELS[engine]} history here. Create and continue conversations in ${LABELS[engine]} on your computer.` : '';
}
function observeExecutionCapability(frame: Frame): void {
  const before = executionRestrictions.get(engine);
  if (frame.executionAvailable === false) {
    executionRestrictions.set(engine, typeof frame.executionUnavailableCode === 'string' ? frame.executionUnavailableCode : 'execution_unavailable');
  }
  // Hello and an empty catalog do not establish an authenticated positive
  // execution capability. They may conservatively restrict controls, never
  // lift an existing restriction. Pairing reset clears the account-scoped UI.
  if (before !== executionRestrictions.get(engine)) { renderApprovals(); updateControls(); }
}
function reportForCurrentView(): (error: unknown) => void {
  const generation = viewGeneration; const current = client;
  return error => { if (generation === viewGeneration && current === client) report(error); };
}
function updateControls(): void {
  const ready = Boolean(client?.canSend && selected && !creatingSession);
  const capabilities = currentCapabilities();
  const identity = nativeIdentity(selected);
  draft.disabled = !selected; draft.readOnly = Boolean(firstTurn);
  element<HTMLButtonElement>('send').disabled = !ready || capabilities.continue.blocksAction || sendBusy || Boolean(firstTurn) || Boolean(selectedCursorReplay()) || Boolean(attachmentBlockReason());
  element<HTMLInputElement>('image-file').disabled = !ready || capabilities.continue.blocksAction || sendBusy || Boolean(firstTurn);
  element<HTMLInputElement>('terminal-input').disabled = !ready || capabilities.continue.blocksAction;
  element<HTMLButtonElement>('stop').disabled = !ready || capabilities.stop.blocksAction || (engine === 'codex' && codexControl.pending(String(selected?.sessionId))) || (identity ? nativeControl.view(identity).stopBlocked : engine !== 'codex');
  element<HTMLButtonElement>('new-session').disabled = !client?.canSend || executionRestrictions.has(engine) || sendBusy || Boolean(firstTurn);
  element('engine-execution-status').textContent = executionNotice();
  element('engine-execution-status').hidden = !executionRestrictions.has(engine);
  element('connection-dot').className = `dot ${state === 'ready' ? 'ready' : ''}`;
  element('conversation-connection').textContent = element('connection').textContent;
  renderCapabilities(capabilities);
}
function nativeIdentity(row?: Frame): NativeControlIdentity | undefined {
  if (engine === 'codex' || !row) return;
  const identity = sessionRowIdentity(engine, row, computerSources.get(engine));
  return identity && { ...identity, engine };
}
function currentCapabilities(): ReturnType<typeof sessionCapabilities> {
  const identity = selected ? sessionRowIdentity(engine, selected, computerSources.get(engine)) : undefined;
  const controlIdentity = nativeIdentity(selected);
  const capabilities = sessionCapabilities({ engine, session: selected, history: currentHistory()?.loaded ? 'readable' : 'unknown',
    approvals: [...approvals.values()], approvalSupport, terminalReady, codexStopTarget: selected ? codexControl.target(String(selected.sessionId)) : undefined,
    claudeStopTarget: engine === 'cc' && controlIdentity ? nativeControl.view(controlIdentity).nativeTurnId : undefined,
    continuationAccepted: engine === 'codex' && Boolean(identity && acceptedCodexContinuations.has(JSON.stringify(identity))) });
  if (executionRestrictions.has(engine)) {
    for (const key of ['continue', 'approve', 'stop'] as const) capabilities[key] = {
      state: 'local', blocksAction: true, reason: `${LABELS[engine]} execution is not available in this independent client.`,
      nextStep: `Continue in ${LABELS[engine]} on your computer. Your history and draft are kept here.`,
    };
  }
  return capabilities;
}
function renderCapabilities(capabilities = currentCapabilities()): void {
  const panel = element<HTMLDetailsElement>('session-capabilities'); panel.hidden = !selected;
  const target = element('capability-details'); target.replaceChildren();
  const labels = { read: 'History', continue: 'Continue', approve: 'Respond', stop: 'Stop' };
  const summaries: string[] = [];
  for (const key of ['read', 'continue', 'approve', 'stop'] as const) {
    const capability = capabilities[key];
    const state = capability.state === 'supported' ? 'Available here' : capability.state === 'local' ? 'On your computer' : 'Not yet confirmed';
    summaries.push(`${labels[key]}: ${state}`);
    const row = node('div', undefined, 'capability'); row.dataset.capability = key; row.dataset.state = capability.state;
    row.append(node('strong', `${labels[key]} · ${state}`), node('p', capability.reason + ' ' + capability.nextStep)); target.append(row);
  }
  // A conversation that cannot continue here says what to do without being opened.
  element('capability-summary').textContent = `${summaries[0]} · ${capabilities.continue.blocksAction ? capabilities.continue.nextStep : summaries[1]}`;
}
function renderControlStatus(fallback = ''): void {
  if (engine === 'codex') { renderCodexControl(); return; }
  const identity = nativeIdentity(selected);
  element('send-status').textContent = identity ? nativeControl.view(identity).text || fallback : fallback;
}
function renderCodexControl(): void {
  if (engine === 'codex') element('send-status').textContent = selected ? codexControl.status(String(selected.sessionId)) : '';
}
function renderEngines(): void {
  const target = element('engines'); target.replaceChildren();
  for (const option of ENGINES.filter(value => pairing?.web.bridges[value])) {
    const button = node('button', LABELS[option]); button.type = 'button';
    button.setAttribute('aria-pressed', String(engine === option));
    button.onclick = () => { if (option !== engine) void connect(option); };
    target.append(button);
  }
}
function renderSessions(): void {
  const target = element('sessions'); target.replaceChildren();
  const filter = element<HTMLInputElement>('search').value.trim().toLowerCase();
  const matching = sessions.filter(row => `${row.title ?? ''} ${row.summary ?? ''} ${row.cwd ?? row.projectPath ?? ''}`.toLowerCase().includes(filter));
  if (!matching.length) target.append(node('p', state === 'ready' ? 'No conversations yet.' : 'Waiting for your computer…', 'fine'));
  for (const row of matching) {
    const button = node('button', undefined, 'session'); button.type = 'button';
    bindSessionRowIdentity(button, sessionRowIdentity(engine, row, client?.canSend ? client.machineId : undefined));
    button.setAttribute('aria-current', String(row.sessionId === selected?.sessionId));
    button.append(node('strong', messageText(row.title) || messageText(row.summary).slice(0, 80) || 'Untitled conversation'));
    button.append(node('small', messageText(row.cwd ?? row.projectPath) || 'On your computer'));
    button.onclick = () => void select(row);
    target.append(button);
  }
}
function renderMessages(preservePosition = false, preservedAnchor?: ReturnType<typeof captureHistoryAnchor>): void {
  const anchor = preservedAnchor ?? (preservePosition ? captureHistoryAnchor(element('messages')) : undefined);
  renderHistoryControls();
  renderCapabilities();
  const target = element('messages');
  const atEnd = target.scrollHeight - target.scrollTop - target.clientHeight < 90;
  target.replaceChildren();
  if (!messages.length) {
    const empty = node('div', undefined, 'empty'); empty.append(node('h2', selected ? 'No messages loaded.' : 'Your work stays on your computer.'), node('p', selected ? 'Refresh to read this conversation from your computer.' : 'Choose a conversation to continue.')); target.append(empty);
  }
  // Structural Claude Code records (an empty tool result, a task update) have nothing to read here.
  for (const message of messages) {
    if (!message.text && !message.media?.length) continue;
    const item = node('article', undefined, `message ${message.role === 'user' ? 'user' : /tool/.test(message.role) ? 'tool' : ''} ${message.state ? 'pending' : ''}`);
    item.dataset.messageId = message.id;
    item.append(node('span', message.role === 'user' ? 'You' : /tool/.test(message.role) ? 'Tool' : LABELS[engine], 'message-label'));
    item.append(node('div', message.text));
    for (const media of message.media ?? []) item.append(renderImage(media));
    if (message.state) item.append(node('small', ({ sending: 'Sending…', received: 'Received by agent', refused: 'Not accepted', unknown: 'Result unknown — refresh before sending again', completed: 'Completed' } as Record<string, string>)[message.state] ?? message.state, 'message-label'));
    target.append(item);
  }
  const receipts = [...pending.values()].filter(message => !messages.some(row => row.id === message.id));
  if (receipts.length) {
    const detail = node('details', undefined, 'send-receipts'); detail.append(node('summary', `Recent send receipts (${receipts.length})`));
    detail.append(node('p', 'These receipts describe your sends. The conversation above is read from your computer.'));
    for (const receipt of receipts) {
      const row = node('div', undefined, 'receipt');
      row.append(node('strong', receipt.state === 'received' ? 'Received by agent' : receipt.state === 'refused' ? 'Not accepted' : receipt.state === 'sending' ? 'Sending…' : 'Result unknown — check the conversation before sending again'));
      row.append(node('p', receipt.text)); detail.append(row);
    }
    target.append(detail);
  }
  if (anchor) restoreHistoryAnchor(target, anchor);
  else if (atEnd && !preservePosition) target.scrollTop = target.scrollHeight;
}
async function connect(nextEngine: Engine): Promise<void> {
  if (!pairing) return;
  connectionLost(); saveView(); clearImages(); client?.stop(); viewGeneration++; engine = nextEngine;
  const saved = engineViews.get(engine); sessions = saved?.sessions ?? []; restoreView(saved?.selected);
  renderEngines(); renderSessions(); renderMessages(); renderApprovals();
  element('engine-label').textContent = LABELS[engine].toUpperCase();
  const nextClient = new AgentClient(pairing, engine, {
    state: (next, detail) => {
      if (client !== nextClient) return;
      if (next === 'connecting' && state === 'error' && element('notice').textContent === element('connection').textContent) notice('');
      // A snapshot can precede the authenticated sequence handshake. Publish
      // its fallback computer identity when readiness changes, even if no
      // further snapshot arrives. Other client callbacks cannot enter here.
      if (next === 'ready' && nextClient.canSend) computerSources.set(engine, nextClient.machineId);
      // Every snapshot republishes readiness. Keep an in-progress approval
      // form unless readiness changes; route restrictions redraw it below.
      const repeatedReady = state === 'ready' && next === 'ready';
      state = next; element('connection').textContent = detail; renderSessions(); updateControls();
      if (!repeatedReady) renderApprovals();
      if (next === 'ready' && !repeatedReady && waitingForReadableConnection && selected && nextClient.canSend) {
        waitingForReadableConnection = false;
        void refresh().catch(report);
      }
      if (next === 'error') notice(detail);
    },
    unknown: () => { if (client === nextClient) connectionLost(); },
    frame: async frame => { if (client === nextClient) await receive(frame); },
  }, cursorReplay);
  client = nextClient; updateControls(); await client.start();
}
let waitingForReadableConnection = false;
async function select(row: Frame): Promise<void> {
  currentHistory()?.cancel();
  const oldSession = selected?.sessionId;
  const selectedClient = client; const selectedEngine = engine;
  firstTurn = undefined;
  if (engine === 'codex') {
    if (typeof oldSession === 'string') codexControl.invalidate(oldSession);
    codexControl.invalidate(String(row.sessionId));
  }
  // Change the visible conversation before any queued transport work. A send
  // may be waiting for encryption; typing after this click belongs to the new
  // view even while the previous subscription is still being released.
  saveView(); clearImages(); viewGeneration++; restoreView(row);
  const generation = viewGeneration;
  const isCurrent = () => viewGeneration === generation && client === selectedClient && engine === selectedEngine && selected?.sessionId === row.sessionId;
  document.body.classList.add('reading');
  notice(''); renderSessions(); renderMessages(); renderApprovals(); updateControls();
  if (oldSession && oldSession !== row.sessionId && selectedEngine !== 'cursor' && !usesAgentChannel(selectedEngine) && selectedClient?.canSend) {
    await selectedClient.send({ type: 'cc_unwatch', sessionId: oldSession }, false).catch(() => undefined);
  }
  if (!isCurrent()) return;
  waitingForReadableConnection = !selectedClient?.canSend;
  if (!waitingForReadableConnection) await refresh().catch(error => { if (isCurrent()) report(error); });
}
async function refresh(older = false, passive = false): Promise<void> {
  if (!client?.canSend || !selected) throw new Error('Your computer must be connected to refresh');
  const readingClient = client; const readingEngine = engine; const readingSession = selected;
  if (readingEngine === 'cursor' && cursorReadRequests.size >= 256) throw new Error('Cursor still has unanswered history reads. Wait for your computer to finish them before refreshing again.');
  const history = currentHistory()!;
  const sessionId = String(selected.sessionId); const requestId = crypto.randomUUID();
  const window = history.begin(requestId, messages, older); readRequest = requestId;
  if (readingEngine === 'cursor' && !older) cursorReadRequests.set(requestId, { sessionId, sequence: ++cursorReadSequence });
  updateControls();
  const generation = viewGeneration;
  const isCurrent = () => viewGeneration === generation && client === readingClient && engine === readingEngine && selected?.sessionId === sessionId && readRequest === requestId;
  const anchor = older ? captureHistoryAnchor(element('messages')) : undefined;
  renderHistoryControls(); if (!passive) notice(older ? 'Loading earlier records…' : 'Loading conversation…');
  if (anchor) restoreHistoryAnchor(element('messages'), anchor);
  setTimeout(() => { if (isCurrent() && history.busy) { history.cancel(); notice('The computer has not returned this history. Your current conversation is kept. Try again.'); renderHistoryControls(); } }, 15000);
  try {
    if (readingEngine === 'cursor') {
      await readingClient.send({ type: 'cursor_load_history', sessionId, requestId, sourceDeviceId: readingSession.sourceDeviceId ?? readingClient.machineId, ...window });
    } else if (usesAgentChannel(readingEngine)) {
      await readingClient.send({ type: 'gb_history', sessionId, requestId, ...window });
    } else {
      await readingClient.send({ type: 'cc_get_transcript', sessionId, requestId, ...window }, false);
      if (!older && isCurrent()) await readingClient.send({ type: 'cc_watch', sessionId }, false);
    }
  } catch (error) { if (isCurrent()) { history.cancel(); renderHistoryControls(); throw error; } }
}
function recordEntries(entries: unknown): void {
  const nextCodex = engine === 'codex' ? new CodexLiveProjection() : undefined;
  const loaded = nextCodex ? nextCodex.replaceHistory(entries) : historyMessages(entries);
  if (currentHistory()?.legacyRead(loaded) === false) {
    const error = 'This browser history window is full. Your displayed messages are kept.';
    currentHistory()?.fail(readRequest, error); readRequest = ''; notice(error); renderHistoryControls(); updateControls(); return;
  }
  if (nextCodex) codexProjection = nextCodex;
  messages = loaded;
  // The authoritative transcript owns bubbles. Native IDs differ from send
  // request IDs, so outstanding send evidence stays in a separate receipt list.
  for (const [id, message] of pending) if (message.state === 'completed') pending.delete(id);
  streaming = undefined; readRequest = ''; notice(''); renderMessages();
}

function appendCursorContent(target: Message[], frame: Frame, current?: Message): Message | undefined {
  const part = cursorContent(frame); if (!part) return current;
  if (!part.id) {
    if (!current || current.role !== part.role) { current = { id: crypto.randomUUID(), role: part.role, text: '' }; target.push(current); }
    current.text += part.text;
    return current;
  }
  const existing = target.find(row => row.id === part.id);
  if (existing) { existing.text = part.replace ? part.text : existing.text + part.text; existing.role = part.role; }
  else target.push({ id: part.id, role: part.role, text: part.text });
  return undefined;
}

/** ACP replay contents carry no request ID. The computer serializes producers
 * per session, so keep their quarantine across refresh/view/connection changes
 * until the corresponding completion or a later atomic snapshot arrives. */
function receiveCursorHistory(frame: Frame, payload: Frame): boolean {
  if (frame.type !== 'cursor_event' || typeof frame.sessionId !== 'string') return false;
  const sessionId = frame.sessionId; const active = selected?.sessionId === sessionId;
  const matching = Array.isArray(payload.requestIds) ? payload.requestIds.filter((id): id is string => typeof id === 'string' && cursorReadRequests.get(id)?.sessionId === sessionId) : [];
  if (frame.kind === 'history_reset') {
    if (matching.length) {
      cursorHistoryReads.set(sessionId, { requestIds: new Set(matching), sequence: Math.max(...matching.map(id => cursorReadRequests.get(id)!.sequence)), messages: [], bytes: 2, events: 0, exceeded: false });
      if (active) updateControls();
    }
    return true;
  }
  const staged = cursorHistoryReads.get(sessionId);
  if (frame.kind === 'content' && staged) {
    if (staged.exceeded) return true;
    staged.bytes += new TextEncoder().encode(JSON.stringify(payload)).byteLength + 1;
    staged.events++;
    if (staged.bytes > 1024 * 1024 || staged.events > 10000) {
      staged.exceeded = true; staged.messages = []; staged.streaming = undefined;
      if (active && staged.requestIds.has(readRequest)) notice(CURSOR_HISTORY_TOO_LARGE);
      return true;
    }
    staged.streaming = appendCursorContent(staged.messages, frame, staged.streaming);
    return true;
  }
  if (frame.kind === 'activity' && staged && ['idle', 'completed', 'failed'].includes(String(payload.state))) staged.streaming = undefined;
  if (frame.kind === 'history_reconcile' && Array.isArray(payload.events)) {
    if (matching.length) {
      const completedThrough = Math.max(...matching.map(id => cursorReadRequests.get(id)!.sequence));
      if (staged && staged.sequence <= completedThrough) cursorHistoryReads.delete(sessionId);
      for (const [id, request] of cursorReadRequests) if (request.sessionId === sessionId && request.sequence <= completedThrough) cursorReadRequests.delete(id);
      if (active) updateControls();
    } else if (staged) return true;
    return false;
  }
  if (frame.kind !== 'history_refresh_result') return false;
  const requestId = String(payload.requestId ?? '');
  if (cursorReadRequests.get(requestId)?.sessionId !== sessionId) return true;
  cursorReadRequests.delete(requestId);
  const hasReplay = staged?.requestIds.delete(requestId) === true;
  if (staged?.requestIds.size === 0) cursorHistoryReads.delete(sessionId);
  if (!active || readRequest !== requestId) { if (active) updateControls(); return true; }
  let historyError: string | undefined;
  if (hasReplay && staged!.exceeded) historyError = CURSOR_HISTORY_TOO_LARGE;
  else if (payload.ok === true && hasReplay) recordEntries(staged!.messages);
  else historyError = payload.ok === false ? historyFailureMessage(payload.error)
    : 'Cursor has not returned this conversation. Your previous messages are kept. Refresh again.';
  if (historyError) {
    currentHistory()?.fail(requestId, historyError); readRequest = ''; notice(historyError); renderHistoryControls();
  }
  updateControls();
  return true;
}
/** Approval lifetimes belong to the conversation, including when its view is
 * inactive. Connection/account changes clear these maps before reuse. */
function receiveControl(frame: Frame, payload: Frame): boolean {
  if (typeof frame.sessionId !== 'string') return false;
  const target = controlsFor(frame.sessionId); const active = frame.sessionId === selected?.sessionId;
  let handled = true;
  if (frame.type === 'cursor_event' && ['permission', 'question', 'plan'].includes(String(frame.kind))) {
    const row = sessions.find(row => row.sessionId === frame.sessionId);
    const control = cursorControl(frame, String(row?.capabilityRevision ?? client?.capabilityRevision ?? ''));
    if (!control) throw new Error('Cursor sent an incomplete approval');
    target.approvals.set(control.requestId, frame);
  } else if (frame.type === 'gb_event' && frame.kind === 'control_request') {
    const id = String(payload.promptId ?? ''); if (!id) throw new Error('Grok permission identity is missing');
    const request = grokControls.remember({ type: 'gb_control_request', sessionId: frame.sessionId, promptId: id, title: payload.title, payload: payload.payload });
    if (request) target.approvals.set(id, request);
  } else if (['cc_term_prompt', 'cc_control_request', 'gb_control_request'].includes(String(frame.type))) {
    const id = String(frame.promptId ?? frame.controlRequestId ?? '');
    if (!id) throw new Error('Approval identity is missing');
    const request = frame.type === 'gb_control_request' ? grokControls.remember(frame) : frame;
    if (request) target.approvals.set(id, request);
  } else if (frame.type === 'cc_term_prompt_gone' || frame.type === 'cc_control_cancel' || frame.kind === 'control_resolved') {
    const id = String(frame.promptId ?? frame.controlRequestId ?? payload.promptId ?? '');
    if (frame.type === 'gb_event') {
      target.sending.delete(id);
      if (payload.ok === true) { grokControls.resolve(frame.sessionId, id); target.approvals.delete(id); }
      else if (active) notice(String(payload.reason ?? 'The permission response was not accepted. Review it on your computer.'));
    } else { target.approvals.delete(id); target.sending.delete(id); }
  } else if (frame.kind === 'control_receipt') {
    const id = String(payload.controlRequestId ?? payload.requestId ?? '');
    if (payload.ok === false) {
      target.sending.delete(id);
      if (active) notice(String(payload.status ?? payload.error ?? 'The response was not accepted. Check your computer.'));
    } else if (payload.ok === true || (frame.type === 'cursor_event' && payload.state === 'responded')) {
      target.approvals.delete(id); target.sending.delete(id);
    }
  } else handled = false;
  if (handled && active) renderApprovals();
  return handled;
}
function receiveInactiveReceipt(frame: Frame, payload: Frame): void {
  const request = String(payload.requestId ?? payload.intentId ?? payload.responseId ?? '');
  const create = frame.kind === 'create_turn_receipt';
  const candidates = [frame.sessionId, ...(create ? [payload.provisionalSessionId, payload.intentId] : [])];
  const saved = candidates.filter((id): id is string => typeof id === 'string').map(id => views.get(viewKey(id))).find(view => view?.pending.has(request));
  if (!saved) return;
  const message = saved.pending.get(request)!;
  if (create) saved.creationReceiptReceived = true;
  if (frame.kind === 'send_receipt' || create) message.state = receiptState(message.state ?? 'sending', payload);
  else if (frame.type === 'cursor_event' && frame.kind === 'delivery') {
    message.state = payload.state === 'completed' ? 'completed' : ['acceptedByACP', 'handedOff'].includes(String(payload.state)) ? 'received' : payload.state === 'failedBeforeHandoff' ? 'refused' : payload.state === 'unknown' ? 'unknown' : message.state;
  }
  if (create && typeof payload.canonicalSessionId === 'string') {
    const oldId = String(saved.selected.sessionId); saved.creatingSession = undefined;
    promoteSavedView(oldId, payload.canonicalSessionId, typeof payload.capabilityRevision === 'string' ? { capabilityRevision: payload.capabilityRevision } : {});
  }
}
async function receive(frame: Frame): Promise<void> {
  if (['cc_hello', 'cursor_hello', 'gb_hello'].includes(String(frame.type))) {
    observeExecutionCapability(frame);
    // AgentClient has already validated the hello and resolved accountDeviceId.
    // Remember identity for cached views without treating it as live readiness.
    if (client) computerSources.set(engine, client.machineId);
    acceptedCodexContinuations.clear(); codexSubmissions.clear();
    nativeConnection = crypto.randomUUID(); nativeControl.connectionChanged(nativeConnection);
    renderControlStatus(); updateControls(); return;
  }
  const nativeRow = typeof frame.sessionId === 'string' ? sessions.find(row => row.sessionId === frame.sessionId) ?? { sessionId: frame.sessionId } : undefined;
  const native = nativeIdentity(nativeRow);
  if (native) {
    nativeControl.observe(nativeConnection, native, frame);
    if (frame.sessionId === selected?.sessionId) { renderControlStatus(); updateControls(); }
  }
  if (['cc_snapshot', 'cursor_snapshot', 'gb_snapshot'].includes(String(frame.type))) {
    if (!Array.isArray(frame.sessions)) throw new Error('Invalid conversation snapshot');
    observeExecutionCapability(frame);
    const approvalWasBlocked = currentCapabilities().approve.blocksAction;
    const previousApprovals = new Map(approvals);
    sessions = frame.sessions.filter(row => row && typeof row === 'object' && typeof row.sessionId === 'string');
    if (selected) selected = sessions.find(row => row.sessionId === selected?.sessionId) ?? selected;
    if (usesAgentChannel(engine)) {
      const currentIds = new Set(sessions.map(row => String(row.sessionId)));
      for (const controls of controlsByView.values()) for (const [id, approval] of controls.approvals) {
        if (approval.type === 'gb_control_request' && !currentIds.has(String(approval.sessionId))) controls.approvals.delete(id);
      }
      for (const current of sessions) {
        const controls = controlsFor(String(current.sessionId));
        for (const [id, approval] of controls.approvals) if (approval.type === 'gb_control_request' && id !== current.pendingPromptId) controls.approvals.delete(id);
        if (typeof current.pendingPromptId === 'string' && current.pendingPromptId) {
          const request = grokControls.snapshot(String(current.sessionId), current.pendingPromptId, current.pendingPromptTitle);
          const previous = controls.approvals.get(current.pendingPromptId);
          // Preserve the exact rendered request when a directory only repeats
          // its authenticated details (or the same unavailable placeholder).
          if (request && request !== previous && JSON.stringify(request) !== JSON.stringify(previous)) controls.approvals.set(current.pendingPromptId, request);
        }
      }
    }
    const approvalsChanged = previousApprovals.size !== approvals.size || [...approvals].some(([id, request]) => previousApprovals.get(id) !== request);
    if (approvalsChanged || currentCapabilities().approve.blocksAction !== approvalWasBlocked) renderApprovals();
    renderSessions(); updateControls(); return;
  }
  if (frame.type === 'selfhost_error') { notice(frame.code === 'outcome_unknown' ? 'That operation may already have reached your computer. Refresh before trying again.' : `Server refused the operation: ${String(frame.code ?? 'unknown')}`); return; }
  if (frame.type === 'cc_term_hello') {
    if (creatingSession && frame.termId === `web-${creatingSession}`) { promoteSavedView(creatingSession, String(frame.sessionId)); selected = { ...selected, sessionId: frame.sessionId }; creatingSession = undefined; bindControls(); }
    if (firstTurn && (frame.sessionId === firstTurn.request || frame.termId === `web-${firstTurn.request}`)) {
      const first = firstTurn; firstTurn = undefined;
      selected = { sessionId: frame.sessionId, cwd: first.cwd, title: first.text.slice(0, 70) };
      bindControls();
      const generation = viewGeneration; const receiver = client;
      terminalId = String(frame.termId); terminalReady = true; terminalOpening = false; draft.value = first.text; updateControls(); await submit().catch(reportForCurrentView());
      if (generation !== viewGeneration || receiver !== client) return;
    }
    if (frame.sessionId === selected?.sessionId) { terminalId = String(frame.termId); terminalReady = true; terminalOpening = false; element('terminal-panel').hidden = false; updateControls(); }
    else for (const [key, saved] of views) if (key.startsWith(`["${engine}",`) && saved.creatingSession && frame.termId === `web-${saved.creatingSession}`) {
      const provisional = saved.creatingSession; saved.terminalId = String(frame.termId); saved.terminalReady = true;
      promoteSavedView(provisional, String(frame.sessionId)); break;
    }
    return;
  }
  const payload = frame.payload && typeof frame.payload === 'object' ? frame.payload as Frame : {};
  if (engine === 'codex' && frame.type === 'cc_event' && frame.kind === 'send_receipt' && payload.ok === true && typeof payload.requestId === 'string') {
    const identity = sessionRowIdentity(engine, frame, computerSources.get(engine));
    const submitted = codexSubmissions.get(payload.requestId);
    if (submitted?.connection === nativeConnection && identity && submitted.identity === JSON.stringify(identity) && acceptedCodexContinuations.size < 256) {
      codexSubmissions.delete(payload.requestId);
      acceptedCodexContinuations.add(JSON.stringify(identity)); renderCapabilities();
    }
  }
  if (engine === 'codex' && frame.type === 'cc_event' && typeof frame.sessionId === 'string') {
    if (frame.kind === 'codex_observation' || frame.kind === 'interrupt_receipt') {
      if (frame.kind === 'codex_observation') codexControl.observe(frame.sessionId, payload);
      else codexControl.receipt(frame.sessionId, payload);
      if (frame.sessionId === selected?.sessionId) { renderCodexControl(); updateControls(); }
      return;
    }
    // Turn boundary hints and historical completions do not supersede the
    // current observer's stop target or a matching interrupt receipt.
    if (['term_turn', 'turn_completed', 'done', 'turn_ended'].includes(String(frame.kind))) {
      if (frame.sessionId === selected?.sessionId) codexProjection.apply(frame);
      return;
    }
  }
  if (receiveCursorHistory(frame, payload)) return;
  if (receiveControl(frame, payload)) return;
  if (usesAgentChannel(engine) && frame.kind === 'send_receipt' && creatingSession && payload.requestId === creatingSession) {
    creationReceiptReceived = true;
    const first = firstTurn; firstTurn = undefined;
    if (payload.ok !== true || typeof payload.sessionId !== 'string') { notice(String(payload.error ?? 'Could not create conversation. Your first message is kept as a draft.')); updateControls(); return; }
    creatingSession = undefined;
    const generation = viewGeneration;
    selected = { ...selected, sessionId: payload.sessionId };
    bindControls();
    if (first) draft.value = first.text;
    updateControls(); await refresh().catch(reportForCurrentView()); if (viewGeneration !== generation) return;
    if (first) await submit().catch(reportForCurrentView()); return;
  }
  const selectedIdBeforeReceipt = selected?.sessionId;
  const appliesToSelected = frame.sessionId === selectedIdBeforeReceipt || (frame.kind === 'create_turn_receipt' && (payload.provisionalSessionId === selectedIdBeforeReceipt || payload.intentId === selectedIdBeforeReceipt));
  if (frame.kind === 'create_turn_receipt' && appliesToSelected) creationReceiptReceived = true;
  if (frame.kind === 'create_turn_receipt' && selected &&
      (payload.provisionalSessionId === selected.sessionId || payload.intentId === selected.sessionId) && typeof payload.canonicalSessionId === 'string') {
    promoteSavedView(String(selected.sessionId), payload.canonicalSessionId);
    // Native session creation and first-turn acknowledgement are separate.
    // Keep a failed/unknown send receipt, but never save its provisional
    // creation lock under the now-confirmed canonical conversation.
    creatingSession = undefined;
    selected = { ...selected, sessionId: payload.canonicalSessionId, ...(typeof payload.capabilityRevision === 'string' ? { capabilityRevision: payload.capabilityRevision } : {}) }; bindControls();
    const canonical = nativeIdentity(selected);
    if (canonical && typeof payload.intentId === 'string' && pending.has(payload.intentId)) nativeControl.trackSend(nativeConnection, canonical, payload.intentId);
  }
  if (frame.type === 'cc_term_bye' && frame.termId === terminalId) { terminalReady = terminalOpening = false; terminalId = ''; notice((terminalRefusal || 'Conversation terminal closed.') + ' Your draft is kept.'); terminalRefusal = ''; updateControls(); return; }
  if (!appliesToSelected) {
    receiveInactiveReceipt(frame, payload);
    if (usesAgentChannel(engine) && frame.kind === 'send_receipt' && typeof payload.requestId === 'string' && typeof payload.sessionId === 'string' && payload.ok === true) {
      const saved = views.get(viewKey(payload.requestId));
      if (saved?.creatingSession === payload.requestId) promoteSavedView(payload.requestId, payload.sessionId);
    }
    return;
  }
  const historyFrame = frame.type === 'cc_transcript_result' || (frame.type === 'cursor_event' && ['history_reconcile', 'history_page'].includes(String(frame.kind))) || (frame.type === 'gb_event' && frame.kind === 'history_snapshot');
  if (historyFrame) {
    const result = currentHistory()?.accept(frame, messages);
    if (result) {
      if (result.messages) {
        const anchor = result.older ? captureHistoryAnchor(element('messages')) : undefined;
        messages = result.messages;
        if (engine === 'codex') codexProjection.adoptHistory(messages);
        if (usesAgentChannel(engine)) grokProjection.adoptHistory(messages, result.older ? undefined : payload.source);
        readRequest = ''; notice(result.error ?? ''); renderMessages(result.older, anchor); updateControls();
      } else { readRequest = ''; notice(result.error ?? 'Could not read history. Your current conversation is kept.'); renderHistoryControls(); }
      return;
    }
    // Unbound live Desktop reconcile is a separate native observation. It
    // must not replace an active request-bound refresh or an older page.
    if (frame.type !== 'cursor_event' || frame.kind !== 'history_reconcile' || payload.requestIds !== undefined || currentHistory()?.busy) return;
  }
  if (frame.type === 'cursor_event' && frame.kind === 'request_error' && typeof payload.requestId === 'string') {
    const failure = currentHistory()?.fail(payload.requestId, historyFailureMessage(payload.error));
    if (failure) { readRequest = ''; notice(failure.error!); renderHistoryControls(); return; }
  }
  if (frame.type === 'cursor_event') {
    if (frame.kind === 'history_reconcile') {
      // A self-hosted native-history read is one completed, request-bound
      // snapshot. Delayed reads cannot replace a newer view or refresh.
      if (payload.requestIds !== undefined && (!Array.isArray(payload.requestIds) || !readRequest || !payload.requestIds.includes(readRequest))) return;
      if (!Array.isArray(payload.events) || (payload.source === 'bridge_native_events' && !Array.isArray(payload.requestIds))) {
        notice('Cursor could not return a complete conversation. Your previous messages are kept.'); return;
      }
      recordEntries(cursorMessages(payload.events)); updateControls(); return;
    }
    if (frame.kind === 'history_page') {
      const earlier = cursorMessages(payload.events); messages = [...earlier, ...messages.filter(row => !earlier.some(item => item.id === row.id))]; renderMessages(); return;
    }
    if (frame.kind === 'content') {
      const part = cursorContent(frame); if (!part) return;
      if (part.role === 'user') messages = messages.filter(message => !pending.has(message.id));
      streaming = appendCursorContent(messages, frame, streaming); renderMessages();
      return;
    }
    if (frame.kind === 'activity') {
      if (['idle', 'completed', 'failed'].includes(String(payload.state))) streaming = undefined;
      renderControlStatus(payload.state === 'failed' ? 'Cursor stopped with an error' : payload.state === 'working' ? 'Working…' : payload.state === 'needs_input' ? 'Waiting for your response' : '');
      return;
    }
    if (frame.kind === 'delivery') {
      if (['completed', 'failedBeforeHandoff', 'unknown'].includes(String(payload.state))) streaming = undefined;
      const message = pending.get(String(payload.intentId));
      if (message) message.state = payload.state === 'completed' ? 'completed' : ['acceptedByACP', 'handedOff'].includes(String(payload.state)) ? 'received' : payload.state === 'failedBeforeHandoff' ? 'refused' : payload.state === 'unknown' ? 'unknown' : message.state;
      renderMessages(); return;
    }
    if (frame.kind === 'request_error') { notice(refusalMessage(payload.error) ?? String(payload.error ?? 'Cursor refused the request')); return; }
  }
  if (frame.type === 'cc_transcript_result') {
    if (frame.requestId !== readRequest) return;
    if (frame.error || frame.notFound) { readRequest = ''; notice(frame.notFound ? 'This conversation is no longer available on the computer.' : `Could not read conversation: ${String(frame.error)}`); return; }
    recordEntries(frame.entries); return;
  }
  if (frame.type === 'cc_term_output') {
    terminalId = String(frame.termId); const output = new TextDecoder().decode(unbase64(String(frame.data)));
    // Text-only view: do not interpret terminal control/OSC sequences as HTML,
    // clipboard commands or URLs. Bounded history protects mobile browsers.
    terminalText = (terminalText + output.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g, '')).slice(-120000);
    element('terminal-output').textContent = terminalText; element('terminal-panel').hidden = false; return;
  }
  if (usesAgentChannel(engine)) {
    if (frame.kind === 'history_snapshot' && payload.requestId !== readRequest) return;
    if (grokProjection.apply(frame)) {
      messages = grokProjection.messages;
      if (frame.kind === 'history_snapshot') { readRequest = ''; notice(grokProjection.historyError); }
      if (grokProjection.needsMediaRefresh && !grokProjection.historyError) notice('New images are available. Refresh this conversation to load them.');
      if (grokProjection.activity.active === false) {
        streaming = undefined; renderControlStatus();
        const request = grokProjection.activity.requestId; const message = request ? pending.get(request) : undefined;
        if (message && grokProjection.activity.outcome === 'completed') message.state = 'completed';
      }
      renderMessages(); return;
    }
  }
  if (engine === 'codex' && codexProjection.apply(frame)) { messages = codexProjection.messages; renderMessages(); return; }
  if (frame.kind === 'history_snapshot' || frame.kind === 'history' || frame.kind === 'transcript') { recordEntries(payload.entries ?? payload.turns ?? payload.messages ?? payload); return; }
  if (frame.kind === 'transcript_append') {
    const fresh = historyMessages(payload.entries);
    for (const message of fresh) { const index = messages.findIndex(row => row.id === message.id); if (index >= 0) messages[index] = message; else messages.push(message); }
    renderMessages(); return;
  }
  if (frame.kind === 'send_receipt' || frame.kind === 'create_turn_receipt') {
    const request = String(payload.requestId ?? payload.intentId ?? payload.responseId ?? '');
    const message = pending.get(request);
    const outcome = receiptState(message?.state ?? 'sending', payload);
    if (message) message.state = outcome;
    if (frame.kind === 'create_turn_receipt' && (payload.ok === true || typeof payload.canonicalSessionId === 'string')) { creatingSession = undefined; updateControls(); }
    if (payload.ok === false && outcome !== 'completed') notice(outcome === 'unknown'
      ? `The computer has not confirmed this action: ${String(payload.error ?? 'result unknown')}. Refresh the conversation before sending again.`
      : refusalMessage(payload.error) ?? `The computer refused this action: ${String(payload.error ?? 'not accepted')}`);
    if (typeof payload.canonicalSessionId === 'string' && selected) selected = { ...selected, sessionId: payload.canonicalSessionId };
    renderMessages();
    if (frame.kind === 'create_turn_receipt' && payload.ok === true && typeof payload.canonicalSessionId === 'string') await refresh().catch(reportForCurrentView());
    return;
  }
  if (frame.kind === 'result_error' || frame.kind === 'auth_expired') {
    streaming = undefined;
    const reason = frame.kind === 'auth_expired' ? 'Sign in to your agent on the computer, then refresh this conversation.' : messageText(payload.errors) || 'The agent could not finish this turn.';
    if (terminalOpening) terminalRefusal = reason;
    notice(reason);
    return;
  }
  if (frame.kind === 'assistant') {
    const id = String(payload.uuid ?? crypto.randomUUID()) + ':' + String(payload.index ?? 0);
    const existing = messages.find(row => row.id === id) ?? (streaming?.role === 'assistant' ? streaming : undefined);
    if (existing) { existing.id = id; existing.text = messageText(payload.text); }
    else messages.push({ id, role: 'assistant', text: messageText(payload.text) });
    streaming = undefined; renderMessages(); return;
  }
  if (frame.kind === 'tool_result') {
    const id = `tool:${String(payload.tool_use_id)}`; const existing = messages.find(row => row.id === id);
    const result = messageText(payload.content) || JSON.stringify(payload.content ?? '');
    if (existing) existing.text += '\n' + result;
    else messages.push({ id, role: 'tool', text: result });
    renderMessages(); return;
  }
  if (frame.kind === 'error') { notice(messageText(payload) || String(payload.error ?? 'The agent reported an error')); return; }
  if (['stream_text_delta', 'stream_thinking_delta', 'text', 'assistant_delta', 'message_delta'].includes(String(frame.kind))) {
    const text = messageText(payload.text ?? payload.delta ?? payload.content);
    const role = frame.kind === 'stream_thinking_delta' ? 'thought' : 'assistant';
    if (!streaming || streaming.role !== role) { streaming = { id: crypto.randomUUID(), role, text: '' }; messages.push(streaming); }
    streaming.text += text; renderMessages(); return;
  }
  if (['turn_completed', 'done', 'turn_ended'].includes(String(frame.kind)) || (frame.kind === 'term_turn' && payload.running === false && payload.outcome === 'completed')) {
    streaming = undefined; renderControlStatus(); return;
  }
  if (frame.kind === 'tool_call' || frame.kind === 'tool_use') {
    streaming = undefined; messages.push({ id: `tool:${String(payload.id ?? crypto.randomUUID())}`, role: 'tool', text: `${String(payload.name ?? payload.toolName ?? 'Tool')}\n${JSON.stringify(payload.input ?? payload, null, 2)}` }); renderMessages();
  }
}
function renderApprovals(): void {
  const target = element('approvals'); target.replaceChildren();
  approvalSupport = approvals.size ? 'supported' : 'unknown';
  for (const [id, frame] of approvals) {
    const card = node('section', undefined, 'approval'); card.append(node('h2', String(frame.title ?? frame.toolName ?? 'Your agent needs permission')));
    card.append(node('pre', JSON.stringify(frame.detail ?? frame.input ?? frame.payload ?? {}, null, 2)));
    const approvalCapability = currentCapabilities().approve;
    if (approvalCapability.blocksAction) {
      card.append(node('p', approvalCapability.reason + ' ' + approvalCapability.nextStep));
      target.append(card);
      continue;
    }
    const act = (label: string, run: () => Promise<void>) => {
      const target = controlsFor(String(frame.sessionId));
      const renderedGeneration = viewGeneration;
      const button = node('button', label); button.type = 'button'; button.disabled = !client?.canSend || approvalSending.has(id);
      button.onclick = () => {
        if (viewGeneration !== renderedGeneration || selected?.sessionId !== frame.sessionId) return;
        if (!card.isConnected || target.approvals.get(id) !== frame) return;
        const capability = currentCapabilities().approve;
        if (capability.blocksAction) { notice(capability.reason + ' ' + capability.nextStep); return; }
        if (target.sending.has(id)) return;
        target.sending.add(id);
      const generation = viewGeneration;
      setTimeout(() => { if (viewGeneration === generation && target.sending.has(id) && target.approvals.has(id)) notice('The response is not yet confirmed. Refresh or check your computer before answering again.'); }, 20000);
        for (const action of card.querySelectorAll<HTMLButtonElement>('button')) action.disabled = true;
        void run().catch(error => { target.sending.delete(id); if (viewGeneration === generation) { renderApprovals(); report(error); } });
      };
      card.append(button);
    };
    if (frame.type === 'cursor_event') {
      const control = cursorControl(frame, String(selected?.capabilityRevision ?? client?.capabilityRevision ?? ''));
      if (!control) { approvalSupport = 'local'; continue; }
      card.querySelector('h2')!.textContent = control.title;
      card.querySelector('pre')!.textContent = JSON.stringify(control.detail, null, 2);
      const respond = async (action: CursorControlAction) => { await client!.send({ type: 'cursor_control_response', sessionId: control.sessionId, sourceDeviceId: selected?.sourceDeviceId ?? client!.machineId, requestId: control.requestId, responseId: crypto.randomUUID(), capabilityRevision: control.capabilityRevision, result: cursorControlResult(control, action) }); };
      if (selected?.runtimeKind === 'desktop') { approvalSupport = 'local'; card.append(node('p', 'Respond to this request in Cursor on your computer.')); }
      else {
        if (control.kind === 'permission') for (const option of control.options) act(option.label, () => respond({ optionId: option.id }));
        if (control.kind === 'plan') { act('Accept plan', () => respond({ accepted: true })); act('Reject plan', () => respond({ accepted: false })); }
        if (control.kind === 'question') {
          const choices = new Map<string, Array<{ id: string; input: HTMLInputElement }>>();
          for (const question of control.questions) {
            card.append(node('p', question.label)); const inputs: Array<{ id: string; input: HTMLInputElement }> = [];
            for (const option of question.options) {
              const label = node('label'); const input = node('input'); input.type = 'checkbox'; label.append(input, document.createTextNode(option.label)); card.append(label); inputs.push({ id: option.id, input });
            }
            choices.set(question.id, inputs);
          }
          act('Send answers', () => respond({ answers: Object.fromEntries([...choices].map(([id, options]) => [id, options.filter(option => option.input.checked).map(option => option.id)])) }));
        }
        act('Cancel request', () => respond({ cancel: true }));
      }
    } else if (frame.type === 'cc_term_prompt' && Array.isArray(frame.options)) {
      if (!frame.options.length) approvalSupport = 'local';
      for (const option of frame.options) act(String(option.label), async () => { await client!.send({ type: 'cc_term_prompt_answer', sessionId: frame.sessionId, termId: frame.termId, promptId: id, optionIndex: option.index }); });
    } else if (frame.type === 'gb_control_request') {
      const allowOnce = grokOnceOption(frame, true);
      if (!allowOnce) approvalSupport = 'local';
      if (!allowOnce && !frame.detailsUnavailable) card.append(node('p', 'This request does not offer a one-time approval. Review it in Grok on your computer.'));
      for (const allow of allowOnce ? [true, false] : [false]) {
        const optionId = allow ? allowOnce : grokOnceOption(frame, false);
        act(allow ? 'Allow once' : 'Deny', async () => { await client!.send({ type: 'gb_control_response', sessionId: frame.sessionId, promptId: id, allow, ...(optionId ? { payload: { optionId } } : {}) }); });
      }
    } else if (engine === 'codex') {
      const control = (frame.input as Frame | undefined)?.codexControl as Frame | undefined;
      if (control?.params) card.querySelector('pre')!.textContent = JSON.stringify(control.params, null, 2);
      const supported = appendCodexControls(card, frame.input, (label, readAnswer) => act(label, async () => {
        await client!.send({ type: 'cc_answer', sessionId: frame.sessionId, controlRequestId: id, responseId: crypto.randomUUID(), updatedInput: readAnswer(), ...(frame.routeEvidence ? { routeEvidence: frame.routeEvidence } : {}) });
      }));
      if (!supported) { approvalSupport = 'local'; card.append(node('p', 'This request needs the Codex interface on your computer. You can still decline it here.')); }
      act('Deny', async () => { await client!.send({ type: 'cc_deny', sessionId: frame.sessionId, controlRequestId: id, responseId: crypto.randomUUID(), message: 'Denied by user', ...(frame.routeEvidence ? { routeEvidence: frame.routeEvidence } : {}) }); });
    } else {
      const input = frame.input as Frame | undefined;
      const control = input?.codexControl as Frame | undefined;
      const questions = control?.questions ?? input?.questions;
      if (Array.isArray(questions)) {
        const answers = new Map<string, HTMLTextAreaElement>();
        for (const question of questions) {
          card.append(node('p', String(question.question ?? question.header ?? 'Answer')));
          const answer = node('textarea'); answer.setAttribute('aria-label', String(question.question ?? 'Answer')); card.append(answer);
          answers.set(String(question.id ?? question.question), answer);
        }
        act('Send answers', async () => {
          const body = Object.fromEntries([...answers].map(([key, input]) => [key, input.value]));
          await client!.send({ type: 'cc_answer', sessionId: frame.sessionId, controlRequestId: id, responseId: crypto.randomUUID(), updatedInput: { ...(engine === 'cc' ? { questions } : {}), answers: body }, ...(frame.routeEvidence ? { routeEvidence: frame.routeEvidence } : {}) });
        });
      } else {
        act('Allow once', async () => { await client!.send({ type: 'cc_answer', sessionId: frame.sessionId, controlRequestId: id, responseId: crypto.randomUUID(), updatedInput: frame.input ?? {}, ...(frame.routeEvidence ? { routeEvidence: frame.routeEvidence } : {}) }); });
      }
      act('Deny', async () => { await client!.send({ type: 'cc_deny', sessionId: frame.sessionId, controlRequestId: id, responseId: crypto.randomUUID(), message: 'Denied by user', ...(frame.routeEvidence ? { routeEvidence: frame.routeEvidence } : {}) }); });
    }
    target.append(card);
  }
  renderCapabilities();
}
async function submit(): Promise<void> {
  if (creatingSession) throw new Error('Wait for the computer to confirm this conversation');
  if (selectedCursorReplay()) throw new Error('Wait for Cursor to finish reading this conversation. Your draft is kept.');
  if (sendBusy) throw new Error('A message is still being sent. Your draft is kept.');
  const attachmentBlock = attachmentBlockReason();
  if (attachmentBlock) throw new Error(attachmentBlock);
  if (!client || !selected || !client.canSend) throw new Error('Connect your computer and choose a conversation first');
  const continuation = currentCapabilities().continue;
  if (continuation.blocksAction) throw new Error(continuation.reason + ' ' + continuation.nextStep);
  const workspace = workspaceGeneration;
  const text = draft.value.trim();
  const attachments = attachmentDraft.items;
  if (!text && !attachments.length) return;
  const sessionId = String(selected.sessionId); const requestId = crypto.randomUUID();
  const content = [text, ...attachments.map(item => `![image](${item.marker})`)].filter(Boolean).join('\n');
  const message: Message = { id: requestId, role: 'user', text: text + (attachments.length ? `\n${attachments.length} image(s)` : ''), state: 'sending' };
  let frame: Frame;
  if (engine === 'cc') {
    if (!terminalReady) {
      if (terminalOpening) throw new Error('Waiting for the conversation terminal; your draft is kept.');
      terminalOpening = true; terminalRefusal = ''; terminalId ||= `web-${crypto.randomUUID()}`;
      const generation = viewGeneration; const sender = client;
      try { await sender.send({ type: 'cc_term_start', sessionId, termId: terminalId, cwd: selected.cwd ?? selected.projectPath ?? '', cols: 100, rows: 30, permissionMode: 'default' }); } catch (error) { if (generation === viewGeneration && sender === client) terminalOpening = false; throw error; }
      throw new Error('Opening the conversation terminal. Send when its terminal appears; your draft is kept.');
    }
    frame = { type: 'cc_term_input', sessionId, termId: terminalId, requestId, data: content + '\r' };
  } else if (engine === 'cursor') frame = { type: 'cursor_send', sessionId, requestId, intentId: requestId, sourceDeviceId: selected.sourceDeviceId ?? client.machineId, capabilityRevision: selected.capabilityRevision ?? client.capabilityRevision, cursorProtocolVersion: 2, content };
  else frame = { type: usesAgentChannel(engine) ? 'gb_prompt' : 'cc_send', sessionId, requestId, content, ...(engine === 'codex' && selected.cwd ? { cwd: selected.cwd } : {}) };
  const originalDraft = draft.value; const targetView = viewKey(sessionId);
  const targetPending = pending; const sender = client; const sentAttachments = attachmentDraft; const sentMarkers = new Set(attachments.map(item => item.marker));
  sendBusy = true; updateControls();
  try {
    const identity = nativeIdentity(selected);
    if (identity) nativeControl.trackSend(nativeConnection, identity, requestId);
    if (engine === 'codex' && codexSubmissions.size < 256) {
      const target = sessionRowIdentity(engine, selected, computerSources.get(engine));
      if (target) codexSubmissions.set(requestId, { connection: nativeConnection, identity: JSON.stringify(target) });
    }
    await client.send(frame);
    if (workspace !== workspaceGeneration) return;
    sentAttachments.items = sentAttachments.items.filter(item => !item.marker || !sentMarkers.has(item.marker));
    targetPending.set(requestId, message);
    const activeTarget = client === sender && selected && viewKey(selected.sessionId) === targetView;
    if (activeTarget) messages = [...messages, message];
    else { const saved = views.get(targetView); if (saved) saved.messages = [...saved.messages, message]; }
    if (activeTarget) {
      if (draft.value === originalDraft) draft.value = '';
      renderAttachments(); renderMessages(); notice('');
    } else {
      const saved = views.get(targetView);
      if (saved && saved.draft === originalDraft) saved.draft = '';
    }
  } finally { if (workspace === workspaceGeneration) { sendBusy = false; updateControls(); } }
  setTimeout(() => { if (workspace === workspaceGeneration && message.state === 'sending') { message.state = 'unknown'; renderMessages(); } }, 30000);
}
element<HTMLFormElement>('composer').onsubmit = event => { event.preventDefault(); void submit().catch(reportForCurrentView()); };
draft.onkeydown = event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void submit().catch(reportForCurrentView()); } };
element('search').oninput = renderSessions;
element('back').onclick = () => document.body.classList.remove('reading');
element('load-earlier').onclick = () => void refresh(true).catch(reportForCurrentView());
element('refresh').onclick = () => void refresh().catch(reportForCurrentView());
element('reconnect').onclick = () => void connect(engine);
element('forget').onclick = () => { pairingIntent++; resetWorkspace(); pairing = undefined; schedulerPanel.setPairing(); void storage.remove('pairing'); element('workspace').hidden = true; element('pairing').hidden = false; document.body.classList.remove('reading'); };
element('stop').onclick = () => {
  if (!client?.canSend || !selected) return;
  const capability = currentCapabilities().stop;
  if (capability.blocksAction) { notice(capability.reason + ' ' + capability.nextStep); return; }
  const sessionId = String(selected.sessionId); const requestId = crypto.randomUUID();
  if (engine === 'codex') {
    let expectedTurnId: string;
    try { expectedTurnId = codexControl.request(sessionId, requestId); } catch (error) { report(error); return; }
    const workspace = workspaceGeneration; const sender = client;
    renderCodexControl(); updateControls();
    // Never retarget a queued or uncertain Stop. The captured native turn ID
    // remains fixed even if encryption awaits or a newer turn starts.
    void sender.send({ type: 'cc_interrupt', sessionId, requestId, expectedTurnId }).catch(() => {
      if (workspace !== workspaceGeneration) return;
      codexControl.unconfirmed(sessionId, requestId); renderCodexControl(); updateControls();
    });
    setTimeout(() => { if (workspace === workspaceGeneration) { codexControl.unconfirmed(sessionId, requestId); renderCodexControl(); updateControls(); } }, 20000);
    return;
  }
  if (engine === 'cc' && (!terminalReady || !terminalId)) { notice('Open the conversation terminal before stopping its turn.'); return; }
  const identity = nativeIdentity(selected); if (!identity) { notice('Refresh to confirm the computer before requesting Stop.'); return; }
  const expectedTurnId = engine === 'cc' ? nativeControl.view(identity).nativeTurnId : undefined;
  if (engine === 'cc' && !expectedTurnId) { notice('Wait for current Claude Code activity before requesting Stop.'); return; }
  const frame: Frame = engine === 'cursor' ? { type: 'cursor_cancel', sessionId, requestId, sourceDeviceId: selected.sourceDeviceId ?? client.machineId, intent: 'cursor_cancel' }
    : usesAgentChannel(engine) ? { type: 'gb_session_cancel', sessionId, requestId }
    : { type: 'cc_term_interrupt', sessionId, termId: terminalId, expectedTurnId, requestId };
  const connection = nativeConnection; const workspace = workspaceGeneration; const sender = client;
  try { nativeControl.requestStop(connection, identity, requestId); } catch (error) { report(error); return; }
  renderControlStatus(); updateControls();
  const uncertain = () => {
    if (workspace !== workspaceGeneration) return;
    nativeControl.unconfirmed(connection, identity, requestId); renderControlStatus(); updateControls();
  };
  void sender.send(frame).catch(uncertain);
  setTimeout(uncertain, 20000);
};
function attachmentBlockReason(): string {
  if (attachmentDraft.items.some(item => item.uploading)) return 'Wait for the image upload to finish. Your draft is kept.';
  if (attachmentDraft.items.some(item => !item.marker)) return 'Retry or remove the failed image before sending. Your draft is kept.';
  return '';
}
function renderAttachments(): void {
  const target = element('attachments'); target.replaceChildren();
  const ready = attachmentDraft.items.filter(item => item.marker).map(item => item.name);
  if (attachmentDraft.items.some(item => item.uploading)) ready.push('Encrypting image…');
  target.append(document.createTextNode(ready.join(' · ')));
  for (const item of attachmentDraft.items.filter(item => item.error)) {
    const row = node('span', `Upload failed: ${item.name}. ${item.error} `);
    const retry = node('button', 'Retry'); retry.type = 'button'; retry.setAttribute('aria-label', `Retry ${item.name}`);
    retry.onclick = () => { void uploadImage(item); };
    const remove = node('button', 'Remove'); remove.type = 'button'; remove.setAttribute('aria-label', `Remove ${item.name}`);
    remove.onclick = () => { attachmentDraft.items = attachmentDraft.items.filter(value => value !== item); renderAttachments(); updateControls(); };
    row.append(retry, remove); target.append(row);
  }
}
async function uploadImage(item: ImageAttachment): Promise<void> {
  if (!client || !selected || !item.file || item.uploading || sendBusy || !attachmentDraft.items.includes(item)) return;
  if (currentCapabilities().continue.blocksAction) { notice(executionNotice() || currentCapabilities().continue.nextStep); return; }
  const target = attachmentDraft; const sender = client; const sessionId = String(selected.sessionId); const workspace = workspaceGeneration;
  const attempt = ++item.attempt;
  item.uploading = true; item.error = undefined;
  renderAttachments(); updateControls();
  // Uploads belong to a conversation draft, not to the currently visible
  // page or connection. Switching away may keep uploading; changing pairing
  // invalidates it. Completion never submits a message automatically.
  const current = () => workspace === workspaceGeneration && target.items.includes(item) && item.attempt === attempt;
  try {
    const marker = await sender.attachMedia(item.file, sessionId);
    if (current()) { item.marker = marker; item.file = undefined; }
  } catch (error) {
    if (current()) item.error = error instanceof Error ? error.message : 'The image could not be uploaded.';
  } finally {
    if (current()) {
      item.uploading = false;
      if (attachmentDraft === target) { renderAttachments(); updateControls(); renderControlStatus(); }
    }
  }
}
element<HTMLInputElement>('image-file').onchange = event => {
  const input = event.target as HTMLInputElement; const file = input.files?.[0]; input.value = '';
  if (!file || !client?.canSend || !selected || creatingSession || firstTurn || sendBusy || currentCapabilities().continue.blocksAction) return;
  const item: ImageAttachment = { name: file.name, file, uploading: false, attempt: 0 };
  attachmentDraft.items.push(item); void uploadImage(item);
};
element<HTMLFormElement>('terminal-form').onsubmit = event => {
  event.preventDefault(); const input = element<HTMLInputElement>('terminal-input');
  if (currentCapabilities().continue.blocksAction) { notice(executionNotice() || currentCapabilities().continue.nextStep); return; }
  if (!client || !selected || !terminalId || !terminalReady || !input.value) return;
  const generation = viewGeneration; const sender = client; const text = input.value;
  const requestId = crypto.randomUUID(); const identity = nativeIdentity(selected);
  if (identity) nativeControl.trackSend(nativeConnection, identity, requestId);
  void sender.send({ type: 'cc_term_input', sessionId: selected.sessionId, termId: terminalId, data: text + '\r', requestId }).then(() => { if (generation === viewGeneration && sender === client && input.value === text) input.value = ''; }).catch(reportForCurrentView());
};
element('new-session').onclick = () => {
  if (executionRestrictions.has(engine)) { notice(executionNotice()); return; }
  element<HTMLDialogElement>('create-dialog').showModal();
};
element('cancel-create').onclick = () => element<HTMLDialogElement>('create-dialog').close();
element<HTMLFormElement>('create-form').onsubmit = async event => {
  event.preventDefault(); if (!client) return;
  if (executionRestrictions.has(engine)) { element('create-error').textContent = executionNotice(); return; }
  const cwd = element<HTMLInputElement>('cwd').value.trim(); const text = element<HTMLTextAreaElement>('first-message').value.trim();
  const button = element('create-form').querySelector<HTMLButtonElement>('.primary')!; button.disabled = true;
  const id = crypto.randomUUID();
  const creator = client; const workspace = workspaceGeneration; let generation = viewGeneration;
  try {
    if (sendBusy) throw new Error('Wait for the current send before creating another conversation');
    firstTurn = undefined; saveView(); clearImages(); viewGeneration++; restoreView({ sessionId: id, cwd, title: text.slice(0, 70) });
    creatingSession = id; creationReceiptReceived = false;
    if (engine === 'cc' || usesAgentChannel(engine)) { firstTurn = { request: id, text, cwd }; draft.value = text; }
    if (engine === 'codex' || engine === 'cursor') { const first: Message = { id, role: 'user', text, state: 'sending' }; pending.set(id, first); messages.push(first); }
    generation = viewGeneration;
    setTimeout(() => {
      if (viewGeneration === generation && creatingSession === id && !creationReceiptReceived) { firstTurn = undefined; const message = pending.get(id); if (message) message.state = 'unknown'; notice('Creation is not yet confirmed. Your text is kept. Choose the actual conversation from the list before sending again.'); updateControls(); renderMessages(); }
    }, 30000);
    await creator.create(cwd, text, id);
    if (generation !== viewGeneration || creator !== client) return;
    document.body.classList.add('reading'); element('title').textContent = text.slice(0, 70); updateControls(); renderMessages();
    element<HTMLDialogElement>('create-dialog').close(); if (!creationReceiptReceived) notice(engine === 'cc' || usesAgentChannel(engine) ? 'Creating the conversation. The first message will be sent after the computer confirms it.' : 'Creating the conversation…');
  } catch (error) { if (generation !== viewGeneration || creator !== client) return; firstTurn = undefined; creationReceiptReceived = true; const message = pending.get(id); if (message) message.state = 'refused'; element('create-error').textContent = error instanceof Error ? error.message : 'Could not create conversation'; }
  finally { if (workspace === workspaceGeneration) button.disabled = false; }
};
async function pair(value: unknown, intent: number, persist = true): Promise<void> {
  if (intent !== pairingIntent) return;
  const next = validatePairing(value);
  if (!pairing || pairing.serverUrl !== next.serverUrl || pairing.accountScope !== next.accountScope || pairing.web.deviceId !== next.web.deviceId) resetWorkspace();
  pairing = next;
  const chatEngine = next.web.bridges[engine] ? engine : ENGINES.find(value => next.web.bridges[value]);
  if (persist) await storage.write('pairing', pairing);
  if (intent !== pairingIntent) return;
  const workspace = element('workspace');
  element('pairing').hidden = true;
  workspace.hidden = false;
  workspace.classList.toggle('scheduler-only', !chatEngine);
  schedulerPanel.setPairing(next);
  if (chatEngine) await connect(chatEngine);
  else {
    client?.stop();
    document.body.classList.remove('reading');
    element('open-scheduler').click();
  }
}
element('open-pairing').onclick = () => element<HTMLInputElement>('pairing-file').click();
element<HTMLInputElement>('pairing-file').onchange = event => {
  const intent = ++pairingIntent;
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file || file.size > 32768) return;
  void file.text().then(text => { if (intent === pairingIntent) return pair(JSON.parse(text), intent); }).catch(error => { if (intent === pairingIntent) element('pairing-error').textContent = error instanceof Error ? error.message : 'Invalid pairing file'; });
};
async function boot(intent: number): Promise<void> {
  // Remove the fragment before any network request or UI error can include it.
  const fragment = location.hash.slice(1); history.replaceState(null, '', location.pathname + location.search);
  if (!isSecureContext || !crypto.subtle) throw new Error('Open this client over HTTPS. Plain HTTP works only on localhost.');
  // The installed workspace serves this reserved origin from its signed assets.
  // Never send its grant through the URL, postMessage or the browser profile.
  if (location.origin === 'https://agent.invalid' && window.parent !== window) {
    const result = await fetch('/desktop-session.json', { cache: 'no-store', redirect: 'error', credentials: 'omit' });
    if (!result.ok) throw new Error('Reopen the desktop workspace to reconnect.');
    const { grant, directory } = await result.json();
    if (typeof directory === 'string') element<HTMLInputElement>('cwd').value = directory;
    element('forget').hidden = true;
    await pair(grant, intent, false);
    return;
  }
  if (fragment) {
    const params = new URLSearchParams(fragment);
    const invitation = params.get('invite');
    if (invitation !== null) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(invitation)) throw new Error('Invalid pairing code');
      const result = await fetch('/selfhost/invitations/redeem', {
        method: 'POST', headers: { authorization: 'Bearer ' + invitation },
        credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000),
      });
      if (!result.ok) throw new Error('Pairing did not finish. Generate a new code on your server.');
      const grant = validatePairing(await result.json());
      if (grant.serverUrl !== location.origin) throw new Error('Pairing origin mismatch');
      await pair(grant, intent);
      return;
    }
    const encoded = params.get('pair');
    if (encoded) { await pair(JSON.parse(new TextDecoder().decode(unbase64(encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - encoded.length % 4) % 4)))), intent); return; }
  }
  const saved = await storage.read<Pairing>('pairing');
  if (saved && intent === pairingIntent) await pair(saved, intent);
}
// ACP catalogs do not consistently change when a separate desktop process
// finishes a turn. Only reconcile a visible, previously read conversation.
window.setInterval(() => {
  const history = currentHistory();
  if (!document.hidden && selected && isAcpEngine(engine) && client?.canSend && history?.loaded && !history.busy && !grokProjection.activity.active)
    void refresh(false, true).catch(() => {});
}, 15000);
const initialPairingIntent = pairingIntent;
void boot(initialPairingIntent).catch(error => { if (initialPairingIntent === pairingIntent) element('pairing-error').textContent = error instanceof Error ? error.message : 'This browser could not initialize'; });
