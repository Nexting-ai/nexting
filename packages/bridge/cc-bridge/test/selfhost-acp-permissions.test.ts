import { sessionOwnership } from "../src/session-ownership.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { AcpPermissions, type AcpPermissionMark } from "../src/selfhost/acp-permissions.js";
import { createAcpSessions } from "../src/selfhost/acp-sessions.js";

type U = Record<string, unknown>;
const OPTIONS = [
  { optionId: "once", name: "Allow once", kind: "allow_once" },
  { optionId: "always", name: "Always allow", kind: "allow_always" },
  { optionId: "no", name: "Reject", kind: "reject_once" },
];
const request = (toolCallId = "t1", options: unknown[] = OPTIONS, sessionId = "s1") => ({ sessionId, options,
  toolCall: { toolCallId, title: "Run rm -rf build", kind: "execute", rawInput: { command: "rm -rf build" }, locations: [{ path: "/w/build" }] } }) as never;

function harness() {
  const events: Array<[string, string, U]> = [], marks: Array<[string, AcpPermissionMark]> = [], logs: string[] = [];
  let changes = 0;
  const permissions = new AcpPermissions((sessionId, kind, payload) => events.push([sessionId, kind, payload]), () => { changes++; }, line => logs.push(line));
  const mark = (toolCallId: string, value: AcpPermissionMark) => marks.push([toolCallId, value]);
  const of = (kind: string) => events.filter(([, k]) => k === kind).map(([, , p]) => p);
  return { permissions, events, marks, logs, mark, of, changes: () => changes };
}

test("a request waits for the phone; its approval answers the agent with the chosen option, once", async () => {
  const h = harness();
  const answer = h.permissions.ask(request(), undefined, h.mark);
  const shown = h.of("control_request")[0]!;
  expect(shown.promptId).toMatch(/^acp-/);
  expect(shown.title).toBe("Run rm -rf build");
  expect(shown.payload).toMatchObject({ options: OPTIONS, toolCall: { toolCallId: "t1", kind: "execute", rawInput: { command: "rm -rf build" }, locations: [{ path: "/w/build" }] } });
  expect(h.permissions.pendingFor("s1")).toEqual({ pendingPromptId: shown.promptId, pendingPromptTitle: "Run rm -rf build" });
  expect(h.marks).toEqual([["t1", { state: "pending" }]]);
  expect(h.logs.join("\n")).not.toContain("rm -rf");

  // A choice that disagrees with the decision, or an unknown option, keeps the card.
  h.permissions.answer({ sessionId: "s1", promptId: shown.promptId, allow: true, payload: { optionId: "no" } });
  h.permissions.answer({ sessionId: "s1", promptId: shown.promptId, allow: true, payload: { optionId: "other" } });
  h.permissions.answer({ sessionId: "s1", promptId: shown.promptId, allow: true });
  expect(h.of("control_resolved")).toEqual([0, 1, 2].map(() => ({ promptId: shown.promptId, ok: false, reason: "no_matching_option" })));
  expect(h.permissions.pendingFor("s1")).toBeDefined();

  h.permissions.answer({ sessionId: "s1", promptId: shown.promptId, allow: true, payload: { optionId: "always" } });
  await expect(answer).resolves.toEqual({ outcome: { outcome: "selected", optionId: "always" } });
  expect(h.of("control_resolved").at(-1)).toEqual({ promptId: shown.promptId, ok: true });
  expect(h.marks.at(-1)).toEqual(["t1", { state: "allowed" }]);
  expect(h.permissions.pendingFor("s1")).toBeUndefined();

  // A repeated or late answer never reaches the agent again.
  h.permissions.answer({ sessionId: "s1", promptId: shown.promptId, allow: false });
  h.permissions.answer({ sessionId: "s1", promptId: "acp-unknown", allow: true, payload: { optionId: "once" } });
  expect(h.of("control_resolved").slice(-2)).toEqual([
    { promptId: shown.promptId, ok: true, alreadyAnswered: true }, { promptId: "acp-unknown", ok: true, reason: "stale" }]);
  expect(h.marks.length).toBe(2);
});

