/** Lets the phone read and continue a conversation through the open Antigravity App.
 *
 * The App keeps every conversation it has loaded in memory and overwrites what
 * another process adds (`antigravity-stores.ts`), so only the App itself may
 * run its conversations. Google's supported way in is a sidecar: a small
 * program the App starts, and to which it gives a restricted token
 * (https://antigravity.google/docs/sidecars/). `agentapi send-message --as-user`,
 * available only to sidecars, continues a conversation as the user.
 *
 * The bridge writes the sidecar's two files. The App finds them by itself but
 * runs nothing until the person turns Nexting on once, on its Automations page.
 * The bridge never reads the App's own token. */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { antigravityAppStoreExists } from "./antigravity-stores.js";

const SIDECAR = "nexting", VERSION = 2;
const CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sidecarDirectory = (home: string) => path.join(home, ".gemini", "config", "sidecars", SIDECAR);
const socketPath = (home: string) => path.join(home, ".nexting", "antigravity-app", "s.sock");

/** Runs inside the App, with the App's Node. It accepts five fixed requests
 * over a socket only this user can open, and keeps no message text. */
const PROGRAM = String.raw`// Written by Nexting. Changes are replaced.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const env = process.env, file = path.join(os.homedir(), ".nexting", "antigravity-app", "s.sock");
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SERVER = "exa.language_server_pb.LanguageServerService/";
async function call(method, body) {
  const response = await fetch("http://" + env.ANTIGRAVITY_LS_ADDRESS + "/" + method, {
    method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    headers: { "content-type": "application/json", "connect-protocol-version": "1", "x-antigravity-csrf-token": env.ANTIGRAVITY_CSRF_TOKEN },
  });
  if (!response.ok) { await response.body?.cancel(); throw Object.assign(new Error("refused"), { status: response.status }); }
  return response.json();
}
const text = value => typeof value === "string" ? value : "";
function send({ id, text: message }) {
  return new Promise(resolve => {
    let out = "", child;
    // A failed start delivered nothing. After that, only the App's own answer is proof.
    try { child = spawn(env.ANTIGRAVITY_AGENTAPI_EXE || "agentapi", [...(env.ANTIGRAVITY_AGENTAPI_EXE ? ["agentapi"] : []), "send-message", "--as-user", "--", id, message], { stdio: ["ignore", "pipe", "ignore"] }); }
    catch { return resolve({ sent: "no" }); }
    let started = false;
    const timer = setTimeout(() => child.kill(), 20000);
    child.once("spawn", () => { started = true; });
    child.stdout.on("data", part => { if (out.length < 1e6) out += part; });
    child.once("error", () => { clearTimeout(timer); resolve({ sent: started ? "unknown" : "no" }); });
    child.once("close", code => { clearTimeout(timer); resolve({ sent: code === 0 ? "yes" : /code = (?:NotFound|InvalidArgument|PermissionDenied)/.test(out) ? "no" : "unknown" }); });
  });
}
async function look({ id, from }) {
  const [conversation, trajectory] = await Promise.all([
    call("product.v1.ConversationService/GetConversation", { conversationId: id }),
    call(SERVER + "GetCascadeTrajectorySteps", { cascadeId: id, stepOffset: from }),
  ]);
  const inputs = [], waiting = [], steps = trajectory.steps ?? [];
  for (const [offset, step] of steps.entries()) {
    const status = text(step.status).replace("CORTEX_STEP_STATUS_", "");
    if (step.userInput) inputs.push({ index: from + offset, text: text(step.userInput.userResponse), done: status === "DONE" });
    const place = step.metadata?.sourceTrajectoryStepInfo;
    if (status !== "WAITING" || !place?.trajectoryId) continue;
    const tool = step.metadata?.toolCall ?? {}, asked = step.requestedInteraction ?? {}, at = { trajectoryId: place.trajectoryId, stepIndex: place.stepIndex ?? 0, toolCallId: text(tool.id) };
    if (asked.permission) waiting.push({ ...at, kind: "permission", title: text(asked.permission.actionDescription), action: text(asked.permission.resource?.action), target: text(asked.permission.resource?.target), reason: text(asked.permission.reason) });
    else if (asked.askQuestion) waiting.push({ ...at, kind: "question", questions: asked.askQuestion.questions ?? [] });
  }
  return { running: conversation.state?.runState !== "RUN_STATE_IDLE", next: from + steps.length, inputs, waiting };
}
// The conversation in the form ACP agents report one. A step keeps its number,
// so a later read names the same items.
const STATUS = { DONE: "completed", RUNNING: "in_progress", ERROR: "failed", CANCELED: "failed", CLEARED: "failed", INTERRUPTED: "failed", INVALID: "failed" };
async function read({ id }) {
  const updates = [], end = Date.now() + 25000;
  const say = (sessionUpdate, value, messageId) => { if (text(value)) updates.push({ sessionUpdate, ...(messageId ? { messageId } : {}), content: { type: "text", text: value } }); };
  for (let from = 0; ;) {
    const { steps = [] } = await call(SERVER + "GetCascadeTrajectorySteps", { cascadeId: id, stepOffset: from });
    if (!steps.length) return { updates };
    if (Date.now() > end) throw new Error("timeout");
    for (const [offset, step] of steps.entries()) {
      const messageId = "step-" + (from + offset), tool = step.metadata?.toolCall;
      say("user_message_chunk", step.userInput?.userResponse);
      say("agent_thought_chunk", step.plannerResponse?.thinking, messageId);
      say("agent_message_chunk", step.plannerResponse?.response || step.plannerResponse?.modifiedResponse || step.notifyUser?.notificationContent, messageId);
      if (!tool || step.notifyUser) continue;
      let rawInput = {};
      try { rawInput = JSON.parse(tool.argumentsJson, (_, value) => typeof value === "string" ? value.slice(0, 16384) : value); } catch {}
      updates.push({ sessionUpdate: "tool_call", toolCallId: text(tool.id) || messageId, title: text(step.metadata.toolSummary) || text(step.metadata.toolAction) || text(tool.name), rawInput,
        kind: step.runCommand ? "execute" : step.viewFile ? "read" : step.codeAction || step.writeToFile ? "edit" : "other",
        status: STATUS[text(step.status).replace("CORTEX_STEP_STATUS_", "")] ?? "pending" });
    }
    from += steps.length;
  }
}
async function answer({ id, trajectoryId, stepIndex, reply }) {
  // The App fails on an empty interaction, so only two complete shapes pass.
  const permission = typeof reply?.allow === "boolean" ? { allow: reply.allow, ...(reply.allow ? { scope: "PERMISSION_SCOPE_ONCE" } : {}) } : undefined;
  const askQuestion = reply?.cancelled === true ? { cancelled: true } : Array.isArray(reply?.responses) ? { responses: reply.responses } : undefined;
  if (!text(trajectoryId) || !Number.isSafeInteger(stepIndex) || (!permission && !askQuestion)) throw new Error("invalid");
  try {
    await call(SERVER + "HandleCascadeUserInteraction", { cascadeId: id, interaction: { trajectoryId, stepIndex, ...(permission ? { permission } : { askQuestion }) } });
    return { accepted: true };
  } catch (error) { if (error.status) return { accepted: false }; throw error; }
}
const METHODS = { send, look, read, answer, cancel: async ({ id }) => { await call(SERVER + "CancelCascadeInvocation", { cascadeId: id }); return {}; } };

const server = net.createServer(socket => {
  let input = "";
  socket.setEncoding("utf8"); socket.on("error", () => {});
  socket.on("data", async part => {
    input += part;
    if (input.length > 4e6) return socket.destroy();
    if (!input.includes("\n")) return;
    socket.pause();
    let reply;
    try {
      const request = JSON.parse(input);
      if (request.method === "hello") reply = { ok: true, version: Number(env.NEXTING_COMPANION_VERSION) };
      else if (!Object.hasOwn(METHODS, request.method) || !ID.test(request.id)) reply = { ok: false };
      else reply = { ok: true, ...(await METHODS[request.method](request)) };
    } catch { reply = { ok: false }; }
    socket.end(JSON.stringify(reply) + "\n");
  });
});
mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); chmodSync(path.dirname(file), 0o700);
rmSync(file, { force: true });
let own;
const leave = () => { try { if (statSync(file).ino === own) rmSync(file); } catch {} process.exit(); };
server.once("error", () => process.exit(1));
server.listen(file, () => { chmodSync(file, 0o600); own = statSync(file).ino; });
process.once("SIGTERM", leave); process.once("SIGINT", leave);
// If the App crashes nobody stops this process, and an orphan would answer for a dead App.
const parent = process.ppid;
setInterval(() => { if (process.ppid !== parent) leave(); }, 1000);
`;
const MANIFEST = JSON.stringify({
  command: "node", args: ["main.mjs"], restart_policy: "always", display_name: "Nexting",
  description: "Lets your phone read and continue the conversations in this app. Messages you send from the phone appear here.",
  env: { NEXTING_COMPANION_VERSION: String(VERSION) },
}, null, 2) + "\n";

