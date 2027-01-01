/** Canonical v1 wire vocabulary. Identity claims never authenticate a sender. */
export const CHANNELS = { control: 'terminal-control-v1', output: 'terminal-output-v1' } as const;
export type Channel = typeof CHANNELS[keyof typeof CHANNELS];
export const LIMITS = Object.freeze({ control: 8192, input: 4096, output: 16384, header: 8192,
  snapshot: 8 * 1024 * 1024, backlog: 1024 * 1024, paste: 65536 });
export const CAPABILITIES = ['terminal.pty.v1', 'session.terminalOnly.v1', 'terminal.snapshot.xterm.v1', 'terminal.lockedAccess.osPassword.v1'] as const;
export type Decimal = string;
export const UINT64_MAX = 18446744073709551615n;
export function uint64(value: unknown): Decimal {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) > UINT64_MAX) throw new ProtocolError('invalid_uint64');
  return value;
}
export function addOffset(value: Decimal, bytes: number): Decimal {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new ProtocolError('invalid_length');
  return uint64((BigInt(uint64(value)) + BigInt(bytes)).toString());
}
export class ProtocolError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'ProtocolError'; }
}
export interface Common {
  v: 1; requestId: string; transportId: string; hostId: string; managerEpoch: string;
  policyVersion: Decimal; stopGeneration: Decimal;
}
export interface Attachment { ptyId: string; attachEpoch: Decimal }
export interface Size { cols: number; rows: number }
export interface SessionInfo { ptyId: string; name: string; shell: string; createdAt: Decimal;
  state: 'running' | 'stopping'; occupancy: 'self' | 'other' | 'detached'; attachEpoch: Decimal }
type Command =
  | { type: 'hello'; capabilities: string[] }
  | { type: 'list'; cursor?: string }
  | { type: 'listed'; sessions: SessionInfo[]; nextCursor?: string }
  | ({ type: 'create'; profileId: 'default' } & Size)
  | ({ type: 'created'; ptyId: string; name: string; shell: string } & Size)
  | { type: 'attach' | 'takeover'; ptyId: string; expectedAttachEpoch: Decimal }
  | ({ type: 'attached'; snapshotId: string; cutOffset: Decimal; historyDropped: Decimal } & Attachment & Size)
  | ({ type: 'input'; inputSeq: Decimal } & Attachment)
  | ({ type: 'inputAccepted'; inputSeq: Decimal } & Attachment)
  | ({ type: 'resize' | 'sizeApplied'; resizeSeq: Decimal } & Attachment & Size)
  | ({ type: 'snapshotBegin'; snapshotId: string; cutOffset: Decimal; totalBytes: number; sha256: string; historyDropped: Decimal; engine: '6.0.0' } & Attachment & Size)
  | ({ type: 'snapshotChunk'; snapshotId: string; chunkOffset: number } & Attachment)
  | ({ type: 'snapshotEnd'; snapshotId: string } & Attachment)
  | ({ type: 'snapshotApplied'; snapshotId: string; cutOffset: Decimal } & Attachment)
  | ({ type: 'output'; offset: Decimal } & Attachment)
  | ({ type: 'outputAck' | 'ready'; nextOffset: Decimal } & Attachment)
  | ({ type: 'detach' } & Attachment)
  | { type: 'rename'; ptyId: string; name: string }
  | { type: 'renamed'; ptyId: string; name: string }
  | { type: 'terminate' | 'status'; ptyId: string; stopId: string }
  | { type: 'stopStatus'; ptyId: string; stopId: string; status: 'accepted' | 'stopping' | 'terminated' | 'unknown' }
  | ({ type: 'exited'; nextOffset: Decimal; exitCode: number | null; signal: string | null } & Attachment)
  | { type: 'authRequest'; purpose: 'access' | 'takeover'; ptyId?: string; expectedAttachEpoch?: Decimal }
  | { type: 'authChallenge'; challengeId: string; lockEpoch: Decimal; expiresAt: Decimal; purpose: 'access' | 'takeover'; ptyId?: string; expectedAttachEpoch?: Decimal }
  | { type: 'authSubmit'; challengeId: string; nativeSecretRef: string }
  | { type: 'nativeAuthSubmit'; challengeId: string; lockEpoch: Decimal }
  | { type: 'authCancel'; challengeId: string }
  | { type: 'authResult'; challengeId: string; outcome: 'success' | 'invalid' | 'cancelled' | 'unsupported' | 'rate_limited' | 'expired' }
  | { type: 'accessSuspended'; reason: string }
  | { type: 'policySynced' }
  | { type: 'error'; code: string };
