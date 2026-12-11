import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbortedUserContent } from "./transcript.js";

type Intent = { requestId: string; hash: string; sentAt: number };
type NativeInterrupt = { requestId: string; active: NonNullable<Scope["active"]>; source: string; afterOffset: number;
  assistantId: string; dispatchedAt?: number; dispatched: boolean; observedBeforeDispatch: boolean; isCurrent: () => boolean };
type Scope = { file: string | null; offset: number; remainder: string; pending: Intent[];
  source?: string; caughtUp?: boolean; assistantId?: string; interrupt?: NativeInterrupt;
  active: { requestId: string; turnId: string } | null; nativeWatch?: boolean; ended: boolean; busy: boolean; expiresAt: number; flight?: Promise<void>; timer?: ReturnType<typeof setTimeout> };
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function nativeInterruptMessageId(row: Record<string, unknown>, sessionId: string): string | null {
  const message = row.message as Record<string, unknown> | undefined;
  const content = message?.content;
  if (row.type !== "user" || row.sessionId !== sessionId || message?.role !== "user" ||
      typeof row.uuid !== "string" || !UUID.test(row.uuid) ||
      (row.interruptedByShutdown !== undefined && row.interruptedByShutdown !== false) ||
      (row.interruptedBySendNow !== undefined && row.interruptedBySendNow !== false) ||
      typeof row.interruptedMessageId !== "string" || !/^msg_[\w-]+$/.test(row.interruptedMessageId)) return null;
  // Claude 2.1.325's persisted interruption row contains exactly one text
  // block. A prefix, mixed instruction or tool result is not native proof.
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== "text" ||
      !["[Request interrupted by user]", "[Request interrupted by user for tool use]"].includes(content[0].text)) return null;
  return row.interruptedMessageId;
}
const hash = (text: string) => createHash("sha256").update(text.replace(/\r\n?/g, "\n").replace(/\n+$/, "")).digest("hex");
function nativeApiErrorFrame(sessionId: string, row: Record<string, unknown>, active: Scope["active"]): Record<string, unknown> | null {
  if (!active || row.isApiErrorMessage !== true || typeof row.uuid !== "string") return null;
  const message = row.message as Record<string, unknown> | undefined;
  const content = message?.content;
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n")
    : "";
  return {
    type: "cc_event", kind: "result_error", sessionId,
    payload: {
      errors: [text || (typeof row.error === "string" ? row.error : "Native agent request failed")],
      eventId: row.uuid,
      requestId: active.requestId,
      turnId: active.turnId,
    },
  };
}
function userText(row: Record<string, unknown>): string | null {
  const message = row.message as Record<string, unknown> | undefined;
  const content = message?.content;
  // Native interruption bookkeeping is not a new user execution.
  if (isAbortedUserContent(content)) return null;
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.some(part => part?.type === "tool_result")) return null;
  const parts = content.filter(part => part?.type === "text" && typeof part.text === "string");
  return parts.length ? parts.map(part => part.text).join("\n") : null;
}

/** Matches whole submitted text to new native user UUIDs before attaching a terminal.
 * The per-session cursor is captured BEFORE input; old identical history cannot match.
 * Queued requests keep separate identities until their native user entry is consumed. */
