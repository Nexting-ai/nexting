import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState, reduce, contentDenial, ptyDenial, POLICY_FRESH_MS } from '../src/trusted-policy.js';
import type { Challenge, Event, State, Identity, Purpose } from '../src/trusted-policy.js';

const identity: Identity = { accountId: 'account-A', hostId: 'host-A', managerEpoch: 'manager-A' };
function freeze<T>(v: T): T {
  if (v && typeof v === 'object') { Object.freeze(v); for (const x of Object.values(v)) freeze(x); }
  return v;
}
function makeHarness(lock: 'locked' | 'unlocked' | 'unknown' = 'unlocked') {
  let state = initialState(identity, 'uid-A', 'os-session-A');
  const allEffects: { kind: string; ptyId?: string }[] = [];
  const h = {
    get state() { return state; }, allEffects,
    send(event: Event | Omit<Extract<Event, { kind: 'osObservation' }>, 'revision' | 'observedAt'>, now = state.now + 1, error: string | null = null) {
      const before = JSON.stringify(state, (_, v) => typeof v === 'bigint' ? v.toString() : v);
      freeze(state);
      const dispatch: Event = event.kind === 'osObservation' ? { ...event, revision: 'revision' in event ? event.revision : state.osRevision + 1n, observedAt: 'observedAt' in event ? event.observedAt : now } : event;
      const r = reduce(state, dispatch, now);
      assert.equal(r.error, error, `event=${event.kind}`);
      assert.equal(JSON.stringify(state, (_, v) => typeof v === 'bigint' ? v.toString() : v), before, 'input state changed');
      state = r.state; allEffects.push(...r.effects); return r;
    },
    connect(id: string, controller = id) {
      return h.send({ kind: 'connect', identity, peer: { connectionId: id, controllerId: controller }, scope: 'terminal', policyVersion: state.policyVersion, stopGeneration: state.stopGeneration });
    },
    challenge(id = 'c1', purpose: Purpose = { kind: 'access' }): Challenge {
      h.send({ kind: 'challenge', connectionId: id, id: `nonce-${state.now}`, purpose });
      return state.connections.find(c => c.connectionId === id)!.challenge!;
    },
    authenticate(id = 'c1', purpose: Purpose = { kind: 'access' }) {
      const c = h.challenge(id, purpose); h.send({ kind: 'authResult', challenge: c, outcome: 'success' }); return c;
    },
    pty(id = 'p1', connectionId = 'c1') {
      h.send({ kind: 'registerPty', id, connectionId });
      h.send({ kind: 'attach', ptyId: id, connectionId, expectedAttachEpoch: 0n, takeover: false });
      h.send({ kind: 'snapshotApplied', ptyId: id, connectionId, attachEpoch: 1n });
    },
    policy(version: bigint, generation: bigint, enabled: boolean, now = state.now + 1) {
      return h.send({ kind: 'policy', identity, version, stopGeneration: generation, enabled, confirmedAt: now }, now);
    }
  };
  h.policy(1n, 0n, true);
  h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock, transition: false });
  h.connect('c1');
  return h;
}

test('default-off and unknown lock deny all content without killing processes', () => {
  const s = initialState(identity, 'uid-A', 'os-A');
  assert.equal(contentDenial(s, 'missing', 1), 'disabled');
  const h = makeHarness('unknown');
  assert.equal(contentDenial(h.state, 'c1', h.state.now), 'lock_state_unknown');
  h.send({ kind: 'registerPty', connectionId: 'c1', id: 'p1' }, undefined, 'lock_state_unknown');
  h.send({ kind: 'challenge', connectionId: 'c1', id: 'challenge', purpose: { kind: 'access' } }, undefined, 'lock_state_unknown');
  assert.deepEqual(h.allEffects, []);
});

test('locked access requires successful verification and snapshot barrier for input/output', () => {
  const h = makeHarness('locked');
  assert.equal(contentDenial(h.state, 'c1', h.state.now), 'verification_required');
  h.authenticate();
  h.send({ kind: 'registerPty', connectionId: 'c1', id: 'p1' });
  h.send({ kind: 'attach', ptyId: 'p1', connectionId: 'c1', expectedAttachEpoch: 0n, takeover: false });
  assert.equal(ptyDenial(h.state, 'c1', 'p1', 1n, h.state.now), 'snapshot_pending');
  assert.equal(ptyDenial(h.state, 'c1', 'p1', 1n, h.state.now, true), null);
  h.send({ kind: 'snapshotApplied', ptyId: 'p1', connectionId: 'c1', attachEpoch: 1n });
  assert.equal(ptyDenial(h.state, 'c1', 'p1', 1n, h.state.now), null);
  assert.equal(h.state.lock, 'locked', 'authentication must not unlock desktop');
});

