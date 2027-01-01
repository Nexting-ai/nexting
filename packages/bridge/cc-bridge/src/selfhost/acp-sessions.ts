import { RELAY_UNAVAILABLE, type SessionOwnership } from "../session-ownership.js";
import { client, methods, PROTOCOL_VERSION, type RequestPermissionRequest, type RequestPermissionResponse, type SessionNotification, type SessionUpdate } from "@agentclientprotocol/sdk";
import { isAbsolute } from "node:path";
import { createBoundedNdjsonStream } from "../acp/bounded-stream.js";
import { withoutBridgeTokens } from "../bridge-secrets.js";
import { spawnEngine } from "../engine-spawn.js";
import { resolveCliForLaunch, type CliEngine } from "../cli-paths.js";
import type { AcpEngine } from "./agent-engines.js";
import { AcpFold, legacyTurn, type AcpChange } from "./acp-transcript.js";
import { AcpPermissions } from "./acp-permissions.js";
import { confinedReadFilePreview } from "../file-preview.js";
import { ANTIGRAVITY_ACP_ARGS, AntigravityReplayMirror, antigravityAppRunning, antigravityAppStoreExists, antigravityConversationRevision, type AntigravitySource, type AntigravityStoreOptions } from "../acp/antigravity-stores.js";
import { createAntigravityCompanion, runAntigravityAppTurn, type AntigravityCompanion } from "../acp/antigravity-companion.js";

type Frame = Record<string, unknown>;
/** `store`: which of Antigravity's two conversation stores holds the row. */
type Row = { sessionId: string; cwd: string; title?: string; updatedAt?: string; store?: AntigravitySource };
const maxHistoryBytes = 1024 * 1024;
// A file the phone opens from the paper, read as text inside the conversation's folder.
const maxFileText = 256 * 1024;
// The same resolver the computer launcher reports from (custom path →
// NEXTING_*_BIN → installer directories → PATH), so the program it listed is
// the program that runs. Pi connects through its pi-acp adapter.
export const ACP_PROGRAMS: Record<AcpEngine, CliEngine> = { kimi: "kimi", opencode: "opencode", hermes: "hermes", openclaw: "openclaw", dsh: "dsh", pi: "pi-acp", antigravity: "antigravity" };

type Permission = (params: RequestPermissionRequest, signal: AbortSignal) => RequestPermissionResponse | Promise<RequestPermissionResponse>;
const refuse: Permission = () => ({ outcome: { outcome: "cancelled" } });

function sessionProcess(engine: AcpEngine, update: (value: SessionNotification) => void, permission: Permission = refuse, store?: AntigravitySource) {
  const app = client({ name: "Nexting Agent Control" });
  app.onNotification(methods.client.session.update, ({ params }) => update(params));
  // Only a phone's explicit answer to a live turn's request authorizes a tool
  // (acp-permissions.ts). Catalog and history reads refuse every request.
  app.onRequest(methods.client.session.requestPermission, ({ params, signal }) => permission(params, signal));
  const env = withoutBridgeTokens(process.env);
  if (engine === "antigravity") {
    for (const key of Object.keys(env)) {
      if (key.startsWith("ANTIGRAVITY_")) delete env[key];
    }
  }
  const child = spawnEngine(resolveCliForLaunch(ACP_PROGRAMS[engine]), engine === "pi" ? [] : [...ANTIGRAVITY_ACP_ARGS[store ?? "cli"]], { stdio: "pipe", env });
  child.stderr!.resume();
  const connection = app.connect(createBoundedNdjsonStream(child.stdout!, child.stdin!, {
    protocolError: Error, maxLineBytes: 4 * 1024 * 1024, maxNestingDepth: 64,
  }));
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    // ACP may acknowledge the prompt just before its native transcript is
    // flushed. Let stdin EOF complete the agent's own shutdown first.
    child.stdin?.end();
    if (child.exitCode === null && child.signalCode === null) {
      const term = setTimeout(() => child.kill(), 3000);
      const kill = setTimeout(() => child.kill("SIGKILL"), 6000);
      term.unref(); kill.unref();
      child.once("exit", () => { clearTimeout(term); clearTimeout(kill); });
    }
  }
  child.on("error", () => connection.close());
  const agent = connection.agent;
  const initialize = agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION,
    clientInfo: { name: "nexting-agent-control", version: "1" }, clientCapabilities: {} });
  return { stop, agent, initialize };
}

