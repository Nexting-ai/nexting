import headless from '@xterm/headless';
import manifest from '@xterm/headless/package.json' with { type: 'json' };
import adapter from '../private/snapshot.cjs';
import { Framer } from '../private/framer.cjs';
import { addOffset, LIMITS, ProtocolError, type Decimal } from './protocol.js';
import { capture, dimensions, ENGINE_VERSION, SerialQueue, type RuntimeOptions } from './runtime.js';
export interface ParsedOutput { bytes: Uint8Array; offset: Decimal; nextOffset: Decimal; warnings: number }
/** No Terminal handle escapes: addons, parser handlers and Unicode providers cannot be replaced. */
export function createHostRuntime(options: RuntimeOptions, onReply: (bytes: Uint8Array) => void) {
  if (manifest.version !== ENGINE_VERSION) throw new ProtocolError('engine_version_mismatch');
  dimensions(options);
  const terminal = new headless.Terminal({ cols: options.cols, rows: options.rows, ...(options.scrollback === undefined ? {} : {scrollback: options.scrollback}), allowProposedApi: true, logLevel: 'off' });
  adapter.prepare(terminal,ENGINE_VERSION,{role:'host'});
  const queue = new SerialQueue(), framer = new Framer(), encoder = new TextEncoder();
  let offset: Decimal = '0';
  terminal.onData(value => onReply(encoder.encode(value)));
  return Object.freeze({
    write(bytes: Uint8Array): Promise<ParsedOutput> {
      if (!(bytes instanceof Uint8Array) || bytes.length > LIMITS.backlog) return Promise.reject(new ProtocolError('parser_backpressure'));
      const owned = bytes.slice();
      return queue.run(owned.length,async () => {
        const before = offset, normalized = encoder.encode(framer.push(owned));
        if (normalized.length) await new Promise<void>(resolve => terminal.write(normalized,resolve));
        offset = addOffset(offset,normalized.length);
        return { bytes: normalized, offset: before, nextOffset: offset, warnings: framer.warnings };
      });
    },
    resize(cols: number, rows: number): Promise<void> {
      dimensions({cols,rows}); return queue.run(0,() => terminal.resize(cols,rows));
    },
    /** Manager closes attachment gates before calling: successful capture can trim host history. */
    snapshot(maxBytes = LIMITS.snapshot) {
      return queue.run(0,() => ({ ...capture(terminal,maxBytes), cutOffset: offset }));
    },
    dispose(): void { queue.close(); terminal.dispose(); }
  });
}
export type HostRuntime = ReturnType<typeof createHostRuntime>;
