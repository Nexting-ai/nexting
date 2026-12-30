/** Isolated P0 core, NOT a wire decoder or an authentication service.
 * Trusted adapters must authenticate and bind all event identities before dispatch.
 * Invoke reducer + permission checks + I/O on one serialized host decision queue.
 * No passwords, terminal contents, timers, network, or process handles live here.
 */
export type LockState = 'locked' | 'unlocked' | 'unknown';
export type Identity = Readonly<{ accountId: string; hostId: string; managerEpoch: string }>;
export type Peer = Readonly<{ connectionId: string; controllerId: string }>;
export type Purpose = Readonly<{ kind: 'access' }> | Readonly<{
  kind: 'takeover'; ptyId: string; expectedAttachEpoch: bigint;
}>;
export type Binding = Identity & Peer & Readonly<{
  osOwner: string; osSession: string; lockEpoch: bigint;
  policyVersion: bigint; stopGeneration: bigint;
}>;
export type Challenge = Readonly<{ id: string; serial: bigint; expiresAt: number; binding: Binding; purpose: Purpose }>;
export type Grant = Readonly<{ binding: Binding }>;
export type Connection = Peer & Readonly<{
  active: boolean; challengeSerial: bigint; challenge: Challenge | null;
  grant: Grant | null; takeoverProof: Readonly<{ binding: Binding; purpose: Extract<Purpose, { kind: 'takeover' }> }> | null;
}>;
export type Pty = Readonly<{
  id: string; bornGeneration: bigint; state: 'running' | 'stopping' | 'ended';
  attachEpoch: bigint; writer: string | null; ready: boolean; stopId: string | null;
}>;
export type State = Readonly<{
  identity: Identity; osOwner: string; osSession: string; sessionAvailable: boolean;
  lock: LockState; lockEpoch: bigint; osRevision: bigint; lockConfirmedAt: number | null; policyVersion: bigint; stopGeneration: bigint;
  appliedStopGeneration: bigint; enabled: boolean; policyConfirmedAt: number | null;
  now: number; connections: readonly Connection[]; ptys: readonly Pty[];
}>;
export type Effect = Readonly<{ kind: 'terminate'; ptyId: string; stopId: string; generation: bigint }>
  | Readonly<{ kind: 'fence'; ptyId: string; connectionId: string }>;
export type Result = Readonly<{ state: State; effects: readonly Effect[]; error: string | null }>;
export const POLICY_FRESH_MS = 15_000;
export const LOCK_FRESH_MS = 1000;
export const CHALLENGE_TTL_MS = 60_000;
export const MAX_CONNECTIONS_PER_EPOCH = 4096;

/** These are internal, already authenticated events. Never cast inbound JSON to Event. */
export type Event =
  | Readonly<{ kind: 'policy'; identity: Identity; version: bigint; stopGeneration: bigint; enabled: boolean; confirmedAt: number }>
  | Readonly<{ kind: 'osObservation'; osOwner: string; osSession: string; available: boolean; lock: LockState; transition: boolean; revision: bigint; observedAt: number }>
  | Readonly<{ kind: 'connect'; identity: Identity; peer: Peer; scope: 'terminal'; policyVersion: bigint; stopGeneration: bigint }>
  | Readonly<{ kind: 'disconnect'; connectionId: string }>
  | Readonly<{ kind: 'challenge'; connectionId: string; id: string; purpose: Purpose }>
  | Readonly<{ kind: 'authResult'; challenge: Challenge; outcome: 'success' | 'invalid' | 'cancelled' | 'unsupported' }>
  | Readonly<{ kind: 'registerPty'; id: string; connectionId: string }>
  | Readonly<{ kind: 'attach'; connectionId: string; ptyId: string; expectedAttachEpoch: bigint; takeover: boolean }>
  | Readonly<{ kind: 'snapshotApplied'; connectionId: string; ptyId: string; attachEpoch: bigint }>
  | Readonly<{ kind: 'stop'; identity: Identity; ptyId: string; stopId: string }>
  | Readonly<{ kind: 'stopped'; identity: Identity; ptyId: string; stopId: string }>
  | Readonly<{ kind: 'stopBarrier'; identity: Identity; generation: bigint }>
  | Readonly<{ kind: 'tick' }>;

