import { usesAgentChannel } from "../../../packages/bridge/cc-bridge/src/selfhost/agent-engines.js";
import type { Frame } from './crypto.js';
import type { SessionRowIdentity } from './session-identity.js';

export type NativeControlIdentity = SessionRowIdentity & { engine: Exclude<SessionRowIdentity["engine"], "codex"> };
export type NativeStopState = 'sending' | 'requested' | 'unconfirmed' | 'rejected' | 'stopped' | 'finished' | 'failed';
type Execution = 'working' | 'waiting' | 'stopped' | 'finished' | 'failed';
type Stop = { requestId: string; target?: string; nativeTurnId?: string; fence?: string; state: NativeStopState; laterSends: Set<string> };
type Session = { current: boolean; intent?: string; nativeTurnId?: string; execution?: Execution; retired: Set<string>; sent: Set<string>; unconfirmedStops: Set<string>; stop?: Stop; limited?: boolean };
export type NativeControlView = { text: string; stopState?: NativeStopState; stopPending: boolean; stopBlocked: boolean; previousUnconfirmedStops?: number; execution?: Execution; target?: string; nativeTurnId?: string };
const id = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
const record = (value: unknown): Frame => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Frame : {};
const key = (identity: NativeControlIdentity): string => JSON.stringify([identity.engine, identity.sourceDeviceId, identity.sessionId]);
const terminal = (state: string | undefined): state is 'stopped' | 'finished' | 'failed' => state === 'stopped' || state === 'finished' || state === 'failed';
const pending = (state: NativeStopState): boolean => ['sending', 'requested', 'unconfirmed'].includes(state);
const stopText: Record<NativeStopState, string> = {
  sending: 'Sending Stop…', requested: 'Stop requested; waiting for the agent to confirm.',
  unconfirmed: 'Stop requested; result not confirmed. Refresh or check this conversation on your computer.',
  rejected: 'Stop was not accepted. Check this conversation on your computer.',
  stopped: 'Stopped', finished: 'Finished normally', failed: 'The agent ended with an error',
};

/** Operation feedback only. Never dispatches, retries, kills a process, or
 * changes native permissions. Codex retains its separate expectedTurnId owner.
 * The caller passes the captured connection token, not a token read after an
 * async operation, and an identity resolved from the authenticated source. */