export function createClaudeNotificationTracker(deps: {
  findFile: (sessionId: string) => Promise<string | null>;
  emit: (frame: Record<string, unknown>) => void;
  pollMs?: number;
  /** Exact-turn interruption evidence is an opt-in self-hosted contract. */
  selfHostedInterruptProof?: boolean;
}) {
  const sessions = new Map<string, Scope>();
  const pollMs = deps.pollMs ?? 1_000;
  const emit = (sessionId: string, payload: Record<string, unknown>) => deps.emit({ type: "cc_event", kind: "term_turn", sessionId, payload });
  const schedule = (sessionId: string, scope: Scope) => {
    if (sessions.get(sessionId) !== scope || scope.timer) return;
    scope.timer = setTimeout(() => { scope.timer = undefined; void poll(sessionId, scope); }, pollMs);
    scope.timer.unref?.();
  };
  function poll(sessionId: string, scope: Scope): Promise<void> {
    return scope.flight ??= scan(sessionId, scope).finally(() => { scope.flight = undefined; });
  }
  async function scan(sessionId: string, scope: Scope) {
    if (scope.busy || sessions.get(sessionId) !== scope) return;
    scope.busy = true;
    try {
      scope.file ??= await deps.findFile(sessionId);
      if (!scope.file) return;
      const info = await fs.stat(scope.file), size = info.size;
      if (deps.selfHostedInterruptProof) {
        const source = `${info.dev}:${info.ino}`;
        if ((scope.source && scope.source !== source) || size < scope.offset) {
          scope.active = null; scope.interrupt = undefined; scope.assistantId = undefined;
          scope.offset = size; scope.remainder = ""; scope.caughtUp = false; return;
        }
        scope.source = source;
        scope.caughtUp = size === scope.offset && scope.remainder === "";
      }
      if (size < scope.offset) { scope.offset = size; scope.remainder = ""; scope.active = null; return; }
      if (size === scope.offset) return;
      const file = await fs.open(scope.file, "r");
      let data: Buffer;
      const previousOffset = scope.offset;
      let lineEndOffset = scope.offset - Buffer.byteLength(scope.remainder);
      try {
        if (deps.selfHostedInterruptProof) {
          const opened = await file.stat();
          if (`${opened.dev}:${opened.ino}` !== scope.source) { scope.caughtUp = false; scope.interrupt = undefined; return; }
        }
        const buffer = Buffer.alloc(Math.min(size - scope.offset, 512 * 1024));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, scope.offset);
        scope.offset += bytesRead; data = buffer.subarray(0, bytesRead);
      } finally { await file.close(); }
      if (sessions.get(sessionId) !== scope) return;
      const lines = (scope.remainder + data.toString("utf8")).split("\n");
      scope.remainder = lines.pop() ?? "";
      if (scope.remainder.length > 2 * 1024 * 1024) scope.remainder = "";
      if (deps.selfHostedInterruptProof) scope.caughtUp = scope.offset === size && scope.remainder === "";
      for (const line of lines) {
        lineEndOffset += Buffer.byteLength(line) + 1;
        let row: Record<string, unknown>;
        try { row = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (!row || row.isSidechain === true) continue;
        if (deps.selfHostedInterruptProof && (row.type === "user" || row.type === "assistant" || row.type === "system")) {
          if (row.sessionId !== sessionId) continue;
          if (row.type === "user" && ((row.message as Record<string, unknown> | undefined)?.role !== "user" ||
              typeof row.uuid !== "string" || !UUID.test(row.uuid))) continue;
        }
        if (deps.selfHostedInterruptProof) {
          const interruptedMessageId = nativeInterruptMessageId(row, sessionId);
          const stop = scope.interrupt;
          const timestamp = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
          if (interruptedMessageId && stop && scope.active === stop.active && scope.source === stop.source &&
              !scope.pending.length && lineEndOffset > stop.afterOffset && previousOffset >= stop.afterOffset &&
              interruptedMessageId === stop.assistantId && scope.assistantId === stop.assistantId && stop.isCurrent()) {
            if (!stop.dispatched) stop.observedBeforeDispatch = true;
            // Another native cancellation can append between the last poll
            // and the Esc. Its producer timestamp must be strictly after the
            // completed write; missing/equal/backward clock evidence is unknown.
            else if (Number.isFinite(timestamp) && stop.dispatchedAt !== undefined && timestamp > stop.dispatchedAt) {
              emit(sessionId, { running: false, outcome: "interrupted", ...stop.active,
                stopRequestId: stop.requestId, eventId: row.uuid, interruptedMessageId });
              scope.active = null; scope.ended = false; scope.interrupt = undefined;
            }
            continue;
          }
        }
        if (row.type === "user") {
          const text = userText(row);
          if (text === null) continue;
          const uuid = typeof row.uuid === "string" ? row.uuid : "";
          // No filename at submit can mean a newly-created session OR unavailable
          // discovery. Native timestamps fence the latter's historical records.
          const timestamp = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
          const match = scope.pending.findIndex(intent => intent.hash === hash(text) && Number.isFinite(timestamp) && timestamp >= intent.sentAt);
          scope.active = null; scope.ended = false;
          if (deps.selfHostedInterruptProof) { scope.assistantId = undefined; scope.interrupt = undefined; }
          if (uuid && (match >= 0 || scope.nativeWatch)) {
            const intent = match >= 0 ? scope.pending.splice(match, 1)[0] : null;
            scope.active = { requestId: intent?.requestId ?? `native:${uuid}`, turnId: uuid };
            emit(sessionId, { running: true, ...scope.active });
          }
        } else if (row.type === "assistant") {
          if (deps.selfHostedInterruptProof && scope.active && row.sessionId === sessionId) {
            const message = row.message as Record<string, unknown> | undefined;
            if (message?.role === "assistant" && typeof message.id === "string" && /^msg_[\w-]+$/.test(message.id)) {
              scope.assistantId = message.id;
            }
          }
          const failure = nativeApiErrorFrame(sessionId, row, scope.active);
          if (failure) {
            deps.emit(failure);
            scope.active = null;
            scope.ended = false;
            continue;
          }
          scope.ended = (row.message as Record<string, unknown> | undefined)?.stop_reason === "end_turn";
          if(scope.nativeWatch && scope.active && !scope.ended) emit(sessionId,{running:true,...scope.active});
        } else if (row.type === "system" && row.subtype === "turn_duration" && scope.active && scope.ended && typeof row.uuid === "string") {
          emit(sessionId, { running: false, outcome: "completed", eventId: row.uuid, ...scope.active });
          scope.active = null; scope.ended = false;
        }
      }
    } catch {
      if (deps.selfHostedInterruptProof) scope.caughtUp = false;
      /* Observation failure is neither completion nor execution failure. */
    }
    finally {
      scope.busy = false;
      if (sessions.get(sessionId) !== scope) return;
      if ((!scope.pending.length && !scope.active && !scope.nativeWatch) || Date.now() >= scope.expiresAt) sessions.delete(sessionId);
      else schedule(sessionId, scope);
    }
  }
  return {
    /** Observe native turns independently of phone notification interest. A
     * bounded tail seeds only the latest native user UUID, never an idle guess. */
    async observe(sessionId: string): Promise<void> {
      const existing = sessions.get(sessionId);
      if (existing) { existing.nativeWatch = true; existing.expiresAt = Date.now() + 24*60*60*1000; return; }
      if (!sessionId || sessions.size >= 128) return;
      const file = await deps.findFile(sessionId).catch(() => null);
      if (!file || sessions.has(sessionId)) return;
      const handle = await fs.open(file, 'r');
      let offset=0, text='', source='';
      try {
        const info=await handle.stat(), size=info.size, start=Math.max(0,size-512*1024);
        source=`${info.dev}:${info.ino}`;
        const buffer=Buffer.alloc(size-start), read=await handle.read(buffer,0,buffer.length,start);
        offset=start+read.bytesRead; text=buffer.subarray(0,read.bytesRead).toString('utf8');
        if(start) text=text.slice(text.indexOf('\n')+1);
      } finally { await handle.close(); }
      if(sessions.has(sessionId) || sessions.size >= 128) return;
      const lines=text.split('\n'), remainder=lines.pop()??'';
      let active:Scope['active']=null, ended=false, completed=false;
      let assistantId: string | undefined;
      for(const line of lines) {
        let row:Record<string,unknown>;try {row=JSON.parse(line)}catch{continue}
        if(!row||row.isSidechain===true)continue;
        if(deps.selfHostedInterruptProof&&(row.type==='user'||row.type==='assistant'||row.type==='system')) {
          if(row.sessionId!==sessionId)continue;
          if(row.type==='user'&&((row.message as Record<string,unknown>|undefined)?.role!=='user'||typeof row.uuid!=='string'||!UUID.test(row.uuid)))continue;
        }
        if(row.type==='user' && userText(row)!==null && typeof row.uuid==='string') {
          active={requestId:`native:${row.uuid}`,turnId:row.uuid};ended=false;completed=false;assistantId=undefined;
        } else if(row.type==='assistant') {
          const message=row.message as Record<string,unknown>|undefined;
          if(deps.selfHostedInterruptProof&&active&&row.sessionId===sessionId&&message?.role==='assistant'&&typeof message.id==='string'&&/^msg_[\w-]+$/.test(message.id))assistantId=message.id;
          const failure=nativeApiErrorFrame(sessionId,row,active);
          if(failure){deps.emit(failure);active=null;ended=false;completed=false;continue}
          ended=(row.message as Record<string,unknown>|undefined)?.stop_reason==='end_turn';
        }
        else if(row.type==='system'&&row.subtype==='turn_duration'&&active&&ended&&typeof row.uuid==='string') completed=true;
      }
      const scope:Scope={file,offset,remainder,pending:[],active:completed?null:active,ended:false,busy:false,nativeWatch:true,expiresAt:Date.now()+24*60*60*1000};
      if(deps.selfHostedInterruptProof){scope.source=source;scope.caughtUp=remainder==='';scope.assistantId=assistantId;}
      sessions.set(sessionId,scope);
      // An unfinished historical turn may have crashed hours ago. Seed a
      // terminal only with its receipt; fresh appended progress proves running.
      if(active && completed) emit(sessionId,{running:false,outcome:'completed',...active});
      schedule(sessionId,scope);
    },
    async prepare(sessionId: string, requestId: string, content: string): Promise<void> {
      if (!sessionId || !requestId || !content.trim() || content.trim().startsWith("/")) return;
      let scope = sessions.get(sessionId);
      if (!scope) {
        const file = await deps.findFile(sessionId).catch(() => null);
        const info = file ? await fs.stat(file).catch(() => null) : null;
        const offset = info?.size ?? 0;
        scope = { file, offset, remainder: "", pending: [], active: null, ended: false, busy: false, expiresAt: Date.now() + 24 * 60 * 60 * 1000 };
        if (deps.selfHostedInterruptProof && info) scope.source = `${info.dev}:${info.ino}`;
        sessions.set(sessionId, scope);
      }
      if (!scope.pending.some(intent => intent.requestId === requestId) && scope.active?.requestId !== requestId) {
        scope.pending.push({ requestId, hash: hash(content), sentAt: Date.now() });
        scope.pending = scope.pending.slice(-128);
      }
      schedule(sessionId, scope);
    },
    async refresh(sessionId: string) {
      const scope = sessions.get(sessionId);
      if (!scope) return null;
      await poll(sessionId, scope);
      return scope.active;
    },
    async interrupt(sessionId: string, expectedTurnId: string, requestId: string, action: {
      isCurrent: () => boolean;
      dispatch: (isCurrentTurn: () => Promise<boolean>, isCurrentTurnNow: () => boolean) => Promise<boolean>;
    }): Promise<boolean> {
      if (!deps.selfHostedInterruptProof || !UUID.test(expectedTurnId) || !requestId || !action.isCurrent()) return false;
      const scope = sessions.get(sessionId);
      if (!scope) return false;
      await poll(sessionId, scope);
      if (sessions.get(sessionId) !== scope || !scope.active || scope.active.turnId !== expectedTurnId ||
          scope.pending.length || scope.ended || !scope.source || !scope.assistantId || !scope.caughtUp || scope.interrupt || !action.isCurrent()) return false;
      const stop: NativeInterrupt = { requestId, active: scope.active, source: scope.source, afterOffset: scope.offset,
        assistantId: scope.assistantId, dispatched: false, observedBeforeDispatch: false, isCurrent: action.isCurrent };
      scope.interrupt = stop;
      const current = () => sessions.get(sessionId) === scope && scope.interrupt === stop && scope.active === stop.active &&
        scope.source === stop.source && scope.assistantId === stop.assistantId && scope.caughtUp === true && !scope.pending.length && !scope.ended &&
        !stop.observedBeforeDispatch && action.isCurrent();
      try {
        const sent = await action.dispatch(async () => { await poll(sessionId, scope); return current(); }, current);
        if (sent && current()) { stop.dispatchedAt = Date.now(); stop.dispatched = true; }
        // Keep a refused/uncertain attempt claimed for this native turn. A
        // fresh request id must not turn an ambiguous Esc into a second write.
        return sent;
      } catch { return false; }
    },
    stop() { for (const scope of sessions.values()) if (scope.timer) clearTimeout(scope.timer); sessions.clear(); },
  };
}
