import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { createClaudeNotificationTracker } from "../src/claude-notification-tracker.js";
import { createClaudeAdapter } from "../src/engine/claude-adapter.js";
import { NativeControlState } from "../../../../apps/web/src/native-control-state.js";
const user = (text: string, uuid: string) => ({ type: "user", uuid, timestamp: new Date().toISOString(), message: { content: text } });
const terminal = (uuid: string) => [{ type: "assistant", message: { stop_reason: "end_turn" } }, { type: "system", subtype: "turn_duration", uuid }];
describe("Claude dispatched intent to native execution binding", () => {
  it("queued B cannot consume A's native completion, and identical historical text never matches", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cc-notify-"));
    const file = path.join(root, "session.jsonl");
    await fs.writeFile(file, JSON.stringify(user("same", "historical")) + "\n");
    const frames: Array<Record<string, unknown>> = [];
    const tracker = createClaudeNotificationTracker({ findFile: async () => file, emit: frame => frames.push(frame), pollMs: 10 });
    try {
      await tracker.prepare("session", "request-A", "same");
      await tracker.prepare("session", "request-B", "second");
      const append = async (rows: unknown[]) => fs.appendFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
      await append([user("same", "native-A")]);
      expect(await tracker.refresh("session")).toEqual({ requestId: "request-A", turnId: "native-A" });
      await append(terminal("end-A"));
      await expect.poll(() => frames.length).toBe(2);
      expect(frames[1]).toMatchObject({ payload: { requestId: "request-A", turnId: "native-A", outcome: "completed", eventId: "end-A" } });
      await append([user("second", "native-B"), ...terminal("end-B")]);
      await expect.poll(() => frames.length).toBe(4);
      expect(frames[3]).toMatchObject({ payload: { requestId: "request-B", turnId: "native-B", outcome: "completed" } });
    } finally { tracker.stop(); await fs.rm(root, { recursive: true, force: true }); }
  });
  it("SDK user replay binds each exact queued input instead of the latest submitted request", () => {
    const adapter = createClaudeAdapter();
    const io = { write: () => {} };
    adapter.encodeUserTurn("same", "request-A");
    adapter.encodeUserTurn("same", "request-B");
    const first = adapter.translate(user("same", "native-A"), io);
    expect(first).toContainEqual(expect.objectContaining({ kind: "term_turn", payload: expect.objectContaining({ requestId: "request-A", turnId: "native-A" }) }));
    expect(adapter.translate({ type: "control_request", request_id: "control-a", request: { subtype: "can_use_tool", tool_name: "Read", input: {} } }, io)).toContainEqual(expect.objectContaining({ type: "control_request", controlRequestId: "control-a", requestId: "request-A", turnId: "native-A" }));
    expect(adapter.translate({ type: "result", subtype: "success", uuid: "end-A" }, io)).toContainEqual(expect.objectContaining({ kind: "term_turn", payload: expect.objectContaining({ requestId: "request-A", outcome: "completed" }) }));
    adapter.translate(user("same", "native-A"), io); // replay cannot claim B
    expect(adapter.translate(user("same", "native-B"), io)).toContainEqual(expect.objectContaining({ kind: "term_turn", payload: expect.objectContaining({ requestId: "request-B", turnId: "native-B" }) }));
  });
});

it("native observation seeds only the latest turn and follows the next without a phone send", async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'cc-console-')),file=path.join(root,'s.jsonl');
  const rows=[user('old','old'),...terminal('end-old'),user('current','native-current')];
  await fs.writeFile(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  const frames:Record<string,unknown>[]=[];
  const tracker=createClaudeNotificationTracker({findFile:async()=>file,emit:f=>frames.push(f),pollMs:10});
  try {
    await tracker.observe('s');expect(frames).toHaveLength(0); // unfinished history is not running evidence
    await fs.appendFile(file,terminal('current-end').map(r=>JSON.stringify(r)).join('\n')+'\n');
    await tracker.refresh('s');expect(frames.at(-1)).toMatchObject({payload:{outcome:'completed',turnId:'native-current'}});
    await fs.appendFile(file,JSON.stringify(user('next','native-next'))+'\n');await tracker.refresh('s');
    expect(frames.at(-1)).toMatchObject({payload:{running:true,turnId:'native-next'}});
  } finally {tracker.stop();await fs.rm(root,{recursive:true,force:true})}
});

