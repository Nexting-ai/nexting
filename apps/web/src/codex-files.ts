import type { Frame } from './crypto.js';

/**
 * Opening a file a Codex card mentions. The phone never opens a local file
 * URL: it asks the paired computer for the file through the session
 * protocol, the same two steps the production app uses. First
 * `cc_read_file` (metadata only) returns the file's kind and a fingerprint;
 * a text file is then streamed with `cc_file_stream_start`, one chunk per
 * acknowledgement, and decoded here. Only readable text reaches the app.
 */
export const FILE_TEXT_LIMIT = 512 * 1024;
const TEXT_FAMILIES = new Set(['text', 'markdown', 'html']);

/** `data`: the file's bytes (base64), decoded as UTF-8 by the app. */
export type FileRead = { requestId: string; title: string; data?: string; family?: string; truncated?: boolean; error?: string };
type Pending = { requestId: string; sessionId: string; path: string; cwd?: string; title: string; family?: string; streamId?: string; chunks: Uint8Array[]; bytes: number; next: number };
type Send = (frame: Frame) => void;
const record = (value: unknown): value is Frame => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Base64 helpers of the runtime (CryptoKit in the app, the browser codec on the web). */
export type ByteCodec = { base64(bytes: Uint8Array): string; bytes(encoded: string): Uint8Array };

export class CodexFileReads {
  constructor(private readonly codec: ByteCodec) {}
  private reads = new Map<string, Pending>();
  private streams = new Map<string, string>();
  clear(): void { this.reads.clear(); this.streams.clear(); }

  /** The metadata request for `path` (as shown on the card) in `cwd`. */
  start(requestId: string, sessionId: string, path: string, cwd?: string): Frame {
    if (!/^[A-Za-z0-9-]{8,80}$/.test(requestId) || this.reads.has(requestId)) throw new Error('Invalid file request.');
    if (typeof path !== 'string' || !path || path.length > 4096 || path.includes('\u0000')) throw new Error('This file cannot be opened.');
    if (this.reads.size >= 8) throw new Error('Too many files are opening. Try again.');
    const title = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
    this.reads.set(requestId, { requestId, sessionId, path, ...(cwd ? { cwd } : {}), title, chunks: [], bytes: 0, next: 0 });
    return { type: 'cc_read_file', requestId, sessionId, path, ...(cwd ? { cwd } : {}), metadataOnly: true, maxBytes: FILE_TEXT_LIMIT };
  }

  /** A frame for the read could not be sent: the read ends with `error`. */
  fail(requestId: unknown, error: string): FileRead | undefined {
    const owner = typeof requestId === 'string' ? this.streams.get(requestId) ?? (this.reads.has(requestId) ? requestId : undefined) : undefined;
    const read = owner ? this.reads.get(owner) : undefined;
    if (!read || !owner) return;
    this.reads.delete(owner);
    if (read.streamId) this.streams.delete(read.streamId);
    return { requestId: read.requestId, title: read.title, error };
  }

  /** Consumes a file frame of a read this phone started. Returns the
   * finished read when there is one to show; frames to send go to `send`. */
  receive(frame: Frame, send: Send): FileRead | undefined | false {
    if (frame.type === 'cc_file_result') {
      const read = typeof frame.requestId === 'string' ? this.reads.get(frame.requestId) : undefined;
      if (!read) return false;
      const done = (result: Omit<FileRead, 'requestId' | 'title'>) => { this.reads.delete(read.requestId); return { requestId: read.requestId, title: read.title, ...result }; };
      if (typeof frame.error === 'string' && frame.error) return done({ error: frame.error });
      const family = typeof frame.family === 'string' ? frame.family : frame.kind === 'text' ? 'text' : undefined;
      if (frame.kind !== 'text' || !family || !TEXT_FAMILIES.has(family)) return done({ error: 'unsupported', ...(family ? { family } : {}) });
      if (typeof frame.sourceFingerprint !== 'string' || !frame.sourceFingerprint) return done({ error: 'unavailable' });
      const streamId = crypto.randomUUID();
      read.streamId = streamId; this.streams.set(streamId, read.requestId);
      read.family = family;
      send({ type: 'cc_file_stream_start', requestId: streamId, sessionId: read.sessionId, path: read.path,
        ...(read.cwd ? { cwd: read.cwd } : {}), sourceFingerprint: frame.sourceFingerprint, maxBytes: FILE_TEXT_LIMIT });
      return;
    }
    if (typeof frame.type !== 'string' || !frame.type.startsWith('cc_file_stream_')) return false;
    const owner = typeof frame.requestId === 'string' ? this.streams.get(frame.requestId) : undefined;
    const read = owner ? this.reads.get(owner) : undefined;
    if (!read || !owner) return false;
    const finish = (result: Omit<FileRead, 'requestId' | 'title'>) => {
      this.reads.delete(owner); this.streams.delete(read.streamId!);
      return { requestId: read.requestId, title: read.title, family: read.family, ...result };
    };
    if (frame.type === 'cc_file_stream_begin') return;
    if (frame.type === 'cc_file_stream_error') return finish({ error: typeof frame.error === 'string' ? frame.error : 'read_failed' });
    if (frame.type === 'cc_file_stream_chunk') {
      const bytes = typeof frame.contentBase64 === 'string' ? this.decode(frame.contentBase64) : undefined;
      if (frame.sequence !== read.next || !bytes) {
        send({ type: 'cc_file_stream_cancel', requestId: read.streamId, sessionId: read.sessionId });
        return finish({ error: 'read_failed' });
      }
      read.next++;
      const room = FILE_TEXT_LIMIT - read.bytes;
      read.chunks.push(bytes.subarray(0, Math.max(0, room))); read.bytes += Math.min(bytes.length, Math.max(0, room));
      if (bytes.length > room) {
        send({ type: 'cc_file_stream_cancel', requestId: read.streamId, sessionId: read.sessionId });
        return finish({ data: this.data(read), truncated: true });
      }
      send({ type: 'cc_file_stream_ack', requestId: read.streamId, sessionId: read.sessionId, sequence: frame.sequence });
      return;
    }
    if (frame.type === 'cc_file_stream_end') return finish({ data: this.data(read), truncated: read.bytes >= FILE_TEXT_LIMIT });
    return;
  }

  private decode(encoded: string): Uint8Array | undefined {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return;
    try { return this.codec.bytes(encoded); } catch { return; }
  }

  private data(read: Pending): string {
    const all = new Uint8Array(read.bytes); let offset = 0;
    for (const chunk of read.chunks) { all.set(chunk, offset); offset += chunk.length; }
    return this.codec.base64(all);
  }
}

export const isFileFrame = (frame: unknown): boolean => record(frame) && typeof frame.type === 'string'
  && (frame.type === 'cc_file_result' || frame.type.startsWith('cc_file_stream_'));
