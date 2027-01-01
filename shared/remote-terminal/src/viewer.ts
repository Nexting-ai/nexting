import { Terminal } from '@xterm/xterm';
import manifest from '@xterm/xterm/package.json' with { type: 'json' };
import adapter from '../private/snapshot.cjs';
import { dimensions, ENGINE_VERSION, SerialQueue, type RuntimeOptions } from './runtime.js';
import { LIMITS, ProtocolError } from './protocol.js';

export type AuxiliaryKey =
  | 'Enter'
  | 'Escape'
  | 'Tab'
  | 'Backspace'
  | 'Up'
  | 'Down'
  | 'Left'
  | 'Right'
  | 'Home'
  | 'End'
  | 'CtrlC'
  | 'CtrlD'
  | 'CtrlZ'
  | 'CtrlL'
  | 'CtrlA'
  | 'CtrlE';

export interface ViewerOptions extends RuntimeOptions {
  fontSize?: number;
  onInput(bytes: Uint8Array): void;
  /** Must ask the user before navigation. No default opener exists. */
  onLinkRequest?(url: string): void;
}

const FONT_FAMILY = 'ui-monospace, "SF Mono", Menlo, Monaco, "Cascadia Mono", Consolas, monospace';
const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 20;

function clampFontSize(size: number): number {
  if (!Number.isFinite(size)) return 13;
  return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(size)));
}