export class NativeControlState {
  private connection = '';
  private sessions = new Map<string, Session>();
  constructor(private readonly limits = { sessions: 256, intentsPerSession: 2048 }) {
    if (!Number.isSafeInteger(limits.sessions) || limits.sessions < 1 || !Number.isSafeInteger(limits.intentsPerSession) || limits.intentsPerSession < 1) throw new Error('Invalid control tracking limits');
  }
  clear(): void { this.sessions.clear(); this.connection = ''; }
  connectionChanged(token: string): void {
    if (token === this.connection) return;
    this.connection = token;
    for (const value of this.sessions.values()) {
      value.current = false;
      if (value.stop && pending(value.stop.state)) { value.stop.state = 'unconfirmed'; value.stop.laterSends.clear(); }
    }
  }
  private session(token: string, identity: NativeControlIdentity): Session | undefined {
    if (!token || token !== this.connection || !id(identity.sessionId) || !id(identity.sourceDeviceId)) return;
    let value = this.sessions.get(key(identity));
    if (!value) {
      if (this.sessions.size >= this.limits.sessions) return;
      value = { current: false, retired: new Set(), sent: new Set(), unconfirmedStops: new Set() }; this.sessions.set(key(identity), value);
    }
    return value;
  }
  private remember(value: Session, set: Set<string>, intent: string): boolean {
    if (value.limited) return false;
    if (!set.has(intent) && value.retired.size + value.sent.size + value.unconfirmedStops.size >= this.limits.intentsPerSession) {
      // Never evict an uncertain operation or an old-target fence to make room.
      value.limited = true; value.current = false;
      if (value.stop && pending(value.stop.state)) value.stop.state = 'unconfirmed';
      return false;
    }
    set.add(intent); return true;
  }
  /** A queued send is not a new active native turn and cannot retarget Stop. */
  trackSend(token: string, identity: NativeControlIdentity, intentId: string): void {
    const value = this.session(token, identity);
    if (!value || !id(intentId) || value.retired.has(intentId) || value.intent === intentId || value.sent.has(intentId)) return;
    if (this.remember(value, value.sent, intentId) && identity.engine === 'cc' && value.stop && !value.stop.target && pending(value.stop.state)) value.stop.laterSends.add(intentId);
  }
  requestStop(token: string, identity: NativeControlIdentity, requestId: string): void {
    const value = this.session(token, identity);
    if (!value || !id(requestId)) throw new Error(token === this.connection && this.sessions.size >= this.limits.sessions
      ? 'Stop tracking reached its limit. Check this conversation on your computer.' : 'Reconnect before requesting Stop.');
    if (value.limited) throw new Error('Stop tracking reached its limit. Check this conversation on your computer.');
    if (value.unconfirmedStops.has(requestId)) throw new Error('This Stop request remains unconfirmed. Use a new request for the current turn.');
    if (this.view(identity).stopPending) throw new Error('Stop is already requested. Check its result before sending another cancellation.');
    value.stop = { requestId, ...(value.current && value.intent && !terminal(value.execution)
      ? { target: value.intent, ...(identity.engine === 'cc' && value.nativeTurnId ? { nativeTurnId: value.nativeTurnId } : {}) } : {}), state: 'sending', laterSends: new Set() };
  }
  unconfirmed(token: string, identity: NativeControlIdentity, requestId: string): void {
    const stop = this.session(token, identity)?.stop;
    if (stop?.requestId === requestId && pending(stop.state)) stop.state = 'unconfirmed';
  }
  observe(token: string, identity: NativeControlIdentity, frame: Frame): void {
    if (frame.sessionId !== identity.sessionId || (frame.sourceDeviceId !== undefined && frame.sourceDeviceId !== identity.sourceDeviceId)) return;
    const expectedType = identity.engine === 'cursor' ? 'cursor_event' : usesAgentChannel(identity.engine) ? 'gb_event' : 'cc_event';
    if (frame.type !== expectedType) return;
    const value = this.session(token, identity); if (!value) return;
    const payload = record(frame.payload), kind = frame.kind;
    let stop = value.stop;
    const receipt = identity.engine === 'cursor' ? kind === 'cancel_result' || kind === 'request_error'
      : kind === 'send_receipt' || (identity.engine === 'cc' && kind === 'interrupt_receipt');
    if (stop && payload.requestId === stop.requestId && receipt) {
      if (kind === 'interrupt_receipt' && (!stop.nativeTurnId || payload.turnId !== stop.nativeTurnId)) return;
      if (terminal(stop.state)) return;
      if (payload.ok === true && (kind === 'send_receipt' || kind === 'cancel_result' || (kind === 'interrupt_receipt' && payload.accepted === true))) {
        if (stop.state === 'sending') stop.state = 'requested';
      } else if (payload.error === 'cancel_failed' || payload.state === 'unknown' || payload.error === 'turn_ack_timeout') stop.state = 'unconfirmed';
      else if (payload.ok === false || kind === 'request_error') stop.state = 'rejected';
      return;
    }
    if (value.limited) return;

    const intent = id(identity.engine === 'cursor' ? payload.intentId : payload.requestId);
    if (!intent || value.retired.has(intent)) return;
    let execution: Execution | undefined;
    if (identity.engine === 'cursor') {
      // acp-client emits delivery with the exact prompt intent and native
      // stopReason. Activity idle/completed and cancel_result are insufficient.
      if (kind === 'delivery' && payload.state === 'completed') {
        execution = payload.stopReason === 'cancelled' ? 'stopped' : ['error', 'refusal'].includes(String(payload.stopReason)) ? 'failed'
          : ['end_turn', 'max_tokens', 'max_turn_requests'].includes(String(payload.stopReason)) ? 'finished' : undefined;
      } else if (kind === 'activity' && (payload.state === 'working' || payload.state === 'needs_input')) execution = payload.state === 'working' ? 'working' : 'waiting';
      else if (kind === 'content') execution = 'working';
    } else if (usesAgentChannel(identity.engine)) {
      // Grok ACP binds update/prompt-result frames to notificationRequests;
      // disk history without requestId cannot settle a pending cancellation.
      if ((kind === 'activity_status' && payload.active === false) || ['cancelled', 'turn_completed', 'turn_ended', 'done', 'error'].includes(String(kind))) {
        const outcome = kind === 'cancelled' ? 'cancelled' : kind === 'error' ? 'failed' : payload.outcome;
        execution = outcome === 'cancelled' || outcome === 'interrupted' ? 'stopped' : outcome === 'failed' ? 'failed' : outcome === 'completed' || kind === 'turn_completed' ? 'finished' : undefined;
      } else if ((kind === 'activity_status' && payload.active === true) || ['text', 'thought', 'user', 'tool_call', 'tool_call_update'].includes(String(kind))) execution = 'working';
    } else {
      // PTY term_turn{running:false} has neither an intent nor an outcome.
      // An interruption additionally requires the exact Stop, native user UUID
      // and native assistant-message marker proven by the computer tracker.
      if (kind === 'term_turn' && payload.running === true && id(payload.turnId)) execution = 'working';
      else if (kind === 'term_turn' && payload.running === false) {
        if (payload.outcome === 'interrupted') {
          if (!stop?.nativeTurnId || stop.target !== intent || stop.nativeTurnId !== payload.turnId ||
            stop.requestId !== payload.stopRequestId || !id(payload.eventId) || !id(payload.interruptedMessageId)) return;
          execution = 'stopped';
        } else execution = payload.outcome === 'completed' ? 'finished' : payload.outcome === 'failed' ? 'failed' : undefined;
      }
      else if (kind === 'result_error') execution = 'failed';
    }
    if (!execution) return;
    if (identity.engine === 'cc' && value.intent === intent && value.nativeTurnId &&
      id(payload.turnId) && value.nativeTurnId !== payload.turnId) return;
    if (terminal(execution)) {
      if (value.intent === intent && terminal(value.execution)) return;
      // Fast native answers may arrive without an activity update. An exact
      // locally registered intent proves which submission ended, but cannot
      // retroactively give an earlier unbound Stop a native target.
      if (value.sent.has(intent) && (!value.intent || terminal(value.execution))) {
        value.sent.delete(intent);
        if (value.intent && value.intent !== intent && !this.remember(value, value.retired, value.intent)) return;
        value.intent = intent;
      }
      if (value.intent !== intent) return;
    } else {
      if (value.intent === intent && terminal(value.execution)) return;
      value.sent.delete(intent);
      if (value.intent && value.intent !== intent && !this.remember(value, value.retired, value.intent)) return;
      value.intent = intent;
    }
    // A new native turn can supersede a cancellation target, but it does not
    // establish the earlier cancellation's result. Keep that uncertainty visible.
    // An unbound CC Stop additionally needs an explicit post-Stop submission
    // matched by the native tracker to a user UUID in this connection.
    if (stop && pending(stop.state) && (stop.target ? stop.target !== intent : identity.engine === 'cc'
      ? kind === 'term_turn' && payload.running === true && Boolean(id(payload.turnId)) && stop.laterSends.has(intent)
      : Boolean(stop.fence && stop.fence !== intent))) {
      if (!this.remember(value, value.unconfirmedStops, stop.requestId)) return;
      value.stop = undefined; stop = undefined;
    }
    if (stop && !stop.target && !stop.fence) stop.fence = intent;
    value.sent.delete(intent);
    if (identity.engine === 'cc' && id(payload.turnId)) value.nativeTurnId = String(payload.turnId);
    value.current = true; value.execution = execution;
    if (stop?.target === intent && terminal(execution)) stop.state = execution;
    else if (stop && !stop.target && terminal(execution) && pending(stop.state)) stop.state = 'unconfirmed';
  }
  view(identity: NativeControlIdentity): NativeControlView {
    const value = this.sessions.get(key(identity));
    const limited = this.sessions.size >= this.limits.sessions;
    if (!value) return { text: limited ? 'Stop tracking reached its limit. Check this conversation on your computer.' : '', stopPending: false, stopBlocked: limited };
    const operation = value.stop;
    const stop = operation && (operation.target ? operation.target === value.intent : identity.engine === 'cc' || !operation.fence || operation.fence === value.intent) ? operation : undefined;
    let text = value.limited ? 'Stop tracking reached its limit; any previous Stop remains unconfirmed. Check this conversation on your computer.'
      : stop ? stopText[stop.state] : !value.current ? '' : value.execution === 'working' ? 'Working…'
      : value.execution === 'waiting' ? 'Waiting for your response' : value.execution === 'stopped' ? 'Stopped'
      : value.execution === 'finished' ? 'Finished' : value.execution === 'failed' ? 'The agent ended with an error' : '';
    if (value.unconfirmedStops.size) text += (text ? ' ' : '') + 'Earlier Stop remains unconfirmed; check this conversation on your computer.';
    const stopPending = Boolean(stop && pending(stop.state));
    return { text, ...(stop ? { stopState: stop.state } : {}), stopPending, stopBlocked: value.limited === true || stopPending,
      ...(value.unconfirmedStops.size ? { previousUnconfirmedStops: value.unconfirmedStops.size } : {}),
      ...(value.current && value.execution ? { execution: value.execution } : {}),
      ...(identity.engine === 'cc' && value.current && value.nativeTurnId && !terminal(value.execution) ? { nativeTurnId: value.nativeTurnId } : {}),
      ...(value.current && value.intent && !terminal(value.execution) ? { target: value.intent } : {}) };
  }
}
