import { isAcpEngine } from "../../../packages/bridge/cc-bridge/src/selfhost/agent-engines.js";
import type { Engine } from './client.js';
import type { Frame } from './crypto.js';
import { grokOnceOption } from './grok-controls.js';

export type CapabilityState = 'supported' | 'local' | 'unknown';
export type SessionCapability = { state: CapabilityState; reason: string; nextStep: string; blocksAction: boolean };
export type SessionCapabilitiesInput = {
  engine: Engine;
  session?: Frame;
  /** A matching history response, never the socket/snapshot readiness flag. */
  history?: 'unknown' | 'readable' | 'unavailable';
  approvals?: readonly Frame[];
  /** The existing native renderer owns which questions/forms it can answer. */
  approvalSupport?: CapabilityState;
  terminalReady?: boolean;
  claudeStopTarget?: string;
  codexStopTarget?: string;
  /** A locally correlated native receipt in this connection and session. */
  continuationAccepted?: boolean;
};
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const capability = (state: CapabilityState, reason: string, nextStep: string, blocksAction = false): SessionCapability =>
  ({ state, reason, nextStep, blocksAction });

const OUTSIDE = ['Nexting has no record of starting this conversation, so it cannot continue it here.',
  'Continue in its app or a terminal on your computer, or start a new conversation.'] as const;
/** A refusal the person can act on, in words. Undefined for every other code. */
export function refusalMessage(code: unknown): string | undefined {
  if (code === 'external_session_unavailable') return OUTSIDE.join(' ');
  if (code === 'acp_app_in_use') return 'Antigravity is open on your computer, but Nexting is not turned on in it. Open its Automations page, turn on Nexting once, then try again.';
  if (code === 'cursor_desktop_thread_not_sendable' || code === 'cursor_desktop_thread_unknown') return 'Cursor does not have this conversation open. Open it in Cursor on your computer and try again, or start a new conversation.';
  return undefined;
}

/** Capability describes a route, not transport health or execution success.
 * Unknown evidence adds an explanation, never a new blanket send prohibition.
 * Keep connection freshness/readiness and the existing native guards separate. */