test('continuous connection grant survives 24 hours with fresh same-version policy', () => {
  const h = makeHarness('locked'); h.authenticate(); h.pty();
  const grant = item(h.state.connections, 0).grant;
  for (let t = 500; t <= 86_400_000; t += 500) {
    if (t % 5000 === 0) h.policy(1n, 0n, true, t);
    h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock: 'locked', transition: false }, t);
    assert.equal(ptyDenial(h.state, 'c1', 'p1', 1n, t), null);
  }
  assert.equal(item(h.state.connections, 0).grant, grant);
  assert.equal(h.allEffects.filter(e => e.kind === 'terminate').length, 0);
});

test('policy staleness at exact 15s freezes access, preserves running task', () => {
  const h = makeHarness('locked'); h.authenticate(); h.pty();
  const t = h.state.policyConfirmedAt! + POLICY_FRESH_MS;
  // Use a trusted fresh lock query for the policy-boundary assertion. Keep the original grant
  // untouched by observing continuously before the boundary.
  for (let x = 500; x < t; x += 500) h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock: 'locked', transition: false }, x);
  assert.equal(ptyDenial(h.state, 'c1', 'p1', 1n, t - 1), null);
  h.send({ kind: 'tick' }, t);
  assert.equal(contentDenial(h.state, 'c1', t), 'policy_stale');
  h.send({ kind: 'tick' }, t + 30 * 60_000);
  assert.equal(item(h.state.ptys, 0).state, 'running');
  assert.equal(h.allEffects.filter(e => e.kind === 'terminate').length, 0);
});

test('disconnect/reconnect cannot revive old proof, old connection id, or snapshot callback', () => {
  const h = makeHarness('locked'); const oldChallenge = h.authenticate(); h.pty();
  h.send({ kind: 'disconnect', connectionId: 'c1' });
  h.send({ kind: 'connect', identity, peer: { connectionId: 'c1', controllerId: 'c1' }, scope: 'terminal', policyVersion: 1n, stopGeneration: 0n }, undefined, 'connection_id_used');
  h.connect('c2', 'c1');
  h.send({ kind: 'authResult', challenge: oldChallenge, outcome: 'success' }, undefined, 'stale_challenge');
  h.send({ kind: 'snapshotApplied', connectionId: 'c1', ptyId: 'p1', attachEpoch: 1n }, undefined, 'connection_closed');
  assert.equal(contentDenial(h.state, 'c2', h.state.now), 'verification_required');
  assert.equal(item(h.state.ptys, 0).state, 'running');
  h.authenticate('c2');
  h.send({ kind: 'attach', connectionId: 'c2', ptyId: 'p1', expectedAttachEpoch: 2n, takeover: false });
  assert.equal(item(h.state.ptys, 0).attachEpoch, 3n);
});

test('failed or cancelled takeover leaves incumbent untouched; verified explicit takeover fences old epoch', () => {
  const h = makeHarness('locked'); h.authenticate(); h.pty(); h.connect('c2');
  const purpose: Purpose = { kind: 'takeover', ptyId: 'p1', expectedAttachEpoch: 1n };
  for (const outcome of ['invalid', 'cancelled', 'unsupported'] as const) {
    const challenge = h.challenge('c2', purpose);
    h.send({ kind: 'authResult', challenge, outcome }, undefined, `verification_${outcome}`);
    assert.equal(ptyDenial(h.state, 'c1', 'p1', 1n, h.state.now), null);
  }
  h.authenticate('c2'); // general grant alone is not a takeover proof
  h.send({ kind: 'attach', connectionId: 'c2', ptyId: 'p1', expectedAttachEpoch: 1n, takeover: false }, undefined, 'occupied');
  h.send({ kind: 'attach', connectionId: 'c2', ptyId: 'p1', expectedAttachEpoch: 1n, takeover: true }, undefined, 'takeover_verification_required');
  h.authenticate('c2', purpose);
  assert.equal(item(h.state.ptys, 0).writer, 'c1', 'successful password verification alone cannot seize PTY');
  h.send({ kind: 'attach', connectionId: 'c2', ptyId: 'p1', expectedAttachEpoch: 1n, takeover: true });
  assert.equal(ptyDenial(h.state, 'c1', 'p1', 1n, h.state.now), 'attachment_fenced');
  assert.equal(ptyDenial(h.state, 'c2', 'p1', 2n, h.state.now), 'snapshot_pending');
  assert.equal(item(h.state.ptys, 0).state, 'running');
});

