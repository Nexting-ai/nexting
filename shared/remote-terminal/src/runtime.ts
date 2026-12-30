import adapter from '../private/snapshot.cjs';
import { LIMITS, ProtocolError, type Size } from './protocol.js';
export const ENGINE_VERSION = '6.0.0';
export const SNAPSHOT_FORMAT = adapter.FORMAT;
export interface RuntimeOptions extends Size { scrollback?: number }
export interface CapturedSnapshot extends Size { json: string; historyDropped: number }
export function dimensions(options: RuntimeOptions): void {
  if (!Number.isInteger(options.cols) || options.cols < 10 || options.cols > 400 || !Number.isInteger(options.rows) || options.rows < 2 || options.rows > 200 || options.scrollback !== undefined && (!Number.isInteger(options.scrollback) || options.scrollback < 0 || options.scrollback > 100000)) throw new ProtocolError('invalid_dimensions');
}
export function decodeSnapshot(json: string) { return adapter.decodeSnapshot(json); }
export function capture(terminal: object, maxBytes = LIMITS.snapshot): CapturedSnapshot {
  const snapshot = adapter.capture(terminal,ENGINE_VERSION,{maxBytes});
  return { json: JSON.stringify(snapshot), cols: snapshot.cols, rows: snapshot.rows, historyDropped: snapshot.historyDropped };
}
/** Promise queue bounds callers independently of xterm's internal write buffer. */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private bytes = 0;
  private closed = false;
  private rejectClosed!: (error: Error) => void;
  private readonly stopped = new Promise<never>((_resolve,reject) => { this.rejectClosed = reject; });
  constructor() { void this.stopped.catch(() => undefined); }
  run<T>(bytes: number, action: () => Promise<T> | T): Promise<T> {
    if (this.closed) return Promise.reject(new ProtocolError('runtime_closed'));
    if (this.bytes + bytes > LIMITS.backlog) return Promise.reject(new ProtocolError('parser_backpressure'));
    this.bytes += bytes;
    const work = this.tail.then(() => { if (this.closed) throw new ProtocolError('runtime_closed'); return action(); });
    const result = Promise.race([work,this.stopped]);
    this.tail = result.then(() => undefined, () => undefined).finally(() => { this.bytes -= bytes; });
    return result;
  }
  close(): void { this.closed = true; this.rejectClosed(new ProtocolError('runtime_closed')); }
}