test("a refusal picks the agent's reject option, or cancels when it offers none", async () => {
  const h = harness();
  const first = h.permissions.ask(request(), undefined, h.mark);
  h.permissions.answer({ sessionId: "s1", promptId: h.of("control_request")[0]!.promptId, allow: false });
  await expect(first).resolves.toEqual({ outcome: { outcome: "selected", optionId: "no" } });
  expect(h.marks.at(-1)).toEqual(["t1", { state: "denied", reason: "rejected" }]);
  const second = h.permissions.ask(request("t2", [OPTIONS[0]]), undefined, h.mark);
  h.permissions.answer({ sessionId: "s1", promptId: h.of("control_request")[1]!.promptId, allow: false });
  await expect(second).resolves.toEqual({ outcome: { outcome: "cancelled" } });
  expect(h.of("control_resolved").map(p => p.reason)).toEqual(["rejected", "rejected"]);
});

test("requests the phone cannot approve are refused at once", async () => {
  const h = harness();
  for (const options of [[], [OPTIONS[2]], [{ optionId: "x", kind: "future_kind" }], [OPTIONS[0], { ...OPTIONS[1], optionId: "once" }]])
    await expect(h.permissions.ask(request("t", options), undefined, h.mark)).resolves.toEqual({ outcome: { outcome: "cancelled" } });
  const aborted = new AbortController(); aborted.abort();
  await expect(h.permissions.ask(request(), aborted.signal, h.mark)).resolves.toEqual({ outcome: { outcome: "cancelled" } });
  expect(h.of("control_request")).toEqual([]);
  expect(h.marks.every(([, mark]) => mark.state === "denied" && mark.reason === "unavailable")).toBe(true);
});

test("a stop, the end of the agent's connection and shutdown end the request; nothing else does", async () => {
  const h = harness();
  const stopped = h.permissions.ask(request("b"), undefined, h.mark);
  expect(h.logs).toContain("acp_permission_waiting pending=1");
  h.permissions.cancelSession("s1", "stopped");
  await expect(stopped).resolves.toEqual({ outcome: { outcome: "cancelled" } });

  const connection = new AbortController();
  const closed = h.permissions.ask(request("c"), connection.signal, h.mark);
  connection.abort();
  await expect(closed).resolves.toEqual({ outcome: { outcome: "cancelled" } });

  const other = h.permissions.ask(request("d", OPTIONS, "s2"), undefined, h.mark);
  h.permissions.stop();
  await expect(other).resolves.toEqual({ outcome: { outcome: "cancelled" } });
  expect(h.of("control_resolved").map(p => p.reason)).toEqual(["stopped", "ended", "ended"]);
  expect(h.marks.filter(([, m]) => m.state === "denied").map(([id, m]) => [id, (m as { reason: string }).reason]))
    .toEqual([["b", "stopped"], ["c", "ended"], ["d", "ended"]]);
});

test("parallel requests of one session are shown one at a time", async () => {
  const h = harness();
  const first = h.permissions.ask(request("a"), undefined, h.mark);
  const second = h.permissions.ask(request("b"), undefined, h.mark);
  expect(h.of("control_request").length).toBe(1);
  const [one] = h.of("control_request");
  // The queued request cannot be answered before it is shown.
  h.permissions.answer({ sessionId: "s1", promptId: "acp-guess", allow: true, payload: { optionId: "once" } });
  h.permissions.answer({ sessionId: "s1", promptId: one!.promptId, allow: true, payload: { optionId: "once" } });
  await first;
  const two = h.of("control_request")[1]!;
  expect(two.promptId).not.toBe(one!.promptId);
  expect(h.permissions.pendingFor("s1")?.pendingPromptId).toBe(two.promptId);
  h.permissions.replay();
  expect(h.of("control_request").length).toBe(3);
  h.permissions.cancelSession("s1", "ended");
  await expect(second).resolves.toEqual({ outcome: { outcome: "cancelled" } });
});