test('two verified takeover contenders have only one winning attachment epoch', () => {
  for (const winner of ['c2', 'c3']) {
    const h = makeHarness('locked'); h.authenticate(); h.pty(); h.connect('c2'); h.connect('c3');
    for (const c of ['c2', 'c3']) h.authenticate(c, { kind: 'takeover', ptyId: 'p1', expectedAttachEpoch: 1n });
    h.send({ kind: 'attach', connectionId: winner, ptyId: 'p1', expectedAttachEpoch: 1n, takeover: true });
    h.send({ kind: 'attach', connectionId: winner === 'c2' ? 'c3' : 'c2', ptyId: 'p1', expectedAttachEpoch: 1n, takeover: true }, undefined, 'attachment_fenced');
    assert.equal(item(h.state.ptys, 0).writer, winner);
    assert.equal(item(h.state.ptys, 0).attachEpoch, 2n);
  }
});

test('both orderings of auth completion and revocation end denied and stopping', () => {
  for (const successFirst of [true, false]) {
    const h = makeHarness(); h.pty();
    h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock: 'locked', transition: true });
    const challenge = h.challenge();
    if (successFirst) h.send({ kind: 'authResult', challenge, outcome: 'success' });
    h.policy(2n, 1n, false);
    if (!successFirst) h.send({ kind: 'authResult', challenge, outcome: 'success' }, undefined, 'stale_challenge');
    assert.equal(contentDenial(h.state, 'c1', h.state.now), 'disabled');
    assert.equal(item(h.state.ptys, 0).state, 'stopping');
    assert.equal(item(h.state.connections, 0).grant, null);
    assert.equal(h.allEffects.filter(e => e.kind === 'terminate').length, 1);
  }
});

test('rapid off/on and delayed lower policy cannot erase stops or confirm process death', () => {
  const h = makeHarness(); h.pty(); h.pty('p2');
  h.policy(2n, 1n, false); h.policy(3n, 1n, true);
  assert.equal(contentDenial(h.state, 'c1', h.state.now), 'stops_pending');
  h.send({ kind: 'policy', identity, version: 1n, stopGeneration: 0n, enabled: true, confirmedAt: h.state.now + 1 }, undefined, 'stale_policy');
  h.send({ kind: 'stopBarrier', identity, generation: 1n }, undefined, 'stops_pending');
  h.send({ kind: 'stopped', identity, ptyId: 'p1', stopId: 'generation:1' });
  h.send({ kind: 'stopBarrier', identity, generation: 1n }, undefined, 'stops_pending');
  assert.equal(item(h.state.ptys, 1).state, 'stopping');
  h.send({ kind: 'stopped', identity, ptyId: 'p2', stopId: 'generation:1' });
  h.send({ kind: 'stopBarrier', identity, generation: 1n });
  assert.equal(contentDenial(h.state, 'c1', h.state.now), null);
  h.send({ kind: 'attach', connectionId: 'c1', ptyId: 'p1', expectedAttachEpoch: 1n, takeover: false }, undefined, 'pty_not_running');
  h.send({ kind: 'registerPty', connectionId: 'c1', id: 'new' });
  assert.equal(item(h.state.ptys, 2).bornGeneration, 1n);
});

test('unknown lock, lock-unlock-lock, and explicit same-state transition invalidate grants and late results', () => {
  const h = makeHarness('locked'); h.authenticate(); h.pty();
  for (const lock of ['unknown', 'unlocked', 'locked', 'locked'] as const) {
    const oldEpoch = h.state.lockEpoch;
    h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock, transition: true });
    assert.equal(h.state.lockEpoch, oldEpoch + 1n);
    assert.equal(item(h.state.connections, 0).grant, null);
    assert.equal(item(h.state.ptys, 0).ready, false);
    assert.equal(item(h.state.ptys, 0).state, 'running');
    if (lock === 'locked') h.authenticate();
  }
  const challenge = h.challenge();
  h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock: 'locked', transition: true });
  h.send({ kind: 'authResult', challenge, outcome: 'success' }, undefined, 'stale_challenge');
});

