import { REMOTE_TERMINAL_CATALOGS } from '../../i18n/remote-terminal/catalogs.generated.js';
import { DEFAULT_LOCALE, normalizeLocale } from '../../i18n/locale.js';
import { createI18n, type MessageArguments } from '../../i18n/runtime.js';
import { TerminalController, type ControllerState } from './controller.js';
import { restoreViewer, type AuxiliaryKey, type ViewerRuntime } from './viewer.js';
import { CHANNELS, LIMITS, type AuthenticatedContext, type Channel, type SessionInfo } from './protocol.js';

type NativeMessage =
  | { type: 'frame'; channel: Channel; bytes: string }
  | { type: 'challenge'; challengeId: string }
  | { type: 'stop'; ptyId: string; managerEpoch: string; stopId: string }
  | { type: 'copy'; text: string }
  | { type: 'openLink'; url: string }
  | { type: 'orientation'; mode: 'landscape' | 'portrait' }
  | { type: 'haptic'; style: 'light' | 'medium' }
  | { type: 'reconnect' | 'close' };

interface PageWindow extends Window {
  webkit?: { messageHandlers?: { nextingTerminal?: { postMessage(message: NativeMessage): void } } };
  NextingTerminalNative?: { postMessage(message: string): void };
  nextingTerminalNative?: { postMessage(message: NativeMessage): void };
}

const nativeWindow = window as PageWindow;
function element<T extends HTMLElement>(id: string): T {
  const item = document.getElementById(id);
  if (!item) throw new Error('missing_page_element');
  return item as T;
}

const screen = element('terminal');
const status = element('status');
const statusDot = element('status-dot');
const hostLabel = element('host');
const list = element('sessions');
const draft = element<HTMLTextAreaElement>('draft');
const history = element('history');
const dialog = element<HTMLDialogElement>('confirmation');
const prompt = element('confirmation-title');
const preview = element('confirmation-text');
const sendButton = element<HTMLButtonElement>('send');
const createButton = element<HTMLButtonElement>('create');
const menu = element<HTMLButtonElement>('back');
const sessionTrigger = element<HTMLButtonElement>('session-trigger');
const sidebar = element('sidebar');
const sidebarBackdrop = element('sidebar-backdrop');
const sidebarClose = element<HTMLButtonElement>('sidebar-close');
const refreshButton = element<HTMLButtonElement>('refresh');
const reconnectButton = element<HTMLButtonElement>('reconnect');
const authenticateButton = element<HTMLButtonElement>('authenticate');
const scrollBottomButton = element<HTMLButtonElement>('scroll-bottom');
const toastElement = element('toast');
const editorElement = element('editor');
const desktopDraftButton = element<HTMLButtonElement>('desktop-draft');
const desktopCopyButton = element<HTMLButtonElement>('desktop-copy');
const mobileCloseButton = element<HTMLButtonElement>('mobile-close');
const rotateButton = element<HTMLButtonElement>('rotate-btn');
const moreButton = element<HTMLButtonElement>('more-btn');
const moreMenu = element('more-menu');
const moreBackdrop = element('more-backdrop');
const menuDraftButton = element<HTMLButtonElement>('menu-draft');
const menuClearButton = element<HTMLButtonElement>('menu-clear');
const menuRefreshButton = element<HTMLButtonElement>('menu-refresh');
const menuReconnectButton = element<HTMLButtonElement>('menu-reconnect');
const fontDecButton = element<HTMLButtonElement>('font-dec');
const fontIncButton = element<HTMLButtonElement>('font-inc');
const menuFontDecButton = element<HTMLButtonElement>('menu-font-dec');
const menuFontIncButton = element<HTMLButtonElement>('menu-font-inc');
const fontSizeLabel = element('font-size-label');
const menuFontSizeLabel = element('menu-font-size');
const inputModeButton = element<HTMLButtonElement>('input-mode');
const ctrlButton = element<HTMLButtonElement>('ctrl');
const keysNav = element('keys');
const keysTrack = keysNav.querySelector<HTMLElement>('.keys-track');
const exitedBanner = element('exited-banner');
const exitedCreateButton = element<HTMLButtonElement>('exited-create');
const modBanner = element('mod-banner');
const modBadge = element('mod-badge');
const modText = element('mod-text');
const modClearButton = element<HTMLButtonElement>('mod-clear');

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgIcon(paths: string[]): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

let controller: TerminalController | undefined;
let viewer: ViewerRuntime | undefined;
let scrollUnsubscribe: (() => void) | undefined;
let context: AuthenticatedContext | undefined;
let connectionAttempt: 'initial' | 'retry' | undefined = 'initial';
let pageGeneration = 0;
let composing = false;
let confirmation: (() => void) | undefined;
let confirmationGeneration = 0;
let inputReady = false;
let ctrl = false;
let verificationPending = false;
let locale = normalizeLocale(navigator.language) ?? DEFAULT_LOCALE;
let { t } = createI18n(locale, REMOTE_TERMINAL_CATALOGS);
let renderConfirmation: (() => void) | undefined;
let hostLocale: string | undefined;
let hostDisplayName = '';
let currentState: ControllerState | undefined;
let renderSessions = '';
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let modBannerTimer: ReturnType<typeof setTimeout> | undefined;

const isIOSContainer = (): boolean => Boolean(nativeWindow.webkit?.messageHandlers?.nextingTerminal) || document.documentElement.dataset.platform === 'ios';
const isMobileLayout = (): boolean => isIOSContainer() || window.innerWidth < 700 || window.matchMedia?.('(hover: none) and (pointer: coarse)').matches === true;

