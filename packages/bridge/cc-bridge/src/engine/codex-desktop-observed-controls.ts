import { isAsyncQuestionParams } from "./codex-async-questions.js";
import {
  codexControlDescriptorFromInput,
  normalizeCodexControlAnswer,
  normalizeCodexControlDeny,
  type CodexControlDescriptor,
} from "./codex-control.js";
import {
  DesktopControlStaleOwnerError,
  DesktopDispatchUnconfirmedError,
  type DesktopControlResponse,
  type ThreadUpdate,
} from "./codex-desktop-driver.js";

type Open = CodexControlDescriptor & { ownerId: string; responded: boolean };
export type ObservedControlReply = {
  sessionId: string;
  controlRequestId: string;
  responseId?: string;
} & ({ kind: "answer"; updatedInput: unknown } | { kind: "deny"; message: string });

/** One Desktop answer state machine for the runner and the observer: latch
 * before dispatch, keep ambiguous delivery latched, close on owner change. */
export async function answerDesktopControl(
  control: Open,
  request: { conversationId: string; controlRequestId: string; response: Record<string, unknown>; cwd?: string },
  deps: {
    respondToControl(request: DesktopControlResponse): Promise<unknown>;
    receipt(ok: boolean, status: string, error?: string): void;
    onStaleOwner(): void;
  },
): Promise<void> {
  control.responded = true;
  try {
    await deps.respondToControl({
      conversationId: request.conversationId,
      ownerId: control.ownerId,
      method: control.method,
      requestId: control.requestId,
      response: request.response,
      ...(isAsyncQuestionParams(control.params) ? {
        controlRequestId: request.controlRequestId, params: control.params, cwd: request.cwd,
      } : {}),
    });
    deps.receipt(true, "accepted");
  } catch (error) {
    const stale = error instanceof DesktopControlStaleOwnerError;
    const unconfirmed = error instanceof DesktopDispatchUnconfirmedError;
    deps.receipt(false, stale ? "stale_owner" : unconfirmed ? "unconfirmed" : "rejected",
      error instanceof Error ? error.message : "Desktop rejected approval");
    if (stale) deps.onStaleOwner();
    // A definitive rejection may be retried; ambiguous delivery stays latched.
    else control.responded = unconfirmed;
  }
}

/** Every Desktop question/approval, including threads the phone only observes
 * (driven at the desk, so no runner exists). Wire delivery stays with a runner
 * when one exists; answers always go through here, so a runner created after a
 * control was forwarded cannot reject it as stale. */
export function createCodexDesktopObservedControls(deps: {
  respondToControl(request: DesktopControlResponse): Promise<unknown>;
  hasRunner(sessionId: string): boolean;
  currentOwner(sessionId: string): string | undefined;
  cwd(sessionId: string): Promise<string | null | undefined>;
  send(frame: Record<string, unknown>): void;
}) {
  const open = new Map<string, Map<string, Open>>();
  let dispatching = 0;

  function receipt(reply: ObservedControlReply, ok: boolean, status: string, error?: string): void {
    deps.send({
      type: "cc_event",
      sessionId: reply.sessionId,
      kind: "control_receipt",
      payload: {
        controlRequestId: reply.controlRequestId,
        ...(reply.responseId ? { responseId: reply.responseId } : {}),
        ok,
        status,
        ...(error ? { error } : {}),
      },
    });
  }
  function close(sessionId: string, controlRequestId: string): void {
    const controls = open.get(sessionId);
    controls?.delete(controlRequestId);
    if (controls?.size === 0) open.delete(sessionId);
    if (!deps.hasRunner(sessionId)) {
      deps.send({ type: "cc_control_cancel", sessionId, controlRequestId, intent: "cc_control_cancel" });
    }
  }

  return {
    /** True while an answer is being delivered (self-update must wait). */
    busy: (): boolean => dispatching > 0,
    /** The thread moved to a runtime this observer does not see. */
    forget(sessionId: string): void { open.delete(sessionId); },
    /** Public identities only. Unknown/resyncing owners cannot renew a lease. */
    activeAsyncControls(): Array<{ sessionId: string; controlRequestId: string }> {
      const result: Array<{ sessionId: string; controlRequestId: string }> = [];
      for (const [sessionId, controls] of open) {
        for (const [controlRequestId, control] of controls) {
          if (!control.responded && control.ownerId === deps.currentOwner(sessionId) &&
              isAsyncQuestionParams(control.params) && /^codex-async:[a-f0-9]{64}$/.test(controlRequestId)) {
            result.push({ sessionId, controlRequestId });
            if (result.length === 100) return result;
          }
        }
      }
      // Match Cloud's per-account open-control cap; never an unbounded heartbeat.
      return result;
    },
    observe(update: ThreadUpdate): void {
      const sessionId = update.conversationId;
      for (const frame of update.frames) {
        if (frame.type === "control_request") {
          const descriptor = codexControlDescriptorFromInput(frame.input);
          const controls = open.get(sessionId) ?? new Map<string, Open>();
          if (!descriptor || !update.ownerId || controls.has(frame.controlRequestId)) continue;
          controls.set(frame.controlRequestId, { ...descriptor, ownerId: update.ownerId, responded: false });
          open.set(sessionId, controls);
          if (deps.hasRunner(sessionId)) continue;
          deps.send({
            type: "cc_control_request",
            sessionId,
            controlRequestId: frame.controlRequestId,
            ...(frame.requestId ? { requestId: frame.requestId } : {}),
            ...(frame.turnId ? { turnId: frame.turnId } : {}),
            toolName: frame.toolName,
            input: frame.input,
          });
        } else if (frame.type === "control_cancel") {
          close(sessionId, frame.controlRequestId);
        }
      }
    },
    /** Returns false when this control is not an observed Desktop control. */
    reply(reply: ObservedControlReply): boolean {
      const control = open.get(reply.sessionId)?.get(reply.controlRequestId);
      if (!control) return false;
      if (control.responded) {
        receipt(reply, false, "stale");
        return true;
      }
      const response = reply.kind === "answer"
        ? normalizeCodexControlAnswer(control, reply.updatedInput)
        : normalizeCodexControlDeny(control);
      if (!response) {
        receipt(reply, false, "rejected", "Invalid Codex answer");
        return true;
      }
      // Latch before the asynchronous cwd lookup as well as the actual send.
      // This also removes the control from the next renewal heartbeat.
      control.responded = true;
      dispatching++;
      void (async () => {
        const cwd = (await deps.cwd(reply.sessionId).catch(() => null)) ?? undefined;
        await answerDesktopControl(control, { conversationId: reply.sessionId, controlRequestId: reply.controlRequestId, response, cwd }, {
          respondToControl: deps.respondToControl,
          receipt: (ok, status, error) => receipt(reply, ok, status, error),
          onStaleOwner: () => close(reply.sessionId, reply.controlRequestId),
        });
      })().finally(() => { dispatching--; });
      return true;
    },
  };
}