test('each identity component on native auth result is bound; foreign completion does not consume rightful challenge', () => {
  const keys = ['accountId', 'hostId', 'managerEpoch', 'connectionId', 'controllerId', 'osOwner', 'osSession'] as const;
  for (const key of keys) {
    const h = makeHarness('locked'); const challenge = h.challenge();
    h.send({ kind: 'authResult', challenge: { ...challenge, binding: { ...challenge.binding, [key]: 'foreign' } }, outcome: 'success' }, undefined, 'stale_challenge');
    assert.equal(contentDenial(h.state, 'c1', h.state.now), 'verification_required');
    h.send({ kind: 'authResult', challenge, outcome: 'success' });
  }
  for (const key of ['lockEpoch', 'policyVersion', 'stopGeneration'] as const) {
    const h = makeHarness('locked'); const challenge = h.challenge();
    h.send({ kind: 'authResult', challenge: { ...challenge, binding: { ...challenge.binding, [key]: challenge.binding[key] + 1n } }, outcome: 'success' }, undefined, 'stale_challenge');
  }
});

test('one-use challenge serial prevents nonce reuse replay, and deadline exact boundary denies', () => {
  const h = makeHarness('locked'); const first = h.challenge();
  h.send({ kind: 'authResult', challenge: first, outcome: 'invalid' }, undefined, 'verification_invalid');
  h.send({ kind: 'challenge', connectionId: 'c1', id: first.id, purpose: { kind: 'access' } });
  h.send({ kind: 'authResult', challenge: first, outcome: 'success' }, undefined, 'stale_challenge');
  const second = item(h.state.connections, 0).challenge!;
  h.policy(1n, 0n, true, second.expiresAt - 1);
  h.send({ kind: 'authResult', challenge: second, outcome: 'success' }, second.expiresAt, 'challenge_expired');
  assert.equal(item(h.state.connections, 0).grant, null);
});

test('stale authority receipts, version conflicts and backward clock never renew permission', () => {
  const h = makeHarness();
  h.send({ kind: 'policy', identity, version: 1n, stopGeneration: 0n, enabled: false, confirmedAt: h.state.now + 1 }, undefined, 'policy_conflict');
  h.send({ kind: 'policy', identity, version: 2n, stopGeneration: 0n, enabled: false, confirmedAt: h.state.now + 1 }, undefined, 'missing_stop_generation');
  h.send({ kind: 'policy', identity, version: 1n, stopGeneration: 0n, enabled: true, confirmedAt: 1 }, 16_000, 'stale_policy_receipt');
  h.send({ kind: 'tick' }, 15_999, 'clock_regression');
  assert.equal(contentDenial(h.state, 'c1', NaN), 'clock_regression');
  assert.equal(contentDenial(h.state, 'c1', 1), 'clock_regression');
});

test('owner/session replacement is sticky denied and requests old tasks stop, no resurrection from observations', () => {
  for (const changed of [{ osOwner: 'uid-B', osSession: 'os-session-A' }, { osOwner: 'uid-A', osSession: 'os-session-B' }]) {
    const h = makeHarness(); h.pty();
    h.send({ kind: 'osObservation', ...changed, available: true, lock: 'unlocked', transition: true });
    assert.equal(contentDenial(h.state, 'c1', h.state.now), 'os_session_unavailable');
    h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock: 'unlocked', transition: true });
    assert.equal(contentDenial(h.state, 'c1', h.state.now), 'os_session_unavailable');
    assert.equal(item(h.state.ptys, 0).state, 'stopping');
  }
});

test('stop bypasses lock grant but requires host/account/manager authority and matching receipt', () => {
  const h = makeHarness(); h.pty();
  h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock: 'unknown', transition: true });
  for (const key of ['accountId', 'hostId', 'managerEpoch'] as const) {
    h.send({ kind: 'stop', identity: { ...identity, [key]: 'foreign' }, ptyId: 'p1', stopId: 'stop1' }, undefined, 'identity_mismatch');
  }
  h.send({ kind: 'stop', identity, ptyId: 'p1', stopId: 'stop1' });
  h.send({ kind: 'stop', identity, ptyId: 'p1', stopId: 'stop1' });
  h.send({ kind: 'stopped', identity, ptyId: 'p1', stopId: 'wrong' }, undefined, 'stop_receipt_mismatch');
  assert.equal(item(h.state.ptys, 0).state, 'stopping');
  h.send({ kind: 'stopped', identity, ptyId: 'p1', stopId: 'stop1' });
  assert.equal(item(h.state.ptys, 0).state, 'ended');
  assert.equal(h.allEffects.filter(e => e.kind === 'terminate').length, 1);
});