const FONT_STORAGE_KEY = 'nexting_terminal_font_size';
function defaultFontSize(): number {
  return isMobileLayout() ? 13 : 14;
}
function loadInitialFontSize(): number {
  try {
    const raw = window.localStorage?.getItem(FONT_STORAGE_KEY);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed >= 10 && parsed <= 20) return Math.round(parsed);
  } catch { /* non-persistent storage may be unavailable */ }
  return defaultFontSize();
}
let currentFontSize = loadInitialFontSize();

const stopRequests = new Map<string, { ptyId: string; managerEpoch: string }>();
function hasStop(ptyId: string): boolean {
  return [...stopRequests.values()].some(stop => stop.ptyId === ptyId && stop.managerEpoch === context?.managerEpoch);
}
const drafts = new Map<string, string>();
let draftSession: string | null = null;
function draftKey(ptyId: string): string { return `${context?.managerEpoch}:${ptyId}`; }
function syncDraftIndicators(): void {
  const hasDraft = draft.value.length > 0;
  inputModeButton.dataset.hasDraft = String(hasDraft);
  desktopDraftButton.dataset.hasDraft = String(hasDraft);
  menuDraftButton.dataset.hasDraft = String(hasDraft);
}
function saveDraft(): void {
  if (draftSession) drafts.set(draftKey(draftSession), draft.value);
  syncDraftIndicators();
}
function selectDraft(selected: string | null): void {
  if (selected === draftSession) return;
  saveDraft();
  draftSession = selected;
  draft.value = selected ? (drafts.get(draftKey(selected)) ?? '') : '';
  syncDraftIndicators();
}

type TerminalCatalog = typeof REMOTE_TERMINAL_CATALOGS.en;
type StaticKey = { [Key in keyof TerminalCatalog]: MessageArguments<TerminalCatalog, Key> extends [] ? Key : never }[keyof TerminalCatalog];

function translateAttributes(attribute: 'data-i18n' | 'data-i18n-label' | 'data-i18n-placeholder', apply: (item: HTMLElement, text: string) => void): void {
  for (const item of Array.from(document.querySelectorAll<HTMLElement>(`[${attribute}]`))) {
    const key = item.getAttribute(attribute);
    if (key && isStaticKey(key)) apply(item, t(key));
  }
}
function isStaticKey(key: string): key is StaticKey {
  const catalog: Readonly<Record<string, string>> = REMOTE_TERMINAL_CATALOGS.en;
  return Object.hasOwn(catalog, key) && catalog[key]?.includes('{') === false;
}
function setLocale(value?: string): void {
  const language = hostLocale ?? value;
  if (typeof language === 'string' && language) {
    locale = normalizeLocale(language) ?? DEFAULT_LOCALE;
    ({ t } = createI18n(locale, REMOTE_TERMINAL_CATALOGS));
  }
  document.documentElement.lang = locale;
  translateAttributes('data-i18n', (item, text) => { item.textContent = text; });
  translateAttributes('data-i18n-label', (item, text) => item.setAttribute('aria-label', text));
  translateAttributes('data-i18n-placeholder', (item, text) => item.setAttribute('placeholder', text));
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const mod = isMac ? '⌘' : 'Ctrl+';
  menu.title = `${t('terminal.sessionList')} (${isMac ? '⌘B' : 'Ctrl+Shift+B'})`;
  fontDecButton.title = `${t('terminal.decreaseFontSize')} (${mod}−)`;
  fontIncButton.title = `${t('terminal.increaseFontSize')} (${mod}+)`;
  desktopCopyButton.title = `${t('terminal.copySelection')} (${isMac ? '⌘C' : 'Ctrl+Shift+C'})`;
  sendButton.title = `${t('terminal.sendText')} (${mod}↵)`;
  updateOrientationButton();
  if (ctrl) renderModBanner('armed');
  renderSessions = '';
  renderConfirmation?.();
  updateHeaderTitle();
}

function native(message: NativeMessage): boolean {
  try {
    if (nativeWindow.webkit?.messageHandlers?.nextingTerminal) nativeWindow.webkit.messageHandlers.nextingTerminal.postMessage(message);
    else if (nativeWindow.NextingTerminalNative) nativeWindow.NextingTerminalNative.postMessage(JSON.stringify(message));
    else if (nativeWindow.nextingTerminalNative) nativeWindow.nextingTerminalNative.postMessage(message);
    else return false;
    return true;
  } catch {
    return false;
  }
}

function haptic(style: 'light' | 'medium' = 'light'): void {
  if (isIOSContainer()) native({ type: 'haptic', style });
}

function showToast(text: string, durationMs = 1800): void {
  if (toastTimer) clearTimeout(toastTimer);
  toastElement.textContent = text;
  toastElement.hidden = false;
  toastTimer = setTimeout(() => {
    toastElement.hidden = true;
    toastTimer = undefined;
  }, durationMs);
}

function renderModBanner(mode: 'hidden' | 'armed' | 'sent', sentKey?: string): void {
  if (modBannerTimer) {
    clearTimeout(modBannerTimer);
    modBannerTimer = undefined;
  }
  if (mode === 'hidden') {
    modBanner.hidden = true;
    delete document.body.dataset.modBanner;
    return;
  }
  modBanner.dataset.mode = mode;
  if (mode === 'armed') {
    modBadge.textContent = 'Ctrl + _';
    modText.textContent = t('terminal.ctrlArmedDetail');
  } else {
    modBadge.textContent = '✓';
    modText.textContent = t('terminal.ctrlSent', { key: (sentKey ?? '').toUpperCase() });
    modBannerTimer = setTimeout(() => {
      if (!ctrl) renderModBanner('hidden');
      else renderModBanner('armed');
    }, 950);
  }
  modBanner.hidden = false;
  document.body.dataset.modBanner = 'open';
}