test("large inputs travel shortened", () => {
  const h = harness();
  void h.permissions.ask({ sessionId: "s1", options: OPTIONS, toolCall: { toolCallId: "w", title: "Write", rawInput: { content: "x".repeat(40_000) } } } as never, undefined, h.mark);
  const input = ((h.of("control_request")[0]!.payload as U).toolCall as U).rawInput;
  expect(typeof input).toBe("string");
  expect((input as string).length).toBeLessThan(17_000);
  h.permissions.stop();
});

// A synthetic ACP agent whose prompt asks permission for one tool and reports
// what the client answered. FAKE_ACP_MODE=exit makes it die while waiting.
const AGENT = String.raw`#!/usr/bin/env node
let buf = ""; let next = 1000; const waiting = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const note = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } });
process.stdin.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) handle(JSON.parse(line)); } });
async function handle(m) {
  if (m.id !== undefined && !m.method) { waiting.get(m.id)?.(m.result); return; }
  const reply = (result) => send({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } });
  if (m.method === "session/list") return reply({ sessions: [{ sessionId: "s1", cwd: process.env.FAKE_ACP_CWD, title: "Synthetic" }] });
  if (m.method === "session/load") return reply({});
  if (m.method === "session/cancel") return;
  if (m.method === "session/prompt") {
    note({ sessionUpdate: "tool_call", toolCallId: "call-1", title: "Run rm -rf build", kind: "execute", status: "pending", rawInput: { command: "rm -rf build" } });
    const id = next++;
    const answer = await new Promise(r => { waiting.set(id, r); send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: "s1",
      toolCall: { toolCallId: "call-1", title: "Run rm -rf build" },
      options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "no", name: "Reject", kind: "reject_once" }] } });
      if (process.env.FAKE_ACP_MODE === "exit") setTimeout(() => process.exit(3), 100); });
    const outcome = answer.outcome.outcome === "selected" ? answer.outcome.optionId : "cancelled";
    note({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: outcome === "once" || outcome === "always" ? "completed" : "failed" });
    note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "outcome:" + outcome } });
    return reply({ stopReason: outcome === "cancelled" ? "cancelled" : "end_turn" });
  }
  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unknown" } });
}
`;

let root: string;
const saved = { ...process.env };
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-permission-"));
  const agent = path.join(root, "fake-kimi");
  fs.writeFileSync(agent, AGENT, { mode: 0o755 });
  fs.mkdirSync(path.join(root, "work"));
  process.env.NEXTING_KIMI_BIN = agent;
  process.env.FAKE_ACP_CWD = path.join(root, "work");
});
afterEach(() => { process.env = { ...saved }; fs.rmSync(root, { recursive: true, force: true }); });

async function until(check: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error("timeout"); await new Promise(r => setTimeout(r, 20)); }
}
function live(turnTimeoutMs?: number) {
  const frames: U[] = [];
  let changes = 0;
  const ownership = sessionOwnership("kimi", "test", "test", root);
  ownership.created("s1");
  const sessions = createAcpSessions("kimi", frame => frames.push(frame), () => { changes++; }, { ownership, turnTimeoutMs, log: () => {} });
  const of = (kind: string) => frames.filter(f => f.kind === kind).map(f => f.payload as U);
  const tool = () => of("tool_call_update").map(p => p.acp as U).filter(r => r.toolCallId === "call-1");
  return { sessions, frames, of, tool, changes: () => changes };
}