const validId = (id: string): boolean => typeof id === 'string' && id.length > 0 && id.length <= 256;
const sameIdentity = (a: Identity, b: Identity): boolean =>
  a.accountId === b.accountId && a.hostId === b.hostId && a.managerEpoch === b.managerEpoch;
const identityValid = (i: Identity): boolean => validId(i.accountId) && validId(i.hostId) && validId(i.managerEpoch);
const samePurpose = (a: Purpose, b: Purpose): boolean => a.kind === b.kind &&
  (a.kind === 'access' || (b.kind === 'takeover' && a.ptyId === b.ptyId && a.expectedAttachEpoch === b.expectedAttachEpoch));
const sameBinding = (a: Binding, b: Binding): boolean => sameIdentity(a, b) &&
  a.connectionId === b.connectionId && a.controllerId === b.controllerId &&
  a.osOwner === b.osOwner && a.osSession === b.osSession && a.lockEpoch === b.lockEpoch &&
  a.policyVersion === b.policyVersion && a.stopGeneration === b.stopGeneration;
const binding = (s: State, c: Connection): Binding => ({ ...s.identity, connectionId: c.connectionId,
  controllerId: c.controllerId, osOwner: s.osOwner, osSession: s.osSession, lockEpoch: s.lockEpoch,
  policyVersion: s.policyVersion, stopGeneration: s.stopGeneration });
const findConnection = (s: State, id: string): Connection | undefined => s.connections.find(c => c.connectionId === id && c.active);
const setConnection = (s: State, c: Connection): State => ({ ...s, connections: s.connections.map(x => x.connectionId === c.connectionId ? c : x) });
const setPty = (s: State, p: Pty): State => ({ ...s, ptys: s.ptys.map(x => x.id === p.id ? p : x) });
const forgetProofs = (s: State): State => ({ ...s, connections: s.connections.map(c => ({ ...c, challenge: null, grant: null, takeoverProof: null })),
  ptys: s.ptys.map(p => ({ ...p, ready: false, attachEpoch: p.writer ? p.attachEpoch + 1n : p.attachEpoch })) });

export function initialState(identity: Identity, osOwner: string, osSession: string, now = 0): State {
  if (!identityValid(identity) || !validId(osOwner) || !validId(osSession) || !Number.isFinite(now) || now < 0) throw new Error('invalid_initial_identity');
  return { identity: { ...identity }, osOwner, osSession, sessionAvailable: true, lock: 'unknown', lockEpoch: 0n, osRevision: 0n, lockConfirmedAt: null,
    policyVersion: 0n, stopGeneration: 0n, appliedStopGeneration: 0n, enabled: false, policyConfirmedAt: null,
    now, connections: [], ptys: [] };
}

/** Shared gate for all content-bearing operations, including list and snapshots. */
export function contentDenial(s: State, connectionId: string, now: number): string | null {
  if (!Number.isFinite(now) || now < s.now) return 'clock_regression';
  if (!s.enabled) return 'disabled';
  if (s.policyConfirmedAt === null || now - s.policyConfirmedAt >= POLICY_FRESH_MS) return 'policy_stale';
  if (s.appliedStopGeneration !== s.stopGeneration || s.ptys.some(p => p.state === 'stopping' && p.bornGeneration < s.stopGeneration)) return 'stops_pending';
  if (!s.sessionAvailable) return 'os_session_unavailable';
  if (s.lock === 'unknown') return 'lock_state_unknown';
  if (s.lockConfirmedAt === null || now - s.lockConfirmedAt >= LOCK_FRESH_MS) return 'lock_state_stale';
  const c = findConnection(s, connectionId);
  if (!c) return 'connection_closed';
  if (s.lock === 'locked' && (!c.grant || !sameBinding(c.grant.binding, binding(s, c)))) return 'verification_required';
  return null;
}

