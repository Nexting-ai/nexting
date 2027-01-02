import { isAcpEngine, usesAgentChannel } from "../../../packages/bridge/cc-bridge/src/selfhost/agent-engines.js";
import "./platform.js";
import { nativeApproval } from "./approval.js";
import { GrokControls } from "../src/grok-controls.js";
import { AgentClient, validatePairing } from "../src/client.js";
import { PhoneTasks } from "../src/mobile-tasks.js";
import { HistoryWindow } from "../src/history.js";
import { historyMessages, messageText, receiptState } from "../src/model.js";
import { GrokProjection } from "../src/grok.js";
import { CodexLiveProjection } from "../src/codex-live.js";
import { CodexControl } from "../src/codex-control.js";
import { NativeControlState } from "../src/native-control-state.js";
import { sessionCapabilities, supportsPhoneCreation } from "../src/session-capabilities.js";
import { sessionRowIdentity } from "../src/session-identity.js";
import { invoke } from "./crypto.js";
import { CCLiveState, ccAppend, ccMessages } from "../src/cc-transcript.js";
import { CodexLiveState, codexAppend, codexLastSeq, codexQuestionReplies, codexSettle } from "../src/codex-transcript.js";
import { CodexFileReads } from "../src/codex-files.js";
import { AcpProjection, acpFileResult } from "../src/acp-transcript.js";
import { GrokTranscript, grokFloor, grokSettle } from "../src/grok-transcript.js";
import { CursorLiveState, CursorStreamGate, cursorApply, cursorCommittedKeys, cursorDeliveryState, cursorPaperMessages, cursorSettle } from "../src/cursor-transcript.js";
import { PushSignalTap } from "../../../packages/bridge/cc-bridge/src/selfhost/push-signals.js";

let client,
  tasks,
  engine,
  pairing,
  routeKey, restoreRoute, creation, lateCreation, computerKey, computerName = "",
  rows = [],
  // A conversation this phone just created, until the computer's catalog
  // lists it. A new Claude Code session has no transcript (and so no catalog
  // row) until its first prompt lands; without this the catalog that follows
  // the creation would close the conversation and hide its first message.
  createdRow,
  directoryLoaded = false,
  selected,
  history,
  projection,
  state = "connecting",
  detail = "",
  messages = [],
  term = "",
  termReady = false,
  terminalAttached = false,
  terminalOpened,
  setupBlocked = false,
  stream,
  restricted = false;
const codexControl = new CodexControl();
const nativeControl = new NativeControlState();
// Claude Code status line, subagents and streaming tokens of the open conversation.
const ccLive = new CCLiveState();
// A Claude Code append did not continue the paper: re-read the newest window
// once the current read (if any) has finished.
let ccHeal = false;
// Codex activity line and turn start of the open conversation.
const codexLive = new CodexLiveState();
// Claude Code ships an image a tool read (a Read of a picture) as a
// placeholder; only a one-record read of that row uploads it, and the bridge
// says media_ready when the upload is done. Rows asked for, and open reads.
const ccMediaAsked = new Set();
const ccMediaReads = new Map();
// Committed Codex user records that already settled one of the person's bubbles.
const codexSettled = new Set();
// Files a Codex card mentions, read from the computer (never a local URL).
const codexFiles = new CodexFileReads({
  base64: (bytes) => invoke("base64", Array.from(bytes)),
  bytes: (encoded) => Uint8Array.from(invoke("bytes", encoded)),
});
// Files an ACP agent's paper opens, read from the computer (never a local URL).
const acpFiles = new Set();
// Grok user records that already settled one of the person's bubbles.
const grokSettled = new Set();
// Cursor paper: footer state and review, stream gaps, settled bubbles.
const cursorLive = new CursorLiveState();
const cursorStream = new CursorStreamGate();
const cursorSettled = new Set();
/** Papers that re-read their newest window when a live update did not continue
 * them: Claude Code, Codex and ACP agents by absolute position, Grok by source
 * position, Cursor by stream sequence. */
const indexedPaper = () => engine === "cc" || engine === "codex" || engine === "grok" || engine === "cursor" || isAcpEngine(engine);
function healClaude() {
  if (!ccHeal || !client?.canSend || !selected || !history || history.busy) return;
  ccHeal = false;
  void refresh(false, false, true).catch(() => { ccHeal = true; });
}
/** Grok: settle the person's bubbles the computer has recorded, re-read a
 * paper that did not continue, and ask for images the paper still needs. */