function setCtrlArmed(next: boolean, keepBanner = false): void {
  ctrl = next;
  ctrlButton.setAttribute('aria-pressed', String(next));
  if (next) {
    if (!editorElement.hidden) setEditorOpen(false, false);
    renderModBanner('armed');
  } else if (!keepBanner) {
    renderModBanner('hidden');
  }
}

function updateKeysOverflow(): void {
  if (!keysTrack) return;
  const maxScroll = keysTrack.scrollWidth - keysTrack.clientWidth;
  keysNav.classList.toggle('has-left', maxScroll > 4 && keysTrack.scrollLeft > 4);
  keysNav.classList.toggle('has-right', maxScroll > 4 && keysTrack.scrollLeft < maxScroll - 4);
}

function base64(bytes: Uint8Array): string {
  let value = '';
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value);
}
function unbase64(value: string): Uint8Array {
  if (typeof value !== 'string' || value.length > Math.ceil(LIMITS.output / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error('invalid_bridge_frame');
  const decoded = atob(value);
  return Uint8Array.from(decoded, c => c.charCodeAt(0));
}

function closeConfirmation(): void {
  confirmation = undefined;
  renderConfirmation = undefined;
  preview.textContent = '';
  prompt.textContent = '';
  if (dialog.open) dialog.close();
}
function confirm(title: () => string, detail: () => string, action: () => void): void {
  closeConfirmation();
  confirmation = action;
  confirmationGeneration = pageGeneration;
  renderConfirmation = () => {
    prompt.textContent = title();
    preview.textContent = detail();
  };
  renderConfirmation();
  dialog.showModal();
}
element('confirm').addEventListener('click', () => {
  const action = confirmation, valid = confirmationGeneration === pageGeneration;
  closeConfirmation();
  if (valid) action?.();
});
element('cancel').addEventListener('click', closeConfirmation);
dialog.addEventListener('cancel', closeConfirmation);

function attempt(action: () => void): void {
  try { action(); } catch { status.textContent = t('terminal.actionFailed'); }
}

const labels: Record<ControllerState['status'], StaticKey> = {
  listing: 'terminal.listing',
  list: 'terminal.chooseSession',
  creating: 'terminal.creating',
  restoring: 'terminal.restoring',
  ready: 'terminal.connected',
  suspended: 'terminal.suspended',
  disconnected: 'terminal.disconnected',
  exited: 'terminal.exited',
  failed: 'terminal.failed',
};

const reasonLabels: Partial<Record<string, StaticKey>> = {
  final_output_pending: 'terminal.finalOutputPending',
  final_output_unconfirmed: 'terminal.finalOutputUnconfirmed',
  locked: 'terminal.locked',
  verification_required: 'terminal.locked',
  os_unknown: 'terminal.osUnknown',
  lock_state_unknown: 'terminal.osUnknown',
  lock_state_stale: 'terminal.osUnknown',
  policy_stale: 'terminal.policyStale',
  input_delivery_unknown: 'terminal.inputDeliveryUnknown',
  delivery_unknown: 'terminal.deliveryUnknown',
  pty_not_running: 'terminal.sessionEnded',
  explicit_takeover_required: 'terminal.takeoverRequired',
  restore_or_protocol_failed: 'terminal.restoreFailed',
  auth_invalid: 'terminal.authInvalid',
  auth_unsupported: 'terminal.authUnsupported',
  auth_cancelled: 'terminal.authCancelled',
  auth_expired: 'terminal.authExpired',
  stops_pending: 'terminal.stopPending',
  offline: 'terminal.offline',
  terminal_disabled: 'terminal.terminalDisabled',
  disabled: 'terminal.terminalDisabled',
  unsupported: 'terminal.terminalUnsupported',
  terminal_unavailable: 'terminal.terminalUnsupported',
  invalid_page_context: 'terminal.invalidPageContext',
  terminal_unsupported: 'terminal.terminalUnsupported',
  host_offline: 'terminal.offline',
  terminal_delivery_unknown: 'terminal.deliveryUnknown',
  terminal_admission_timeout: 'terminal.admissionTimeout',
  'Terminal unavailable. Check the target permission, version and connection, then retry.': 'terminal.terminalUnavailable',
};
const accessVerificationReasons = new Set(['locked', 'verification_required', 'auth_invalid', 'auth_cancelled', 'auth_expired']);
const stalePhases = new Set(['disconnected', 'suspended', 'failed']);

function setMoreMenuOpen(open: boolean): void {
  moreMenu.hidden = !open;
  moreBackdrop.hidden = !open;
  moreButton.setAttribute('aria-expanded', String(open));
}

function setSidebarVisible(visible: boolean): void {
  sidebar.hidden = !visible;
  sidebarBackdrop.hidden = !(visible && isMobileLayout());
  menu.setAttribute('aria-expanded', String(visible));
  sessionTrigger.setAttribute('aria-expanded', String(visible));
  if (visible) setMoreMenuOpen(false);
}

function setEditorOpen(open: boolean, shouldFocus = true): void {
  editorElement.hidden = !open;
  desktopDraftButton.setAttribute('aria-pressed', String(open));
  inputModeButton.setAttribute('aria-pressed', String(open));
  menuDraftButton.setAttribute('aria-checked', String(open));
  if (shouldFocus) {
    if (open) draft.focus();
    else viewer?.focus();
  }
  requestAnimationFrame(fit);
}

function syncFontUI(): void {
  const value = String(currentFontSize);
  fontSizeLabel.textContent = value;
  menuFontSizeLabel.textContent = value;
  const atMin = currentFontSize <= 10;
  const atMax = currentFontSize >= 20;
  fontDecButton.disabled = atMin;
  menuFontDecButton.disabled = atMin;
  fontIncButton.disabled = atMax;
  menuFontIncButton.disabled = atMax;
}

function applyFontSize(next: number, notify = true): void {
  const clamped = Math.max(10, Math.min(20, Math.round(next)));
  currentFontSize = clamped;
  try { window.localStorage?.setItem(FONT_STORAGE_KEY, String(clamped)); } catch { /* ignore */ }
  viewer?.setFontSize(clamped);
  syncFontUI();
  requestAnimationFrame(fit);
  if (notify) {
    haptic('light');
    showToast(`${t('terminal.fontSize')} ${clamped}px`, 1100);
  }
}

function updateOrientationButton(): void {
  const landscape = window.innerWidth > window.innerHeight;
  document.documentElement.dataset.orientation = landscape ? 'landscape' : 'portrait';
  rotateButton.setAttribute('aria-label', t(landscape ? 'terminal.switchToPortrait' : 'terminal.switchToLandscape'));
}

function updateHeaderTitle(): void {
  const active = currentState?.sessions.find(s => s.ptyId === currentState?.selected);
  const host = hostDisplayName || t('terminal.remoteTerminal');
  if (active && isMobileLayout()) {
    hostLabel.textContent = active.name;
  } else if (active) {
    hostLabel.textContent = `${host} · ${active.name}`;
  } else {
    hostLabel.textContent = host;
  }
}

function formatSessionTime(timestamp: string): string {
  const date = new Date(Number(timestamp));
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  return date.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
}

function canUseController(): boolean {
  return !!controller && !connectionAttempt && currentState?.status !== 'disconnected';
}

function renderControls(): void {
  const state = currentState;
  const phase = state?.status;
  const pendingStop = !!state?.selected && hasStop(state.selected);
  const live = canUseController();
  const wasReady = inputReady;
  inputReady = live && phase === 'ready' && !pendingStop;
  viewer?.setInputEnabled(inputReady);
  if (inputReady && !wasReady) requestAnimationFrame(fit);

  let label: StaticKey = 'terminal.connecting';
  if (connectionAttempt === 'retry') label = 'terminal.reconnecting';
  else if (state && !connectionAttempt) {
    const fallback = phase === 'disconnected' && !context ? 'terminal.connectionFailed' : labels[state.status];
    const reason = state.reason && Object.hasOwn(reasonLabels, state.reason) ? reasonLabels[state.reason] : undefined;
    if (state.reason?.startsWith('final_output_')) label = reason ?? fallback;
    else if (pendingStop) label = 'terminal.stopPending';
    else if (state.reason) label = reason ?? fallback;
    else label = phase === 'list' && !state.sessions.length ? 'terminal.emptySessions' : fallback;
  }
  const visualState = connectionAttempt === 'retry' ? 'reconnecting' : connectionAttempt ? 'connecting' : phase ?? 'connecting';
  status.textContent = t(label);
  status.dataset.state = visualState;
  statusDot.dataset.state = visualState;
  updateHeaderTitle();

  sendButton.disabled = !inputReady || composing;
  createButton.disabled = !live || !['list', 'ready', 'exited'].includes(phase ?? '');
  const refreshDisabled = !live || verificationPending || ['listing', 'creating', 'restoring'].includes(phase ?? '');
  refreshButton.disabled = refreshDisabled;
  menuRefreshButton.disabled = refreshDisabled;
  menuClearButton.disabled = !inputReady;

  const needsAuth = live && !verificationPending && accessVerificationReasons.has(state?.reason ?? '');
  authenticateButton.disabled = !needsAuth;
  authenticateButton.hidden = !needsAuth;

  reconnectButton.disabled = !!connectionAttempt;
  menuReconnectButton.disabled = !!connectionAttempt;
  reconnectButton.textContent = t(connectionAttempt === 'retry' ? 'terminal.reconnecting' : 'terminal.reconnect');

  for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-key], [data-text]'))) {
    button.disabled = !inputReady;
  }
  ctrlButton.disabled = !inputReady;
  ctrlButton.setAttribute('aria-disabled', String(!inputReady));

  element('stale').hidden = connectionAttempt !== 'retry' && !stalePhases.has(phase ?? '');
  element('stale-message').hidden = !viewer && !needsAuth;
  exitedBanner.hidden = !(live && phase === 'exited' && !pendingStop);
  exitedCreateButton.disabled = createButton.disabled;
  if (!inputReady) {
    if (ctrl) setCtrlArmed(false);
    else ctrlButton.setAttribute('aria-pressed', 'false');
  }
}