it("emits one result_error for a native API failure without waiting for end_turn", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cc-api-error-"));
  const file = path.join(root, "session.jsonl");
  const rows = [
    user("current", "native-current"),
    { type: "assistant", uuid: "api-error-1", isApiErrorMessage: true, message: { stop_reason: "stop_sequence", content: [{ type: "text", text: "upstream denied" }] } },
    { type: "system", subtype: "turn_duration", uuid: "duration-1" },
  ];
  await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const frames: Record<string, unknown>[] = [];
  const tracker = createClaudeNotificationTracker({ findFile: async () => file, emit: frame => frames.push(frame), pollMs: 10 });
  try {
    await tracker.observe("session");
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: "cc_event", kind: "result_error", payload: { eventId: "api-error-1", requestId: "native:native-current", turnId: "native-current" } });
    await tracker.refresh("session");
    expect(frames).toHaveLength(1);
  } finally {
    tracker.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

const interruptedContents = [
  "[Request interrupted by user]",
  [{ type: "text", text: "[Request interrupted by user for tool use]" }],
  [{ type: "text", text: "[Request interrupted by user]" }, { type: "text", text: "[Request interrupted by user for tool use]" }],
];
it.each(interruptedContents.map(content => ({ content })))("native interrupt content $content cannot manufacture a new working turn or release an uncertain Stop", async ({ content }) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cc-native-interrupt-")); const file = path.join(root, "session.jsonl");
  await fs.writeFile(file, "");
  const state = new NativeControlState(), identity = { engine: "cc" as const, sourceDeviceId: "synthetic-computer", sessionId: "session" };
  state.connectionChanged("synthetic-connection");
  const frames: Record<string, unknown>[] = [];
  const tracker = createClaudeNotificationTracker({ findFile: async () => file, pollMs: 60_000,
    emit: frame => { frames.push(frame); state.observe("synthetic-connection", identity, frame); } });
  const append = (rows: unknown[]) => fs.appendFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  try {
    await tracker.observe("session"); await tracker.prepare("session", "request-A", "Synthetic task");
    await append([user("Synthetic task", "native-A")]); await tracker.refresh("session");
    state.requestStop("synthetic-connection", identity, "stop-A"); state.unconfirmed("synthetic-connection", identity, "stop-A");
    const before = frames.length;
    await append([{ ...user("", "native-interrupt-marker"), message: { content } }]);
    expect(await tracker.refresh("session")).toEqual({ requestId: "request-A", turnId: "native-A" });
    expect(frames).toHaveLength(before);
    expect(state.view(identity)).toMatchObject({ target: "request-A", stopState: "unconfirmed", stopPending: true, stopBlocked: true });
    expect(state.view(identity).previousUnconfirmedStops).toBeUndefined();
    expect(state.view(identity).text).not.toContain("Working");
    state.trackSend("synthetic-connection", identity, "request-B"); await tracker.prepare("session", "request-B", "A genuinely new synthetic task");
    await append([user("A genuinely new synthetic task", "native-B")]); await tracker.refresh("session");
    expect(state.view(identity)).toMatchObject({ target: "request-B", stopPending: false, previousUnconfirmedStops: 1 });
  } finally { tracker.stop(); await fs.rm(root, { recursive: true, force: true }); }
});
it("initial native observation ignores interrupt markers without erasing the preceding native terminal", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cc-interrupt-seed-")); const file = path.join(root, "session.jsonl");
  const rows = [user("Finished task", "native-A"), ...terminal("completed-A"),
    ...interruptedContents.map((content, index) => ({ ...user("", `interrupt-${index}`), message: { content } }))];
  await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const frames: Record<string, unknown>[] = [];
  const tracker = createClaudeNotificationTracker({ findFile: async () => file, emit: frame => frames.push(frame), pollMs: 60_000 });
  try {
    await tracker.observe("session");
    expect(frames).toEqual([{ type: "cc_event", kind: "term_turn", sessionId: "session", payload: { running: false, outcome: "completed", requestId: "native:native-A", turnId: "native-A" } }]);
    const mixed = [{ type: "text", text: "[Request interrupted by user]" }, { type: "text", text: "Now continue with a real user instruction" }];
    await fs.appendFile(file, JSON.stringify({ ...user("", "native-B"), message: { content: mixed } }) + "\n");
    await tracker.refresh("session");
    expect(frames.at(-1)).toMatchObject({ payload: { running: true, turnId: "native-B" } });
    await fs.appendFile(file, JSON.stringify({ ...user("", "tool-result-carrier"), message: { content: [
      { type: "text", text: "[Request interrupted by user]" }, { type: "tool_result", tool_use_id: "synthetic-tool", content: "Interrupted" },
    ] } }) + "\n");
    expect(await tracker.refresh("session")).toEqual({ requestId: "native:native-B", turnId: "native-B" });
    expect(frames).toHaveLength(2);
  } finally { tracker.stop(); await fs.rm(root, { recursive: true, force: true }); }
});