function settleGrok() {
  if (!(projection instanceof GrokTranscript)) return;
  const before = messages.length;
  messages = grokSettle(projection.messages, projection.sourceEpoch, grokSettled);
  if (messages.length !== before) projection.adoptHistory(messages);
  if (projection.gap) { projection.gap = false; ccHeal = true; healClaude(); }
  requestGrokMedia();
}
function requestGrokMedia() {
  const paper = projection;
  if (engine !== "grok" || !(paper instanceof GrokTranscript) || !client?.canSend || !selected || !paper.sourceEpoch) return;
  const refs = paper.takeMediaRequest();
  if (!refs.length) return;
  void client.send({ type: "gb_history_media", sessionId: selected.sessionId, requestId: crypto.randomUUID(),
    sourceEpoch: paper.sourceEpoch, refs }).catch(() => {});
}
let connection = "";
let awaitingClaudeReply;
// First messages of conversations this phone created. A new Codex thread has
// no title, and a new Grok session is listed under its ID, until the agent
// names it; the phone shows what the person wrote meanwhile (as the official
// app does). Kept for this run of the app, bounded.
const createdTitles = new Map();
const rowKey = row => JSON.stringify([row.sourceDeviceId, row.sessionId]);
function rowTitle(row) {
  const native = messageText(row.displayName) || messageText(row.title) || messageText(row.projection?.title) || messageText(row.summary);
  return native && native.trim() !== row.sessionId ? native : createdTitles.get(rowKey(row)) || "";
}
let desktopReadTimer, passiveRequest;
// The app is in the background: no polling, no reconnect attempts.
let backgrounded = false;
// What the phone's own network path last reported (true until told otherwise).
let phoneOnline = true;
let reconfirming;
let requestedCodexRoute;
// User bubbles that have not reached the computer's native target. They are
// saved per conversation on the phone so a restart restores the same state.
const OUTBOX_STATES = new Set(["waiting", "sending", "unknown", "refused", "failed"]);
const WAIT_LIMIT = 24 * 60 * 60 * 1000;
let outboxSaved = { key: "", json: "" };
let flushing = false;
const approvals = new Map();
const resolvedApprovals = new Set();
const grokControls = new GrokControls();
// Done / needs-approval as this phone sees them, for a local notification
// while the app runs (self-hosted relays and self-built apps have no
// lock-screen push). One tap per engine so a reconnect does not repeat one.
const signalTaps = new Map();
function observeSignal(frame) {
  const current = engine;
  if (!signalTaps.has(current)) signalTaps.set(current, new PushSignalTap(signal => emit("signal", {
    kind: signal.kind, engine: current, sessionId: signal.sessionId, title: signal.sessionTitle ?? "",
    viewing: !!selected && selected.sessionId === signal.sessionId && engine === current,
  })));
  signalTaps.get(current).observe(frame);
}
// The notification registration the phone wants on its computer: the APNs
// token (or its removal), sealed to the computer. Retried when a connection
// becomes ready; each outcome is reported to the app.
let pushWanted, pushSent = "", pushBusy = false;
async function syncPush() {
  if (!pushWanted || pushBusy || !client?.canSend) return;
  const key = JSON.stringify(pushWanted);
  if (key === pushSent) return;
  if (!client.canRegisterPush) { pushSent = key; emit("push", { state: "computer_update_needed" }); return; }
  pushBusy = true;
  try {
    const request = pushWanted.op === "register"
      ? { op: "register", registration: { deviceId: pairing.web.deviceId, token: pushWanted.token, apnsEnvironment: pushWanted.apnsEnvironment,
        bundleId: pushWanted.bundleId, titleEnabled: pushWanted.titleEnabled === true } }
      : { op: "unregister" };
    const state = await client.registerPush(request);
    pushSent = key;
    emit("push", { state });
  } catch (error) { emit("push", { error: error.message }); }
  finally { pushBusy = false; }
  if (pushWanted && JSON.stringify(pushWanted) !== pushSent) void syncPush();
}
function offer(frame, row) {
  const card = nativeApproval(engine, frame, row, client.capabilityRevision);
  if (!card) return;
  const key = JSON.stringify([row.sourceDeviceId, row.sessionId, card.id]);
  if (resolvedApprovals.has(key) || resolvedApprovals.size >= 4096) return;
  const fingerprint = JSON.stringify(frame);
  const previous = approvals.get(key);
  if (previous?.fingerprint === fingerprint || (approvals.size >= 256 && !previous)) return;
  approvals.set(key, { ...card, key, fingerprint, revision: crypto.randomUUID(), sessionId: row.sessionId, source: row.sourceDeviceId, pending: false });
}
function receiveApproval(frame) {
  const row = rows.find(r => r.sessionId === frame.sessionId && (!frame.sourceDeviceId || r.sourceDeviceId === frame.sourceDeviceId));
  if (!row) return false;
  const p = frame.payload ?? {};
  if (["cc_term_prompt_gone", "cc_control_cancel"].includes(frame.type) || ["control_resolved","control_receipt"].includes(frame.kind)) {
    const id = frame.promptId ?? frame.controlRequestId ?? p.controlRequestId ?? p.requestId ?? p.promptId;
    const key = JSON.stringify([row.sourceDeviceId, row.sessionId, id]);
    if (p.ok === false) { const card = approvals.get(key); if (card) card.pending = false; }
    else if (frame.kind !== "control_receipt" || p.ok === true || p.state === "responded") {
      approvals.delete(key);
      if (typeof id === "string" && resolvedApprovals.size < 4096) resolvedApprovals.add(key);
      if (usesAgentChannel(engine) && typeof id === "string") grokControls.resolve(row.sessionId, id);
    }
  } else if (["cc_control_request","cc_term_prompt","gb_control_request"].includes(frame.type)
    || ["control_request","permission","question","plan"].includes(frame.kind)) {
    if (usesAgentChannel(engine)) {
      const prompt = frame.type === "gb_control_request" ? frame : { type:"gb_control_request", sessionId:row.sessionId, promptId:p.promptId, title:p.title, payload:p.payload };
      if (typeof prompt.promptId !== "string") return false;
      const current = grokControls.remember(prompt);
      if (current) offer(current, row);
    } else offer(frame, row);
  } else return false;
  publish();
  return true;
}
function resetObservation() {
  // A new connection cannot vouch for a turn signal seen on the old one.
  ccLive.running = undefined;
  terminalOpened?.(false);
  approvals.clear();
  resolvedApprovals.clear();
  grokControls.clear();
  connection = crypto.randomUUID();
  codexControl.invalidate();
  nativeControl.connectionChanged(connection);
}
function controls() {
  if (!selected) return { canStop: false, activity: "" };
  const identity = sessionRowIdentity(engine, selected);
  const observed = engine === "codex" ? undefined : nativeControl.view(identity);
  const codexTarget = engine === "codex" && codexControl.target(selected.sessionId);
  const capability = sessionCapabilities({ engine, session: selected, terminalReady: termReady,
    claudeStopTarget: observed?.nativeTurnId, codexStopTarget: codexTarget });
  const working = codexTarget || observed?.execution === "working" || observed?.execution === "waiting";
  return { activity: engine === "codex" ? codexControl.status(selected.sessionId) : observed.text,
    canStop: !!working && !!client?.canSend && !restricted && !capability.stop.blocksAction
      && !observed?.stopBlocked && !(engine === "codex" && codexControl.pending(selected.sessionId)) };
}
// A conversation this computer only lists: why it stops here and what to do.
// Chinese is the key; SessionUI.strings holds the English.
const CURSOR_CLOSED = "电脑上的 Cursor 没有打开这条会话。请在 Cursor 里打开后刷新，或新建一条会话。";
const REFUSALS = {
  external_session_unavailable: "Nexting 没有这条会话的新建记录，不能在这里继续。请在电脑上的原应用或终端里继续，或新建一条会话。",
  acp_app_in_use: "电脑上的 Antigravity 还没有启用 Nexting。请打开它的 Automations 页，启用 Nexting，然后再试。只需一次。",
  cursor_desktop_thread_not_sendable: CURSOR_CLOSED,
  cursor_desktop_thread_unknown: CURSOR_CLOSED,
};
/** Nexting has no record of starting it: it never continues from here. */
const outside = row => row.controlDisabledReason === "external_session_unavailable"
  || engine === "cursor" && row.runtimeKind === "legacy_acp" && row.controllable === false;
const blockedText = () => outside(selected) ? REFUSALS.external_session_unavailable
  : engine === "cursor" && selected.runtimeKind === "desktop" ? CURSOR_CLOSED
  : "请在电脑上继续这条会话，或新建一条会话。";
const emit = (name, value) => invoke("event", name, value);
const chatEngines = () => Object.keys(pairing.web.bridges).filter(engine => engine !== "scheduler");
const same = (left, right) =>
  left &&
  right &&
  left.sessionId === right.sessionId &&
  left.sourceDeviceId === right.sourceDeviceId;