function render(state: ControllerState): void {
  const previousPhase = currentState?.status;
  selectDraft(state.selected);
  currentState = state;
  if (stalePhases.has(state.status)) {
    closeConfirmation();
    if (isMobileLayout() && !stalePhases.has(previousPhase ?? '')) setSidebarVisible(false);
  }
  if (state.status === 'list' && isMobileLayout()) setSidebarVisible(true);
  renderControls();
  history.hidden = state.historyDropped === '0';
  history.textContent = t(state.status === 'exited' || state.reason?.startsWith('final_output_') ? 'terminal.historyTruncated' : 'terminal.historyTruncatedRunning');
  const live = canUseController();
  const signature = JSON.stringify([state.sessions, state.selected, [...stopRequests.values()], live, state.status, Boolean(connectionAttempt), locale]);
  if (signature !== renderSessions) {
    renderSessions = signature;
    list.replaceChildren();
    if (!state.sessions.length && live && !['listing', 'creating'].includes(state.status)) {
      const empty = document.createElement('li');
      empty.className = 'session-empty';
      empty.textContent = t('terminal.noRunningSessions');
      list.append(empty);
    }
    for (const session of state.sessions) {
      const row = document.createElement('li');
      const selected = session.ptyId === state.selected;
      if (selected) row.className = 'selected';

      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'session-open';
      open.disabled = !live;
      open.setAttribute('aria-current', String(selected));

      const titleRow = document.createElement('span');
      titleRow.className = 'session-title-row';
      const dot = document.createElement('span');
      dot.className = 'session-dot';
      const stopping = session.state === 'stopping' || hasStop(session.ptyId);
      dot.dataset.occupancy = stopping ? 'stopping' : session.occupancy;
      const nameSpan = document.createElement('span');
      nameSpan.className = 'session-name';
      nameSpan.textContent = session.name;
      titleRow.append(dot, nameSpan);

      const meta = document.createElement('span');
      meta.className = 'session-meta';
      const stateLabel = stopping
        ? t('terminal.stopping')
        : session.occupancy === 'other'
          ? t('terminal.controlledElsewhere')
          : session.occupancy === 'self'
            ? t('terminal.controlledHere')
            : t('terminal.detached');
      const timeText = formatSessionTime(session.createdAt);
      meta.textContent = [session.shell, stateLabel, timeText].filter(Boolean).join(' · ');

      open.append(titleRow, meta);
      open.addEventListener('click', () => attempt(() => {
        if (!canUseController() || stopping) return;
        haptic('light');
        if (session.occupancy === 'other') {
          confirm(() => t('terminal.takeoverTitle'), () => t('terminal.takeoverDetail'), () => controller?.requestTakeover(session));
        } else {
          controller?.attach(session);
          if (isMobileLayout()) setSidebarVisible(false);
        }
      }));

      const rowActions = document.createElement('div');
      rowActions.className = 'session-row-actions';

      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'session-action-btn';
      rename.disabled = !live;
      rename.setAttribute('aria-label', t('terminal.rename'));
      rename.title = t('terminal.rename');
      rename.append(svgIcon([
        'M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z',
      ]));
      rename.addEventListener('click', () => renameSession(session));

      const stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'session-action-btn danger';
      stop.setAttribute('aria-label', t('terminal.end'));
      stop.title = t('terminal.end');
      stop.append(svgIcon([
        'M3 6h18',
        'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6',
        'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2',
      ]));
      stop.addEventListener('click', () => stopSession(session));

      rowActions.append(rename, stop);
      row.append(open, rowActions);
      list.append(row);
    }
  }
}