/** Status lines pi-acp speaks as agent text: its startup prelude and its
 * automatic retry/compaction notices. They are not the model's answer and a
 * later history read does not contain them, so they never enter the records. */
const PI_PRELUDE = /^pi v\d+\.\d+\.\d+[^\n]*\n---\n/;
const PI_RETRY = /^Retrying \(attempt \d+\/\d+, waiting \d+s\)\.\.\.$/;
const PI_STATUS = new Set(["Retry finished, resuming.", "Context nearing limit, running automatic compaction..."]);
export function piStatusText(text: string): "retry" | "status" | undefined {
  if (PI_RETRY.test(text)) return "retry";
  if (PI_STATUS.has(text) || PI_PRELUDE.test(text) || /^Compaction (?:finished|complete|failed)/.test(text)) return "status";
  return undefined;
}
/** Production copy (PiCopy.issue "pi_provider_request_failed"). */
export const ACP_PROVIDER_FAILED_TEXT = "模型请求失败，请在电脑上检查模型配置和登录状态。";

function errorCode(error: unknown): string {
  // Classify upstream errors locally. Their raw detail can contain paths,
  // credentials or conversation text and must never be relayed.
  const detail = error instanceof Error ? error.message + " " + JSON.stringify((error as Error & { data?: unknown }).data ?? "") : "";
  if (/api[ _-]?key|authenticat|credential|sign[ -]?in/i.test(detail)) return "acp_provider_auth_required";
  if (/rate.?limit|quota|billing|credit.balance/i.test(detail)) return "acp_provider_limit";
  if (/session.{0,12}(?:busy|in use)/i.test(detail)) return "acp_session_busy";
  return "acp_turn_unconfirmed";
}

/** `changed`: a session's pending permission request changed (its catalog
 * row carries it). */
