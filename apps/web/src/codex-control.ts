import type { Frame } from './crypto.js';

type StopState = 'sending' | 'accepted' | 'unconfirmed' | 'rejected' | 'interrupted' | 'finished' | 'failed';
type Stop = { requestId: string; turnId: string; state: StopState; error?: string };
type Observed = { generation: string; generationId: string; epoch: number; retired: Set<string>; retiredTurns: Set<string>; unconfirmedStops: Map<string, string>; limited?: boolean; current: boolean; status: string; turnId?: string; activeTurnId?: string; stop?: Stop };
const id = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;
const uncertain = (stop: Stop): boolean => ['sending', 'accepted', 'unconfirmed'].includes(stop.state);

/** Stop targets come only from the native live observer. Transcript turn IDs,
 * term_turn and relay acknowledgements do not establish interrupt capability. */
export class CodexControl {
  private sessions = new Map<string, Observed>();
  clear(): void { this.sessions.clear(); }
  invalidate(sessionId?: string): void {
    for (const [key, value] of this.sessions) if (!sessionId || key === sessionId) {
      value.current = false;
      if (value.stop && ['sending', 'accepted'].includes(value.stop.state)) value.stop.state = 'unconfirmed';
    }
  }
  target(sessionId: string): string | undefined {
    const value = this.sessions.get(sessionId);
    return value?.current && value.status === 'running' ? value.activeTurnId : undefined;
  }
  pending(sessionId: string): boolean {
    const value = this.sessions.get(sessionId);
    return Boolean(value?.stop && value.stop.turnId === value.turnId && uncertain(value.stop));
  }
  observe(sessionId: string, payload: Frame): void {
    const generationId = id(payload.generationId);
    if (!generationId || !Number.isSafeInteger(payload.connectionEpoch) || Number(payload.connectionEpoch) < 0) { this.invalidate(sessionId); return; }
    const generation = JSON.stringify([generationId, payload.connectionEpoch, payload.ownerId ?? null]);
    let value = this.sessions.get(sessionId);
    // Bound correlation memory without evicting an uncertain Stop. At the
    // limit this session needs native handling until the workspace is reset.
    if (!value && this.sessions.size >= 256) return;
    if (value?.limited) return;
    if (value?.generationId === generationId && Number(payload.connectionEpoch) < value.epoch) return;
    if (value?.retired.has(generation)) return;
    if (value && value.generation !== generation) {
      if (value.retired.size >= 256) { value.limited = true; this.invalidate(sessionId); return; }
      value.retired.add(value.generation);
      if (value.stop && ['sending', 'accepted'].includes(value.stop.state)) value.stop.state = 'unconfirmed';
      value = { generation, generationId, epoch: Number(payload.connectionEpoch), retired: value.retired, retiredTurns: value.retiredTurns, unconfirmedStops: value.unconfirmedStops,
        ...(value.stop ? { stop: value.stop } : {}), ...(value.turnId ? { turnId: value.turnId } : {}), current: false, status: 'unknown' };
    }
    value ??= { generation, generationId, epoch: Number(payload.connectionEpoch), retired: new Set(), retiredTurns: new Set(), unconfirmedStops: new Map(), current: false, status: 'unknown' };
    this.sessions.set(sessionId, value);
    const turnId = id(payload.turnId) ?? (payload.observationState === 'observing' && payload.status === 'running' ? id(payload.activeTurnId) : undefined);
    if (turnId && value.retiredTurns.has(turnId)) return;
    // A late terminal observation for A cannot end or retarget active turn B.
    if (turnId && value.activeTurnId && turnId !== value.activeTurnId && ['completed', 'interrupted', 'failed'].includes(String(payload.status))) return;
    if (value.current && turnId && value.turnId === turnId && ['completed', 'interrupted', 'failed'].includes(value.status)) return;
    // A generation change alone never supersedes an uncertain cancellation.
    // Retain its exact request/turn when a current native observation proves a
    // different turn. Late receipts cannot settle it against the new target.
    if (value.stop && uncertain(value.stop) && payload.observationState === 'observing' && turnId && turnId !== value.stop.turnId
      && ['running', 'waiting', 'completed', 'interrupted', 'failed'].includes(String(payload.status))
      && (!id(payload.activeTurnId) || payload.activeTurnId === turnId)) {
      if (value.unconfirmedStops.size >= 256) { value.limited = true; this.invalidate(sessionId); return; }
      value.unconfirmedStops.set(value.stop.requestId, value.stop.turnId); value.stop = undefined;
    }
    if (payload.observationState === 'observing' && turnId && value.turnId && value.turnId !== turnId) {
      if (value.retiredTurns.size >= 2048) { value.limited = true; this.invalidate(sessionId); return; }
      value.retiredTurns.add(value.turnId);
    }
    value.current = payload.observationState === 'observing';
    value.status = String(payload.status ?? 'unknown');
    if (value.current && turnId) value.turnId = turnId;
    value.activeTurnId = value.current && value.status === 'running' ? id(payload.activeTurnId) : undefined;
    if (value.activeTurnId && turnId && value.activeTurnId !== turnId) value.activeTurnId = undefined;
    value.turnId ??= value.activeTurnId;
    const stop = value.stop;
    if (!value.current && stop && ['sending', 'accepted'].includes(stop.state)) stop.state = 'unconfirmed';
    if (value.current && stop && stop.turnId === turnId && ['completed', 'interrupted', 'failed'].includes(value.status)) {
      stop.state = value.status === 'interrupted' ? 'interrupted' : value.status === 'failed' ? 'failed' : 'finished';
    }
  }
  request(sessionId: string, requestId: string): string {
    const turnId = this.target(sessionId);
    if (!turnId) throw new Error('Codex has not confirmed an active turn to stop. Refresh this conversation.');
    if (this.pending(sessionId)) throw new Error('Stop is already requested. Check its result before sending another cancellation.');
    if (this.sessions.get(sessionId)!.unconfirmedStops.has(requestId)) throw new Error('This Stop request remains unconfirmed. Use a new request for the current turn.');
    this.sessions.get(sessionId)!.stop = { requestId, turnId, state: 'sending' };
    return turnId;
  }
  unconfirmed(sessionId: string, requestId: string): void {
    const stop = this.sessions.get(sessionId)?.stop;
    if (stop?.requestId === requestId && ['sending', 'accepted'].includes(stop.state)) stop.state = 'unconfirmed';
  }
  receipt(sessionId: string, payload: Frame): void {
    const value = this.sessions.get(sessionId); const stop = value?.stop;
    if (!stop || payload.requestId !== stop.requestId || payload.expectedTurnId !== stop.turnId || ['interrupted', 'finished', 'failed'].includes(stop.state)) return;
    if (payload.ok === true && (payload.state === 'interrupted' || payload.state === 'finished')) {
      stop.state = payload.state;
      if (value!.activeTurnId === stop.turnId) { value!.activeTurnId = undefined; value!.status = payload.state === 'finished' ? 'completed' : 'interrupted'; }
    } else if (payload.ok === true && payload.state === 'accepted') {
      // A late ACK cannot reopen the already-expired confirmation window.
      // Keep uncertainty until the matching native terminal arrives.
      if (stop.state === 'sending') stop.state = 'accepted';
    }
    else { stop.state = payload.state === 'rejected' ? 'rejected' : 'unconfirmed'; stop.error = id(payload.error); }
  }
  status(sessionId: string): string {
    const value = this.sessions.get(sessionId); if (!value) return this.sessions.size >= 256 ? 'Codex control history reached its limit. Check this conversation on your computer.' : '';
    const feedback = (text: string) => text + (value.unconfirmedStops.size ? `${text ? ' ' : ''}Earlier Stop remains unconfirmed; check this conversation on your computer.` : '');
    if (value.limited) return feedback('Codex control history reached its limit. Check this conversation on your computer.');
    const stop = value.stop?.turnId === value.turnId ? value.stop : undefined;
    if (stop?.state === 'sending' || stop?.state === 'accepted') return feedback('Stop requested; waiting for Codex to confirm.');
    if (stop?.state === 'unconfirmed') return feedback('Stop not confirmed. Refresh the conversation.');
    if (stop?.state === 'rejected') return feedback(`Stop refused: ${stop.error ?? 'not accepted'}`);
    if (stop?.state === 'interrupted') return feedback('Stopped');
    if (stop?.state === 'finished') return feedback('Finished');
    if (stop?.state === 'failed') return feedback('Codex stopped with an error');
    if (!value.current) return feedback('Waiting for current Codex observation…');
    return feedback(value.status === 'running' ? 'Working…' : value.status === 'interrupted' ? 'Stopped' : value.status === 'completed' ? 'Finished' : value.status === 'failed' ? 'Codex stopped with an error' : '');
  }
}