function isValidSessionName(raw: string): boolean {
  const name = raw.trim();
  return Boolean(name) && [...name].length <= 64 && !/[\x00-\x1f\x7f-\x9f]/.test(name);
}

function renameSession(session: SessionInfo): void {
  if (!canUseController()) return;
  const renameDialog = element<HTMLDialogElement>('rename-dialog');
  const value = element<HTMLInputElement>('name');
  const save = element<HTMLButtonElement>('rename-save');
  value.value = session.name;
  save.disabled = !isValidSessionName(value.value);
  renameDialog.showModal();
  value.focus();
  value.select();
  const gen = pageGeneration;
  value.oninput = () => {
    save.disabled = !isValidSessionName(value.value);
  };
  value.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing && !save.disabled) {
      event.preventDefault();
      save.click();
    }
  };
  save.onclick = () => {
    if (gen !== pageGeneration || !canUseController()) return;
    const name = value.value.trim();
    if (!isValidSessionName(name)) return;
    attempt(() => controller?.rename(session.ptyId, name));
    value.value = '';
    renameDialog.close();
    haptic('light');
    showToast(t('terminal.renamed'), 1400);
  };
}
element('rename-cancel').addEventListener('click', () => {
  element<HTMLInputElement>('name').value = '';
  element<HTMLDialogElement>('rename-dialog').close();
});

function stopSession(session: SessionInfo): void {
  if (hasStop(session.ptyId)) { status.textContent = t('terminal.stopWaiting'); return; }
  confirm(() => t('terminal.endTitle', { session: session.name }), () => t('terminal.endDetail'), () => {
    if (!context) return;
    const stopId = crypto.randomUUID();
    stopRequests.set(stopId, { ptyId: session.ptyId, managerEpoch: context.managerEpoch });
    if (native({ type: 'stop', ptyId: session.ptyId, managerEpoch: context.managerEpoch, stopId })) {
      if (currentState) render(currentState);
      status.textContent = t('terminal.stopRequested');
    } else {
      stopRequests.delete(stopId);
      status.textContent = t('terminal.stopNotDelivered');
    }
  });
}

function paste(value: string, clearDraft = false): void {
  if (!inputReady || composing || !value || !viewer) return;
  if (new TextEncoder().encode(value).length > LIMITS.paste) {
    showToast(t('terminal.pasteTooLarge'));
    return;
  }
  const gen = pageGeneration, currentViewer = viewer;
  const deliver = () => {
    if (gen !== pageGeneration || !inputReady || currentViewer !== viewer || composing) return;
    attempt(() => {
      currentViewer.paste(value);
      haptic('light');
      if (clearDraft && draft.value === value) {
        draft.value = '';
        saveDraft();
        showToast(t('terminal.draftSent'), 1800);
      }
    });
  };
  if (/[\r\n]/.test(value)) confirm(() => t('terminal.confirmMultiline'), () => value, deliver);
  else deliver();
}

function copySelection(): void {
  const text = viewer?.selection();
  if (!text) {
    showToast(t('terminal.nothingToCopy'), 1500);
    return;
  }
  if (new TextEncoder().encode(text).length > LIMITS.backlog) {
    showToast(t('terminal.selectionTooLarge'));
    return;
  }
  if (native({ type: 'copy', text })) {
    showToast(t('terminal.copied'), 1400);
  } else {
    showToast(t('terminal.copyFailed'));
  }
}