export function createAcpSessions(engine: AcpEngine, emit: (frame: Frame) => void, changed: () => void = () => {},
  options: { ownership?: SessionOwnership; turnTimeoutMs?: number; log?: (line: string) => void; companion?: AntigravityCompanion; store?: AntigravityStoreOptions } = {}) {
  const companion = options.companion ?? createAntigravityCompanion();
  // A phone turn's time cap; it also ends a permission request still waiting.
  const turnTimeout = options.turnTimeoutMs ?? 10 * 60_000;
  const processes = new Set<ReturnType<typeof sessionProcess>>();
  const busy = new Set<string>();
  /** How to stop each running turn. */
  const active = new Map<string, () => Promise<void>>();
  const reading = new Map<string, Promise<void>>();
  /** The conversation of a phone turn still running: its records so far (the
   * replayed conversation and the live turn). A phone reopening it reads
   * these instead of being refused while the native session is in use. */
  type LiveTurn = { fold: AcpFold; requestId: string; indexed: boolean; ready: Promise<void>; settle: () => void };
  const liveTurns = new Map<string, LiveTurn>();
  type Process = ReturnType<typeof sessionProcess>;
  type Update = (value: SessionNotification) => void;
  const createdHere = new Set<string>();
  const owns = (id: string) => createdHere.has(id) || options.ownership?.owns(id) === true;
  const fresh = new Map<string, { row: Row; process: Process; listen: (fn: Update, permission: Permission) => void; timer: NodeJS.Timeout }>();
  let rows = new Map<string, Row>();
  let listing: Promise<Row[]> | undefined;
  let catalog: Process | undefined, appCatalog: Process | undefined;
  let appRows: Row[] = [];
  let closed = false;
  async function run<T>(update: (value: SessionNotification) => void, permission: Permission,
    operation: (process: ReturnType<typeof sessionProcess>, caps: Awaited<ReturnType<typeof sessionProcess>["initialize"]>) => Promise<T>, timeout = 30_000) {
    if (closed || processes.size >= 8) throw new Error("acp_busy");
    const process = sessionProcess(engine, update, permission);
    processes.add(process);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([process.initialize.then(caps => operation(process, caps)), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("acp_timeout")), timeout);
      })]);
    } finally {
      clearTimeout(timer); processes.delete(process); process.stop();
    }
  }
  function list(): Promise<Row[]> {
    if (listing) return listing;
    if (closed) return Promise.reject(new Error("acp_closed"));
    // A missing program rejects like every other catalog failure.
    try { catalog ??= sessionProcess(engine, () => {}); } catch (error) { return Promise.reject(error); }
    const owner = catalog;
    async function read(source: Process, store?: AntigravitySource) {
      const init = await source.initialize, agent = source.agent;
      if (!init.agentCapabilities?.sessionCapabilities?.list) throw new Error("acp_list_unavailable");
      const next = new Map<string, Row>(), cursors = new Set<string>();
      let cursor: string | null | undefined;
      do {
        const page = await agent.request(methods.agent.session.list, cursor ? { cursor } : {});
        for (const item of page.sessions) {
          if (typeof item.sessionId === "string" && item.sessionId && typeof item.cwd === "string" && isAbsolute(item.cwd)) {
            next.set(item.sessionId, { sessionId: item.sessionId, cwd: item.cwd, title: item.title ?? undefined, updatedAt: item.updatedAt ?? undefined, ...(store ? { store } : {}) });
          }
        }
        cursor = page.nextCursor;
        if (cursor && cursors.has(cursor)) throw new Error("acp_catalog_invalid");
        if (cursor) cursors.add(cursor);
      } while (cursor && cursors.size < 40 && next.size < 4000);
      return next;
    }
    /** The desktop App's conversations, in its sidebar's order. A failed read
     * keeps the last confirmed ones and never hides the CLI's. */
    async function appPages(): Promise<Row[]> {
      if (engine !== "antigravity" || !antigravityAppStoreExists()) return appRows = [];
      let source: Process | undefined, timer: NodeJS.Timeout | undefined;
      try {
        source = appCatalog ??= sessionProcess(engine, () => {}, refuse, "app");
        appRows = [...(await Promise.race([read(source, "app"), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("acp_catalog_timeout")), 15_000);
        })])).values()];
      } catch { if (appCatalog === source) appCatalog = undefined; source?.stop(); }
      finally { clearTimeout(timer); }
      return appRows;
    }
    async function pages() {
      const [app, own] = await Promise.all([appPages(), read(owner, engine === "antigravity" ? "cli" : undefined)]);
      const next = new Map(app.map(row => [row.sessionId, row] as const));
      for (const [id, row] of own) if (!next.has(id)) next.set(id, row);
      for (const [id, entry] of fresh) if (!next.has(id)) next.set(id, entry.row);
      rows = next;
      return [...rows.values()];
    }
    let timer: NodeJS.Timeout | undefined;
    listing = Promise.race([pages(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("acp_catalog_timeout")), 20000);
    })]).catch(error => {
      if (catalog === owner) catalog = undefined;
      owner.stop();
      throw error;
    }).finally(() => { clearTimeout(timer); listing = undefined; });
    return listing;
  }
  const event = (sessionId: string, kind: string, payload: Frame) => emit({ type: "gb_event", sessionId, kind, payload });
  function historySnapshot(sessionId: string, requestId: string, fold: AcpFold) {
    const page = fold.snapshot(maxHistoryBytes);
    event(sessionId, "history_snapshot", { requestId, turns: page.records.map(record => ({ ...legacyTurn(record), acp: record })),
      startIndex: page.startIndex, outcome: page.omitted ? "partial" : "complete" });
  }
  /** Why the Antigravity App cannot take a request for one of its conversations. */
  const appRefusal = async () => await companion.ready() ? undefined
    : await antigravityAppRunning(options.store) ? "acp_app_in_use" : RELAY_UNAVAILABLE;
  const permissions = new AcpPermissions(event, changed, options.log);
  type PromptOutcome = "accepted" | "unknown" | "retryable";
  type PromptEntry = { at: number; state: "pending" | "accepted" | "unknown"; outcome: Promise<PromptOutcome> };
  const PROMPT_DEDUPE_CAP = 512, PROMPT_DEDUPE_WINDOW_MS = 10 * 60_000;
  const promptDedupe = new Map<string, PromptEntry>();
  const prunePromptDedupe = () => {
    const cutoff = Date.now() - PROMPT_DEDUPE_WINDOW_MS;
    for (const [k, v] of promptDedupe) if (v.state !== "pending" && v.at < cutoff) promptDedupe.delete(k);
  };
  /** A file the phone opens from the paper: text only, confined to the
   * conversation's own folder (never the phone's idea of it). */
  async function readFile(sessionId: string, requestId: string, path: unknown) {
    const row = fresh.get(sessionId)?.row ?? rows.get(sessionId);
    const reply = (fields: Frame) => event(sessionId, "file_result", { requestId, ...fields });
    if (!row) { reply({ title: "", error: "not_found" }); return; }
    if (typeof path !== "string" || !path || path.length > 4096 || path.includes("\u0000")) { reply({ title: "", error: "unsupported" }); return; }
    try {
      const preview = await confinedReadFilePreview({ path, cwd: row.cwd, maxBytes: maxFileText });
      const title = preview.name || "";
      if (preview.error) reply({ title, error: preview.error });
      else if (preview.kind !== "text" || typeof preview.text !== "string") reply({ title, error: "unsupported", ...(preview.family ? { family: preview.family } : {}) });
      else reply({ title, text: preview.text, family: preview.family ?? "text", truncated: preview.truncated === true });
    } catch { reply({ title: "", error: "read_failed" }); }
  }
  async function dispatch(frame: Frame) {
    const id = typeof frame.sessionId === "string" ? frame.sessionId : "", requestId = frame.requestId;
    if (frame.type === "gb_control_response") { permissions.answer(frame); return; }
    if (typeof requestId !== "string" || requestId.length > 256) return;
    if (frame.type === "gb_session_new") {
      try {
        if (typeof frame.cwd !== "string" || !isAbsolute(frame.cwd)) throw new Error("acp_invalid_directory");
        const cwd = frame.cwd;
        if (closed || processes.size >= 8) throw new Error("acp_busy");
        let notify: Update = () => {}, ask: Permission = refuse;
        const process = sessionProcess(engine, update => notify(update), (params, signal) => ask(params, signal));
        processes.add(process);
        let sessionId: string | undefined;
        const expire = () => { if (sessionId) fresh.delete(sessionId); processes.delete(process); process.stop(); };
        const timer = setTimeout(expire, 90_000);
        let created;
        try {
          await process.initialize;
          // The catalog may list the new session before its own answer arrives.
          const existing = new Set(rows.keys());
          created = await process.agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
          if (closed || !processes.has(process) || !created.sessionId?.trim() || existing.has(created.sessionId))
            throw new Error("acp_creation_unconfirmed");
          options.ownership?.created(created.sessionId);
          createdHere.add(created.sessionId);
        } catch (error) { clearTimeout(timer); expire(); throw error; }
        sessionId = created.sessionId;
        const row: Row = { sessionId, cwd, ...(engine === "antigravity" ? { store: "cli" as const } : {}) };
        fresh.set(sessionId, { row, process, timer, listen: (fn, permission) => { notify = fn; ask = permission; } });
        rows.set(sessionId, row);
        event(created.sessionId, "send_receipt", { ok: true, requestId, sessionId: created.sessionId });
      } catch (error) {
        const code = errorCode(error) === "acp_provider_auth_required" ? "acp_provider_auth_required" : "acp_create_unavailable";
        event("", "send_receipt", { requestId, ok: false, error: code });
      }
      return;
    }
    if (frame.type === "gb_session_cancel") {
      const stopTurn = active.get(id);
      if (!stopTurn) { event(id, "send_receipt", { requestId, ok: false, error: "no_active_turn" }); return; }
      // ACP: the client answers its open permission requests as cancelled.
      permissions.cancelSession(id, "stopped");
      try {
        await stopTurn();
        event(id, "send_receipt", { requestId, ok: true });
      } catch { event(id, "send_receipt", { requestId, ok: false, state: "unknown" }); }
      return;
    }
    if (frame.type === "gb_file_read") { await readFile(id, requestId, frame.path); return; }
    const history = frame.type === "gb_history";
    if (!history && frame.type !== "gb_prompt") return;
    let settlePrompt: ((outcome: PromptOutcome) => void) | undefined;
    if (!history && requestId) {
      const sender = typeof frame.e2eSenderDeviceId === "string" && frame.e2eSenderDeviceId ? frame.e2eSenderDeviceId
        : typeof frame.senderDeviceId === "string" && frame.senderDeviceId ? frame.senderDeviceId : "";
      const dedupeKey = `${sender}\0${id}\0${requestId}`;
      prunePromptDedupe();
      while (true) {
        const existing = promptDedupe.get(dedupeKey);
        if (!existing) break;
        const prior = await existing.outcome;
        if (prior === "accepted") { event(id, "send_receipt", { requestId, ok: true, duplicate: true }); return; }
        if (prior === "unknown") { event(id, "send_receipt", { requestId, ok: false, state: "unknown", safeToRetry: false, duplicate: true }); return; }
        if (promptDedupe.get(dedupeKey) === existing) promptDedupe.delete(dedupeKey);
      }
      while (promptDedupe.size >= PROMPT_DEDUPE_CAP) {
        const removable = [...promptDedupe].find(([, v]) => v.state !== "pending")?.[0];
        if (!removable) { event(id, "send_receipt", { requestId, ok: false, error: "acp_session_busy", safeToRetry: true }); return; }
        promptDedupe.delete(removable);
      }
      let resolveOutcome!: (outcome: PromptOutcome) => void;
      const entry: PromptEntry = { at: Date.now(), state: "pending", outcome: new Promise(r => { resolveOutcome = r; }) };
      promptDedupe.set(dedupeKey, entry);
      let settled = false;
      settlePrompt = (next: PromptOutcome) => {
        if (settled) return;
        settled = true;
        if (next === "retryable") { if (promptDedupe.get(dedupeKey) === entry) promptDedupe.delete(dedupeKey); }
        else { entry.state = next; entry.at = Date.now(); }
        resolveOutcome(next);
      };
    }
    // ACP session/load also attaches an execution client. Never call it
    // merely to view a conversation found by session/list. An App conversation
    // is read and run by the open App itself, or not at all.
    if (!rows.has(id)) await listing?.catch(() => {}); // the first listing after a start
    const inApp = rows.get(id)?.store === "app";
    const refusal = inApp ? await appRefusal() : owns(id) ? undefined : RELAY_UNAVAILABLE;
    if (refusal) {
      settlePrompt?.("retryable");
      event(id, history ? "history_snapshot" : "send_receipt", {
        requestId, ok: false, error: refusal,
        ...(history ? { outcome: "unavailable", failure: { code: refusal } } : { safeToRetry: true }),
      });
      return;
    }
    // Opening a row and submitting its first draft can overlap. Wait for
    // that read to release the native session before delivering this prompt.
    if (!history && reading.has(id)) await reading.get(id);
    if (closed) { settlePrompt?.("retryable"); return; }
    const freshSession = fresh.get(id);
    if (history && freshSession) {
      event(id, "history_snapshot", { requestId, turns: [], startIndex: 0, outcome: "complete" });
      return;
    }
    const row = freshSession?.row ?? rows.get(id);
    if (history && row && busy.has(id) && liveTurns.has(id)) {
      // Opened while its turn runs: answer from that turn's records once its
      // conversation is replayed, and say it is still working.
      const turn = liveTurns.get(id)!;
      await Promise.race([turn.ready, new Promise(resolve => setTimeout(resolve, 30_000).unref())]);
      if (turn.indexed && liveTurns.get(id) === turn) {
        historySnapshot(id, requestId, turn.fold);
        event(id, "activity_status", { active: true, requestId: turn.requestId });
        return;
      }
      if (!busy.has(id)) { await dispatch(frame); return; }
    }
    if (!row || busy.has(id)) {
      settlePrompt?.("retryable");
      const error = row ? "acp_session_busy" : "acp_session_not_found";
      event(id, history ? "history_snapshot" : "send_receipt", { requestId, ok: false, outcome: "unavailable", failure: { code: error }, error });
      return;
    }
    if (!history && (typeof frame.content !== "string" || !frame.content.trim() || frame.content.length > 128_000)) {
      settlePrompt?.("retryable");
      event(id, "send_receipt", { requestId, ok: false, error: "acp_invalid_text" }); return;
    }
    busy.add(id);
    let finishRead: (() => void) | undefined;
    if (history) reading.set(id, new Promise(resolve => { finishRead = resolve; }));
    // The conversation folded into records (acp-transcript.ts). A history read
    // returns them; a prompt first replays the conversation so its live
    // records continue at the same positions a later read will give them.
    const fold = new AcpFold();
    // Live records are positioned only when the turn began from the replayed
    // conversation (or a new, empty one). Otherwise the phone gets text only.
    let indexed = Boolean(freshSession);
    let replaying = true, handedOff = false, gotAnswer = false, needsAnswer = false, retried = false;
    let turn: LiveTurn | undefined;
    if (!history) {
      let settle!: () => void;
      const ready = new Promise<void>(resolve => { settle = resolve; });
      turn = { fold, requestId, indexed: false, ready, settle };
      liveTurns.set(id, turn);
    }
    const live = (change: AcpChange) => {
      const record = change.record;
      if (record.kind === "assistant" && record.text?.trim()) gotAnswer = true;
      if (!indexed) {
        // A text-only event, as before structured records.
        if (change.append && ["assistant", "thought"].includes(record.kind) && change.append.text)
          event(id, record.kind === "assistant" ? "text" : "thought", { text: change.append.text });
        return;
      }
      // Older phones read `text` / `entries` and ignore `acp`.
      if (change.append) {
        if (record.kind === "user") return;
        event(id, record.kind === "assistant" ? "text" : "thought", { text: change.append.text,
          acp: { seq: record.seq, kind: record.kind, offset: change.append.offset } });
      } else if (record.kind === "tool") event(id, "tool_call_update", { toolCallId: record.toolCallId, text: legacyTurn(record).text, acp: record });
      else if (record.kind === "plan") event(id, "plan", { entries: record.entries, acp: record });
      else event(id, "acp_record", { acp: record });
    };
    const updateText: Update = ({ sessionId, update }) => {
      if (sessionId !== id) return;
      if (engine === "pi" && !replaying && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        const status = piStatusText(update.content.text);
        if (status === "retry") retried = true;
        if (status) return;
      }
      const change = fold.apply(update, !replaying);
      if (change && !replaying) live(change);
    };
    // A live turn's request waits for the phone; one during the replay or a
    // history read is refused as before.
    const permission: Permission = (params, signal) => {
      if (history || replaying || params?.sessionId !== id) {
        const change = fold.denied(params?.toolCall?.toolCallId);
        if (change && !replaying) live(change);
        return refuse(params, signal);
      }
      return permissions.ask(params, signal, (toolCallId, mark) => {
        const change = fold.permission(toolCallId, mark);
        if (change) live(change);
      });
    };
    /** One turn run by the open App, which also reads out the conversation for the records. */
    const appTurn = async () => {
      const prompt = String(frame.content), mirror = new AntigravityReplayMirror();
      let revision: string | undefined, stopped = false, echoed = false;
      const refresh = async () => {
        const now = antigravityConversationRevision(id);
        if (now !== undefined && now === revision) return;
        const next = mirror.apply(await companion.read(id));
        revision = now;
        // Something earlier was undone on the computer: the phone re-reads when the turn ends.
        if (next.replaced) { indexed = false; return; }
        for (const update of next.updates) {
          const content = update.sessionUpdate === "user_message_chunk" && update.content.type === "text" ? update.content.text : undefined;
          if (!replaying && !echoed && content?.trim() === prompt.trim()) { echoed = true; live(fold.user(prompt, requestId)); }
          else updateText({ sessionId: id, update });
        }
      };
      await refresh();
      replaying = false; indexed = true;
      if (turn) { turn.indexed = true; turn.settle(); }
      active.set(id, async () => { stopped = true; await companion.cancel(id); });
      const asked = new Map<string, AbortController>(), deadline = Date.now() + turnTimeout;
      const outcome = await runAntigravityAppTurn({ companion, id, text: prompt, refresh, stopped: () => closed || Date.now() > deadline,
        accepted: () => { handedOff = true; event(id, "activity_status", { active: true, requestId }); },
        waiting(requests) {
          const now = new Set(requests.map(request => `${request.trajectoryId}:${request.stepIndex}`));
          // Answered on the computer, or over.
          for (const [key, controller] of asked) if (!now.has(key)) { asked.delete(key); controller.abort(); }
          for (const request of requests) {
            const key = `${request.trajectoryId}:${request.stepIndex}`;
            if (request.kind !== "permission" || asked.has(key)) continue;
            const controller = new AbortController(); asked.set(key, controller);
            const title = request.title || request.target;
            void Promise.resolve(permission({ sessionId: id, toolCall: { toolCallId: request.toolCallId, title, rawInput: { [request.action || "request"]: request.target } },
              options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] }, controller.signal))
              .then(async ({ outcome }) => {
                // No answer (stopped or over) leaves the request to the App.
                if (outcome.outcome !== "selected") return;
                await companion.answer(id, request, { allow: outcome.optionId === "once" });
              }).catch(() => { asked.delete(key); });
          }
        } });
      for (const controller of asked.values()) controller.abort();
      if (outcome !== "completed") { handedOff = outcome !== "rejected"; throw new Error("acp_app_turn"); }
      // The App may record the end of its answer a moment after giving it.
      revision = undefined; await refresh().catch(() => {});
      settlePrompt?.("accepted");
      event(id, "send_receipt", { requestId, ok: true });
      event(id, "turn_completed", { requestId, outcome: stopped ? "cancelled" : "end_turn" });
    };
    try {
      if (inApp) {
        if (!history) { await appTurn(); return; }
        for (const update of await companion.read(id)) fold.apply(update);
        historySnapshot(id, requestId, fold);
        return;
      }
      const exchange = async ({ agent }: Process, caps: Awaited<Process["initialize"]>) => {
        const target = { sessionId: id, cwd: row.cwd, mcpServers: [] };
        if (!freshSession) {
          if (caps.agentCapabilities?.loadSession) { await agent.request(methods.agent.session.load, target); indexed = true; }
          else if (!history && caps.agentCapabilities?.sessionCapabilities?.resume) await agent.request(methods.agent.session.resume, target);
          else throw new Error("acp_history_unavailable");
        }
        replaying = false;
        if (turn) { turn.indexed = indexed; turn.settle(); }
        if (history) {
          historySnapshot(id, requestId, fold);
          return;
        }
        // The ACP prompt runs in the exact loaded native session. Never open
        // a replacement session or retry a prompt on a broken connection.
        active.set(id, () => agent.notify(methods.agent.session.cancel, { sessionId: id }));
        handedOff = true;
        event(id, "activity_status", { active: true, requestId });
        const prompt = String(frame.content);
        live(fold.user(prompt, requestId));
        const result = await agent.request(methods.agent.session.prompt, { sessionId: id, prompt: [{ type: "text", text: prompt }] });
        settlePrompt?.("accepted");
        event(id, "send_receipt", { requestId, ok: true });
        if (result.stopReason === "refusal") {
          event(id, "error", { requestId, text: "电脑上的 Agent 拒绝了本次请求。", error: "acp_refused" });
          return;
        }
        needsAnswer = !gotAnswer && result.stopReason === "end_turn";
        if (!needsAnswer) event(id, "turn_completed", { requestId, outcome: result.stopReason });
      };
      if (freshSession) {
        clearTimeout(freshSession.timer); fresh.delete(id);
        freshSession.listen(updateText, permission);
        const timeout = setTimeout(() => freshSession.process.stop(), turnTimeout);
        try { await exchange(freshSession.process, await freshSession.process.initialize); }
        finally { clearTimeout(timeout); processes.delete(freshSession.process); freshSession.process.stop(); }
      } else await run(updateText, permission, exchange, history ? 30_000 : turnTimeout);
      if (needsAnswer) {
        // Some ACP providers finish without emitting a final text chunk.
        // Only recover an answer following this exact input in native history.
        const reread = new AcpFold();
        let answer = "";
        try {
          await run(({ sessionId, update }) => { if (sessionId === id) reread.apply(update); }, refuse, async ({ agent }, caps) => {
            if (caps.agentCapabilities?.loadSession) await agent.request(methods.agent.session.load, { sessionId: id, cwd: row.cwd, mcpServers: [] });
          });
          answer = reread.answerAfter(String(frame.content));
        } catch {
          // A failed history read cannot retract the accepted send or prove
          // that a partially replayed assistant message is complete.
          answer = "";
        }
        // A plain event: the phone re-reads the conversation for its records.
        if (answer.trim()) {
          event(id, "text", { text: answer });
          event(id, "turn_completed", { requestId, outcome: "end_turn" });
        } else if (retried) event(id, "error", { requestId, text: ACP_PROVIDER_FAILED_TEXT, error: "acp_provider_request_failed" });
        else event(id, "error", { requestId, text: "电脑上的 Agent 已结束本轮，但没有返回回复。请在电脑端查看模型连接。", error: "acp_empty_response" });
      }
    } catch (error) {
      if (history) event(id, "history_snapshot", { requestId, outcome: "unavailable", failure: { code: "acp_history_unavailable" } });
      else {
        event(id, "send_receipt", { requestId, ok: false, state: handedOff ? "unknown" : "rejected", safeToRetry: !handedOff, error: errorCode(error) });
        event(id, "activity_status", { active: false, requestId });
      }
    } finally {
      settlePrompt?.(handedOff ? "unknown" : "retryable");
      // A request still open when its turn or process ends is cancelled.
      if (!history) permissions.cancelSession(id, "ended");
      if (turn) { turn.settle(); if (liveTurns.get(id) === turn) liveTurns.delete(id); }
      active.delete(id); busy.delete(id); if (finishRead) { reading.delete(id); finishRead(); } }
  }
  return { list, dispatch, owns, pendingFor: (sessionId: string) => permissions.pendingFor(sessionId), replayPermissions: () => permissions.replay(),
    stop() { closed = true; permissions.stop(); catalog?.stop(); appCatalog?.stop(); for (const entry of fresh.values()) clearTimeout(entry.timer); fresh.clear(); for (const process of processes) process.stop(); } };
}