function publish() {
  saveOutbox();
  // A message written while the phone or the computer is briefly offline
  // waits on the phone and is sent once the connection returns.
  const blocked = !!selected && sessionCapabilities({
    engine,
    session: selected,
    terminalReady: termReady,
  }).continue.blocksAction;
  const editable =
    !!selected &&
    !!client &&
    ["ready", "connecting", "offline"].includes(state) &&
    !restricted &&
    !blocked;
  emit("view", {
    state,
    detail: detail || (blocked ? blockedText() : ""),
    engine: engine ?? "",
    engines: chatEngines(),
    bridgeGrants: pairing.web.bridges,
    phoneDeviceID: pairing.web.deviceId,
    restoreID: restoreRoute?.engine === engine ? restoreRoute?.id : undefined,
    restoreSource: restoreRoute?.engine === engine ? restoreRoute?.source : undefined,
    computerName,
    preferenceScope: JSON.stringify([pairing.serverUrl, pairing.accountScope, pairing.web.deviceId]),
    relayConnected: client?.relayConnected === true,
    peerOffline: client?.peerOffline === true,
    phoneOnline,
    link: client?.link ?? { relay: "offline", computer: "unknown", syncFailures: 0, reconnects: 0 },
    editable,
    ...controls(),
    approvals: [...approvals.values()].filter(card => selected && card.sessionId === selected.sessionId && card.source === selected.sourceDeviceId)
      .map(card => ({id:card.revision,title:card.title,detail:card.detail,fields:card.fields ?? [],buttons:card.actions.map(a=>a.label),pending:card.pending,enabled:!!client?.canSend && !restricted,...(card.hint!==undefined?{hint:card.hint}:{})})),
    canCreate: !!client?.canSend && !restricted && !creation,
    directoryLoaded,
    hasOlder: !!history?.hasOlder,
    readingHistory: !!history?.busy && history.requestId !== passiveRequest,
    selected: selected?.sessionId || "",
    historyLoaded: history?.loaded === true,
    rows: rows.map((row) => ({
      id: row.sessionId,
      source: row.sourceDeviceId,
      title: rowTitle(row),
      folder: String(row.cwd || row.projectPath || row.projection?.cwd || ""),
      projectPath: String(row.projectPath || ""),
      ...Object.fromEntries(["projectId", "projectRoot", "repositoryId", "repositoryName",
        "runtimeKind", "originSessionId", "presence", "activity", "pendingPromptId", "protocol",
        "historyKind"].flatMap(key => {
          const value = row[key] ?? row.projection?.[key];
          return typeof value === "string" ? [[key, value]] : [];
        })),
      ...Object.fromEntries(["projectPinned", "pinned", "archived", "hasUnreadTurn"].flatMap(key => {
        const value = row[key] ?? row.projection?.[key];
        return typeof value === "boolean" ? [[key, value]] : [];
      })),
      ...Object.fromEntries(["pinnedPosition", "projectPosition", "snapshotPosition"].flatMap(key => {
        const value = row[key] ?? row.projection?.[key];
        return Number.isSafeInteger(value) ? [[key, value]] : [];
      })),
      activeFlags: Array.isArray(row.activeFlags) ? row.activeFlags.filter(v => typeof v === "string") : [],
      status: typeof row.status === "string" ? row.status : typeof row.runtimeStatus === "string" ? row.runtimeStatus : "",
      isLiveSync: row.live === true || row.controllable === true,
      externalTerminal: row.openIn === "terminal",
      updatedAt: [row.lastActiveAt, row.updatedAt].find((value) => typeof value === "string" && value) ?? null,
    })),
    messages: messages.map(({ id, role, text, state: delivery, at, reason, block, codex, acp, grok, cursor }) => ({ id, role, text, delivery,
      ...(Number.isFinite(at) ? { at } : {}), ...(typeof reason === "string" && reason ? { reason } : {}),
      ...(block ? { block } : {}), ...(codex ? { codex } : {}),
      ...(acp ? { acp } : {}), ...(grok ? { grok } : {}), ...(cursor ? { cursor } : {}) })),
    ...(engine === "cc" && selected ? { cc: ccView() } : {}),
    ...(engine === "cursor" && selected ? { cursorLive: { ...cursorLive.view(), reviewable: cursorReviewable() } } : {}),
    ...(engine === "codex" && selected ? { codexLive: { ...codexLive.view(), working: Boolean(codexControl.target(selected.sessionId)) } } : {}),
    ...(engine === "grok" && selected && projection instanceof GrokTranscript ? { grokLive: projection.live } : {}),
  });
}
/** Live Claude Code state for the paper's working row and panels. */
function ccView() {
  const observed = nativeControl.view(sessionRowIdentity(engine, selected));
  const tracked = observed.execution === "working" || observed.execution === "waiting";
  return { ...ccLive.view(), working: ccLive.running ?? tracked };
}
function resetSelection() {
  createdRow = undefined;
  ccMediaAsked.clear();
  ccMediaReads.clear();
  ccLive.clear();
  codexLive.clear();
  codexFiles.clear();
  codexSettled.clear();
  acpFiles.clear();
  grokSettled.clear();
  cursorLive.clear();
  cursorStream.reset();
  cursorSettled.clear();
  ccHeal = false;
  clearTimeout(desktopReadTimer);
  passiveRequest = undefined;
  awaitingClaudeReply = undefined;
  terminalOpened?.(false);
  selected = undefined;
  history = undefined;
  messages = [];
  term = "";
  terminalAttached = false;
  setupBlocked = false;
  termReady = false;
  stream = undefined;
  projection = undefined;
}
async function connect(label, keepView = false) {
  creation = undefined;
  lateCreation = undefined;
  if (!keepView) { codexControl.clear(); nativeControl.clear(); }
  resetObservation();
  const previous = client;
  client = undefined;
  previous?.stop();
  if (!keepView) {
    resetSelection();
    rows = [];
    directoryLoaded = false;
  } else {
    history?.cancel();
    term = "";
    terminalAttached = false;
    setupBlocked = false;
    termReady = false;
    stream = undefined;
  }
  requestedCodexRoute = undefined;
  engine = label;
  computerKey = "computer-name:" + JSON.stringify([pairing.serverUrl, pairing.accountScope, pairing.web.bridges[engine]]);
  try { computerName = invoke("read", computerKey) || ""; } catch { computerName = ""; }
  restricted = false;
  detail = "";
  state = "connecting";
  const target = new AgentClient(pairing, engine, {
    state: (s, n) => {
      if (client !== target) return;
      const becameReady = s === "ready" && state !== "ready";
      state = s;
      detail = s === "error" ? n : "";
      if (s === "offline" || s === "error") {
        resetObservation();
        for (const line of messages) if (line.state === "sending") line.state = "unknown";
      }
      if (s !== "ready") {
        requestedCodexRoute = undefined;
        terminalOpened?.(false);
        terminalAttached = false;
        termReady = false;
        history?.cancel();
      }
      publish();
      if (becameReady && selected) { void refresh().catch(show); void flushOutbox(); }
      if (becameReady) resolveCodexRoute();
      if (becameReady) void syncPush();
    },
    unknown: () => {
      if (client === target) {
        detail = "连接已断开，请刷新确认发送结果。";
        publish();
      }
    },
    frame: (f) => {
      if (client === target) receive(f);
    },
  });
  client = target;
  publish();
  await target.start();
}
const show = (e) => {
  detail = e.message;
  publish();
};
function receive(f) {
  restricted ||= f.executionAvailable === false;
  try { observeSignal(f); } catch { /* observation never blocks the frame */ }
  if (["cc_hello", "gb_hello", "cursor_hello"].includes(f.type)) {
    const name = [f.computerName, f.machineName, f.host].find(value =>
      typeof value === "string" && value.trim() && value.length <= 255 && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value));
    if (name && computerName !== name.trim()) {
      computerName = name.trim();
      try { invoke("write", computerKey, computerName); } catch { /* The live name is still available. */ }
    }
    resetObservation();
    publish();
    return;
  }
  const identity = typeof f.sessionId === "string" && sessionRowIdentity(engine, f, client.machineId);
  if (identity && identity.sourceDeviceId === client.machineId) {
    if (engine !== "codex") nativeControl.observe(connection, identity, f);
    else if (f.type === "cc_event" && f.kind === "codex_observation") codexControl.observe(identity.sessionId, f.payload ?? {});
    else if (f.type === "cc_event" && f.kind === "interrupt_receipt") codexControl.receipt(identity.sessionId, f.payload ?? {});
  }
  if (["cc_snapshot", "cursor_snapshot", "gb_snapshot"].includes(f.type)) {
    directoryLoaded = true;
    const seen = new Set();
    rows = (f.sessions || []).flatMap((row) => {
      const id = sessionRowIdentity(engine, row, client.machineId);
      if (
        !id ||
        id.sourceDeviceId !== client.machineId ||
        seen.has(id.sessionId)
      )
        return [];
      seen.add(id.sessionId);
      return [{ ...row, ...id }];
    });
    if (createdRow) {
      if (rows.some(row => same(row, createdRow)) || !same(selected, createdRow)) createdRow = undefined;
      else rows = [createdRow, ...rows];
    }
    for (const [key, card] of approvals) {
      const row = rows.find(r => r.sessionId === card.sessionId && r.sourceDeviceId === card.source);
      if (!row || (usesAgentChannel(engine) && row.pendingPromptId !== card.id)) approvals.delete(key);
    }
    if (usesAgentChannel(engine)) for (const row of rows) {
      if (row.pendingPromptId) {
        const frame = grokControls.snapshot(row.sessionId, row.pendingPromptId, row.pendingPromptTitle);
        if (frame) offer(frame,row);
      }
    }
    if (selected) {
      const current = rows.find((row) => same(row, selected));
      if (current) {
        const changed = current.updatedAt && current.updatedAt !== selected.updatedAt;
        selected = current;
        if (isAcpEngine(engine) && changed && client.canSend && !history?.busy && projection?.activity.active !== true)
          void refresh(false, false, true).catch(show);
      }
      else if (state === "ready") {
        const previous = selected;
        resetSelection();
        if (engine === "codex") {
          restoreRoute = { engine, id: previous.sessionId, source: previous.sourceDeviceId };
          resolveCodexRoute();
        } else rememberRoute();
      }
    } else if (restoreRoute?.engine === engine) {
      const route = restoreRoute;
      // Opened from a notification: the route names only engine and session.
      if (route.source === undefined) route.source = client.machineId;
      const row = rows.find(r => r.sessionId === route.id && r.sourceDeviceId === route.source);
      if (row) {
        restoreRoute = undefined;
        void act("select", route).catch(show);
      } else if (engine === "codex") {
        resolveCodexRoute();
      } else if (directoryLoaded && state === "ready") {
        restoreRoute = undefined;
        rememberRoute();
      }
    }
    publish();
    return;
  }
  if (engine === "codex" && typeof f.type === "string" && f.type.startsWith("cc_file_")) {
    // Stream frames carry only their request ID; reads this phone started.
    const read = codexFiles.receive(f, (frame) => void client?.send(frame).catch((error) => {
      const failed = codexFiles.fail(frame.requestId, String(error?.message ?? error));
      if (failed) emit("file", failed);
    }));
    if (read !== false) { if (read) emit("file", read); return; }
  }
  if (isAcpEngine(engine) && f.type === "gb_event" && f.kind === "file_result") {
    // A file this phone asked for (readFile); the answer carries text only.
    const read = acpFileResult(f.payload ?? {});
    if (read && acpFiles.delete(read.requestId)) emit("file", read);
    return;
  }
  if (engine === "cursor" && receiveCursor(f)) return;
  if (creation && creationReceipt(f)) return;
  if (lateCreation && lateCreationReceipt(f)) return;
  if (receiveApproval(f)) return;
  if (f.type === "selfhost_error") {
    detail = "电脑未确认这次操作，请刷新会话后检查。";
    publish();
    return;
  }
  if (
    !selected ||
    f.sessionId !== selected.sessionId ||
    (f.sourceDeviceId && f.sourceDeviceId !== selected.sourceDeviceId)
  )
    return;
  const p = f.payload || {};
  if (engine === "cc" && f.kind === "term_turn" && p.running === false && !p.continued && awaitingClaudeReply) {
    reconcileClaudeReply(awaitingClaudeReply);
  }
  if (engine === "cc" && f.type === "cc_term_hello" && term && typeof f.termId === "string" && f.termId) {
    // Resuming this authenticated session can return the ID of its existing
    // computer terminal instead of the provisional ID in our open request.
    const reattached = term !== f.termId;
    term = f.termId;
    terminalAttached = true;
    if (terminalOpened && (reattached || !termReady)) {
      void client.send({ type: "cc_term_refresh", sessionId: selected.sessionId, termId: term, intent: "cc_term_refresh" }).catch(show);
    }
    detail = "";
    publish();
    return;
  }
  if (f.type === "cc_term_output" && term && f.termId === term) {
    // Terminal repaint sequences belong to the Mac TUI. Chat shows the
    // authenticated transcript. Only a setup problem needs a notice here.
    const text = invoke("terminalText", f.data);
    const notice = text.replace(/\s+/g, "").toLowerCase();
    const folderTrust = notice.includes("itrustthisfolder") || notice.includes("folderisn'ttrusted") || notice.includes("addinganewdirectory:");
    const browserSetup = notice.includes("nokeepbrowsertoolsoff") || notice.includes("yes,usemybrowser")
      || notice.includes("no,keepbrowsertoolsoff");
    if (folderTrust || browserSetup) {
      setupBlocked = true;
      termReady = false;
      detail = folderTrust
        ? "Claude Code 正在等待文件夹信任确认。请在 Mac 上打开这个项目并确认，再回来发送。"
        : "Claude Code 正在等待你选择是否启用 Chrome。请在 Mac 上完成选择，再回来发送。";
      terminalOpened?.(false);
      publish();
    } else if (!setupBlocked && !termReady && text.split(/[\r\n]/).some(line => line.trim() === "❯")) {
      termReady = true;
      terminalOpened?.(true);
      publish();
    }
    return;
  }
  if (["cc_term_exit", "cc_term_bye"].includes(f.type) && f.termId === term) {
    // The terminal of a just-created session ended before it wrote anything:
    // the next catalog decides whether the conversation still exists.
    if (same(createdRow, selected)) createdRow = undefined;
    terminalOpened?.(false);
    termReady = false;
    term = "";
    terminalAttached = false;
    setupBlocked = false;
  }
  if (engine === "cc" && f.type === "cc_transcript_result" && ccMediaReads.has(f.requestId)) {
    receiveClaudeMedia(f);
    return;
  }
  if (engine === "cc" && f.type === "cc_event" && f.kind === "transcript_hint" && p.reason === "media_ready") {
    const seq = p.startIndex;
    if (Number.isSafeInteger(seq)) ccMediaAsked.delete(JSON.stringify([selected.sessionId, seq]));
    requestClaudeMedia();
    return;
  }
  const isHistory =
    f.type === "cc_transcript_result" ||
    ["history_snapshot", "history_page", "history_reconcile"].includes(f.kind);
  if (isHistory && history) {
    const id = history.requestId;
    const r = history.accept(f, messages);
    if (r?.messages) {
      messages = mergeOutbox(r.messages);
      detail = r.error || "";
    } else if (
      id &&
      f.type === "cc_transcript_result" &&
      f.requestId === id &&
      Array.isArray(f.entries) &&
      !f.error &&
      !f.notFound &&
      f.historyFormat === undefined
    ) {
      messages = mergeOutbox(historyMessages(f.entries));
      history.legacyRead(messages);
      detail = "";
    } else {
      if (r?.error && id !== passiveRequest) { detail = REFUSALS[p.failure?.code ?? p.error] ?? r.error; publish(); }
      // Cursor Desktop follows the open conversation with whole windows; a
      // window no read of this phone asked for still updates the paper.
      else if (!r && engine === "cursor" && f.kind === "history_reconcile") {
        messages = cursorSettle(cursorApply(messages, f) ?? messages, cursorSettled);
        publish();
      }
      return;
    }
    if (engine === "codex") messages = codexSettle(messages, codexSettled);
    else if (engine === "cursor") messages = cursorSettle(messages, cursorSettled);
    projection?.adoptHistory(messages, engine === "grok" ? p.source : undefined);
    // The ACP paper keeps the agent's turn errors, which its history never has.
    if (isAcpEngine(engine) && projection) messages = projection.messages;
    if (engine === "grok") settleGrok();
    requestClaudeMedia();
    publish();
    if (indexedPaper()) healClaude();
    return;
  }
  if (f.kind === "send_receipt") {
    const id = p.requestId ?? p.intentId;
    const line = messages.find(m => m.id === id && m.role === "user");
    if (!line) return;
    line.state = receiptState(line.state, p);
    if (line.state === "unknown") detail = "电脑尚未确认。请核对会话后再发送。";
    if (line.state === "refused") detail = REFUSALS[p.error] ?? "电脑未接受这条消息，请检查会话。";
    publish();
    return;
  }
  if (engine === "codex" && f.type === "cc_event") {
    // Committed rollout records keep their absolute index, like Claude Code.
    // The bridge's push-only tail (no startIndex) stays with the live rows.
    const append = f.kind === "transcript_append" && !p.pushOnly && p.startIndex !== undefined;
    if (append || f.kind === "transcript_reset" || f.kind === "codex_question_replies") {
      if (f.kind === "transcript_reset") codexSettled.clear();
      const appended = append ? codexAppend(messages, p, codexSettled)
        : f.kind === "codex_question_replies" ? { messages: codexQuestionReplies(messages, p), gap: false } : { messages, gap: true };
      messages = appended.messages;
      projection?.adoptHistory(messages);
      if (appended.gap) { ccHeal = true; healClaude(); }
      publish();
      return;
    }
    if (codexLive.apply(f)) { publish(); return; }
  }
  if (isAcpEngine(engine) && projection?.apply(f)) {
    // ACP records keep their positions; one that skips ahead re-reads the newest window.
    messages = projection.messages;
    if (projection.takeGap()) { ccHeal = true; healClaude(); }
    publish();
    return;
  }
  if (projection?.apply(f)) {
    messages = engine === "codex" ? codexSettle(projection.messages, codexSettled) : projection.messages;
    if (engine === "codex") projection.adoptHistory(messages);
    if (engine === "grok") settleGrok();
    publish();
    return;
  }
  if (engine === "cc" && ccLive.apply(f)) {
    publish();
    return;
  }
  if (engine === "cc" && (f.kind === "transcript_append" || f.kind === "transcript_reset")) {
    // Records keep their absolute index. A missed range or a rewritten
    // transcript re-reads the newest window; the paper stays meanwhile.
    const appended = f.kind === "transcript_append" ? ccAppend(messages, p) : { messages, gap: true };
    messages = appended.messages;
    if (appended.gap) { ccHeal = true; healClaude(); }
    requestClaudeMedia();
  } else if (f.kind === "transcript_append") {
    const entries = new Map(messages.map((m) => [m.id, m]));
    for (const m of historyMessages(p.entries)) entries.set(m.id, m);
    messages = [...entries.values()];
  } else if (f.kind === "assistant" && messageText(p)) {
    messages.push({
      id: p.uuid || crypto.randomUUID(),
      role: "assistant",
      text: messageText(p),
    });
  } else if (f.kind === "activity") stream = undefined;
  publish();
}
/** Claude Code: a one-record read for each tool image still on its
 * placeholder (a few at a time, each until the computer answers or says
 * media_ready again). */
