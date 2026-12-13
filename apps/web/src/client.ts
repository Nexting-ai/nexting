import { ACP_ENGINES, SCHEDULER_CHANNEL, usesAgentChannel, type SchedulerChannel } from "../../../packages/bridge/cc-bridge/src/selfhost/agent-engines.js";
import { BrowserCodec, ReplayRejectedError, base64, openBytes, pairingMac, sealBytes, unbase64, unwrap, wrap, type Frame, type Identity } from './crypto.js';
import * as storage from './storage.js';
import type { Media } from './model.js';
import { CursorReplayWindow } from './cursor-replay.js';
import { BrowserSequenceRecovery, SequenceExpiredError, SequenceStaleError } from './sequence-recovery.js';
import { SEQUENCE_RECOVERY, SEQUENCE_RECOVERY_TIMEOUT_MS, isSequenceType, type SequenceFrame } from '../../../packages/bridge/cc-bridge/src/selfhost/sequence-protocol.js';
import { isProtectedOutboundFrame } from '../../../packages/bridge/cc-bridge/src/e2e/codec.js';
import { BrowserPushRegistration, type PushRequest } from './push-registration.js';
import { PUSH_EXCHANGE_TIMEOUT_MS, PUSH_REGISTRATION, isPushType, type PushResultState } from '../../../packages/bridge/cc-bridge/src/selfhost/push-protocol.js';
import { operationKind } from '../../../packages/relay/src/protocol.js';

/** HTTP 429 (request budget) from the paired server, or a request that never
 * reached it (network change, timeout): retry the connection, never treat it as
 * a pairing, identity or encryption failure. */
export class TransientServerError extends Error {
  constructor(readonly status: number, message = `Server busy (${status})`) { super(message); }
}
export class TransientNetworkError extends TransientServerError {
  constructor() { super(0, 'Network request did not complete'); }
}
/** What each hop of the connection last proved. A timeout is never "offline". */
export type ConnectionLink = {
  /** Phone to the paired relay service. */
  relay: 'connecting' | 'connected' | 'offline';
  /** Relay to the computer bridge, as reported by the relay. */
  computer: 'unknown' | 'online' | 'preparing' | 'offline';
  /** Consecutive encrypted synchronization attempts that did not complete. */
  syncFailures: number;
  /** Consecutive connections that closed before becoming ready. */
  reconnects: number;
};
const SNAPSHOT_TYPES = new Set(['cc_snapshot', 'cursor_snapshot']);
/** Retry delays after an unanswered sequence exchange on the same socket. */
const SEQUENCE_RETRY_MS = [2000, 5000];
/** Unanswered exchanges on one socket before it is replaced. */
const SEQUENCE_ATTEMPTS_PER_SOCKET = 3;

export const ENGINES = ['cc', 'codex', 'cursor', 'grok', ...ACP_ENGINES] as const;
export type Engine = typeof ENGINES[number];
type BridgeEngine = Engine | SchedulerChannel;
const PAIRED_ENGINES = [...ENGINES, SCHEDULER_CHANNEL] as const;
export const ENGINE_LABELS: Record<BridgeEngine, string> = { cc: 'Claude Code', codex: 'Codex', cursor: 'Cursor', grok: 'Grok Build', opencode: "OpenCode", kimi: "Kimi Code", hermes: "Hermes", openclaw: "OpenClaw", dsh: "DeepSeek Harness", pi: "Pi", antigravity: "Antigravity", scheduler: "Scheduler" };
/** Hosted pairings (app-only `nexting-agent-control-oss://pair?v2=` codes) also carry the computer's id and the bridge
 * keys from the pairing code: the phone trusts those keys, never the relay. */
export type Pairing = { version: 1; serverUrl: string; accountScope: string; computerId?: string; bridgeKeys?: Partial<Record<BridgeEngine, string>>;
  /** Hosted: secret from the pairing code; proves this phone's keys to the computer. */
  pairingSecret?: string;
  web: { token: string; deviceId: string; bridges: Partial<Record<BridgeEngine, string>> } };
declare const __NAC_HOSTED_HOST__: string | undefined;
/** The hosted open-source relay this build was made for (empty: none). */
export const HOSTED_HOST = typeof __NAC_HOSTED_HOST__ === 'string' ? __NAC_HOSTED_HOST__.toLowerCase() : '';
/** Nexting names are refused, except the exact hosted relay host. Nexting's own
 * product hosts (apex, api, bridge, media) are refused even when named as it. */