export type FrameHeader = Common & Command;
export type Frame = Readonly<{ header: FrameHeader; payload: Uint8Array }>;
export type FrameType = FrameHeader['type'];

// This small JSON Schema subset drives both validation and cross-language artifacts.
export interface Schema { type?: string | string[]; const?: unknown; enum?: readonly unknown[]; pattern?: string;
  minLength?: number; maxLength?: number; minimum?: number; maximum?: number; maxItems?: number;
  items?: Schema; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: false }
const id: Schema = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' };
// Lexical upper bound is included in generated JSON Schema for non-JS decoders.
const maximum = UINT64_MAX.toString();
const prefixes = [...maximum].flatMap((digit,index) => {
  const low = index === 0 ? 1 : 0, high = Number(digit)-1;
  return high < low ? [] : [maximum.slice(0,index) + (low === high ? String(low) : `[${low}-${high}]`) + `[0-9]{${maximum.length-index-1}}`];
});
const decimal: Schema = { type: 'string', pattern: `^(0|[1-9][0-9]{0,18}|${[...prefixes,maximum].join('|')})$` };
const name: Schema = { type: 'string', minLength: 1, maxLength: 64, pattern: '^[^\\u0000-\\u001f\\u007f-\\u009f]+$' };
const integer = (minimum: number, maximum: number): Schema => ({ type: 'integer', minimum, maximum });
const enumeration = (...values: string[]): Schema => ({ type: 'string', enum: values });
const size = { cols: integer(10, 400), rows: integer(2, 200) };
const attachment = { ptyId: id, attachEpoch: decimal };
const common = { v: { const: 1 }, requestId: id, transportId: id, hostId: id, managerEpoch: id, policyVersion: decimal, stopGeneration: decimal };
const purpose = { purpose: enumeration('access', 'takeover'), ptyId: id, expectedAttachEpoch: decimal };
const session = { type: 'object', additionalProperties: false, properties: { ptyId: id, name, shell: { type: 'string', minLength: 1, maxLength: 256 }, createdAt: decimal, state: enumeration('running','stopping'), occupancy: enumeration('self','other','detached'), attachEpoch: decimal }, required: ['ptyId','name','shell','createdAt','state','occupancy','attachEpoch'] } satisfies Schema;
const fields: Record<FrameType, Record<string, Schema>> = {
  hello: { capabilities: { type: 'array', maxItems: 16, items: id } }, list: {cursor:id}, listed: { sessions: { type: 'array', maxItems: 4096, items: session }, nextCursor:id },
  create: { profileId: { const: 'default' }, ...size }, created: { ptyId: id, name, shell: session.properties.shell, ...size },
  attach: { ptyId: id, expectedAttachEpoch: decimal }, takeover: { ptyId: id, expectedAttachEpoch: decimal },
  attached: { ...attachment, ...size, snapshotId: id, cutOffset: decimal, historyDropped: decimal },
  input: { ...attachment, inputSeq: decimal }, inputAccepted: { ...attachment, inputSeq: decimal },
  resize: { ...attachment, ...size, resizeSeq: decimal }, sizeApplied: { ...attachment, ...size, resizeSeq: decimal },
  snapshotBegin: { ...attachment, ...size, snapshotId: id, cutOffset: decimal, totalBytes: integer(1,LIMITS.snapshot), sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' }, historyDropped: decimal, engine: { const: '6.0.0' } },
  snapshotChunk: { ...attachment, snapshotId: id, chunkOffset: integer(0,LIMITS.snapshot-1) }, snapshotEnd: { ...attachment, snapshotId: id },
  snapshotApplied: { ...attachment, snapshotId: id, cutOffset: decimal }, output: { ...attachment, offset: decimal },
  outputAck: { ...attachment, nextOffset: decimal }, ready: { ...attachment, nextOffset: decimal }, detach: attachment,
  rename: { ptyId: id, name }, renamed: { ptyId: id, name }, terminate: { ptyId: id, stopId: id }, status: { ptyId: id, stopId: id },
  stopStatus: { ptyId: id, stopId: id, status: enumeration('accepted','stopping','terminated','unknown') },
  exited: { ...attachment, nextOffset: decimal, exitCode: { type: ['integer','null'], minimum: -2147483648, maximum: 2147483647 }, signal: { type: ['string','null'], maxLength: 32 } },
  authRequest: purpose, authChallenge: { ...purpose, challengeId: id, lockEpoch: decimal, expiresAt: decimal },
  authSubmit: { challengeId: id, nativeSecretRef: id }, nativeAuthSubmit: { challengeId: id, lockEpoch: decimal }, authCancel: { challengeId: id },
  authResult: { challengeId: id, outcome: enumeration('success','invalid','cancelled','unsupported','rate_limited','expired') },
  accessSuspended: { reason: id }, policySynced: {}, error: { code: id }
};
export const HEADER_SCHEMAS: Record<string, Schema> = Object.fromEntries(Object.entries(fields).map(([type, extra]) => {
  const properties = { ...common, type: { const: type }, ...extra };
  return [type, { type: 'object', properties, required: Object.keys(properties).filter(k => !(['authRequest','authChallenge'].includes(type) && ['ptyId','expectedAttachEpoch'].includes(k)) && !(type==='list'&&k==='cursor') && !(type==='listed'&&k==='nextCursor')), additionalProperties: false }];
}));
function freezeSchema(schema: Schema): void {
  if (schema.properties) { Object.values(schema.properties).forEach(freezeSchema); Object.freeze(schema.properties); }
  if (schema.items) freezeSchema(schema.items);
  if (schema.required) Object.freeze(schema.required);
  if (schema.enum) Object.freeze(schema.enum);
  Object.freeze(schema);
}
Object.values(HEADER_SCHEMAS).forEach(freezeSchema); Object.freeze(HEADER_SCHEMAS);
function matches(value: unknown, schema: Schema): boolean {
  if ('const' in schema && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(t => t === 'null' ? value === null : t === 'integer' ? typeof value === 'number' && Number.isSafeInteger(value) : t === 'array' ? Array.isArray(value) : t === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value) : typeof value === t)) return false;
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && [...value].length < schema.minLength || schema.maxLength !== undefined && [...value].length > schema.maxLength || schema.pattern && !new RegExp(schema.pattern,'u').test(value)) return false;
    if (schema === decimal) { try { uint64(value); } catch { return false; } }
  }
  if (typeof value === 'number' && (schema.minimum !== undefined && value < schema.minimum || schema.maximum !== undefined && value > schema.maximum)) return false;
  if (Array.isArray(value) && (schema.maxItems !== undefined && value.length > schema.maxItems || schema.items && !value.every(v => matches(v,schema.items!)))) return false;
  if (schema.properties) {
    const obj = value as Record<string, unknown>;
    if (schema.required?.some(k => !Object.hasOwn(obj,k)) || Object.keys(obj).some(k => !Object.hasOwn(schema.properties!,k) || !matches(obj[k],schema.properties![k]!))) return false;
  }
  return true;
}
export function validateHeader(value: unknown): FrameHeader {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProtocolError('invalid_header');
  const type = (value as Record<string, unknown>).type;
  if (typeof type !== 'string' || !Object.hasOwn(HEADER_SCHEMAS,type) || !matches(value,HEADER_SCHEMAS[type]!)) throw new ProtocolError('invalid_header');
  const header = value as FrameHeader;
  if (header.type === 'authRequest' || header.type === 'authChallenge') {
    if ((header.purpose === 'takeover') !== (header.ptyId !== undefined && header.expectedAttachEpoch !== undefined) || (header.purpose === 'access' && (header.ptyId !== undefined || header.expectedAttachEpoch !== undefined))) throw new ProtocolError('invalid_auth_purpose');
  }
  return header;
}
export function channelFor(type: FrameType): Channel {
  return ['snapshotBegin','snapshotChunk','snapshotEnd','output'].includes(type) ? CHANNELS.output : CHANNELS.control;
}
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8',{ fatal: true });
function validatePayload(header: FrameHeader, length: number): void {
  if (header.type === 'nativeAuthSubmit' || header.type === 'authSubmit') throw new ProtocolError('native_only');
  if (header.type === 'input') { if (length < 1 || length > LIMITS.input) throw new ProtocolError('input_size'); }
  else if (header.type === 'output' || header.type === 'snapshotChunk') { if (!length) throw new ProtocolError('empty_payload'); }
  else if (length) throw new ProtocolError('unexpected_payload');
}
/** Prefix is body bytes excluding first u32, then JSON length; network byte order. */
export function encodeFrame(header: FrameHeader, payload = new Uint8Array()): Uint8Array {
  validateHeader(header); validatePayload(header,payload.length);
  const json = encoder.encode(JSON.stringify(header));
  const total = 8 + json.length + payload.length;
  const limit = channelFor(header.type) === CHANNELS.control ? LIMITS.control : LIMITS.output;
  if (json.length > LIMITS.header || total > limit) throw new ProtocolError('frame_size');
  const bytes = new Uint8Array(total); const view = new DataView(bytes.buffer);
  view.setUint32(0,total-4); view.setUint32(4,json.length); bytes.set(json,8); bytes.set(payload,8+json.length); return bytes;
}
function rejectDuplicateKeys(json: string): void {
  const stack: { kind: 'object'|'array'; key: boolean; keys: Set<string> }[] = [];
  // JSON has already parsed successfully; only structural/string tokens matter here.
  for (const token of json.match(/"(?:\\.|[^"\\])*"|[{}\[\]:,]/g) ?? []) {
    if (token === '{' || token === '[') stack.push({kind: token === '{' ? 'object' : 'array',key:true,keys:new Set()});
    else if (token === '}' || token === ']') stack.pop();
    else {
      const top = stack.at(-1);
      if (top?.kind !== 'object') continue;
      if (token === ',') top.key = true;
      else if (token.startsWith('"') && top.key) {
        const key = JSON.parse(token) as string;
        if (top.keys.has(key)) throw new ProtocolError('duplicate_key');
        top.keys.add(key); top.key = false;
      }
    }
  }
}
export function decodeFrame(bytes: Uint8Array, channel: Channel): Frame {
  if (channel !== CHANNELS.control && channel !== CHANNELS.output) throw new ProtocolError('invalid_channel');
  const limit = channel === CHANNELS.control ? LIMITS.control : LIMITS.output;
  if (!(bytes instanceof Uint8Array) || bytes.length < 8 || bytes.length > limit) throw new ProtocolError('frame_size');
  const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength); const jsonLength = view.getUint32(4);
  if (view.getUint32(0) !== bytes.length-4 || jsonLength < 2 || jsonLength > LIMITS.header || jsonLength > bytes.length-8) throw new ProtocolError('frame_length');
  let raw: unknown, json: string; try { json = decoder.decode(bytes.subarray(8,8+jsonLength)); raw = JSON.parse(json); } catch { throw new ProtocolError('invalid_json'); }
  rejectDuplicateKeys(json);
  const header = validateHeader(raw);
  if (channelFor(header.type) !== channel) throw new ProtocolError('wrong_channel');
  const payload = bytes.slice(8+jsonLength); validatePayload(header,payload.length); return { header, payload };
}
/** Supplied only by the ticket/DTLS/IPC authenticator, never decoded from a frame. */
export interface AuthenticatedContext {
  accountId: string; controllerId: string; hostId: string; transportId: string; managerEpoch: string; scope: 'terminal';
  policyVersion: Decimal; stopGeneration: Decimal;
}
export function assertContext(header: FrameHeader, context: AuthenticatedContext): void {
  if (context.scope !== 'terminal' || !context.accountId || !context.controllerId || header.hostId !== context.hostId || header.transportId !== context.transportId || header.managerEpoch !== context.managerEpoch || header.policyVersion !== context.policyVersion || header.stopGeneration !== context.stopGeneration) throw new ProtocolError('context_mismatch');
}
const controllerTypes: readonly FrameType[] = ['hello','list','create','attach','takeover','input','resize','snapshotApplied','outputAck','detach','rename','terminate','status','authRequest','authSubmit','nativeAuthSubmit','authCancel'];
/** Direction comes from the authenticated connection endpoint, never from wire role. */
export function assertDirection(header: FrameHeader, sender: 'controller' | 'host'): void {
  if (header.type === 'hello' || header.type === 'error') return;
  if (controllerTypes.includes(header.type) !== (sender === 'controller')) throw new ProtocolError('wrong_direction');
}