function triggerLeave(): void {
  attempt(() => controller?.detach());
  native({ type: 'close' });
}

function triggerReconnect(): void {
  if (reconnectButton.disabled) return;
  setMoreMenuOpen(false);
  closeConfirmation();
  if (!native({ type: 'reconnect' })) {
    showToast(t('terminal.reconnectFailed'));
    return;
  }
  if (nativeWindow.nextingTerminalNative) connecting({ reconnecting: true });
}

function triggerClearScreen(): void {
  if (!inputReady || composing || !viewer) return;
  attempt(() => {
    viewer?.auxiliary('CtrlL');
    haptic('light');
    showToast(t('terminal.clearedScreen'), 1100);
  });
}

draft.addEventListener('compositionstart', () => { composing = true; sendButton.disabled = true; });
draft.addEventListener('compositionend', () => { composing = false; sendButton.disabled = !inputReady; });
draft.addEventListener('input', saveDraft);
draft.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing || composing || !inputReady) return;
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const primary = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (primary && !event.altKey && !event.shiftKey) {
    event.preventDefault();
    paste(draft.value, true);
  }
});
sendButton.addEventListener('click', () => paste(draft.value, true));
element('editor-close').addEventListener('click', () => setEditorOpen(false));

// Intercept xterm's own clipboard handler before it can send an unconfirmed paste.
screen.addEventListener('paste', event => {
  event.preventDefault();
  event.stopImmediatePropagation();
  paste(event.clipboardData?.getData('text/plain') ?? '');
}, true);

function dispatchCtrlChar(raw: string): boolean {
  if (raw.length !== 1 || !/[a-z@\[\\\]\^_?]/i.test(raw)) return false;
  const value = raw === '?' ? 127 : raw.toUpperCase().charCodeAt(0) & 31;
  attempt(() => viewer?.key(String.fromCharCode(value)));
  setCtrlArmed(false, true);
  renderModBanner('sent', raw.toUpperCase());
  haptic('light');
  return true;
}

screen.addEventListener('keydown', event => {
  if (!ctrl || event.isComposing || !inputReady) return;
  if (dispatchCtrlChar(event.key)) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}, true);

screen.addEventListener('beforeinput', event => {
  if (!ctrl || !inputReady) return;
  if (event.inputType === 'insertText' && typeof event.data === 'string' && event.data.length > 0) {
    if (dispatchCtrlChar(event.data)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    } else if (/[^\x00-\x7f]/.test(event.data)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      showToast(t('terminal.ctrlUseEnglish'), 2200);
    }
  }
}, true);

screen.addEventListener('compositionstart', () => {
  if (ctrl && inputReady) {
    showToast(t('terminal.ctrlUseEnglish'), 2200);
  }
}, true);

// Desktop native shortcuts: Cmd/Ctrl +/-/0 zoom, Cmd+C smart copy, Cmd+K clear, Cmd+B sidebar.
window.addEventListener('keydown', event => {
  if (dialog.open || element<HTMLDialogElement>('rename-dialog').open) return;
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const primary = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!primary || event.altKey) return;
  const key = event.key.toLowerCase();
  if (key === '=' || key === '+') {
    event.preventDefault();
    applyFontSize(currentFontSize + 1);
  } else if (key === '-') {
    event.preventDefault();
    applyFontSize(currentFontSize - 1);
  } else if (key === '0') {
    event.preventDefault();
    applyFontSize(defaultFontSize());
  } else if (key === 'k' && isMac && !event.shiftKey && inputReady) {
    event.preventDefault();
    triggerClearScreen();
  } else if (key === 'b' && (isMac ? !event.shiftKey : event.shiftKey)) {
    event.preventDefault();
    setSidebarVisible(sidebar.hidden);
  } else if (key === 'c' && (isMac ? !event.shiftKey : event.shiftKey)) {
    const selected = viewer?.selection();
    if (selected) {
      event.preventDefault();
      copySelection();
    }
  }
});

// Prevent mobile key bar buttons from stealing focus & dropping iOS keyboard.
element('keys').addEventListener('mousedown', event => {
  if ((event.target as HTMLElement)?.closest('button')) event.preventDefault();
});

ctrlButton.addEventListener('click', () => {
  if (!inputReady) return;
  haptic('light');
  setCtrlArmed(!ctrl);
  viewer?.focus();
});

modClearButton.addEventListener('click', () => {
  haptic('light');
  setCtrlArmed(false);
  viewer?.focus();
});

// Bind auxiliary & repeatable arrow keys.
for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-key]'))) {
  const keyName = button.dataset.key as AuxiliaryKey;
  const repeatable = button.dataset.repeat === 'true';
  const fire = () => attempt(() => {
    if (!composing && inputReady) {
      if (ctrl) setCtrlArmed(false);
      viewer?.auxiliary(keyName);
      haptic('light');
    }
  });
  if (repeatable) {
    let delayTimer: ReturnType<typeof setTimeout> | undefined;
    let repeatTimer: ReturnType<typeof setInterval> | undefined;
    const stopRepeat = () => {
      if (delayTimer) { clearTimeout(delayTimer); delayTimer = undefined; }
      if (repeatTimer) { clearInterval(repeatTimer); repeatTimer = undefined; }
    };
    button.addEventListener('pointerdown', event => {
      if (button.disabled) return;
      event.preventDefault();
      stopRepeat();
      fire();
      delayTimer = setTimeout(() => {
        repeatTimer = setInterval(() => {
          if (button.disabled || !inputReady) { stopRepeat(); return; }
          fire();
        }, 65);
      }, 350);
    });
    button.addEventListener('pointerup', stopRepeat);
    button.addEventListener('pointercancel', stopRepeat);
    button.addEventListener('pointerleave', stopRepeat);
  } else {
    button.addEventListener('click', fire);
  }
}