function permutations<T>(items: T[]): T[][] {
  if (!items.length) return [[]];
  return items.flatMap((item, i) => permutations(items.filter((_, j) => i !== j)).map(p => [item, ...p]));
}
test('120 adversarial orderings cannot reopen an old PTY after authoritative revoke/re-enable', () => {
  // Compare safety properties after every action, not outputs from a duplicate reducer.
  for (const order of permutations(['success', 'disable', 'enable', 'disconnect', 'old-ready'])) {
    const h = makeHarness('locked'); h.authenticate(); h.pty(); const challenge = h.challenge();
    let state: State = h.state;
    let revoked = false;
    for (const name of order) {
      const now = state.now + 1;
      let event: Event;
      switch (name) {
        case 'success': event = { kind: 'authResult', challenge, outcome: 'success' }; break;
        case 'disable': event = { kind: 'policy', identity, version: 2n, stopGeneration: 1n, enabled: false, confirmedAt: now }; break;
        case 'enable': event = { kind: 'policy', identity, version: 3n, stopGeneration: 1n, enabled: true, confirmedAt: now }; break;
        case 'disconnect': event = { kind: 'disconnect', connectionId: 'c1' }; break;
        default: event = { kind: 'snapshotApplied', connectionId: 'c1', ptyId: 'p1', attachEpoch: 1n };
      }
      state = reduce(freeze(state), event, now).state;
      if (state.stopGeneration >= 1n) revoked = true;
      if (revoked) {
        assert.notEqual(ptyDenial(state, 'c1', 'p1', 1n, now), null, order.join(','));
        assert.equal(item(state.ptys, 0).state, 'stopping', order.join(','));
        assert.equal(item(state.connections, 0).grant, null, order.join(','));
      }
    }
  }
});

test('lock and policy transitions fence old restoration ACK even after fresh verification', () => {
  const h = makeHarness('locked'); h.authenticate(); h.pty();
  h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock: 'locked', transition: true });
  h.authenticate();
  h.send({ kind: 'snapshotApplied', connectionId: 'c1', ptyId: 'p1', attachEpoch: 1n }, undefined, 'attachment_fenced');
  assert.equal(ptyDenial(h.state, 'c1', 'p1', 2n, h.state.now), 'snapshot_pending');
  h.send({ kind: 'snapshotApplied', connectionId: 'c1', ptyId: 'p1', attachEpoch: 2n });
  h.policy(2n, 0n, true); h.authenticate();
  h.send({ kind: 'snapshotApplied', connectionId: 'c1', ptyId: 'p1', attachEpoch: 2n }, undefined, 'attachment_fenced');
  assert.equal(ptyDenial(h.state, 'c1', 'p1', 3n, h.state.now), 'snapshot_pending');
});

test('async fake verifier late success cannot reopen after revoke', async () => {
  const h = makeHarness('locked'); const challenge = h.challenge();
  let resolve!: (success: boolean) => void;
  const pendingNative = new Promise<boolean>(r => { resolve = r; });
  let calls = 0;
  async function fakeNativeVerify(): Promise<boolean> { calls += 1; return pendingNative; }
  const completion = fakeNativeVerify().then(success => h.send({ kind: 'authResult', challenge, outcome: success ? 'success' : 'invalid' }, undefined, 'stale_challenge'));
  h.policy(2n, 1n, false);
  resolve(true); await completion;
  assert.equal(calls, 1);
  assert.equal(item(h.state.connections, 0).grant, null);
  assert.equal(contentDenial(h.state, 'c1', h.state.now), 'disabled');
});

test('lock observation revision duplicate/reorder cannot undo lock or disturb current grant', () => {
  const h = makeHarness('locked'); h.authenticate(); h.pty();
  const grant = item(h.state.connections, 0).grant;
  const epoch = item(h.state.ptys, 0).attachEpoch;
  const revision = h.state.osRevision;
  for (const old of [revision, revision - 1n]) {
    h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock: 'unlocked', transition: false, revision: old, observedAt: h.state.now + 1 }, undefined, 'stale_os_observation');
    assert.equal(h.state.lock, 'locked');
    assert.equal(item(h.state.connections, 0).grant, grant);
  }
  h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock: 'locked', transition: false });
  assert.equal(item(h.state.connections, 0).grant, grant);
  assert.equal(item(h.state.ptys, 0).attachEpoch, epoch);
  assert.equal(ptyDenial(h.state, 'c1', 'p1', epoch, h.state.now), null);
});