function requestClaudeMedia() {
  if (engine !== "cc" || !client?.canSend || !selected || restricted) return;
  const c = client, row = selected;
  for (const message of messages) {
    const block = message.block;
    if (ccMediaReads.size >= 4) break;
    if (block?.kind !== "image" || !block.toolUseId || block.media?.url || block.media?.thumbUrl || block.media?.state === "unavailable") continue;
    const key = JSON.stringify([row.sessionId, block.seq]);
    if (ccMediaAsked.has(key)) continue;
    ccMediaAsked.add(key);
    const requestId = crypto.randomUUID();
    ccMediaReads.set(requestId, { row, seq: block.seq, id: message.id });
    void c.send({ type: "cc_get_transcript", sessionId: row.sessionId, requestId, historyFormat: 1, fromIndex: block.seq, limit: 1 }, false)
      .catch(() => { ccMediaReads.delete(requestId); ccMediaAsked.delete(key); });
    setTimeout(() => { if (ccMediaReads.delete(requestId)) ccMediaAsked.delete(key); }, 30000);
  }
}
/** The answer to one of those reads: only that row's image changes. */
function receiveClaudeMedia(f) {
  const read = ccMediaReads.get(f.requestId);
  ccMediaReads.delete(f.requestId);
  if (!same(read.row, selected) || f.startIndex !== read.seq || !Array.isArray(f.entries) || f.entries.length !== 1) return;
  const [next] = ccMessages(f.entries, read.seq);
  const index = messages.findIndex(m => m.id === read.id && m.block?.seq === read.seq);
  if (!next?.block?.media || index < 0 || messages[index].block.kind !== next.block.kind) return;
  if (!next.block.media.url && !next.block.media.thumbUrl && next.block.media.state !== "unavailable") return;
  messages = messages.map((m, i) => i === index ? { ...m, ...(next.media ? { media: next.media } : {}), block: { ...m.block, media: next.block.media } } : m);
  publish();
}
// Cursor paper of the open conversation (apps/web/src/cursor-transcript.ts).
// Returns true when the frame was used up here. Every event of the open
// conversation passes the stream gate first, so a skipped sequence re-reads
// the newest window and a replay is dropped before any state sees it.
const CURSOR_EDIT_TOOLS = new Set(["Write", "StrReplace", "Delete"]);
function receiveCursor(f) {
  if (!selected || f.sessionId !== selected.sessionId || (f.sourceDeviceId && f.sourceDeviceId !== selected.sourceDeviceId)) return false;
  if (f.type !== "cursor_event" && f.type !== "cursor_scm_result") return false;
  const step = cursorStream.observe(f);
  if (step === "stale") return true;
  if (step === "gap") { ccHeal = true; void Promise.resolve().then(healClaude); }
  if (cursorLive.apply(f)) { publish(); return true; }
  if (f.type !== "cursor_event" || !["content", "plan", "delivery", "activity"].includes(f.kind)) return false;
  const p = f.payload ?? {};
  if (f.kind === "delivery") {
    const intent = typeof f.intentId === "string" ? f.intentId : p.intentId;
    const line = messages.find(m => m.local && m.id === intent && m.role === "user");
    const next = line && cursorDeliveryState(line.state, p.state);
    if (line && next && next !== line.state) {
      line.state = next;
      if (next === "refused") detail = REFUSALS[p.code] ?? "电脑未接受这条消息，请检查会话。";
    }
  }
  messages = cursorSettle(cursorApply(messages, f) ?? messages, cursorSettled);
  if (f.kind === "delivery" && p.state === "completed" && cursorTurnEdited()) void requestCursorReview();
  // Plans and turn ends also feed approvals and the stop control below.
  if (f.kind === "content") { publish(); return true; }
  publish();
  return false;
}
/** The working-tree review is read through the computer for Cursor's own
 * (ACP) sessions; Cursor Desktop conversations have no review on the phone. */