function make(options: ViewerOptions, snapshot?: ReturnType<typeof adapter.decodeSnapshot>) {
  if (manifest.version !== ENGINE_VERSION) throw new ProtocolError('engine_version_mismatch');
  dimensions(options);
  let currentFontSize = clampFontSize(options.fontSize ?? 13);
  const terminal = new Terminal({
    cols: options.cols,
    rows: options.rows,
    ...(options.scrollback === undefined ? {} : { scrollback: options.scrollback }),
    fontFamily: FONT_FAMILY,
    fontSize: currentFontSize,
    lineHeight: 1.28,
    allowProposedApi: true,
    logLevel: 'off',
    disableStdin: true,
    linkHandler: { activate: (_event, uri) => { if (/^https?:\/\//i.test(uri)) options.onLinkRequest?.(uri); } },
  });
  const queue = new SerialQueue(), encoder = new TextEncoder();
  let inputEnabled = false, opened = false, disposed = false;
  let composing = false, abortedComposition = false;
  try {
    adapter.prepare(terminal, ENGINE_VERSION, { role: 'viewer' });
    if (snapshot) adapter.restore(terminal, snapshot, ENGINE_VERSION);
  } catch (error) {
    terminal.dispose();
    throw error;
  }
  terminal.onData(data => { if (inputEnabled) options.onInput(encoder.encode(data)); });
  terminal.onBinary(data => { if (inputEnabled) options.onInput(Uint8Array.from(data, ch => ch.charCodeAt(0))); });
  const scrollListeners = new Set<(scrolledUp: boolean) => void>();
  let lastScrolledUp = false;
  const computeScrolledUp = (): boolean => {
    if (disposed) return false;
    const active = terminal.buffer.active;
    return active.baseY > 0 && active.viewportY < active.baseY;
  };
  const notifyScroll = () => {
    const next = computeScrolledUp();
    if (next === lastScrolledUp) return;
    lastScrolledUp = next;
    for (const listener of scrollListeners) listener(next);
  };
  const scrollSub = terminal.onScroll(notifyScroll);
  const writeSub = terminal.onWriteParsed(notifyScroll);
  const dispose = () => {
    disposed = true;
    inputEnabled = false;
    scrollListeners.clear();
    scrollSub.dispose();
    writeSub.dispose();
    queue.close();
    terminal.dispose();
  };
  return Object.freeze({
    /** Publish only after this returns. Failure disposes the unpublished terminal. */
    open(element: HTMLElement): void {
      if (opened || disposed) throw new ProtocolError('viewer_not_fresh');
      try {
        terminal.open(element);
        adapter.syncPalette(terminal);
        opened = true;
        terminal.textarea?.addEventListener('compositionstart', () => { composing = true; abortedComposition = !inputEnabled; }, true);
        terminal.textarea?.addEventListener('compositionend', event => {
          composing = false;
          if (abortedComposition || !inputEnabled) {
            event.stopImmediatePropagation();
            if (terminal.textarea) terminal.textarea.value = '';
          }
        }, true);
        notifyScroll();
      } catch (error) {
        dispose();
        throw error;
      }
    },
    write(bytes: Uint8Array): Promise<void> {
      if (!(bytes instanceof Uint8Array) || bytes.length > LIMITS.backlog) return Promise.reject(new ProtocolError('parser_backpressure'));
      const owned = bytes.slice();
      return queue.run(owned.length, () => new Promise<void>(resolve => terminal.write(owned, resolve)));
    },
    resize(cols: number, rows: number): Promise<void> {
      dimensions({ cols, rows });
      return queue.run(0, () => terminal.resize(cols, rows));
    },
    setInputEnabled(enabled: boolean): void {
      inputEnabled = enabled && opened && !disposed;
      if (!inputEnabled && composing) abortedComposition = true;
      if (!disposed) terminal.options.disableStdin = !inputEnabled;
    },
    setFontSize(size: number): number {
      currentFontSize = clampFontSize(size);
      if (!disposed) terminal.options.fontSize = currentFontSize;
      return currentFontSize;
    },
    fontSize(): number {
      return currentFontSize;
    },
    focus(): void { if (!disposed) terminal.focus(); },
    blur(): void { if (!disposed) terminal.blur(); },
    scrollToBottom(): void { if (!disposed) { terminal.scrollToBottom(); notifyScroll(); } },
    isScrolledUp(): boolean { return computeScrolledUp(); },
    onScrollChange(listener: (scrolledUp: boolean) => void): () => void {
      scrollListeners.add(listener);
      listener(computeScrolledUp());
      return () => { scrollListeners.delete(listener); };
    },
    selection(): string { return disposed ? '' : terminal.getSelection(); },
    /** Measure rendered cells; never guess font metrics or expose private xterm state. */
    fitDimensions(element: HTMLElement): { cols: number; rows: number } | undefined {
      const screen = terminal.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
      if (!screen || screen.width <= 0 || screen.height <= 0) return;
      const width = screen.width / terminal.cols, height = screen.height / terminal.rows;
      const horizontalMargin = element.clientWidth < 700 ? 12 : 16;
      return {
        cols: Math.max(10, Math.min(400, Math.floor(Math.max(0, element.clientWidth - horizontalMargin) / width))),
        rows: Math.max(2, Math.min(200, Math.floor(Math.max(0, element.clientHeight - 8) / height))),
      };
    },
    /** Caller owns explicit multiline confirmation. Uses xterm bracketed-paste mode. */
    paste(text: string): void { if (!inputEnabled || composing) throw new ProtocolError('input_gate_closed'); terminal.paste(text); },
    key(text: string): void { if (!inputEnabled || composing) throw new ProtocolError('input_gate_closed'); terminal.input(text, true); },
    auxiliary(name: AuxiliaryKey): void {
      if (!inputEnabled || composing) throw new ProtocolError('input_gate_closed');
      const arrows: Record<string, string> = { Up: 'A', Down: 'B', Right: 'C', Left: 'D', Home: 'H', End: 'F' };
      const keys: Record<string, string> = {
        Enter: '\r',
        Escape: '\u001b',
        Tab: '\t',
        Backspace: '\u007f',
        CtrlC: '\u0003',
        CtrlD: '\u0004',
        CtrlZ: '\u001a',
        CtrlL: '\u000c',
        CtrlA: '\u0001',
        CtrlE: '\u0005',
      };
      const text = arrows[name] ? '\u001b' + (terminal.modes.applicationCursorKeysMode ? 'O' : '[') + arrows[name] : keys[name];
      if (text) terminal.input(text, true);
    },
    dispose,
  });
}

export function createViewerRuntime(options: ViewerOptions) { return make(options); }
export function restoreViewer(json: string, options: Omit<ViewerOptions, 'cols' | 'rows'>) {
  const snapshot = adapter.decodeSnapshot(json);
  return make({ ...options, cols: snapshot.cols, rows: snapshot.rows }, snapshot);
}
export type ViewerRuntime = ReturnType<typeof createViewerRuntime>;