const supported = (platform: NodeJS.Platform) => platform === "darwin" || platform === "linux";
export type AntigravityCompanionOptions = { home?: string; platform?: NodeJS.Platform };

/** Writes or updates the sidecar's files. Returns whether they are in place. */
export function installAntigravityCompanion(options: AntigravityCompanionOptions = {}): boolean {
  const home = options.home ?? os.homedir();
  if (!supported(options.platform ?? process.platform) || !antigravityAppStoreExists({ home })) return false;
  const directory = sidecarDirectory(home);
  try {
    mkdirSync(directory, { recursive: true });
    for (const [name, content] of [["main.mjs", PROGRAM], ["sidecar.json", MANIFEST]] as const) {
      const file = path.join(directory, name);
      let current: string | undefined;
      try { current = readFileSync(file, "utf8"); } catch { /* Not written yet. */ }
      if (current === content) continue;
      const next = `${file}.${process.pid}.tmp`;
      writeFileSync(next, content, { mode: 0o600 }); renameSync(next, file);
    }
    return true;
  } catch { return false; }
}
/** Removes only the two files written above. The App stops the sidecar by itself. */
export function removeAntigravityCompanion(options: AntigravityCompanionOptions = {}): void {
  const directory = sidecarDirectory(options.home ?? os.homedir());
  for (const name of ["sidecar.json", "main.mjs"]) rmSync(path.join(directory, name), { force: true });
}