export function ptyDenial(s: State, connectionId: string, ptyId: string, attachEpoch: bigint, now: number, snapshot = false): string | null {
  const denied = contentDenial(s, connectionId, now);
  if (denied) return denied;
  const p = s.ptys.find(x => x.id === ptyId);
  if (!p || p.state !== 'running' || p.bornGeneration < s.stopGeneration) return 'pty_not_running';
  if (p.writer !== connectionId || p.attachEpoch !== attachEpoch) return 'attachment_fenced';
  if (!snapshot && !p.ready) return 'snapshot_pending';
  return null;
}

export function reduce(previous: State, event: Event, now: number): Result {
  if (!Number.isFinite(now) || now < previous.now) return { state: previous, effects: [], error: 'clock_regression' };
  let s: State = { ...previous, now };
  // Either authority becoming stale may have skipped output. A delayed, still-fresh
  // OS sample may prove continuity without revoking the grant, but cannot make an
  // old output stream/ACK current again. Fence once even if both deadlines cross.
  const crossedFreshness = (confirmedAt: number | null, duration: number): boolean =>
    confirmedAt !== null && previous.now < confirmedAt + duration && now >= confirmedAt + duration;
  if (crossedFreshness(previous.policyConfirmedAt, POLICY_FRESH_MS) || crossedFreshness(previous.lockConfirmedAt, LOCK_FRESH_MS)) {
    s = { ...s, ptys: s.ptys.map(p => ({ ...p, ready: false, attachEpoch: p.writer ? p.attachEpoch + 1n : p.attachEpoch })) };
  }
  const effects: Effect[] = [];
  const result = (error: string | null = null): Result => ({ state: s, effects, error });
  const stopPty = (p: Pty, stopId: string): Pty => {
    if (p.state !== 'running') return p;
    if (p.writer) effects.push({ kind: 'fence', ptyId: p.id, connectionId: p.writer });
    effects.push({ kind: 'terminate', ptyId: p.id, stopId, generation: s.stopGeneration });
    return { ...p, state: 'stopping', writer: null, ready: false, stopId };
  };
  switch (event.kind) {
    case 'tick': return result();
    case 'policy': {
      if (!sameIdentity(s.identity, event.identity)) return result('identity_mismatch');
      if (event.version < s.policyVersion || event.stopGeneration < s.stopGeneration) return result('stale_policy');
      if (event.confirmedAt > now || !Number.isFinite(event.confirmedAt) || event.confirmedAt < 0 || now - event.confirmedAt >= POLICY_FRESH_MS) return result('stale_policy_receipt');
      if (s.policyConfirmedAt !== null && event.confirmedAt < s.policyConfirmedAt) return result('stale_policy_receipt');
      if (event.version === s.policyVersion && (event.enabled !== s.enabled || event.stopGeneration !== s.stopGeneration)) return result('policy_conflict');
      if (s.enabled && !event.enabled && event.stopGeneration <= s.stopGeneration) return result('missing_stop_generation');
      const changed = event.version !== s.policyVersion || event.stopGeneration !== s.stopGeneration;
      s = { ...s, enabled: event.enabled, policyVersion: event.version, stopGeneration: event.stopGeneration, policyConfirmedAt: event.confirmedAt };
      if (changed) s = forgetProofs(s);
      s = { ...s, ptys: s.ptys.map(p => p.bornGeneration < s.stopGeneration ? stopPty(p, `generation:${s.stopGeneration}`) : p) };
      return result();
    }
    case 'osObservation': {
      if (!validId(event.osOwner) || !validId(event.osSession)) return result('invalid_os_identity');
      if (event.revision <= s.osRevision) return result('stale_os_observation');
      if (!Number.isFinite(event.observedAt) || event.observedAt > now || event.observedAt < 0 || now - event.observedAt >= LOCK_FRESH_MS || (s.lockConfirmedAt !== null && event.observedAt < s.lockConfirmedAt)) return result('stale_os_observation');
      const gap = s.lockConfirmedAt === null || event.observedAt - s.lockConfirmedAt >= LOCK_FRESH_MS;
      const changed = gap || event.transition || event.osOwner !== s.osOwner || event.osSession !== s.osSession || event.lock !== s.lock || event.available !== s.sessionAvailable;
      s = { ...s, osRevision: event.revision, lockConfirmedAt: event.observedAt };
      if (!changed) return result();
      // OS owner replacement cannot authorize existing PTYs. The app must create a new manager identity.
      const identityLost = event.osOwner !== s.osOwner || event.osSession !== s.osSession || !event.available;
      s = forgetProofs({ ...s, lock: event.lock, lockEpoch: s.lockEpoch + 1n,
        sessionAvailable: !identityLost && s.sessionAvailable });
      if (identityLost) s = { ...s, ptys: s.ptys.map(p => stopPty(p, `os-session:${s.lockEpoch}`)) };
      return result();
    }
    case 'connect': {
      if (!sameIdentity(s.identity, event.identity)) return result('identity_mismatch');
      if (event.scope !== 'terminal') return result('terminal_scope_required');
      if (!validId(event.peer.connectionId) || !validId(event.peer.controllerId)) return result('invalid_peer');
      if (s.connections.some(c => c.connectionId === event.peer.connectionId)) return result('connection_id_used');
      if (s.connections.length >= MAX_CONNECTIONS_PER_EPOCH) return result('connection_budget_exhausted');
      if (!s.enabled || s.policyConfirmedAt === null || now - s.policyConfirmedAt >= POLICY_FRESH_MS) return result('policy_unavailable');
      if (event.policyVersion !== s.policyVersion || event.stopGeneration !== s.stopGeneration) return result('policy_mismatch');
      if (s.appliedStopGeneration !== s.stopGeneration) return result('stops_pending');
      if (!s.sessionAvailable) return result('os_session_unavailable');
      s = { ...s, connections: [...s.connections, { ...event.peer, active: true, challengeSerial: 0n, challenge: null, grant: null, takeoverProof: null }] };
      return result();
    }
    case 'disconnect': {
      const c = findConnection(s, event.connectionId);
      if (!c) return result('connection_closed');
      s = setConnection(s, { ...c, active: false, challenge: null, grant: null, takeoverProof: null });
      s = { ...s, ptys: s.ptys.map(p => {
        if (p.writer !== c.connectionId) return p;
        effects.push({ kind: 'fence', ptyId: p.id, connectionId: c.connectionId });
        return { ...p, writer: null, ready: false, attachEpoch: p.attachEpoch + 1n };
      }) };
      return result();
    }
    case 'challenge': {
      const c = findConnection(s, event.connectionId);
      if (!c) return result('connection_closed');
      const denied = contentDenial(s, c.connectionId, now);
      if (denied && denied !== 'verification_required') return result(denied);
      if (!validId(event.id)) return result('invalid_challenge_id');
      if (c.challenge && now < c.challenge.expiresAt) return result('challenge_in_flight');
      if (event.purpose.kind === 'access' && s.lock !== 'locked') return result('verification_not_required');
      if (event.purpose.kind === 'takeover') {
        const purpose = event.purpose;
        const p = s.ptys.find(p => p.id === purpose.ptyId);
        if (!p || p.state !== 'running' || p.attachEpoch !== event.purpose.expectedAttachEpoch) return result('attachment_fenced');
      }
      const serial = c.challengeSerial + 1n;
      const challenge: Challenge = { id: event.id, serial, expiresAt: now + CHALLENGE_TTL_MS, binding: binding(s, c), purpose: { ...event.purpose } };
      s = setConnection(s, { ...c, challengeSerial: serial, challenge, takeoverProof: null });
      return result();
    }
    case 'authResult': {
      const reply = event.challenge;
      const c = findConnection(s, reply.binding.connectionId);
      const pending = c?.challenge;
      if (!c || !pending || pending.id !== reply.id || pending.serial !== reply.serial ||
        pending.expiresAt !== reply.expiresAt || !sameBinding(pending.binding, reply.binding) || !samePurpose(pending.purpose, reply.purpose)) return result('stale_challenge');
      s = setConnection(s, { ...c, challenge: null }); // one result consumes the challenge, even failure/expiry
      if (now >= pending.expiresAt) return result('challenge_expired');
      if (!sameBinding(pending.binding, binding(s, c))) return result('stale_challenge');
      const denied = contentDenial(s, c.connectionId, now);
      if (denied && denied !== 'verification_required') return result(denied);
      if (event.outcome !== 'success') return result(`verification_${event.outcome}`);
      const b = binding(s, c);
      s = setConnection(s, { ...c, challenge: null, grant: { binding: b },
        takeoverProof: pending.purpose.kind === 'takeover' ? { binding: b, purpose: pending.purpose } : null });
      return result();
    }
    case 'registerPty': {
      const denied = contentDenial(s, event.connectionId, now);
      if (denied) return result(denied);
      if (!validId(event.id) || s.ptys.some(p => p.id === event.id)) return result('pty_id_used');
      s = { ...s, ptys: [...s.ptys, { id: event.id, bornGeneration: s.stopGeneration, state: 'running', attachEpoch: 0n, writer: null, ready: false, stopId: null }] };
      return result();
    }
    case 'attach': {
      const denied = contentDenial(s, event.connectionId, now);
      if (denied) return result(denied);
      const c = findConnection(s, event.connectionId)!;
      const p = s.ptys.find(p => p.id === event.ptyId);
      if (!p || p.state !== 'running' || p.bornGeneration < s.stopGeneration) return result('pty_not_running');
      if (p.attachEpoch !== event.expectedAttachEpoch) return result('attachment_fenced');
      if (p.writer && p.writer !== c.connectionId) {
        if (!event.takeover) return result('occupied');
        const proof = c.takeoverProof;
        if (!proof || !sameBinding(proof.binding, binding(s, c)) || proof.purpose.ptyId !== p.id || proof.purpose.expectedAttachEpoch !== p.attachEpoch) return result('takeover_verification_required');
        effects.push({ kind: 'fence', ptyId: p.id, connectionId: p.writer });
      }
      s = setConnection(s, { ...c, takeoverProof: null });
      s = setPty(s, { ...p, writer: c.connectionId, attachEpoch: p.attachEpoch + 1n, ready: false });
      return result();
    }
    case 'snapshotApplied': {
      const denied = ptyDenial(s, event.connectionId, event.ptyId, event.attachEpoch, now, true);
      if (denied) return result(denied);
      const p = s.ptys.find(p => p.id === event.ptyId)!;
      s = setPty(s, { ...p, ready: true });
      return result();
    }
    case 'stop': {
      if (!sameIdentity(s.identity, event.identity)) return result('identity_mismatch');
      if (!validId(event.stopId)) return result('invalid_stop_id');
      const p = s.ptys.find(p => p.id === event.ptyId);
      if (!p) return result('pty_unknown');
      if (p.state !== 'running') return result(p.stopId === event.stopId ? null : 'stop_already_pending_or_ended');
      s = setPty(s, stopPty(p, event.stopId));
      return result();
    }
    case 'stopped': {
      if (!sameIdentity(s.identity, event.identity)) return result('identity_mismatch');
      const p = s.ptys.find(p => p.id === event.ptyId);
      if (!p || p.state !== 'stopping' || p.stopId !== event.stopId) return result('stop_receipt_mismatch');
      s = setPty(s, { ...p, state: 'ended', writer: null, ready: false });
      return result();
    }
    case 'stopBarrier': {
      if (!sameIdentity(s.identity, event.identity)) return result('identity_mismatch');
      if (event.generation !== s.stopGeneration) return result('stale_stop_barrier');
      if (s.ptys.some(p => p.bornGeneration < event.generation && p.state !== 'ended')) return result('stops_pending');
      s = { ...s, appliedStopGeneration: event.generation };
      return result();
    }
  }
}