export function sessionCapabilities(input: SessionCapabilitiesInput): {
  read: SessionCapability; continue: SessionCapability; approve: SessionCapability; stop: SessionCapability;
} {
  const { engine, session } = input;
  let read = capability('unknown', 'Conversation history has not been confirmed.', 'Refresh this conversation to read its history.');
  if (input.history === 'readable') read = capability('supported', 'Conversation history was returned.', 'Refresh to check for newer messages.');
  else if (input.history === 'unavailable') read = capability('unknown', 'The last history request could not confirm this conversation.', 'Refresh again or check this conversation on your computer.');

  let continuation = capability('unknown', 'Continuation readiness has not been confirmed.', 'You can try sending; the agent will report whether it accepts the message.');
  let approve = capability('unknown', 'No supported pending request has been confirmed.', 'Requests appear here when the agent asks for a response.');
  let stop = capability('unknown', 'The current native turn has not been confirmed.', 'Check the conversation on your computer; a sent Stop still needs a native result.');
  if (!text(session?.sessionId)) return { read, continue: continuation, approve, stop };

  if (session.controlDisabledReason === 'external_session_unavailable' ||
      (engine === 'cursor' && session.runtimeKind === 'legacy_acp' && session.controllable === false)) {
    const local = capability('local', ...OUTSIDE, true);
    return { read, continue: local, approve: local, stop: local };
  }

  // Self-hosted bridges run the user's own native engines. A session another
  // local process (a terminal or the official app) is running stays readable
  // here and continues where it is running, never as a second writer.
  const activeElsewhereCodes: Partial<Record<Engine, string>> = {
    cc: 'cc_session_active_elsewhere',
    grok: 'grok_session_active_elsewhere',
  };
  if (session.controlDisabledReason && session.controlDisabledReason === activeElsewhereCodes[engine]) {
    const nativeName = engine === 'cc' ? 'Claude Code' : 'Grok';
    const reason = `This conversation is running in ${nativeName} elsewhere on your computer.`;
    return { read,
      continue: capability('local', reason, `Continue in the original app or terminal. History remains available here.`, true),
      approve: capability('local', reason, `Respond to requests where it is running.`, true),
      stop: capability('local', reason, `Stop it where it is running.`, true) };
  }

  if (engine === 'codex' && session.controlDisabledReason === 'codex_desktop_control_disabled_for_selfhost') {
    const reason = 'This conversation is controlled by Codex Desktop on your computer.';
    return { read,
      continue: capability('local', reason, 'Continue in Codex on your computer. History remains available here.', true),
      approve: capability('local', reason, 'Respond to requests in Codex on your computer.', true),
      stop: capability('local', reason, 'Stop this conversation in Codex on your computer.', true) };
  }

  // Cursor publishes explicit desktop route capability and canonical ACP rows.
  // controllable=false in CC/Codex only means no owned process; it does not
  // prove that their existing resume/open-terminal route is unavailable.
  if (engine === 'cursor') {
    if (session.runtimeKind === 'desktop') {
      if (session.desktopCanSend === true) continuation = capability('supported', 'Cursor has this conversation open.', 'Send to the same conversation in Cursor.');
      else if (session.desktopCanSend === false) continuation = capability('local', 'Cursor does not have this conversation open.', 'Open this conversation in Cursor on your computer and refresh, or start a new one.', true);
      approve = capability('local', 'Desktop requests need Cursor on your computer.', 'Respond in Cursor; CLI requests keep their own controls.');
      if (session.desktopCanCancel === false) stop = capability('local', 'Cursor cannot currently route Stop for this conversation.', 'Stop it in Cursor on your computer.', true);
    } else if (session.runtimeKind === 'legacy_acp' && session.protocol === 'acp') {
      if (session.controllable === true) continuation = capability('supported', 'This is a native Cursor CLI conversation.', 'Send to continue the same CLI conversation.');
      stop = capability('supported', 'Cursor CLI supports a native cancel request.', 'Stop requests cancellation; the native turn result confirms its outcome.');
    }
  } else if (isAcpEngine(engine)) {
    continuation = capability('supported', 'This conversation is on your paired computer.', 'Send to continue the same native session.');
    stop = capability('supported', 'The computer can cancel a running prompt.', 'Only the native agent confirms a stopped turn.');
  } else if (engine === 'grok' && ['live', 'idle'].includes(String(session.presence)) && ['working', 'idle'].includes(String(session.activity))) {
    // occupancy.grokSessionAction permits load/send for each identified row;
    // presence=live is not working, nor a lock that blocks queued messages.
    continuation = capability('supported', 'Grok can load this conversation and queue messages.', 'Send to continue; Grok decides when queued work starts.');
    stop = capability('supported', 'Grok supports a native cancel request.', 'Stop requests cancellation; only a native outcome confirms it.');
  } else if (engine === 'cc') {
    if (input.terminalReady === true) {
      continuation = capability('supported', 'The conversation terminal is open.', 'Send into this Claude Code conversation.');
      stop = text(input.claudeStopTarget)
        ? capability('supported', 'Claude Code supplied the current native turn in this terminal.', 'Stop targets this turn; wait for its native interruption result.')
        : capability('unknown', 'Claude Code has not confirmed a current native turn.', 'Wait for current activity or check this conversation on your computer.', true);
    } else stop = capability('local', 'The conversation terminal is not open.', 'Send to open its terminal, or stop the conversation on your computer.', true);
  } else if (engine === 'codex') {
    if (input.continuationAccepted === true) continuation = capability('supported', 'Codex accepted a message in this conversation.', 'Each new send still needs its own native receipt.');
    stop = text(input.codexStopTarget)
      ? capability('supported', 'Codex supplied the current native turn to interrupt.', 'Stop targets this exact turn; wait for its native result.')
      : capability('unknown', 'Codex has not supplied a current interrupt target.', 'Refresh the conversation or check Codex on your computer.', true);
  }

  const pending = (input.approvals ?? []).filter(frame => frame.sessionId === session.sessionId);
  if (pending.length) {
    if (input.approvalSupport === 'supported') approve = capability('supported', 'The native request has supported controls here.', 'Choose a response; wait for the agent to resolve the request.');
    else if (input.approvalSupport === 'local') approve = capability('local', 'This request needs the native interface.', 'Review it on your computer. Any available Deny action remains available here.');
    if (engine === 'cursor' && session.runtimeKind === 'desktop') approve = capability('local', 'Desktop requests need Cursor on your computer.', 'Respond in Cursor on your computer.');
    if (engine === 'grok' && pending.some(frame => frame.type === 'gb_control_request' && !grokOnceOption(frame, true))) {
      approve = capability('local', 'A request lacks complete details or a one-time approval option.', 'Review it in Grok on your computer. You can still decline it here.');
    }
  }
  return { read, continue: continuation, approve, stop };
}

/** The phone transport on this connection can only start Codex through its native bridge. */
export function supportsPhoneCreation(engine: Engine, host: unknown): boolean {
  return engine !== 'codex' || host === 'desktop_app';
}