export function refusedHost(hostname: string, hosted = HOSTED_HOST): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  if (/^(?:(?:api|bridge|media)\.)?(?:nexting|pinclaw)\.ai$/.test(name)) return true;
  return /(^|\.)(nexting|pinclaw)\.ai$/.test(name) && !(hosted && name === hosted);
}
const SPKI_X25519 = /^[A-Za-z0-9+/]{59}=$/;
export const PHONE_APPROVAL_INFO = 'nexting-agent-control phone approval v1';
export const PHONE_BOOTSTRAP_INFO = 'nexting-agent-control phone bootstrap v1';
export const PAIRING_ID_INFO = 'nexting-agent-control pairing id v1';
export function validatePairing(input: unknown): Pairing {
  const value = input as Pairing & Pairing['web'];
  const url = new URL(value?.serverUrl);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error('Use an HTTPS server, or localhost on this computer');
  if (refusedHost(url.hostname)) throw new Error('Use your own Agent Control service address');
  // The CLI exports a flat, least-privilege Web bundle. Old local owner bundles
  // are accepted only by explicitly selecting their Web grant; other secrets
  // never enter browser storage.
  const grant = value.web ?? value;
  if (value.version !== 1 || typeof value.accountScope !== 'string' || !value.accountScope ||
      typeof grant.token !== 'string' || grant.token.length < 32 ||
      typeof grant.deviceId !== 'string' || !grant.deviceId || !grant.bridges ||
      typeof grant.bridges !== 'object' || Array.isArray(grant.bridges)) throw new Error('Invalid pairing file');
  const bridges: Pairing["web"]["bridges"] = {};
  for (const engine of PAIRED_ENGINES) {
    const bridge = grant.bridges[engine];
    if (bridge !== undefined) {
      if (typeof bridge !== 'string' || !bridge) throw new Error('Invalid bridge grant');
      bridges[engine] = bridge;
    }
  }
  if (!Object.keys(bridges).length) throw new Error('Pairing has no permitted engines');
  const pinned: NonNullable<Pairing["bridgeKeys"]> = {};
  if (value.bridgeKeys !== undefined) {
    // Every granted engine of a hosted pairing must have its key from the code.
    if (!value.bridgeKeys || typeof value.bridgeKeys !== 'object' || Array.isArray(value.bridgeKeys)) throw new Error('Invalid pairing file');
    for (const engine of PAIRED_ENGINES.filter(engine => bridges[engine])) {
      const key = value.bridgeKeys[engine];
      if (engine === SCHEDULER_CHANNEL && key === undefined && ENGINES.some(chat => bridges[chat])) {
        // Older grants can name the scheduler without its pin. Keep their chat grants usable.
        delete bridges.scheduler;
        continue;
      }
      if (typeof key !== 'string' || !SPKI_X25519.test(key)) throw new Error('This pairing code does not include the computer key for ' + ENGINE_LABELS[engine]);
      pinned[engine] = key;
    }
  }
  if (value.computerId !== undefined && (typeof value.computerId !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(value.computerId))) throw new Error('Invalid pairing file');
  // A hosted pairing without the code's secret cannot be approved by the
  // computer: it would connect but never receive keys. Say so instead.
  if (value.bridgeKeys !== undefined && (typeof value.pairingSecret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.pairingSecret) || !value.computerId)) {
    throw new Error('This pairing is from an older app version and cannot be approved by your computer. Show a new pairing code on the computer and scan it again.');
  }
  return { version: 1, serverUrl: url.origin, accountScope: value.accountScope,
    ...(value.computerId ? { computerId: value.computerId } : {}), ...(value.bridgeKeys !== undefined ? { bridgeKeys: pinned, pairingSecret: value.pairingSecret } : {}),
    web: { token: grant.token, deviceId: grant.deviceId, bridges } };
}
export type ConnectionState = 'connecting' | 'synchronizing' | 'ready' | 'offline' | 'error';
type KeyRecord = { sessionId: string; keyRevision: number; peerRevision: number; bridgeId: string; bridgePublicKey: string; wrappedCek: string };
export type ClientEvents = { state: (state: ConnectionState, detail: string) => void; frame: (frame: Frame) => void | Promise<void>; unknown: () => void };
// Resolving a lock callback releases its browser lock asynchronously. A new
// client in this page must wait for that release before asking ifAvailable;
// another tab still gets an immediate, explicit refusal.
const tabReleases = new Map<string, Promise<void>>();
export class AgentClient {
  private socket?: WebSocket;
  private generation = 0;
  private stopped = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempt = 0;
  private paused = false;
  /** Sequence deadline and retry timers; cleared in the background. */
  private sequenceTimers = new Set<ReturnType<typeof setTimeout>>();
  private sequenceTimer(run: () => void, ms: number): void {
    const timer = setTimeout(() => { this.sequenceTimers.delete(timer); if (!this.paused) run(); }, ms);
    this.sequenceTimers.add(timer);
  }
  /** Catalogs received on the current socket, echoed in each receipt. */
  private catalogsReceived = 0;
  private syncFailures = 0;
  private socketSequenceFailures = 0;
  private snapshotTicket = 0;
  /** The relay gates catalogs on this client's receipts (it said so in selfhost_ready). */
  private relayAcks = false;
  /** The last authenticated catalog, so an identical replay needs no decryption. */
  private lastSnapshot?: { epoch: string; sequence: number; peerRevision: number; frame: Frame };
  private probes = new Set<(ok: boolean) => void>();
  private failConnection?: (error: unknown) => void;
  private relayEpoch = '';
  private bridgeEpoch = '';
  private peerRevision = 0;
  private cursorRevision = '';
  private machine = '';
  get machineId(): string { if (!this.machine) throw new Error('Computer identity is not ready'); return this.machine; }
  get capabilityRevision(): string { return this.cursorRevision; }
  private ready = false;
  private serverReady = false;
  private bridgeOffline = false;
  private snapshotReady = false;
  private executionRestricted = false;
  private observeExecutionCapability(frame: Frame): void {
    // Hello and empty catalogs cannot prove a positive execution grant. A
    // conservative refusal survives reconnects for this paired client.
    if (frame.executionAvailable === false) this.executionRestricted = true;
  }
  private assertExecutionAllowed(): void {
    if (this.executionRestricted) throw new Error('Continue in the native app on your computer. Your draft is safe; history remains available here.');
  }
  private assertCommandAllowed(frame: Frame): void {
    // Grok's service envelope is opaque; the Web client uses gb_history for
    // read-only history. Unknown inner commands must not become read grants.
    // Following usage renews provider reads on the bridge and needs an execution grant.
    const read = this.engine === SCHEDULER_CHANNEL ? frame.type === 'scheduler_get_snapshot' && frame.followUsage === undefined
      : usesAgentChannel(this.engine) ? frame.type === 'gb_history' : operationKind(this.engine, String(frame.type)) === 'read';
    if (!read) this.assertExecutionAllowed();
  }
  private connectionNumber = 0;
  private receiveGeneration = 0;
  private sequenceSupported = false;
  /** The bridge accepts sealed notification registrations. */
  private pushSupported = false;
  private pushExchanges = new Map<string, { exchange: BrowserPushRegistration; settle: (state: PushResultState | Error) => void }>();
  private sequenceRecovery?: BrowserSequenceRecovery;
  private sequenceStart?: object;
  private invalidateReception(): void {
    // A notification registration cannot outlive the keys it was started with.
    for (const pending of [...this.pushExchanges.values()]) pending.settle(new Error('The connection changed; try again'));
    this.receiveGeneration++;
    this.ready = this.snapshotReady = false;
    this.sequenceRecovery = undefined; this.sequenceStart = undefined;
  }
  private sendPush(frame: unknown): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) throw new Error('Disconnected');
    this.socket.send(JSON.stringify({ type: 'selfhost_push', epoch: this.relayEpoch, frame }));
  }
  /** Whether the connected bridge can take a sealed notification registration. */
  get canRegisterPush(): boolean { return this.canSend && this.pushSupported; }
  /**
   * Hand this phone's APNs token (or its removal) to the computer, sealed end
   * to end. Resolves with what the computer did: registered, unregistered,
   * self_hosted (no lock-screen push with a self-hosted relay),
   * unsupported_app or unavailable.
   */
  async registerPush(request: PushRequest): Promise<PushResultState> {
    if (!this.canRegisterPush) throw new Error('The computer is not ready for notification registration');
    const directory = await this.api(`/api/v1/${this.engine}/peer-keys?exclude=${encodeURIComponent(this.pairing.web.deviceId)}`) as { revision: number; peers: Array<{ deviceId: string; publicKey: string }> };
    const bridges = directory.peers.filter(peer => peer.deviceId === this.bridgeId);
    if (directory.revision !== this.peerRevision || bridges.length !== 1) throw new Error('Encryption keys are changing; try again');
    // Same pinned key as every conversation: never a key the relay just changed.
    await this.pinBridgeKey(bridges[0]!.publicKey);
    const exchange = new BrowserPushRegistration({ accountScope: this.pairing.accountScope, engine: this.engine, bridgeId: this.bridgeId,
      sourceDeviceId: this.machineId, senderDeviceId: this.pairing.web.deviceId, bridgeEpoch: this.bridgeEpoch,
      peerRevision: this.peerRevision, requestId: crypto.randomUUID() }, this.ownIdentity!, bridges[0]!.publicKey, request);
    const requestId = exchange.scope.requestId;
    const result = new Promise<PushResultState>((resolve, reject) => {
      const timer = setTimeout(() => settle(new Error('The computer did not answer the notification registration')), PUSH_EXCHANGE_TIMEOUT_MS + 1000);
      const settle = (value: PushResultState | Error) => {
        clearTimeout(timer); this.pushExchanges.delete(requestId);
        if (value instanceof Error) reject(value); else resolve(value);
      };
      this.pushExchanges.set(requestId, { exchange, settle });
    });
    try { this.sendPush(await exchange.begin()); }
    catch (error) { this.pushExchanges.get(requestId)?.settle(error instanceof Error ? error : new Error('Disconnected')); }
    return result;
  }
  private sendSequence(frame: SequenceFrame): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) throw new Error('Sequence synchronization disconnected');
    this.socket.send(JSON.stringify({ type: 'selfhost_sequence', epoch: this.relayEpoch, frame }));
  }
  private async publishReadiness(isCurrent: () => boolean): Promise<void> {
    if (!isCurrent()) return;
    this.ready = this.serverReady && this.snapshotReady && this.sequenceRecovery?.complete === true;
    if (this.ready) {
      this.reconnectAttempt = 0; this.syncFailures = 0; this.socketSequenceFailures = 0;
      this.events.state('ready', 'Connected · end-to-end encrypted');
    }
    else if (this.serverReady && this.snapshotReady && !this.sequenceRecovery && !this.sequenceStart) {
      if (!this.sequenceSupported) throw new Error('Update the computer bridge to synchronize encrypted message sequences');
      const socket = this.socket, generation = this.generation, connection = this.connectionNumber;
      const epoch = this.bridgeEpoch, revision = this.peerRevision, receiving = this.receiveGeneration;
      const current = () => !this.stopped && socket?.readyState === WebSocket.OPEN && socket === this.socket && generation === this.generation && connection === this.connectionNumber
        && receiving === this.receiveGeneration
        && epoch === this.bridgeEpoch && revision === this.peerRevision && this.serverReady && this.snapshotReady;
      const starting = this.sequenceStart = {};
      try {
        const directory = await this.api(`/api/v1/${this.engine}/peer-keys?exclude=${encodeURIComponent(this.pairing.web.deviceId)}`) as { revision: number; peers: Array<{ deviceId: string; publicKey: string }> };
        if (!current()) return;
        const bridges = directory.peers.filter(peer => peer.deviceId === this.bridgeId);
        // A peer change is in flight; its notification restarts this exchange.
        if (directory.revision !== revision || bridges.length !== 1) { this.retrySequence(undefined, current); return; }
        await this.pinBridgeKey(bridges[0]!.publicKey);
        if (!current()) return;
        const recovery = new BrowserSequenceRecovery({ accountScope: this.pairing.accountScope, engine: this.engine,
          bridgeId: this.bridgeId, sourceDeviceId: this.machineId, senderDeviceId: this.pairing.web.deviceId,
          bridgeEpoch: epoch, peerRevision: revision, requestId: crypto.randomUUID() }, this.ownIdentity!, bridges[0]!.publicKey,
          current, (floor, guard) => storage.advanceSequenceFloor(this.scope, floor, guard));
        this.sequenceRecovery = recovery;
        const frame = await recovery.begin();
        if (current() && this.sequenceRecovery === recovery) {
          this.sendSequence(frame);
          // A bridge rotating its peer directory may discard this challenge,
          // and a slow link can delay it past its lifetime. Start a fresh
          // exchange on this socket; replace the socket only after repeats.
          this.sequenceTimer(() => {
            if (current() && this.sequenceRecovery === recovery && !recovery.complete) this.retrySequence(recovery, current);
          }, SEQUENCE_RECOVERY_TIMEOUT_MS);
        }
      } finally { if (this.sequenceStart === starting) this.sequenceStart = undefined; }
    }
  }
  /** Abandon an exchange that cannot complete and start a fresh one. A late
   * reply to the abandoned exchange is ignored by request identity. */
  private retrySequence(recovery: BrowserSequenceRecovery | undefined, current: () => boolean): void {
    if (recovery && this.sequenceRecovery !== recovery) return;
    this.sequenceRecovery = undefined;
    this.syncFailures++; this.socketSequenceFailures++;
    if (current()) this.events.state('synchronizing', 'Synchronizing encrypted sessions…');
    // In the background nothing is retried or closed; resume() restarts it.
    if (this.paused) return;
    const socket = this.socket;
    if (this.socketSequenceFailures >= SEQUENCE_ATTEMPTS_PER_SOCKET) { if (current()) socket?.close(4013); return; }
    const delay = SEQUENCE_RETRY_MS[Math.min(this.socketSequenceFailures - 1, SEQUENCE_RETRY_MS.length - 1)]!;
    this.sequenceTimer(() => {
      if (!current() || this.sequenceRecovery || this.sequenceStart || this.ready) return;
      void this.publishReadiness(current).catch(error => this.failConnection?.(error));
    }, delay);
  }
  /** What the connection currently proves, for the status dot and its detail. */
  get link(): ConnectionLink {
    const open = this.socket?.readyState === WebSocket.OPEN;
    return {
      relay: open ? 'connected' : this.socket?.readyState === WebSocket.CONNECTING ? 'connecting' : 'offline',
      computer: !open || !this.relayEpoch ? 'unknown' : this.bridgeOffline ? 'offline' : this.serverReady ? 'online' : 'preparing',
      syncFailures: this.syncFailures,
      reconnects: this.reconnectAttempt,
    };
  }
  /** Phone-to-relay round trip. Resolves false on timeout; never decides offline by itself. */
  probe(timeoutMs = 8000): Promise<boolean> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.resolve(false);
    return new Promise(resolve => {
      let done = false;
      const finish = (ok: boolean) => { if (done) return; done = true; this.probes.delete(finish); clearTimeout(timer); resolve(ok); };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.probes.add(finish);
      try { socket.send(JSON.stringify({ type: 'selfhost_ping' })); } catch { finish(false); }
    });
  }
  /** Replace the socket now (a tap on retry, or a failed probe after a network
   * change). Keys and verified state are kept; in-flight sends become unknown
   * and are never replayed. */
  reconnect(): void {
    this.paused = false;
    if (this.stopped || this.generation === 0) return;
    if (!this.codec) { void this.start(); return; }
    clearTimeout(this.retryTimer); this.retryTimer = undefined;
    this.reconnectAttempt = 0;
    const old = this.socket;
    if (old) {
      // Detach first: its close must not schedule another attempt.
      this.socket = undefined;
      this.invalidateReception(); this.serverReady = false;
      for (const finish of [...this.probes]) finish(false);
      this.events.unknown();
      try { old.close(4000); } catch { /* already closed */ }
    }
    this.connect(this.generation);
  }
  /** Background: stop reconnect attempts and timers; nothing is resent later. */
  pause(): void {
    this.paused = true; clearTimeout(this.retryTimer); this.retryTimer = undefined;
    // A backgrounded phone starts no sequence exchange and closes no socket.
    for (const timer of this.sequenceTimers) clearTimeout(timer);
    this.sequenceTimers.clear();
  }
  /** Foreground or network change: reconnect now if the socket is gone. */
  resume(): boolean {
    this.paused = false;
    if (this.stopped || this.generation === 0) return false;
    // An exchange paused in the background cannot finish: replace the socket
    // (cheap: the verified catalog is kept and need not be downloaded).
    if (this.socket?.readyState === WebSocket.OPEN && !this.ready && this.serverReady && this.snapshotReady) { this.reconnect(); return true; }
    if (this.socket && this.socket.readyState <= WebSocket.OPEN) return false;
    clearTimeout(this.retryTimer); this.retryTimer = undefined;
    this.reconnectAttempt = 0;
    if (!this.codec) { void this.start(); return true; }
    this.connect(this.generation);
    return true;
  }
  private keys = new Map<string, Uint8Array>();
  private revisions = new Map<string, number>();
  private ownIdentity?: Identity;
  private codec?: BrowserCodec;
  private scope: string;
  private sendQueue: Promise<unknown> = Promise.resolve();
  private releaseTab?: () => void;
  private tabRequest?: Promise<void>;
  private releaseTabLease(): void {
    this.releaseTab?.(); this.releaseTab = undefined;
    const request = this.tabRequest;
    if (!request) return;
    this.tabRequest = undefined;
    const settled = request.catch(() => {});
    tabReleases.set(this.scope, settled);
    void settled.then(() => { if (tabReleases.get(this.scope) === settled) tabReleases.delete(this.scope); });
  }
  private async acquireTab(generation: number): Promise<void> {
    if (!navigator.locks) throw new Error('This browser cannot safely coordinate agent tabs. Use a current browser.');
    await tabReleases.get(this.scope);
    if (this.stopped || this.generation !== generation) throw new Error('Connection cancelled');
    await new Promise<void>((resolve, reject) => {
      const request = navigator.locks.request(`nexting-agent-control:${this.scope}`, { mode: 'exclusive', ifAvailable: true }, async lock => {
        if (!lock) { reject(new Error('This agent is already open in another tab. Close that tab or choose another engine.')); return; }
        if (this.stopped || this.generation !== generation) { reject(new Error('Connection cancelled')); return; }
        await new Promise<void>(release => { this.releaseTab = release; resolve(); });
      }).then(() => {});
      this.tabRequest = request;
      void request.catch(reject);
    });
  }
  constructor(readonly pairing: Pairing, readonly engine: BridgeEngine, private events: ClientEvents,
    private readonly cursorReplay = new CursorReplayWindow()) {
    this.scope = JSON.stringify([pairing.serverUrl, pairing.accountScope, pairing.web.deviceId, engine]);
  }
  get relayConnected(): boolean { return this.socket?.readyState === WebSocket.OPEN; }
  get peerOffline(): boolean { return this.relayConnected && this.bridgeOffline; }
  get canSend(): boolean { return this.ready && this.socket?.readyState === WebSocket.OPEN; }
  get canExecute(): boolean { return this.canSend && !this.executionRestricted; }
  get bridgeId(): string { const id = this.pairing.web.bridges[this.engine]; if (!id) throw new Error('This engine is not granted by your pairing'); return id; }
  private endpoint(path: string): string { return this.pairing.serverUrl + path; }
  async api(path: string, options: RequestInit = {}): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(this.endpoint(path), { ...options, redirect: 'error', cache: 'no-store',
        headers: { authorization: `Bearer ${this.pairing.web.token}`, ...(this.pairing.computerId ? { 'x-nexting-computer-id': this.pairing.computerId } : {}), ...options.headers }, signal: AbortSignal.timeout(15000) });
    } catch { throw new TransientNetworkError(); }
    if (response.status === 429) throw new TransientServerError(response.status);
    if (!response.ok) throw new Error(`Server request refused (${response.status})`);
    return response.json();
  }
  async start(): Promise<void> {
    this.stop();
    const generation = ++this.generation;
    this.stopped = false;
    this.events.state('connecting', 'Connecting to your server…');
    try {
      await this.acquireTab(generation);
      this.ownIdentity = await storage.identity(this.scope);
      const policy = await this.api('/api/v1/e2e/policy') as Frame;
      if (policy.enabled !== true || policy.accountScope !== this.pairing.accountScope) throw new Error('Server identity or encryption policy changed');
      if (this.pairing.pairingSecret && this.pairing.computerId) {
        // Hosted: ask the computer (through the relay, which cannot forge it)
        // to approve this key. Repeated on every start; the computer ignores repeats.
        const secret = this.pairing.pairingSecret;
        const proof = await pairingMac(secret, PHONE_APPROVAL_INFO, JSON.stringify(['nac-phone-approval-v1', this.pairing.computerId, this.pairing.web.deviceId, this.engine, this.ownIdentity.publicKey]));
        const pairingId = (await pairingMac(secret, PAIRING_ID_INFO, '')).slice(0, 22);
        await this.api(`/api/v1/${this.engine}/device-approval`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deviceId: this.pairing.web.deviceId, publicKey: this.ownIdentity.publicKey, pairingId, proof }) });
      }
      await this.api(`/api/v1/${this.engine}/device-keys`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: this.pairing.web.deviceId, deviceKind: 'phone', publicKey: this.ownIdentity.publicKey, label: 'Self-hosted Web' }) });
      if (this.stopped || generation !== this.generation) return;
      this.codec = new BrowserCodec((session, revision) => this.key(session, revision), this.pairing.web.deviceId, () => storage.nextSequence(this.scope));
      this.connect(generation);
    } catch (error) {
      if (generation === this.generation) {
        this.releaseTabLease();
        if (this.stopped) return;
        if (error instanceof TransientServerError) {
          // No network or a busy server is not a pairing problem: keep
          // everything shown and try again with backoff.
          this.events.state('offline', error.status === 0 ? 'Network unavailable. Reconnecting…' : 'Your server is busy. Reconnecting…');
          if (!this.paused) {
            const delay = Math.min(30000, 1000 * 2 ** Math.min(this.reconnectAttempt++, 5));
            this.retryTimer = setTimeout(() => { if (generation === this.generation && !this.stopped) void this.start(); }, delay);
          }
          return;
        }
        this.events.state('error', error instanceof Error ? error.message : 'Connection failed');
      }
    }
  }
  private connect(generation: number): void {
    const url = new URL('/selfhost/connect', this.pairing.serverUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    this.bridgeOffline = false;
    this.ready = this.serverReady = this.snapshotReady = false; this.connectionNumber++;
    this.invalidateReception(); this.sequenceSupported = false;
    this.relayEpoch = this.bridgeEpoch = '';
    this.socketSequenceFailures = 0; this.relayAcks = false; this.catalogsReceived = 0;
    this.retryTimer = undefined;
    const socket = new WebSocket(url);
    this.socket = socket;
    this.events.state('connecting', 'Connecting to your computer…');
    // snapshotAcks: the relay keeps one catalog in flight and waits for this
    // phone's receipt before sending the next one.
    // catalog: the authenticated catalog this client already holds, so a
    // reconnect over a slow link need not download it again.
    const held = this.lastSnapshot;
    socket.onopen = () => socket.send(JSON.stringify({ type: 'selfhost_auth', token: this.pairing.web.token, engine: this.engine, bridgeId: this.bridgeId,
      ...(this.pairing.computerId ? { computerId: this.pairing.computerId } : {}),
      snapshotAcks: 1, ...(held ? { catalog: { epoch: held.epoch, sequence: held.sequence, peerRevision: held.peerRevision } } : {}) }));
    let dataChain = Promise.resolve(), controlChain = Promise.resolve();
    // Keep the first failure for this socket: close 4008 is its consequence,
    // and must not replace a key API/decryption error with pairing advice.
    let connectionFailure: string | undefined;
    const connected = () => socket === this.socket && generation === this.generation && !this.stopped
      && socket.readyState === WebSocket.OPEN && !connectionFailure;
    const fail = (error: unknown) => {
      if (!connected()) return;
      // A busy server is not a pairing or encryption failure: keep content
      // and drafts, close this attempt and reconnect with backoff.
      if (error instanceof TransientServerError) {
        this.invalidateReception();
        this.events.state('offline', error.status === 0 ? 'Network connection interrupted. Reconnecting…' : 'Your server is busy. Reconnecting…');
        socket.close(4013); return;
      }
      connectionFailure = error instanceof Error && error.message ? error.message : 'Encrypted synchronization failed';
      this.invalidateReception();
      this.events.state('error', connectionFailure); socket.close(4008);
    };
    this.failConnection = fail;
    socket.onmessage = event => {
      if (!connected()) return;
      if (typeof event.data !== 'string' || event.data.length > 8 * 1024 * 1024) { socket.close(4009); return; }
      let frame: Frame;
      try {
        const parsed: unknown = JSON.parse(event.data);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Malformed server frame');
        frame = parsed as Frame;
      } catch (error) { fail(error); return; }
      if (frame.type === 'selfhost_pong') { for (const finish of [...this.probes]) finish(true); return; }
      // Receipt (not decryption) frees the relay to send the next catalog. A
      // catalog superseded before its turn is skipped: the next one is complete.
      let ticket = 0;
      if (SNAPSHOT_TYPES.has(String(frame.type))) {
        ticket = ++this.snapshotTicket;
        this.catalogsReceived++;
        if (this.relayAcks) try { socket.send(JSON.stringify({ type: 'selfhost_snapshot_ack', catalog: this.catalogsReceived })); } catch { /* close carries the reconnect */ }
      }
      if (frame.type === 'selfhost_ready') this.relayAcks = frame.snapshotAcks === true;
      const hello = ['cc_hello', 'cursor_hello', 'gb_hello'].includes(String(frame.type));
      const identityControl = frame.type === 'selfhost_ready' || frame.type === 'selfhost_status'
        || hello || frame.type === 'e2e_peer_keys_changed' || frame.type === 'e2e_policy' || frame.type === 'e2e_policy_ack';
      // Fence old asynchronous work as soon as an identity/offline change
      // arrives, even if another control frame is still doing crypto/storage.
      if (frame.type === 'selfhost_ready' || (frame.type === 'selfhost_status' && frame.status !== 'ready')
        || (hello && (frame.e2eBridgeEpoch !== this.bridgeEpoch
          || String(frame.accountDeviceId ?? frame.sourceDeviceId ?? frame.bridgeId) !== this.machine))
        || frame.type === 'e2e_peer_keys_changed' || (frame.type === 'e2e_policy' && frame.enabled !== true)) this.invalidateReception();
      const receiving = this.receiveGeneration;
      const current = () => connected() && receiving === this.receiveGeneration;
      const receive = async () => {
        // Identity controls must apply in wire order even when superseded;
        // their asynchronous readiness work still uses the captured fence.
        if (!connected() || (!identityControl && !current())) return;
        if (ticket && ticket !== this.snapshotTicket) return;
        // Invalid control identities or encryption downgrades are protocol
        // failures, never harmless cancellation of an older async result.
        try { if (identityControl) this.validateControlIdentity(frame); }
        catch (error) { fail(error); return; }
        try { await this.receive(frame, current); }
        catch (error) { if (current() && !(error instanceof ReplayRejectedError)) fail(error); }
      };
      if (identityControl || isSequenceType(frame.type) || isPushType(frame.type)) {
        controlChain = controlChain.then(receive);
      } else {
        // Preserve data/replay order and all preceding control boundaries.
        // Sequence challenges/floors never wait for bulk snapshot key fetches.
        const controlsBeforeFrame = controlChain;
        dataChain = dataChain.then(async () => { await controlsBeforeFrame; await receive(); });
      }
    };
    socket.onclose = event => {
      for (const finish of [...this.probes]) finish(false);
      if (socket !== this.socket || this.stopped || generation !== this.generation) return;
      this.invalidateReception(); this.serverReady = false;
      this.events.unknown();
      if (connectionFailure || [1008, 4001, 4003, 4008, 4009, 4012].includes(event.code)) { this.events.state('error', connectionFailure ?? 'Connection refused. Check this pairing on your server.'); return; }
      this.events.state('offline', 'Disconnected. Your messages are kept; uncertain actions will not be sent again.');
      // In the background nothing reconnects; returning to the app does.
      if (this.paused) return;
      const delay = Math.min(30000, 1000 * 2 ** Math.min(this.reconnectAttempt++, 5));
      this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.connect(generation); }, delay);
    };
    socket.onerror = () => { /* close carries the reconnect decision */ };
  }
  private validateControlIdentity(raw: Frame): void {
    if (raw.type === 'selfhost_ready' && (raw.engine !== this.engine || raw.bridgeId !== this.bridgeId
      || raw.deviceId !== this.pairing.web.deviceId || typeof raw.epoch !== 'string')) throw new Error('Wrong connection identity');
    if (raw.type === 'selfhost_status' && (raw.epoch !== this.relayEpoch || raw.engine !== this.engine
      || raw.bridgeId !== this.bridgeId)) throw new Error('Wrong connection status identity');
    if (['cc_hello', 'cursor_hello', 'gb_hello'].includes(String(raw.type))
      && ((raw.bridgeId ?? raw.sourceDeviceId) !== this.bridgeId || typeof raw.e2eBridgeEpoch !== 'string')) throw new Error('Bridge handshake is missing its identity');
    if (raw.type === 'e2e_policy' && raw.enabled !== true) throw new Error('Encryption downgrade refused');
  }
  private async receive(raw: Frame, isCurrent: () => boolean): Promise<void> {
    if (raw.type === 'selfhost_ready' || raw.type === 'selfhost_status') {
      const initial = raw.type === 'selfhost_ready';
      if (initial) {
        this.relayEpoch = String(raw.epoch);
        this.peerRevision = Number(raw.peerRevision ?? 0);
      }
      this.bridgeOffline = raw.status === 'offline';
      this.serverReady = raw.status === 'ready';
      if (!this.serverReady) {
        this.ready = this.snapshotReady = false;
        this.sequenceRecovery = undefined;
      }
      if (this.bridgeOffline) {
        if (!initial) this.events.unknown();
        this.events.state('offline', `Your server is connected. The ${ENGINE_LABELS[this.engine]} bridge is offline. Start it on your computer to continue here.`);
        return;
      }
      if (initial || !this.serverReady) {
        this.events.state('synchronizing', 'Synchronizing encrypted sessions…');
      } else await this.publishReadiness(isCurrent);
      return;
    }
    if (isSequenceType(raw.type)) {
      const recovery = this.sequenceRecovery;
      if (!recovery || !isCurrent()) return;
      // A reply to an exchange this client already abandoned.
      if (raw.requestId !== recovery.scope.requestId) return;
      let response: SequenceFrame | null;
      try { response = await recovery.receive(raw); }
      catch (error) {
        // Late or superseded: never accepted, and not a protocol violation.
        if (error instanceof SequenceExpiredError || error instanceof SequenceStaleError) { this.retrySequence(recovery, isCurrent); return; }
        throw error;
      }
      if (!isCurrent() || this.sequenceRecovery !== recovery) return;
      if (response) this.sendSequence(response);
      else await this.publishReadiness(isCurrent);
      return;
    }
    if (isPushType(raw.type)) {
      const pending = this.pushExchanges.get(String(raw.requestId));
      if (!pending || !isCurrent()) return;
      try {
        const next = await pending.exchange.receive(raw);
        if (typeof next === 'string') pending.settle(next);
        else this.sendPush(next);
      } catch (error) { pending.settle(error instanceof Error ? error : new Error('Notification registration failed')); }
      return;
    }
    if (raw.type === 'selfhost_error' && /^(push_|stale_push)/.test(String(raw.code))) {
      // Routing refused (computer between catalogs, or an older bridge).
      for (const pending of [...this.pushExchanges.values()]) pending.settle(new Error('The computer could not take the notification registration right now'));
      return;
    }
    if (raw.type === 'selfhost_forwarded' || raw.type === 'selfhost_pong') return;
    if (raw.type === 'selfhost_error' && /^(sequence_|stale_sequence)/.test(String(raw.code))) {
      // The relay could not route the exchange (the computer was between
      // catalogs). This is synchronization, not a user operation.
      if (this.sequenceRecovery && !this.sequenceRecovery.complete) this.retrySequence(this.sequenceRecovery, isCurrent);
      return;
    }
    if (raw.type === 'selfhost_error') { await this.events.frame(raw); return; }
    if (['cc_hello', 'cursor_hello', 'gb_hello'].includes(String(raw.type))) {
      if (this.bridgeEpoch && this.bridgeEpoch !== raw.e2eBridgeEpoch) {
        this.ready = this.snapshotReady = false; this.sequenceRecovery = undefined;
      }
      this.bridgeEpoch = String(raw.e2eBridgeEpoch);
      this.sequenceSupported = raw.sequenceRecovery === SEQUENCE_RECOVERY;
      this.pushSupported = raw.pushRegistration === PUSH_REGISTRATION;
      this.machine = String(raw.accountDeviceId ?? raw.sourceDeviceId ?? raw.bridgeId);
      if (raw.type === 'cursor_hello' && typeof raw.capabilityRevision === 'string') this.cursorRevision = raw.capabilityRevision;
      if (isCurrent()) { this.observeExecutionCapability(raw); await this.events.frame(raw); } return;
    }
    if (raw.type === 'e2e_peer_keys_changed') {
      this.keys.clear(); this.sequenceRecovery = undefined; this.ready = this.serverReady = this.snapshotReady = false;
      this.lastSnapshot = undefined;
      this.peerRevision = Number(raw.revision ?? raw.peerRevision ?? this.peerRevision);
      if (!this.bridgeOffline) this.events.state('synchronizing', 'Synchronizing encryption keys…');
      return;
    }
    if (raw.type === 'e2e_policy' || raw.type === 'e2e_policy_ack' || String(raw.type).includes('heartbeat')) return;
    // A peer change can overtake frames already queued by the bridge. This
    // browser may have no wrapped keys for those frames. Reject their routing
    // generation before any key lookup or replay-state change; frames admitted
    // here still need the full authenticated proof below.
    if (isProtectedOutboundFrame(raw) || raw.e2ePeerRevision !== undefined) {
      if (!Number.isSafeInteger(raw.e2ePeerRevision) || Number(raw.e2ePeerRevision) < 0) throw new Error('Invalid encryption peer revision');
      if (raw.e2ePeerRevision !== this.peerRevision) return;
    }
    let frame: Frame;
    const last = this.lastSnapshot;
    const held = raw.type === 'selfhost_catalog_held';
    const sameGeneration = !!last && raw.e2eBridgeEpoch === last.epoch && raw.e2ePeerRevision === last.peerRevision
      && last.epoch === this.bridgeEpoch && last.peerRevision === this.peerRevision;
    if (held && !sameGeneration) return; // The current catalog follows.
    if (last && sameGeneration && (held || (SNAPSHOT_TYPES.has(String(raw.type)) && raw.e2eSequence === last.sequence))) {
      // A reconnect: the catalog this client already authenticated for this
      // computer process and peer generation stays valid until the current
      // one arrives (the relay can delay catalogs but never alter one).
      frame = structuredClone(last.frame);
    } else if (usesAgentChannel(this.engine)) {
      if (raw.type !== 'selfhost_grok_event') throw new Error('Unencrypted agent frame rejected');
      const outer = await this.codec!.decrypt(raw, this.bridgeId, this.bridgeEpoch || undefined);
      if (!isCurrent()) return;
      this.bridgeEpoch ||= String(raw.e2eBridgeEpoch);
      frame = outer.payload as Frame;
      const prefix = this.engine === SCHEDULER_CHANNEL ? 'scheduler_' : 'gb_';
      if (!frame || typeof frame.type !== 'string' || !frame.type.startsWith(prefix)) throw new Error('Malformed agent payload');
    } else {
      if (Array.isArray(raw.sessions)) {
        // Best effort: an older server without batch lookup, or a partial
        // answer, falls back to the authenticated single-key path below. Only
        // a busy server is surfaced, since per-key requests would be worse.
        try { await this.prefetchKeys(raw.sessions); }
        catch (error) { if (error instanceof TransientServerError) throw error; }
        if (!isCurrent()) return;
      }
      frame = await this.codec!.decrypt(raw, this.bridgeId, this.bridgeEpoch || undefined);
      if (!isCurrent()) return;
      if (typeof raw.e2eBridgeEpoch === 'string') this.bridgeEpoch ||= raw.e2eBridgeEpoch;
    }
    if (!isCurrent()) return;
    if (this.engine === 'cursor' && !this.cursorReplay.accept(
      [this.pairing.serverUrl, this.pairing.accountScope, this.pairing.web.deviceId, this.engine, this.bridgeId], frame,
    )) return;
    const isSnapshot = this.engine === SCHEDULER_CHANNEL
      ? frame.type === 'scheduler_snapshot'
      : ['cc_snapshot', 'cursor_snapshot', 'gb_snapshot'].includes(String(frame.type));
    if (isSnapshot) {
      if (!this.bridgeEpoch) throw new Error('Bridge has not established an encryption epoch');
      if (SNAPSHOT_TYPES.has(String(raw.type)) && typeof raw.e2eBridgeEpoch === 'string' && Number.isSafeInteger(raw.e2eSequence))
        this.lastSnapshot = { epoch: raw.e2eBridgeEpoch, sequence: Number(raw.e2eSequence), peerRevision: this.peerRevision, frame: structuredClone(frame) };
      this.observeExecutionCapability(frame);
      if (Array.isArray(frame.sessions)) for (const row of frame.sessions) {
        if (typeof row?.sessionId === 'string' && Number.isSafeInteger(row.e2eKeyRevision) && row.e2eKeyRevision > 0) this.revisions.set(row.sessionId, row.e2eKeyRevision);
      }
      this.snapshotReady = true; await this.publishReadiness(isCurrent);
    }
    if (isCurrent()) await this.events.frame(frame);
  }
  /** Fetch every uncached session key a snapshot needs in one request.
   * Each returned record passes the same identity, bridge-key pin and unwrap
   * checks as a single lookup; anything missing falls back to `key()`. */
  private async prefetchKeys(rows: unknown): Promise<void> {
    if (!Array.isArray(rows)) return;
    const wanted = new Map<string, { sessionId: string; keyRevision: number }>();
    for (const row of rows) {
      const sessionId = row && typeof row === 'object' ? (row as Frame).sessionId : undefined;
      const keyRevision = row && typeof row === 'object' ? (row as Frame).e2eKeyRevision : undefined;
      if (typeof sessionId !== 'string' || !sessionId || !Number.isSafeInteger(keyRevision) || Number(keyRevision) <= 0) continue;
      const cacheId = JSON.stringify([sessionId, keyRevision]);
      if (!this.keys.has(cacheId)) wanted.set(cacheId, { sessionId, keyRevision: Number(keyRevision) });
    }
    if (wanted.size < 2) return;
    const generation = this.generation; const connection = this.connectionNumber; const receiving = this.receiveGeneration;
    const current = () => !this.stopped && generation === this.generation && connection === this.connectionNumber
      && receiving === this.receiveGeneration && this.socket?.readyState === WebSocket.OPEN;
    const requests = [...wanted.values()];
    for (let start = 0; start < requests.length; start += 1000) {
      const result = await this.api(`/api/v1/${this.engine}/session-keys/lookup`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requests: requests.slice(start, start + 1000) }) }) as { keys?: unknown };
      if (!current()) return;
      for (const value of Array.isArray(result.keys) ? result.keys : []) {
        const record = value as KeyRecord & { error?: string };
        if (!record || record.error || typeof record.sessionId !== 'string') continue;
        const cacheId = JSON.stringify([record.sessionId, record.keyRevision]);
        if (!wanted.has(cacheId) || record.bridgeId !== this.bridgeId) continue;
        await this.pinBridgeKey(record.bridgePublicKey);
        if (!current()) return;
        const key = await unwrap(record.wrappedCek, this.ownIdentity!, record.sessionId);
        if (!current()) return;
        this.keys.set(cacheId, key);
        this.revisions.set(record.sessionId, Math.max(this.revisions.get(record.sessionId) ?? 0, record.keyRevision));
      }
    }
  }
  private async key(sessionId: string, revision: number): Promise<Uint8Array> {
    const generation = this.generation; const connection = this.connectionNumber; const receiving = this.receiveGeneration;
    const current = () => { if (this.stopped || generation !== this.generation || connection !== this.connectionNumber
      || receiving !== this.receiveGeneration || this.socket?.readyState !== WebSocket.OPEN) throw new Error('Connection changed during key synchronization'); };
    const cacheId = JSON.stringify([sessionId, revision]);
    const cached = this.keys.get(cacheId);
    if (cached) return cached;
    const query = new URLSearchParams({ sessionId, keyRevision: String(revision), deviceId: this.pairing.web.deviceId });
    const result = await this.api(`/api/v1/${this.engine}/session-keys?${query}`) as KeyRecord;
    current();
    if (result.sessionId !== sessionId || result.keyRevision !== revision || result.bridgeId !== this.bridgeId) throw new Error('Session key identity mismatch');
    await this.pinBridgeKey(result.bridgePublicKey);
    current();
    const key = await unwrap(result.wrappedCek, this.ownIdentity!, sessionId);
    current();
    this.keys.set(cacheId, key);
    this.revisions.set(sessionId, Math.max(this.revisions.get(sessionId) ?? 0, revision));
    return key;
  }
  private async pinBridgeKey(publicKey: string): Promise<void> {
    if (typeof publicKey !== 'string') throw new Error('Bridge key missing');
    // Hosted: the key in the pairing code is the only acceptable one. A relay
    // offering another key is refused before anything is stored.
    const pinned = this.pairing.bridgeKeys?.[this.engine];
    if (this.pairing.bridgeKeys && pinned !== publicKey) throw new Error('The relay offered a computer encryption key that differs from your pairing code. Nothing was changed.');
    const id = `bridge-key:${this.scope}:${this.bridgeId}`;
    const known = await storage.read<string>(id);
    if (known && known !== publicKey) throw new Error('Computer encryption identity changed. Verify and re-pair on your computer.');
    if (!known) await storage.write(id, publicKey);
  }
  send(frame: Frame, protect = true): Promise<string> {
    if (!this.canSend) return Promise.reject(new Error('Wait for your computer to reconnect'));
    try { this.assertCommandAllowed(frame); } catch (error) { return Promise.reject(error); }
    const socket = this.socket; const epoch = this.relayEpoch; const bridgeEpoch = this.bridgeEpoch; const peerRevision = this.peerRevision;
    const receiving = this.receiveGeneration;
    const stable = structuredClone(frame);
    const operation = this.sendQueue.catch(() => undefined).then(() => {
      if (!this.canSend || receiving !== this.receiveGeneration || socket !== this.socket || epoch !== this.relayEpoch || bridgeEpoch !== this.bridgeEpoch || peerRevision !== this.peerRevision) throw new Error('Connection changed before sending; your draft is safe');
      return this.dispatch(stable, protect);
    });
    // The native replay gate is monotonic. Serialize key lookup, sequence
    // allocation, encryption and socket dispatch across every UI action.
    this.sendQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }
  private async dispatch(frame: Frame, protect: boolean): Promise<string> {
    if (!this.canSend) throw new Error('Wait for your computer to reconnect');
    this.assertCommandAllowed(frame);
    const socket = this.socket!;
    const epoch = this.relayEpoch; const bridgeEpoch = this.bridgeEpoch; const peerRevision = this.peerRevision;
    const receiving = this.receiveGeneration;
    const operationId = crypto.randomUUID();
    let wire = frame;
    if (usesAgentChannel(this.engine)) {
      const revision = this.revisions.get('__grok_control__') ?? 1;
      wire = await this.codec!.encrypt({ type: 'selfhost_grok_request', sessionId: '__grok_control__', requestId: operationId, payload: wire }, this.bridgeEpoch, this.peerRevision, revision);
    } else if (protect) {
      const session = String(frame.sessionId ?? frame.provisionalSessionId);
      wire = await this.codec!.encrypt(frame, this.bridgeEpoch, this.peerRevision, this.revisions.get(session) ?? 1);
    }
    if (!this.canSend || receiving !== this.receiveGeneration || socket !== this.socket || epoch !== this.relayEpoch || bridgeEpoch !== this.bridgeEpoch || peerRevision !== this.peerRevision || socket.bufferedAmount > 4 * 1024 * 1024) throw new Error('Connection changed before sending; your draft is safe');
    this.assertCommandAllowed(frame);
    socket.send(JSON.stringify({ type: 'selfhost_send', epoch, operationId, frame: wire }));
    return operationId;
  }
  async create(cwd: string, content: string, provisionalSessionId = crypto.randomUUID(), textOnly = false): Promise<string> {
    this.assertExecutionAllowed();
    if (usesAgentChannel(this.engine)) {
      const requestId = provisionalSessionId;
      await this.send({ type: 'gb_session_new', cwd, requestId, permissionMode: 'ask' });
      return requestId;
    }
    const key = crypto.getRandomValues(new Uint8Array(32));
    const directory = await this.api(`/api/v1/${this.engine}/peer-keys?exclude=${encodeURIComponent(this.pairing.web.deviceId)}`) as { peers: Array<{ deviceId: string; publicKey: string }> };
    this.assertExecutionAllowed();
    const bridge = directory.peers.find(peer => peer.deviceId === this.bridgeId);
    if (!bridge) throw new Error('Computer encryption key is unavailable');
    await this.pinBridgeKey(bridge.publicKey);
    this.assertExecutionAllowed();
    this.keys.set(JSON.stringify([provisionalSessionId, 1]), key); this.revisions.set(provisionalSessionId, 1);
    const wrappedCek = await wrap(key, bridge.publicKey, provisionalSessionId);
    // Hosted: the computer accepts a session key from this phone only with this MAC.
    const bootstrapAuth = this.pairing.pairingSecret && this.pairing.computerId
      ? { e2eBootstrapAuth: await pairingMac(this.pairing.pairingSecret, PHONE_BOOTSTRAP_INFO,
        JSON.stringify(['nac-phone-bootstrap-v1', this.pairing.computerId, this.engine, this.pairing.web.deviceId, provisionalSessionId, 1, wrappedCek])) }
      : {};
    if (this.engine === 'cc') {
      await this.send({ type: 'cc_term_start', sessionId: provisionalSessionId, termId: `${textOnly ? 'native' : 'web'}-${provisionalSessionId}`,
        cwd, cols: 100, rows: 30, announceAsNew: true, permissionMode: 'default', preferredMachineId: this.machineId,
        e2eBootstrapVersion: 1, keyEpoch: 1, wrappedCek, ...bootstrapAuth });
      return provisionalSessionId;
    }
    await this.send({ type: this.engine === 'cursor' ? 'cursor_create_turn' : 'cc_create_turn', provisionalSessionId,
      intentId: provisionalSessionId, cwd, content, preferredMachineId: this.machineId, e2eBootstrapVersion: 1, keyEpoch: 1,
      wrappedCek, ...bootstrapAuth, ...(this.engine === 'cursor' ? { cursorProtocolVersion: 2, capabilityRevision: this.cursorRevision } : {}) });
    return provisionalSessionId;
  }
  async attachMedia(file: File, sessionId: string): Promise<string> {
    this.assertExecutionAllowed();
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type) || file.size > 5 * 1024 * 1024) throw new Error('Choose a PNG, JPEG, WebP or GIF up to 5 MB');
    const revision = this.revisions.get(sessionId);
    if (!revision) throw new Error('Open an existing session before attaching an image');
    const encrypted = await sealBytes(new Uint8Array(await file.arrayBuffer()), await this.key(sessionId, revision), `${sessionId}|0|media`);
    this.assertExecutionAllowed();
    const result = await this.api(`/api/v1/${this.engine}/media`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Blob([Uint8Array.from(encrypted).buffer]) }) as { url: string };
    const url = new URL(result.url);
    if (url.origin !== this.pairing.serverUrl) throw new Error('Server returned an untrusted attachment URL');
    const ref = base64(new TextEncoder().encode(JSON.stringify({ url: url.href, filename: file.name, mimeType: file.type }))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    return `nexting-e2e-media:v1:${ref}`;
  }
  async readImage(media: Media, sessionId: string): Promise<Blob> {
    const url = new URL(media.thumbUrl ?? media.url ?? '', this.pairing.serverUrl);
    if (url.username || url.password || url.origin !== this.pairing.serverUrl || !/^\/selfhost\/media\/[a-f0-9-]+\/[A-Za-z0-9_-]{43}$/.test(url.pathname) || url.search || url.hash || media.encrypted !== true) throw new Error('This image is not available through your encrypted server');
    const mime = media.mimeType ?? '';
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) throw new Error('This attachment is not a supported image');
    const response = await fetch(url, { redirect: 'error', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(15000) });
    if (!response.ok || !response.body) throw new Error('Image expired or unavailable. Refresh its conversation.');
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
    try {
      while (true) {
        const next = await reader.read(); if (next.done) break;
        length += next.value.length;
        if (length > 8 * 1024 * 1024) throw new Error('Image is too large to display');
        chunks.push(next.value);
      }
    } finally { await reader.cancel(); }
    const wire = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { wire.set(chunk, offset); offset += chunk.length; }
    const content = await this.openSealedMedia(wire, media.e2eSessionId ?? sessionId);
    return new Blob([Uint8Array.from(content).buffer], { type: mime });
  }
  /** Opens sealed image bytes the native app downloaded from this server
   * (base64 in, base64 out). Only encrypted images of the paired server. */
  async openMedia(wire: string, media: Media, sessionId: string): Promise<string> {
    if (media.encrypted !== true || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(media.mimeType ?? '')) throw new Error('This attachment is not a supported image');
    const bytes = unbase64(wire);
    if (bytes.length > 8 * 1024 * 1024) throw new Error('Image is too large to display');
    return base64(await this.openSealedMedia(bytes, media.e2eSessionId ?? sessionId));
  }
  private async openSealedMedia(wire: Uint8Array, sourceSession: string): Promise<Uint8Array> {
    const latest = this.revisions.get(sourceSession) ?? 1;
    // Native media predates a key-revision field. Try only the retained bounded
    // revision window; never return undeciphered bytes or fall back to plaintext.
    for (let revision = latest; revision > Math.max(0, latest - 8); revision--) {
      try {
        return await openBytes(wire, await this.key(sourceSession, revision), `${sourceSession}|0|media`);
      } catch { /* A rotated media key may still be retained by the bridge. */ }
    }
    throw new Error('This image could not be decrypted. Refresh its conversation.');
  }
  stop(): void {
    this.stopped = true; this.generation++; this.ready = false;
    this.invalidateReception();
    clearTimeout(this.retryTimer); this.retryTimer = undefined; this.socket?.close(1000);
    this.socket = undefined; this.keys.clear(); this.releaseTabLease();
    this.lastSnapshot = undefined;
  }
}
