import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState, reduce, ptyDenial, contentDenial } from '../src/trusted-policy.js';
import type { Event, State } from '../src/trusted-policy.js';

const identity = { accountId: 'checker', hostId: 'host', managerEpoch: 'epoch' };
function fixture() {
  let state = initialState(identity, 'uid', 'session');
  const send = (event: Event, now: number) => {
    const result = reduce(state, event, now);
    state = result.state;
    return result;
  };
  assert.equal(send({ kind: 'policy', identity, version: 1n, stopGeneration: 0n, enabled: true, confirmedAt: 1 }, 1).error, null);
  assert.equal(send({ kind: 'osObservation', osOwner: 'uid', osSession: 'session', available: true, lock: 'locked', transition: false, revision: 1n, observedAt: 2 }, 2).error, null);
  assert.equal(send({ kind: 'connect', identity, peer: { controllerId: 'controller', connectionId: 'connection' }, scope: 'terminal', policyVersion: 1n, stopGeneration: 0n }, 3).error, null);
  assert.equal(send({ kind: 'challenge', connectionId: 'connection', id: 'challenge', purpose: { kind: 'access' } }, 4).error, null);
  assert.equal(send({ kind: 'authResult', challenge: item(state.connections, 0).challenge!, outcome: 'success' }, 5).error, null);
  assert.equal(send({ kind: 'registerPty', connectionId: 'connection', id: 'pty' }, 6).error, null);
  assert.equal(send({ kind: 'attach', connectionId: 'connection', ptyId: 'pty', expectedAttachEpoch: 0n, takeover: false }, 7).error, null);
  assert.equal(send({ kind: 'snapshotApplied', connectionId: 'connection', ptyId: 'pty', attachEpoch: 1n }, 8).error, null);
  return { get state(): State { return state; }, send };
}

for (const tickFirst of [false, true]) {
  test(`delayed fresh OS receipt cannot reopen a stale output stream (tick=${tickFirst})`, () => {
    const h = fixture();
    const grant = item(h.state.connections, 0).grant;
    // Sampling was continuous, but its delivery was delayed. Access was gated at 1002.
    assert.equal(contentDenial(h.state, 'connection', 1002), 'lock_state_stale');
    if (tickFirst) assert.equal(h.send({ kind: 'tick' }, 1002).error, null);
    const r = h.send({ kind: 'osObservation', osOwner: 'uid', osSession: 'session', available: true,
      lock: 'locked', transition: false, revision: 2n, observedAt: 502 }, 1100);
    assert.equal(r.error, null);
    assert.equal(r.effects.some(e => e.kind === 'terminate'), false);
    assert.equal(item(h.state.connections, 0).grant, grant, 'no missed sampled transition is claimed');
    assert.equal(item(h.state.ptys, 0).ready, false, 'frozen output must pass a new restoration barrier');
    assert.notEqual(item(h.state.ptys, 0).attachEpoch, 1n);
    assert.equal(h.send({ kind: 'snapshotApplied', connectionId: 'connection', ptyId: 'pty', attachEpoch: 1n }, 1101).error, 'attachment_fenced');
    assert.equal(ptyDenial(h.state, 'connection', 'pty', item(h.state.ptys, 0).attachEpoch, 1101), 'snapshot_pending');
  });
}

// The copied vectors require these entries; assert presence under strict indexing.
function item<T>(values: readonly T[], index: number): T { const value = values[index]; assert.notEqual(value, undefined); if (value === undefined) throw new Error("missing_fixture_entry"); return value; }