for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-text]'))) {
  const literal = button.dataset.text ?? '';
  button.addEventListener('click', () => attempt(() => {
    if (!composing && inputReady && literal) {
      viewer?.key(literal);
      haptic('light');
      viewer?.focus();
    }
  }));
}

element('copy').addEventListener('click', copySelection);
desktopCopyButton.addEventListener('click', copySelection);
refreshButton.addEventListener('click', () => { if (!refreshButton.disabled) attempt(() => controller?.list()); });
menuRefreshButton.addEventListener('click', () => {
  setMoreMenuOpen(false);
  if (!refreshButton.disabled) attempt(() => controller?.list());
});
createButton.addEventListener('click', () => {
  haptic('medium');
  attempt(() => controller?.create());
});
exitedCreateButton.addEventListener('click', () => {
  haptic('medium');
  attempt(() => controller?.create());
});
authenticateButton.addEventListener('click', () => {
  const active = controller;
  if (!active || authenticateButton.disabled) return;
  attempt(() => {
    active.requestAccess();
    verificationPending = true;
    renderControls();
    status.textContent = t('terminal.authRequesting');
  });
});
reconnectButton.addEventListener('click', triggerReconnect);
menuReconnectButton.addEventListener('click', triggerReconnect);
menu.addEventListener('click', () => setSidebarVisible(sidebar.hidden));
sessionTrigger.addEventListener('click', () => {
  if (isMobileLayout()) {
    haptic('light');
    setSidebarVisible(sidebar.hidden);
  }
});
sidebarBackdrop.addEventListener('click', () => setSidebarVisible(false));
sidebarClose.addEventListener('click', () => setSidebarVisible(false));

element('close').addEventListener('click', triggerLeave);
mobileCloseButton.addEventListener('click', triggerLeave);

const toggleDraft = () => {
  setMoreMenuOpen(false);
  haptic('light');
  setEditorOpen(editorElement.hidden);
};
inputModeButton.addEventListener('click', toggleDraft);
desktopDraftButton.addEventListener('click', toggleDraft);
menuDraftButton.addEventListener('click', toggleDraft);

menuClearButton.addEventListener('click', () => {
  setMoreMenuOpen(false);
  triggerClearScreen();
});

moreButton.addEventListener('click', () => {
  haptic('light');
  setMoreMenuOpen(moreMenu.hidden);
});
moreBackdrop.addEventListener('click', () => setMoreMenuOpen(false));

fontDecButton.addEventListener('click', () => applyFontSize(currentFontSize - 1));
fontIncButton.addEventListener('click', () => applyFontSize(currentFontSize + 1));
menuFontDecButton.addEventListener('click', () => applyFontSize(currentFontSize - 1));
menuFontIncButton.addEventListener('click', () => applyFontSize(currentFontSize + 1));

rotateButton.addEventListener('click', () => {
  setMoreMenuOpen(false);
  const landscape = window.innerWidth > window.innerHeight;
  native({ type: 'orientation', mode: landscape ? 'portrait' : 'landscape' });
});

element('hide-keyboard').addEventListener('click', () => {
  haptic('light');
  viewer?.blur();
  (document.activeElement as HTMLElement | null)?.blur?.();
});

scrollBottomButton.addEventListener('click', () => {
  haptic('light');
  viewer?.scrollToBottom();
  viewer?.focus();
});

function connecting(message: { reconnecting: boolean; hostName?: string; locale?: string; platform?: string }): void {
  if (message.platform) document.documentElement.dataset.platform = message.platform;
  if (message.locale) setLocale(message.locale);
  if (message.hostName) {
    hostDisplayName = message.hostName;
    updateHeaderTitle();
  }
  connectionAttempt = message.reconnecting ? 'retry' : 'initial';
  verificationPending = false;
  closeConfirmation();
  if (controller && currentState?.status !== 'disconnected') controller.disconnect();
  else renderControls();
}

function clear(): void {
  pageGeneration++;
  drafts.clear();
  draftSession = null;
  closeConfirmation();
  scrollUnsubscribe?.();
  scrollUnsubscribe = undefined;
  scrollBottomButton.hidden = true;
  controller?.dispose();
  controller = undefined;
  viewer = undefined;
  context = undefined;
  draft.value = '';
  syncDraftIndicators();
  setCtrlArmed(false);
  composing = false;
  screen.replaceChildren();
  list.replaceChildren();
  stopRequests.clear();
  renderSessions = '';
  element<HTMLInputElement>('name').value = '';
  element<HTMLDialogElement>('rename-dialog').close();
  setMoreMenuOpen(false);
  connectionAttempt = undefined;
  verificationPending = false;
  currentState = undefined;
  hostDisplayName = '';
  updateHeaderTitle();
  renderControls();
}