function cursorReviewable() {
  return engine === "cursor" && !!selected && selected.runtimeKind !== "desktop" && !!selected.cwd;
}
/** The newest turn changed files, or a review is already open to refresh. */
function cursorTurnEdited() {
  if (cursorLive.view().review || cursorLive.view().reviewError) return true;
  for (let index = messages.length - 1; index >= 0; index--) {
    const block = messages[index].cursor;
    if (!block) continue;
    if (block.kind === "user") return false;
    if (block.kind === "tool" && CURSOR_EDIT_TOOLS.has(block.toolName)) return true;
  }
  return false;
}
/** Asks the computer for its working tree's diff (read-only; no merge). */
async function requestCursorReview() {
  if (!cursorReviewable() || !client?.canSend || restricted) return false;
  try {
    const requestId = crypto.randomUUID();
    cursorLive.reviewRequested(requestId);
    await client.send({ type: "cursor_scm_request", sessionId: selected.sessionId, sourceDeviceId: selected.sourceDeviceId,
      // `input` is the request's protected field: the computer refuses a
      // request without one ("E2E protected field required").
      requestId, operation: "diff", input: {} });
    return true;
  } catch { return false; }
}
// Claude and Grok create an empty session first. Only a matching native
// confirmation may release the user's first message to its canonical ID.
function creationReceipt(frame) {
  const pending = creation;
  const p = frame.payload ?? {};
  let id;
  let firstTurn = false;
  if (engine === "cc" && frame.type === "cc_term_hello" && frame.termId === "native-" + pending.id) {
    id = frame.sessionId;
    firstTurn = true;
  } else if (usesAgentChannel(engine) && frame.kind === "send_receipt" && p.requestId === pending.id) {
    id = p.sessionId;
    firstTurn = true;
  } else if (["cursor", "codex"].includes(engine) && frame.kind === "create_turn_receipt"
    && (p.intentId === pending.id || p.provisionalSessionId === pending.id)) {
    id = p.canonicalSessionId;
  } else return false;
  if (frame.sourceDeviceId && frame.sourceDeviceId !== pending.source) return false;
  creation = undefined;
  if (typeof id !== "string" || !id || (p.ok === false && firstTurn)) {
    emit("creationFailed", p.ok === false ? "电脑未接受创建请求。首条消息已保留。" : "还没有确认会话，请在列表中核对。");
    publish();
    return true;
  }
  const firstLine = pending.text.trim().split(/\r?\n/)[0].slice(0, 70);
  if (firstLine) {
    createdTitles.set(rowKey({ sessionId: id, sourceDeviceId: pending.source }), firstLine);
    while (createdTitles.size > 50) createdTitles.delete(createdTitles.keys().next().value);
  }
  let row = rows.find(r => r.sessionId === id && r.sourceDeviceId === pending.source);
  if (!row) {
    row = { sessionId: id, sourceDeviceId: pending.source, cwd: pending.cwd, title: pending.text.slice(0, 70) };
    rows = [row, ...rows];
  }
  const owner = client, previous = selected;
  resetSelection();
  selectRow(row);
  createdRow = row;
  unwatchPrevious(owner, previous);
  if (engine === "cc") {
    term = frame.termId; terminalAttached = true;
    // The first turn is written right away (no opening read): follow the new
    // transcript live from now on, as an opened conversation does.
    void owner.send({ type: "cc_watch", sessionId: id }, false).catch(() => {});
  }
  const args = { id, source: pending.source, engine, text: pending.text };
  emit("created", { ...args, keepDraft: firstTurn || p.ok !== true });
  if (p.ok !== true && !firstTurn) detail = "会话已创建，首条消息尚未确认。请核对历史。";
  publish();
  if (firstTurn) void act("send", args).catch(e => emit("failed", e.message));
  else void refresh().catch(e => { if (client === owner && same(row, selected)) show(e); });
  return true;
}
// Codex and Cursor carry the first message inside the create request. A cold
// native runtime can confirm it after the phone stopped waiting; that receipt
// still proves the conversation and its first message, so open it instead of
// leaving the sent text as an unsent draft that invites a duplicate.
function lateCreationReceipt(frame) {
  const pending = lateCreation, p = frame.payload ?? {};
  if (!pending || pending.engine !== engine || frame.kind !== "create_turn_receipt" || p.ok !== true
    || (p.intentId !== pending.id && p.provisionalSessionId !== pending.id)) return false;
  lateCreation = undefined;
  creation = pending;
  if (creationReceipt(frame)) return true;
  creation = undefined;
  return false;
}
// The Codex sidebar is paginated. Ask the paired computer for this exact
// thread before treating the absence of a row as a change of conversation.
function resolveCodexRoute() {
  const target = client, route = restoreRoute;
  if (engine !== "codex" || !target?.canSend || !directoryLoaded || route?.engine !== engine ||
      !route.id || route.source !== target.machineId || rows.some(r => r.sessionId === route.id) ||
      requestedCodexRoute === route.id) return;
  requestedCodexRoute = route.id;
  void target.send({ type: "cc_refresh_sessions", requestId: crypto.randomUUID(),
    codexWindow: { includeIds: [route.id], requester: pairing.web.deviceId } }, false).catch(error => {
    if (target === client && restoreRoute === route) { requestedCodexRoute = undefined; show(error); }
  });
}
// Claude Code and Codex follow the open conversation's transcript on the
// computer. A conversation the phone leaves stops being followed there.
function unwatchPrevious(c, previous) {
  if (!["cc", "codex"].includes(engine) || !previous || !c?.canSend || same(previous, selected)) return;
  void c.send({ type: "cc_unwatch", sessionId: previous.sessionId }, false).catch(() => {});
}
function selectRow(row) {
  restoreRoute = undefined;
  requestedCodexRoute = undefined;
  awaitingClaudeReply = undefined;
  selected = row;
  rememberRoute();
  loadOutbox(row);
  history = new HistoryWindow(engine);
  if (engine === "cursor") history.cursorProjection = cursorPaperMessages;
  projection = engine === "grok" ? new GrokTranscript() : isAcpEngine(engine) ? new AcpProjection()
    : usesAgentChannel(engine) ? new GrokProjection() : engine === "codex" ? new CodexLiveProjection() : undefined;
  clearTimeout(desktopReadTimer);
  if (isAcpEngine(engine)) startDesktopReconcile();
}
// Native CLIs can commit a reply without advancing their catalog stamp.
// Reconcile only the open, readable conversation while its live turn is idle,
// and never while the app is in the background.
function startDesktopReconcile() {
  const window = history;
  clearTimeout(desktopReadTimer);
  const reconcile = () => {
    if (history !== window || backgrounded) return;
    if (client?.canSend && window.loaded && !window.busy && !projection?.activity.active)
      void refresh(false, false, true).catch(() => {});
    desktopReadTimer = setTimeout(reconcile, 15000);
  };
  desktopReadTimer = setTimeout(reconcile, 15000);
}
// The last conversation opened per mode on this pairing (this computer). A
// mode switch reopens it; a mode with none opens its home page.
const engineRouteKey = (label) => routeKey + ":" + label;
function rememberRoute() {
  const route = { engine, id: selected?.sessionId, source: selected?.sourceDeviceId };
  try {
    invoke("write", routeKey, JSON.stringify(route));
    invoke("write", engineRouteKey(engine), JSON.stringify(route));
  }
  catch { detail = "无法保存当前位置。下次打开时请重新选择会话。"; }
}
function savedRoute(label) {
  try {
    const route = JSON.parse(invoke("read", engineRouteKey(label)) || "null");
    return route?.engine === label && typeof route.id === "string" && route.id && typeof route.source === "string" ? route : undefined;
  } catch { return undefined; }
}
// A terminal can finish before its transcript watcher delivers the assistant row.
function reconcileClaudeReply(pending) {
  if (pending !== awaitingClaudeReply || client !== pending.client || history !== pending.history ||
      !same(pending.row, selected) || !client.canSend || history.busy) return;
  if (messages.some(m => m.role === "assistant" && !pending.assistantIDs.has(m.id))) {
    awaitingClaudeReply = undefined;
    return;
  }
  // The existing watch remains active. Re-subscribing would replay its last turn event.
  void refresh(false, false).catch(e => {
    if (pending === awaitingClaudeReply && client === pending.client && history === pending.history) show(e);
  });
}
async function refresh(older = false, watch = true, passive = false) {
  if (!selected || !client.canSend) return;
  const c = client,
    row = selected,
    id = row.sessionId,
    requestId = crypto.randomUUID(),
    range = history.begin(requestId, messages, older);
  passiveRequest = passive ? requestId : undefined;
  if (!passive) publish();
  const activeHistory = history;
  try {
    if (engine === "cursor")
      await c.send({
        type: "cursor_load_history",
        sessionId: id,
        sourceDeviceId: row.sourceDeviceId,
        requestId,
        ...range,
      });
    else if (usesAgentChannel(engine))
      await c.send({ type: "gb_history", sessionId: id, requestId, ...range });
    else {
      await c.send(
        { type: "cc_get_transcript", sessionId: id, requestId, ...range },
        false,
      );
      if (watch && !older && client === c && same(row, selected))
        await c.send({ type: "cc_watch", sessionId: id }, false);
    }
  } catch (error) {
    if (client !== c || history !== activeHistory || history.requestId !== requestId) return;
    history.cancel();
    publish();
    throw error;
  }
  setTimeout(() => {
    if (client === c && history?.requestId === requestId) {
      history.cancel();
      if (!passive) detail = "尚未收到历史记录，可以刷新重试。";
      publish();
      if (indexedPaper() && !passive) healClaude();
    }
  }, 20000);
}
async function act(name, args) {
  if (name === "start") {
    pairing = validatePairing(args);
    routeKey = "last-route:" + JSON.stringify([pairing.serverUrl, pairing.accountScope, pairing.web.deviceId]);
    try { restoreRoute = JSON.parse(invoke("read", routeKey) || "null"); } catch { restoreRoute = undefined; }
    const allowed = chatEngines();
    if (typeof __NAC_TASKS__ !== "undefined" && __NAC_TASKS__ && pairing.web.bridges.scheduler) {
      tasks?.close();
      try {
        const next = new PhoneTasks(pairing, {
          read: key => invoke("taskRead", key),
          write: (key, value) => invoke("taskWrite", key, value),
          digest: async text => invoke("reportDigest", text),
        }, state => emit("tasks", state), events => new AgentClient(pairing, "scheduler", events));
        tasks = next;
        void next.start().catch(() => {
          if (tasks === next) emit("tasksFailed", "unavailable");
        });
      } catch {
        emit("tasksFailed", "storage");
      }
    }
    const initial = allowed.includes(restoreRoute?.engine) ? restoreRoute.engine : allowed[0];
    if (initial) await connect(initial);
    else { state = "idle"; publish(); }
    return;
  }
  if (name === "task") return tasks?.act(args);
  if (name === "engine") {
    if (chatEngines().includes(args)) {
      restoreRoute = savedRoute(args);
      const connecting = connect(args);
      // Only the mode choice changes; this mode's own last conversation stays.
      try { invoke("write", routeKey, JSON.stringify({ engine: args, id: restoreRoute?.id, source: restoreRoute?.source })); } catch { /* best effort */ }
      await connecting;
    }
    return;
  }
  // A tapped notification: open that engine's conversation on this computer.
  if (name === "open") {
    if (!pairing || !chatEngines().includes(args?.engine) || typeof args.sessionId !== "string" || !args.sessionId) return;
    if (engine === args.engine) {
      const row = rows.find(r => r.sessionId === args.sessionId);
      if (row) { await act("select", { id: row.sessionId, source: row.sourceDeviceId }); return; }
      restoreRoute = { engine, id: args.sessionId };
      try { restoreRoute.source = client.machineId; } catch { /* filled in by the next catalog */ }
      resolveCodexRoute();
      publish();
      return;
    }
    restoreRoute = { engine: args.engine, id: args.sessionId };
    await connect(args.engine);
    return;
  }
  if (name === "pushRegister" || name === "pushUnregister") {
    // Only the app Nexting's gateway can deliver to; the app checks too.
    pushWanted = name === "pushUnregister" ? { op: "unregister" }
      : { op: "register", token: String(args.token), apnsEnvironment: args.apnsEnvironment === "production" ? "production" : "sandbox",
        bundleId: String(args.bundleId), titleEnabled: args.titleEnabled === true };
    await syncPush();
    return;
  }
  if (name === "close") {
    creation = undefined;
    tasks?.close();
    tasks = undefined;
    client?.stop();
    client = undefined;
    return;
  }
  if (name === "create") {
    if (!client?.canSend || restricted || creation || engine !== args.engine) throw Error("请先连接到电脑。");
    // This transport only implements the native Codex bridge. Never reinterpret
    // a missing choice or an unsupported managed-terminal request as that route.
    if (!supportsPhoneCreation(engine, args.hostTarget)) throw Error("请选择 Codex 桥接。");
    const cwd = args.cwd.trim(), text = args.text;
    if (!cwd || !text.trim()) throw Error("请输入项目路径和首条消息。");
    const pending = { id: crypto.randomUUID(), source: client.machineId, cwd, text, engine };
    creation = pending;
    lateCreation = undefined;
    publish();
    setTimeout(() => {
      if (creation !== pending) return;
      creation = undefined;
      if (["cursor", "codex"].includes(engine)) lateCreation = pending;
      emit("creationFailed", "电脑尚未确认。请先在列表中核对会话，再决定是否重试。");
      publish();
    }, 20000);
    try { await client.create(cwd, text, pending.id, true); }
    catch (error) {
      if (creation === pending) { creation = undefined; publish(); emit("creationFailed", error.message); }
    }
    return;
  }
  if (name === "respond") {
    const card = [...approvals.values()].find(c => c.revision === args.id);
    if (!selected || !card || card.sessionId !== selected.sessionId || card.source !== selected.sourceDeviceId
      || !client?.canSend || restricted || card.pending || !Number.isInteger(args.index) || !card.actions[args.index])
      throw Error("请求已变化。请检查当前会话。");
    card.pending = true;
    publish();
    try { await client.send(card.actions[args.index].response()); }
    catch { if (approvals.get(card.key) === card) { detail = "答复尚未确认，请在电脑上核对。"; publish(); } }
    setTimeout(() => { if (approvals.get(card.key) === card && card.pending) { detail = "答复尚未确认，请在电脑上核对。"; publish(); } }, 20000);
    return;
  }
  if (name === "interrupt") {
    if (!controls().canStop || args.id !== selected.sessionId || args.source !== selected.sourceDeviceId || args.engine !== engine)
      throw Error("当前任务状态已变化。请重新核对会话。");
    const sender = client, epoch = connection, identity = sessionRowIdentity(engine, selected);
    const sessionId = selected.sessionId, requestId = crypto.randomUUID();
    let frame;
    if (engine === "codex") {
      frame = { type: "cc_interrupt", sessionId, requestId, expectedTurnId: codexControl.request(sessionId, requestId) };
    } else {
      const expectedTurnId = nativeControl.view(identity).nativeTurnId;
      nativeControl.requestStop(epoch, identity, requestId);
      frame = engine === "cc" ? { type: "cc_term_interrupt", sessionId, termId: term, expectedTurnId, requestId }
        : engine === "cursor" ? { type: "cursor_cancel", sessionId, sourceDeviceId: identity.sourceDeviceId, intent: "cursor_cancel", requestId }
        : { type: "gb_session_cancel", sessionId, requestId };
    }
    publish();
    const uncertain = () => {
      if (sender !== client || epoch !== connection) return;
      if (identity.engine === "codex") codexControl.unconfirmed(sessionId, requestId);
      else nativeControl.unconfirmed(epoch, identity, requestId);
      publish();
    };
    setTimeout(uncertain, 20000);
    await sender.send(frame).catch(uncertain);
    return;
  }
  // Opens image bytes the phone downloaded from this server with the open
  // conversation's key. The paper never holds the key.
  if (name === "openImage") {
    try {
      if (!client || !selected) throw Error("会话已关闭。");
      const data = await client.openMedia(args.wire, args.media ?? {}, selected.sessionId);
      emit("image", { requestId: args.requestId, data });
    } catch (error) { emit("image", { requestId: args.requestId, error: String(error?.message ?? error) }); }
    return;
  }
  // A file an ACP agent's paper mentions, read inside the conversation's folder.
  if (name === "readFile" && isAcpEngine(engine)) {
    try {
      if (!client?.canSend || !selected) throw Error("电脑未连接，暂时无法打开文件。");
      if (typeof args.requestId !== "string" || acpFiles.size >= 8) throw Error("Too many files are opening. Try again.");
      acpFiles.add(args.requestId);
      await client.send({ type: "gb_file_read", requestId: args.requestId, sessionId: selected.sessionId, path: String(args.path ?? "") });
    } catch (error) {
      acpFiles.delete(args.requestId);
      emit("file", { requestId: args.requestId, title: "", error: String(error?.message ?? error) });
    }
    return;
  }
  // Cursor: read the working tree's changes again for the review sheet.
  if (name === "cursorReview") {
    if (!await requestCursorReview()) throw Error("电脑未连接，暂时无法读取变更。");
    return;
  }
  // A file a Codex card mentions, read from the computer as text.
  if (name === "readFile") {
    try {
      if (engine !== "codex" || !client?.canSend || !selected) throw Error("电脑未连接，暂时无法打开文件。");
      await client.send(codexFiles.start(args.requestId, selected.sessionId, args.path, selected.cwd || undefined));
    } catch (error) { emit("file", { requestId: args.requestId, title: "", error: String(error?.message ?? error) }); }
    return;
  }
  // Grok: the person asked to retry an image; the computer resolves it again.
  if (name === "grokMedia") {
    if (projection instanceof GrokTranscript && typeof args?.ref === "string" && projection.retryMedia(args.ref)) requestGrokMedia();
    return;
  }
  if (name === "older") {
    if (history?.hasOlder && !history.busy && client?.canSend) await refresh(true);
    return;
  }
  if (name === "refresh") {
    if (!engine || !client) return;
    if (client.canSend && selected) await refresh();
    else if (client.canSend) {
      // Home page: ask the computer for its current list.
      if (["cc", "codex", "cursor"].includes(engine))
        await client.send({ type: engine === "cursor" ? "cursor_refresh_sessions" : "cc_refresh_sessions", requestId: crypto.randomUUID() }, false);
      else client.reconnect();
    }
    // Always does something: a fresh socket that keeps what is shown and the
    // verified catalog, so a stuck synchronization never needs a restart.
    else { client.reconnect(); publish(); }
    return;
  }
  if (name === "background") {
    backgrounded = true;
    tasks?.pause();
    clearTimeout(desktopReadTimer);
    client?.pause();
    return;
  }
  if (name === "foreground" || name === "network") {
    if (name === "network") phoneOnline = args !== false;
    if (name === "foreground") backgrounded = false;
    if (backgrounded || !phoneOnline) tasks?.pause();
    else tasks?.resume();
    publish();
    if (backgrounded || !phoneOnline || !client) return;
    await reconfirm();
    return;
  }
  if (name === "back") {
    const old = selected;
    restoreRoute = undefined;
    resetSelection();
    rememberRoute();
    detail = "";
    publish();
    if (old && client.canSend && ["cc", "codex"].includes(engine))
      await client.send(
        { type: "cc_unwatch", sessionId: old.sessionId },
        false,
      );
    return;
  }
  if (name === "select") {
    const row = rows.find(
      (r) => r.sessionId === args.id && r.sourceDeviceId === args.source,
    );
    if (!row) return;
    const previous = selected;
    resetSelection();
    selectRow(row);
    unwatchPrevious(client, previous);
    detail = "";
    publish();
    void flushOutbox();
    await refresh();
    return;
  }
  // Retry resends a bubble the computer refused or never confirmed as a new
  // request; discard removes it and returns the text to the composer. Only
  // the person triggers either. A bubble still waiting for a connection is
  // sent automatically and can only be discarded.
  if (name === "retry" || name === "discard") {
    const states = name === "retry" ? ["refused", "unknown", "failed"] : ["refused", "unknown", "failed", "waiting"];
    const index = messages.findIndex(m => m.id === args.id && m.local && states.includes(m.state));
    if (index < 0 || !selected) return;
    const [line] = messages.splice(index, 1);
    const route = { id: selected.sessionId, source: selected.sourceDeviceId, engine };
    projection?.adoptHistory(messages);
    detail = "";
    publish();
    if (name === "discard") { emit("restoreDraft", { ...route, text: line.text }); return; }
    const before = messages.length;
    try { await act("send", { ...route, text: line.text }); }
    catch (error) {
      // Nothing was queued or handed over: keep the original bubble.
      if (messages.length === before) { messages.splice(Math.min(index, messages.length), 0, line); projection?.adoptHistory(messages); publish(); }
      throw error;
    }
    return;
  }
  if (
    name !== "send" ||
    !selected ||
    !client ||
    selected.sessionId !== args.id ||
    selected.sourceDeviceId !== args.source ||
    engine !== args.engine ||
    restricted ||
    sessionCapabilities({ engine, session: selected, terminalReady: termReady })
      .continue.blocksAction
  )
    throw Error("请等待电脑连接，或在电脑上继续这条会话。");
  const c = client, row = selected, content = args.text;
  if (!content.trim()) return;
  const line = { id: crypto.randomUUID(), role: "user", text: content, state: "waiting", at: Date.now(), local: true,
    // Codex: only a record written after this send can be its copy.
    ...(engine === "codex" ? { floor: codexLastSeq(messages) } : {}),
    ...(engine === "grok" ? { floor: grokFloor(messages, projection?.sourceEpoch) } : {}),
    // Cursor: nor a record already on the paper (kept in memory only).
    ...(engine === "cursor" ? { before: cursorCommittedKeys(messages) } : {}) };
  // Offline, or earlier messages are still waiting: keep the order and let
  // the outbox send it once the computer is reachable again.
  if (!c.canSend || flushing || messages.some(m => m.local && m.state === "waiting")) {
    messages.push(line);
    projection?.adoptHistory(messages);
    publish();
    emit("submitted", args);
    void flushOutbox();
    return;
  }
  // Claude Code opens the native terminal first; a setup prompt on the Mac
  // keeps the text in the composer and is explained there.
  if (engine === "cc" && !termReady) await openClaudeTerminal(c, row);
  messages.push(line);
  projection?.adoptHistory(messages);
  emit("submitted", args);
  await transmit(line, c, row);
}
function claudeTerminalBlocked() {
  return Error(detail || "电脑会话尚未就绪，消息已保留在输入框。");
}
async function openClaudeTerminal(c, row) {
  setupBlocked = false;
  term ||= "native-" + crypto.randomUUID();
  const generation = connection;
  if (terminalOpened) throw Error("正在连接此会话。");
  let finish;
  const opened = new Promise(resolve => { finish = resolve; });
  terminalOpened = finish;
  const timer = setTimeout(() => finish(false), 20000);
  try {
    if (terminalAttached) {
      await c.send({ type: "cc_term_refresh", sessionId: row.sessionId, termId: term, intent: "cc_term_refresh" });
    } else {
      await c.send({
        type: "cc_term_start", sessionId: row.sessionId, termId: term,
        cwd: row.cwd || row.projectPath || "", cols: 100, rows: 30, permissionMode: "default",
      });
    }
    if (!await opened || client !== c || connection !== generation || !same(row, selected)
        || !termReady || !c.canSend || restricted) {
      throw claudeTerminalBlocked();
    }
  } finally {
    clearTimeout(timer);
    if (terminalOpened === finish) terminalOpened = undefined;
  }
}
function sendFrame(row, c, requestId, content) {
  const sessionId = row.sessionId;
  if (engine === "cc") return { type: "cc_term_input", sessionId, termId: term, requestId, data: content + "\r" };
  if (engine === "cursor") return {
    type: "cursor_send", sessionId, requestId, intentId: requestId, sourceDeviceId: row.sourceDeviceId,
    capabilityRevision: row.capabilityRevision || c.capabilityRevision, cursorProtocolVersion: 2, content,
  };
  return {
    type: usesAgentChannel(engine) ? "gb_prompt" : "cc_send", sessionId, requestId, content,
    ...(engine === "codex" && row.cwd ? { cwd: row.cwd } : {}),
  };
}
// Errors raised before the frame reaches the socket: the message never left
// the phone, so it may be sent again with the same request ID.
const connectionLost = error => /^(Wait for your computer to reconnect|Connection changed before sending)/.test(String(error?.message));
/** Hands one bubble to the computer. Returns false when it did not leave the phone. */
async function transmit(line, c, row) {
  line.state = "sending";
  line.reason = undefined;
  if (engine !== "codex") nativeControl.trackSend(connection, sessionRowIdentity(engine, row), line.id);
  publish();
  const pending = engine === "cc" ? { client: c, row, history,
    assistantIDs: new Set(messages.filter(m => m.role === "assistant").map(m => m.id)) } : undefined;
  if (pending) awaitingClaudeReply = pending;
  try { await c.send(sendFrame(row, c, line.id, line.text)); }
  catch (error) {
    // Going offline marks in-flight bubbles unconfirmed; this one provably was not sent.
    if (messages.includes(line) && ["sending", "unknown"].includes(line.state)) {
      if (connectionLost(error)) line.state = "waiting";
      else { line.state = "failed"; line.reason = "消息没有发出"; }
      publish();
    }
    return false;
  }
  setTimeout(() => {
    if (client === c && same(row, selected) && messages.includes(line) && line.state === "sending") {
      line.state = "unknown";
      publish();
    }
  }, 20000);
  publish();
  if (pending && pending === awaitingClaudeReply) {
    for (const delay of [5000, 20000, 60000]) setTimeout(() => reconcileClaudeReply(pending), delay);
  }
  return true;
}
/** Sends waiting bubbles of the open conversation in order once connected. */
async function flushOutbox() {
  if (flushing || !selected || !client?.canSend) return;
  const c = client, row = selected;
  flushing = true;
  try {
    for (;;) {
      if (client !== c || !same(row, selected) || !c.canSend || restricted) break;
      const line = messages.find(m => m.local && m.state === "waiting");
      if (!line) break;
      if (!(Date.now() - line.at <= WAIT_LIMIT)) {
        line.state = "failed"; line.reason = "等待超过 24 小时，没有发出";
        publish();
        continue;
      }
      // No promise to send it later: the text can go back to the composer.
      if (outside(row)) { line.state = "refused"; publish(); continue; }
      if (sessionCapabilities({ engine, session: row, terminalReady: termReady }).continue.blocksAction) break;
      if (engine === "cc" && !termReady) {
        try { await openClaudeTerminal(c, row); }
        catch (error) {
          if (client === c && same(row, selected) && c.canSend && messages.includes(line) && line.state === "waiting") {
            line.state = "failed"; line.reason = error.message;
            publish();
          }
          break;
        }
      }
      if (!messages.includes(line) || line.state !== "waiting") continue;
      if (!await transmit(line, c, row)) break;
    }
  } finally {
    flushing = false;
  }
}
function outboxRoute(row = selected) {
  return row && engine ? [engine, row.sourceDeviceId, row.sessionId] : undefined;
}
function saveOutbox() {
  const route = outboxRoute();
  if (!route) return;
  const key = JSON.stringify(route);
  const lines = messages.filter(m => m.local && OUTBOX_STATES.has(m.state)).slice(-50)
    .map(({ id, text, state: delivery, at, reason, floor }) => ({ id, text, state: delivery, at, ...(reason ? { reason } : {}),
      ...(Number.isSafeInteger(floor) ? { floor } : {}) }));
  const json = lines.length ? JSON.stringify(lines) : "";
  if (outboxSaved.key === key && outboxSaved.json === json) return;
  try { invoke("outboxWrite", ...route, json); outboxSaved = { key, json }; }
  catch { detail = "未发出的消息没能保存到本机。"; }
}
function loadOutbox(row) {
  const route = outboxRoute(row);
  if (!route) return;
  let saved = [];
  let json = "";
  try { json = invoke("outboxRead", ...route) || ""; saved = JSON.parse(json || "[]"); } catch { saved = []; }
  outboxSaved = { key: JSON.stringify(route), json };
  if (!Array.isArray(saved)) return;
  for (const item of saved) {
    if (!item || typeof item.id !== "string" || typeof item.text !== "string" || !OUTBOX_STATES.has(item.state)
        || messages.some(m => m.id === item.id)) continue;
    // A send interrupted by the restart may or may not have reached the computer.
    const delivery = item.state === "sending" ? "unknown" : item.state;
    messages.push({ id: item.id, role: "user", text: item.text, state: delivery, local: true,
      ...(Number.isFinite(item.at) ? { at: item.at } : {}), ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
      ...(Number.isSafeInteger(item.floor) && item.floor >= -1 ? { floor: item.floor } : {}) });
  }
}
/** A history read replaces the paper: keep local bubbles it does not contain. */
function mergeOutbox(loaded) {
  const result = [...loaded];
  for (const line of messages) {
    if (!line.local || !OUTBOX_STATES.has(line.state) || result.some(m => m.id === line.id)) continue;
    // An unconfirmed send the computer's history now shows did arrive.
    // Codex and Cursor settle bubbles by record instead (codexSettle, cursorSettle).
    if (engine !== "codex" && engine !== "cursor" && ["unknown", "sending"].includes(line.state) && result.some(m => !m.local && ["user", "user_text"].includes(m.role)
        && m.text.trim() === line.text.trim() && (!Number.isFinite(m.at) || !Number.isFinite(line.at) || m.at >= line.at - 120000))) continue;
    result.push(line);
  }
  return result;
}
// Returning to the app or a changed network: confirm the connection is still
// alive instead of trusting a socket that may have died while suspended. A
// probe timeout is retried (8 s, then after 2 s and 5 s) before the socket is
// replaced; it never marks the computer offline by itself. Nothing already
// attempted is sent again: the outbox only sends bubbles still "waiting".
async function reconfirm() {
  const target = client;
  if (!target || reconfirming === target) return;
  reconfirming = target;
  try {
    if (target.resume()) { publish(); return; }
    if (!target.relayConnected) return;
    for (const wait of [0, 2000, 5000]) {
      if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      if (client !== target || backgrounded) return;
      if (await target.probe(8000)) {
        if (target.canSend && selected && !history?.busy) void refresh(false, false, true).catch(() => {});
        // Claude Code: re-read the newest window after the read in flight.
        else if (indexedPaper() && selected) { ccHeal = true; healClaude(); }
        if (isAcpEngine(engine) && selected && history) startDesktopReconcile();
        return;
      }
    }
    if (client === target && !backgrounded) { target.reconnect(); publish(); }
  } finally { if (reconfirming === target) reconfirming = undefined; }
}
globalThis.sessionAction = (name, args) => {
  void act(name, args).catch((error) => {
    emit(name === "create" ? "creationFailed" : "failed", error.message);
  });
};