type Question = { question?: string; options?: Array<{ id?: string; text?: string }>; isMultiSelect?: boolean };
type Place = { trajectoryId: string; stepIndex: number; toolCallId: string };
export type AntigravityAppRequest =
  | Place & { kind: "permission"; title: string; action: string; target: string; reason: string }
  | Place & { kind: "question"; questions: Question[] };
export type AntigravityAppView = {
  /** The App is working on this conversation, whoever asked. */
  running: boolean;
  /** Steps so far: pass it back as `from` to see only later ones. */
  next: number;
  inputs: Array<{ index: number; text: string; done: boolean }>;
  waiting: AntigravityAppRequest[];
};
export type AntigravityAppReply = { allow: boolean } | { responses: unknown[] } | { cancelled: true };
export class AntigravityCompanionError extends Error {
  constructor(readonly code: "antigravity_app_unreachable" | "antigravity_app_refused") { super(code); this.name = "AntigravityCompanionError"; }
}
export type AntigravityCompanion = ReturnType<typeof createAntigravityCompanion>;

export function createAntigravityCompanion(options: AntigravityCompanionOptions = {}) {
  const home = options.home ?? os.homedir();
  function request(body: Record<string, unknown>, timeout: number): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(socketPath(home));
      let input = "";
      const fail = () => { socket.destroy(); reject(new AntigravityCompanionError("antigravity_app_unreachable")); };
      const timer = setTimeout(fail, timeout);
      socket.setEncoding("utf8");
      socket.once("connect", () => socket.write(JSON.stringify(body) + "\n"));
      socket.on("data", part => { input += part; if (input.length > 32 * 1024 * 1024) fail(); });
      socket.once("error", fail);
      socket.once("close", () => {
        clearTimeout(timer);
        try {
          const reply = JSON.parse(input) as Record<string, unknown>;
          if (reply.ok === true) resolve(reply); else reject(new AntigravityCompanionError("antigravity_app_refused"));
        } catch { fail(); }
      });
    });
  }
  const valid = (id: string) => { if (!CONVERSATION_ID.test(id)) throw new AntigravityCompanionError("antigravity_app_refused"); };
  return {
    /** Whether the App is open and Nexting is turned on in it. */
    async ready(): Promise<boolean> {
      if (!supported(options.platform ?? process.platform)) return false;
      try { return (await request({ method: "hello" }, 1_500)).version === VERSION; } catch { return false; }
    },
    /** `no`: certainly not delivered. `unknown`: the App may have it, so it must not be sent again. */
    async send(id: string, text: string): Promise<"yes" | "no" | "unknown"> {
      valid(id);
      try { const { sent } = await request({ method: "send", id, text }, 25_000); return sent === "yes" || sent === "no" ? sent : "unknown"; }
      catch { return "unknown"; }
    },
    async look(id: string, from = 0): Promise<AntigravityAppView> {
      valid(id); return await request({ method: "look", id, from }, 12_000) as unknown as AntigravityAppView;
    },
    /** The whole conversation, as the App has it now. */
    async read(id: string): Promise<SessionUpdate[]> {
      valid(id); return (await request({ method: "read", id }, 30_000)).updates as SessionUpdate[];
    },
    /** False when the App no longer waits for it: answered on the computer, or ended. */
    async answer(id: string, at: Pick<Place, "trajectoryId" | "stepIndex">, reply: AntigravityAppReply): Promise<boolean> {
      valid(id); return (await request({ method: "answer", id, trajectoryId: at.trajectoryId, stepIndex: at.stepIndex, reply }, 12_000)).accepted === true;
    },
    async cancel(id: string): Promise<void> { valid(id); await request({ method: "cancel", id }, 12_000); },
  };
}