test('lost OS observation freshness denies and requires new proof even if next observed value is unchanged', () => {
  const h = makeHarness('locked'); h.authenticate(); h.pty();
  const last = h.state.lockConfirmedAt!;
  assert.equal(contentDenial(h.state, 'c1', last + 999), null);
  assert.equal(contentDenial(h.state, 'c1', last + 1000), 'lock_state_stale');
  h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock: 'locked', transition: false }, last + 1001);
  assert.equal(contentDenial(h.state, 'c1', h.state.now), 'verification_required');
  assert.equal(item(h.state.ptys, 0).state, 'running');
  assert.equal(item(h.state.ptys, 0).ready, false);
  assert.equal(h.allEffects.filter(e => e.kind === 'terminate').length, 0);
});

test('expired unanswered challenge can be replaced; old delayed completion cannot consume replacement', () => {
  const h = makeHarness('locked'); const expired = h.challenge();
  for (let t = 500; t <= 60_000; t += 500) {
    if (t % 5000 === 0) h.policy(1n, 0n, true, t);
    h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock: 'locked', transition: false }, t);
  }
  h.send({ kind: 'challenge', connectionId: 'c1', id: expired.id, purpose: { kind: 'access' } }, expired.expiresAt);
  const fresh = item(h.state.connections, 0).challenge!;
  assert.ok(fresh.serial > expired.serial);
  h.send({ kind: 'authResult', challenge: expired, outcome: 'success' }, undefined, 'stale_challenge');
  h.send({ kind: 'authResult', challenge: fresh, outcome: 'success' });
  assert.equal(contentDenial(h.state, 'c1', h.state.now), null);
});

test('a foreign authority cannot update policy or connect even with matching device name', () => {
  const h = makeHarness();
  for (const key of ['accountId', 'hostId', 'managerEpoch'] as const) {
    const foreign = { ...identity, [key]: 'other' };
    h.send({ kind: 'policy', identity: foreign, version: 2n, stopGeneration: 1n, enabled: false, confirmedAt: h.state.now + 1 }, undefined, 'identity_mismatch');
    h.send({ kind: 'connect', identity: foreign, peer: { connectionId: 'other', controllerId: 'c1' }, scope: 'terminal', policyVersion: 1n, stopGeneration: 0n }, undefined, 'identity_mismatch');
  }
  assert.equal(h.state.policyVersion, 1n);
  assert.equal(h.state.connections.length, 1);
});

test('policy outage preserves continuous OS grant but fences output restoration on recovery', () => {
  const h = makeHarness('locked'); h.authenticate(); h.pty();
  const grant = item(h.state.connections, 0).grant;
  for (let t = 500; t <= 16_000; t += 500) {
    h.send({ kind: 'osObservation', osOwner: 'uid-A', osSession: 'os-session-A', available: true, lock: 'locked', transition: false }, t);
  }
  assert.equal(contentDenial(h.state, 'c1', 16_000), 'policy_stale');
  assert.equal(item(h.state.ptys, 0).attachEpoch, 2n);
  h.policy(1n, 0n, true);
  assert.equal(item(h.state.connections, 0).grant, grant, 'same connection and uninterrupted lock observations retain verification');
  h.send({ kind: 'snapshotApplied', connectionId: 'c1', ptyId: 'p1', attachEpoch: 1n }, undefined, 'attachment_fenced');
  assert.equal(ptyDenial(h.state, 'c1', 'p1', 2n, h.state.now), 'snapshot_pending');
  h.send({ kind: 'snapshotApplied', connectionId: 'c1', ptyId: 'p1', attachEpoch: 2n });
  assert.equal(ptyDenial(h.state, 'c1', 'p1', 2n, h.state.now), null);
});

// The copied vectors require these entries; assert presence under strict indexing.
function item<T>(values: readonly T[], index: number): T { const value = values[index]; assert.notEqual(value, undefined); if (value === undefined) throw new Error("missing_fixture_entry"); return value; }