function start(config: { context: AuthenticatedContext; hostName: string; locale?: string; platform?: string }): void {
  if (config?.platform) document.documentElement.dataset.platform = config.platform;
  setLocale(config?.locale);
  const c = config?.context;
  if (
    !c ||
    c.scope !== 'terminal' ||
    !['accountId', 'controllerId', 'hostId', 'transportId', 'managerEpoch'].every(
      key => typeof c[key as keyof AuthenticatedContext] === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(c[key as keyof AuthenticatedContext]),
    ) ||
    ![c.policyVersion, c.stopGeneration].every(value => typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= 18446744073709551615n) ||
    typeof config.hostName !== 'string'
  ) {
    clear();
    renderDisconnected('invalid_page_context');
    return;
  }
  const sameOwner = context?.accountId === config.context.accountId && context?.hostId === config.context.hostId;
  const sameManager = sameOwner && context?.managerEpoch === config.context.managerEpoch;
  const pendingCreate = sameManager ? controller?.pendingCreation : undefined;
  const autoCreate = sameOwner ? (sameManager && !!controller?.autoCreationAvailable) : true;
  saveDraft();
  const savedDrafts = sameOwner ? new Map(drafts) : new Map<string, string>();
  const savedStops = sameOwner ? new Map(stopRequests) : new Map<string, { ptyId: string; managerEpoch: string }>();
  clear();
  for (const [id, value] of savedDrafts) drafts.set(id, value);
  for (const [id, pty] of savedStops) stopRequests.set(id, pty);
  context = Object.freeze({ ...config.context });
  hostDisplayName = config.hostName;
  updateHeaderTitle();
  const gen = pageGeneration;
  controller = new TerminalController({
    context,
    pendingCreate,
    autoCreate,
    id: () => crypto.randomUUID(),
    send: (bytes, channel) => gen === pageGeneration && native({ type: 'frame', channel, bytes: base64(bytes) }),
    changed: state => { if (gen === pageGeneration) { verificationPending = false; render(state); } },
    challenge: header => {
      const forwarded = native({ type: 'challenge', challengeId: header.challengeId });
      if (!forwarded) { verificationPending = false; renderControls(); }
      status.textContent = t(forwarded ? 'terminal.authCompleteInDialog' : 'terminal.authUnavailable');
    },
    digest: async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice().buffer)), b => b.toString(16).padStart(2, '0')).join(''),
    restore: async (json, onInput) => {
      const stage = document.createElement('div');
      stage.className = 'terminal-stage';
      stage.style.visibility = 'hidden';
      screen.append(stage);
      let fresh: ViewerRuntime;
      try {
        fresh = restoreViewer(json, {
          fontSize: currentFontSize,
          onInput,
          onLinkRequest: url => confirm(() => t('terminal.openLink'), () => url, () => native({ type: 'openLink', url })),
        });
        fresh.open(stage);
      } catch (error) {
        stage.remove();
        throw error;
      }
      if (gen !== pageGeneration) { fresh.dispose(); stage.remove(); throw new Error('page_changed'); }
      return {
        ...fresh,
        publish: () => {
          if (gen !== pageGeneration) throw new Error('page_changed');
          scrollUnsubscribe?.();
          screen.replaceChildren(stage);
          stage.style.visibility = 'visible';
          viewer = fresh;
          scrollUnsubscribe = fresh.onScrollChange(scrolledUp => { scrollBottomButton.hidden = !scrolledUp; });
          if (isMobileLayout()) setSidebarVisible(false);
        },
        dispose: () => {
          if (viewer === fresh) { scrollUnsubscribe?.(); scrollUnsubscribe = undefined; scrollBottomButton.hidden = true; }
          fresh.dispose();
          stage.remove();
        },
      };
    },
  });
  controller.start();
}

function renderDisconnected(reason = 'connection_lost'): void {
  render({ status: 'disconnected', sessions: [], selected: null, reason, historyDropped: '0' });
}

const api = Object.freeze({
  start,
  clear,
  connecting,
  receive(message: { channel: Channel; bytes: string }): void {
    try {
      if (message.channel !== CHANNELS.control && message.channel !== CHANNELS.output) throw new Error('channel');
      void controller?.receive(unbase64(message.bytes), message.channel).catch(() => {});
    } catch {
      controller?.disconnect('invalid_bridge_frame');
    }
  },
  setLocale(value: string): void {
    hostLocale = value;
    setLocale();
    if (currentState) render(currentState);
    else renderControls();
  },
  disconnect(message: { reason?: string; locale?: string }): void {
    if (message.locale) setLocale(message.locale);
    connectionAttempt = undefined;
    closeConfirmation();
    if (controller) controller.disconnect(message.reason);
    else renderDisconnected(message.reason);
  },
  stopUpdate(message: { stopId: string; status: 'pending' | 'terminated' | 'unknown' }): void {
    if (!stopRequests.has(message.stopId)) return;
    const finalOutput = currentState?.reason?.startsWith('final_output_');
    if (!finalOutput && !connectionAttempt) {
      status.textContent = message.status === 'terminated'
        ? t('terminal.stopConfirmed')
        : message.status === 'pending'
          ? t('terminal.stopWaiting')
          : t('terminal.stopUnknown');
    }
    if (message.status === 'terminated') {
      stopRequests.delete(message.stopId);
      if (!finalOutput && canUseController()) attempt(() => controller?.list());
    }
  },
});

Object.defineProperty(window, 'NextingTerminalPage', { value: api, writable: false, configurable: false });
window.addEventListener('pagehide', clear);

let sizeTimer: ReturnType<typeof setTimeout> | undefined;
function fit(): void {
  if (inputReady) {
    const size = viewer?.fitDimensions(screen);
    if (size) attempt(() => controller?.resize(size.cols, size.rows));
  }
}
new ResizeObserver(() => {
  updateOrientationButton();
  updateKeysOverflow();
  if (sizeTimer) clearTimeout(sizeTimer);
  sizeTimer = setTimeout(fit, 120);
}).observe(screen);
keysTrack?.addEventListener('scroll', updateKeysOverflow, { passive: true });
window.addEventListener('resize', () => {
  updateOrientationButton();
  updateKeysOverflow();
});

if (nativeWindow.webkit?.messageHandlers?.nextingTerminal) {
  document.documentElement.dataset.platform = 'ios';
}
if (isMobileLayout()) {
  setSidebarVisible(false);
}
syncFontUI();
syncDraftIndicators();
setLocale();
updateOrientationButton();
updateKeysOverflow();
renderControls();