export type AntigravityAppTurnOptions = {
  companion: Pick<AntigravityCompanion, "send" | "look">;
  id: string; text: string;
  /** The App has the message. */
  accepted(): void;
  /** Bring the phone's copy up to date. */
  refresh(): Promise<void>;
  /** Everything the App is waiting for right now. */
  waiting(requests: AntigravityAppRequest[]): void;
  stopped(): boolean;
  pollMs?: number;
};
/** One phone message, from handing it to the App until the App has answered it.
 * The App queues it behind a turn already running. `rejected`: certainly not
 * delivered. `unconfirmed`: contact was lost, so its outcome is not known here. */
export async function runAntigravityAppTurn(turn: AntigravityAppTurnOptions): Promise<"completed" | "rejected" | "unconfirmed"> {
  const { companion, id } = turn, pollMs = turn.pollMs ?? 700, text = turn.text.trim();
  let from: number;
  try { from = (await companion.look(id)).next; } catch { return "rejected"; }
  if (turn.stopped()) return "rejected";
  const sent = await companion.send(id, turn.text);
  if (sent === "no") return "rejected";
  if (sent === "yes") turn.accepted();
  let failures = 0, idle = 0;
  while (!turn.stopped()) {
    await new Promise(resolve => setTimeout(resolve, pollMs));
    let view: AntigravityAppView;
    try { view = await companion.look(id, from); failures = 0; }
    catch { if (++failures >= 8) break; continue; }
    turn.waiting(view.waiting);
    await turn.refresh().catch(() => {});
    if (view.running) { idle = 0; continue; }
    idle++;
    const arrived = view.inputs.find(input => input.text.trim() === text);
    // Two quiet looks: between two queued turns the App is briefly idle.
    if (arrived?.done && idle >= 2) return "completed";
    // Idle for a while without it: it never arrived, or was dropped from the queue.
    if (idle >= 15) break;
  }
  return "unconfirmed";
}