for (const [choice, allow, optionId, status, permission] of [
  ["approve once", true, "once", "completed", undefined], ["approve always", true, "always", "completed", undefined],
  ["reject", false, undefined, "failed", "denied"],
] as const) test(`end to end: ${choice} reaches the agent as its own option`, async () => {
  const f = live();
  try {
    await f.sessions.list();
    const turn = f.sessions.dispatch({ type: "gb_prompt", sessionId: "s1", requestId: "p1", content: "clean" });
    await until(() => f.of("control_request").length > 0);
    const shown = f.of("control_request")[0]!;
    expect(f.sessions.pendingFor("s1")?.pendingPromptId).toBe(shown.promptId);
    expect(f.tool().at(-1)).toMatchObject({ permission: "pending" });
    await f.sessions.dispatch({ type: "gb_control_response", sessionId: "s1", promptId: shown.promptId, allow, ...(optionId ? { payload: { optionId } } : {}) });
    await turn;
    expect(f.of("text").map(p => p.text).join("")).toBe("outcome:" + (optionId ?? "no"));
    expect(f.tool().at(-1)).toMatchObject({ status });
    expect(f.tool().at(-1)!.permission).toBe(permission);
    expect(f.of("control_resolved")).toEqual([{ promptId: shown.promptId, ok: true, ...(allow ? {} : { reason: "rejected" }) }]);
    expect(f.sessions.pendingFor("s1")).toBeUndefined();
    expect(f.changes()).toBeGreaterThanOrEqual(2);
    // The same answer again is refused without reaching the agent.
    await f.sessions.dispatch({ type: "gb_control_response", sessionId: "s1", promptId: shown.promptId, allow: true, payload: { optionId: "once" } });
    expect(f.of("control_resolved").at(-1)).toEqual({ promptId: shown.promptId, ok: true, alreadyAnswered: true });
  } finally { f.sessions.stop(); }
}, 30_000);

test("end to end: stopping the turn cancels its waiting request", async () => {
  const f = live();
  try {
    await f.sessions.list();
    const turn = f.sessions.dispatch({ type: "gb_prompt", sessionId: "s1", requestId: "p1", content: "clean" });
    await until(() => f.of("control_request").length > 0);
    await f.sessions.dispatch({ type: "gb_session_cancel", sessionId: "s1", requestId: "c1" });
    await turn;
    expect(f.of("text").map(p => p.text).join("")).toBe("outcome:cancelled");
    expect(f.of("control_resolved").map(p => p.reason)).toEqual(["stopped"]);
    expect(f.tool().at(-1)).toMatchObject({ permission: "denied", permissionReason: "stopped" });
    expect(f.of("send_receipt").find(p => p.requestId === "c1")).toMatchObject({ ok: true });
  } finally { f.sessions.stop(); }
}, 30_000);

test("end to end: an unanswered request waits until the turn's own time cap ends it", async () => {
  const f = live(1500);
  try {
    await f.sessions.list();
    const turn = f.sessions.dispatch({ type: "gb_prompt", sessionId: "s1", requestId: "p1", content: "clean" });
    await until(() => f.of("control_request").length > 0);
    await turn;
    expect(f.of("control_resolved").map(p => p.reason)).toEqual(["ended"]);
    expect(f.tool().at(-1)).toMatchObject({ permission: "denied", permissionReason: "ended" });
    expect(f.of("send_receipt").at(-1)).toMatchObject({ requestId: "p1", ok: false });
    expect(f.sessions.pendingFor("s1")).toBeUndefined();
  } finally { f.sessions.stop(); }
}, 30_000);

test("end to end: the agent exiting while it waits ends the request and the turn", async () => {
  process.env.FAKE_ACP_MODE = "exit";
  const f = live();
  try {
    await f.sessions.list();
    await f.sessions.dispatch({ type: "gb_prompt", sessionId: "s1", requestId: "p1", content: "clean" });
    expect(f.of("control_resolved").map(p => p.reason)).toEqual(["ended"]);
    expect(f.tool().at(-1)).toMatchObject({ permission: "denied", permissionReason: "ended" });
    expect(f.of("send_receipt").at(-1)).toMatchObject({ requestId: "p1", ok: false });
    expect(f.sessions.pendingFor("s1")).toBeUndefined();
    // An answer arriving afterwards is stale.
    const promptId = f.of("control_request")[0]!.promptId;
    await f.sessions.dispatch({ type: "gb_control_response", sessionId: "s1", promptId, allow: true, payload: { optionId: "once" } });
    expect(f.of("control_resolved").at(-1)).toMatchObject({ promptId, ok: true, alreadyAnswered: true });
  } finally { f.sessions.stop(); }
}, 30_000);
