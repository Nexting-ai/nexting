import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";

type Frame = { type: string; [key: string]: any };
type Options = {
  port: number; authToken: string; gatewayUrl: string; gatewayToken: string;
  log: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
};
type Server = {
  start(): Promise<void>;
  stop(): void;
  isDeviceConnected(id: string): boolean;
  listConnectedDevices(): string[];
  sendToDevice(id: string, text: string): Promise<{ ok: boolean }>;
  relayToDevice(id: string, message: string): Promise<{ ok: boolean }>;
  getDeviceTools(id: string): { name: string }[];
  getPluginVersion(): string;
};

async function until<T>(read: () => T | undefined, label: string, timeout = 5_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await delay(10);
  }
  throw new Error("No " + label + " before the test deadline");
}

function send(socket: WebSocket, frame: object) {
  socket.send(JSON.stringify(frame));
}

// Both the source and downstream hosts supply only the constructor. Run the
// same device, HTTP and Gateway RPC contract with isolated directories.
export function serverContract(load: () => Promise<new (opts: Options) => Server>) {
  test("local plugin protocol", { timeout: 60_000 }, async t => {
    const home = mkdtempSync(join(tmpdir(), "local-channel-"));
    const saved = { ...process.env };
    const reset = ["HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "INTERACTIVE_AI_KEY", "AI_API_KEY", "AI_BASE_URL", "INTERACTIVE_AI_BASE_URL"];
    for (const name of reset) delete process.env[name];
    process.env.HOME = process.env.USERPROFILE = home;
    process.env.TEMP = process.env.TMP = process.env.TMPDIR = home;
    const logs: string[] = [];
    const log = (...args: unknown[]) => logs.push(args.join(" "));
    const active = new Set<WebSocket>();
    const calls: Frame[] = [];
    const authToken = randomUUID();
    const gatewayToken = randomUUID();
    const gateway = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    let server: Server | undefined;
    t.after(async () => {
      for (const ws of active) ws.terminate();
      server?.stop();
      for (const ws of gateway.clients) ws.terminate();
      await new Promise<void>(resolve => gateway.close(() => resolve()));
      for (const name of reset) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
      rmSync(home, { recursive: true, force: true });
    });

    await once(gateway, "listening");
    const address = gateway.address();
    assert.ok(address && typeof address === "object");
    let gatewayReady = false;
    let announcedVersion: string | undefined;
    const longReply = "example ".repeat(200);
    let finishFirst: (() => void) | undefined;
    gateway.on("connection", ws => {
      send(ws, { type: "event", event: "connect.challenge", payload: { nonce: randomUUID() } });
      ws.on("message", raw => {
        const frame = JSON.parse(raw.toString());
        const { method, id, params } = frame;
        if (method === "connect") {
          gatewayReady = params.auth?.token === gatewayToken && params.minProtocol <= 4 && params.maxProtocol >= 4;
          announcedVersion = params.client.version;
          send(ws, { type: "res", id, ok: gatewayReady, payload: { features: { methods: ["chat.send"] } } });
          return;
        }
        if (method === "chat.history") {
          send(ws, { type: "res", id, ok: true, payload: { messages: [
            { role: "user", content: "[SYSTEM CONTEXT] sample" },
            { role: "assistant", content: [{ type: "tool_use", name: "timer", input: { minutes: 1 } }] },
          ] } });
          return;
        }
        if (method !== "chat.send") {
          send(ws, { type: "res", id, ok: true, payload: {} });
          return;
        }
        calls.push(frame);
        const content = params.message === "long" ? longReply : "reply " + params.message;
        const event = (state: string, message: unknown) => send(ws, {
          type: "event", event: "chat", payload: { state, message, runId: params.idempotencyKey },
        });
        if (params.message === "hold-until-close") return;
        if (params.message === "pending-first") {
          const runId = randomUUID();
          send(ws, { type: "res", id, ok: true, payload: { runId } });
          finishFirst = () => send(ws, { type: "event", event: "chat",
            payload: { runId, state: "final", message: { content } } });
          return;
        }
        send(ws, { type: "res", id, ok: true, payload: { runId: params.idempotencyKey } });
        if (params.message === "pending-second") {
          send(ws, { type: "event", event: "chat",
            payload: { runId: randomUUID(), state: "final", message: { content: "unrelated" } } });
          const tool = { type: "tool_use", id: "sample-call", name: "clock", input: { field: "sample-private-argument" } };
          send(ws, { type: "event", event: "chat", payload: {
            runId: params.idempotencyKey, state: "delta", deltaText: "draft", message: { content: [tool] },
          } });
          send(ws, { type: "event", event: "chat", payload: {
            runId: params.idempotencyKey, state: "delta", deltaText: "reply ", replace: true, message: { content: [tool] },
          } });
          send(ws, { type: "event", event: "chat", payload: {
            runId: params.idempotencyKey, state: "delta", deltaText: params.message,
          } });
          event("final", null);
          finishFirst!();
          return;
        }
        if (params.message === "stop") { event("aborted", null); return; }
        if (params.message === "empty") { event("final", null); return; }
        event("delta", { content });
        event("final", params.message === "delta" ? null : { content: [{ type: "text", text: content }] });
      });
    });
    let origin = "";
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (url: string | URL, opts?: RequestInit) => {
      if (origin && new URL(String(url)).origin === origin) return realFetch(url, opts);
      return new Response("{}", { status: 503 });
    });
    const Host = await load();
    const opts = { port: 0, authToken, gatewayUrl: "http://127.0.0.1:" + address.port,
      gatewayToken, log: { info: log, warn: log, error: log } };
    assert.throws(() => new Host({ ...opts, authToken: "  " }), /token/i);
    const app = server = new Host(opts);
    await app.start();
    const bound = (app as any).httpServer.address();
    assert.equal(bound.address, "127.0.0.1");
    origin = "http://127.0.0.1:" + bound.port;

    const http = async (path: string, body?: object, token?: string) => {
      const response = await fetch(origin + path, {
        method: body ? "POST" : "GET",
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: body && JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as any };
    };
    async function open() {
      const socket = new WebSocket(origin.replace("http:", "ws:"));
      active.add(socket);
      const frames: Frame[] = [];
      socket.on("message", raw => frames.push(JSON.parse(raw.toString())));
      const closed = once(socket, "close").then(([code]) => { active.delete(socket); return code; });
      await once(socket, "open");
      const take = (type: string, ms?: number) => until(() => {
        const index = frames.findIndex(f => f.type === type);
        if (index >= 0) return frames.splice(index, 1)[0];
      }, type, ms);
      return {
        socket, frames, closed, take,
        send: (frame: object) => send(socket, frame),
        async ping() { send(socket, { type: "ping" }); await take("pong"); },
        async close() { socket.close(); await closed; },
      };
    }
    async function connect(deviceId: string) {
      const client = await open();
      client.send({ type: "auth", deviceId, token: authToken });
      const hello = await client.take("auth_ok");
      assert.equal(hello.deviceId, deviceId);
      assert.ok(!JSON.stringify(hello).includes("provider-key-example"));
      return client;
    }
    const disconnected = (id: string) => until(() => !app.isDeviceConnected(id) && !app.listConnectedDevices().includes(id) || undefined, "disconnect");
    await until(() => gatewayReady && (app as any).gatewayRpc.isReady || undefined, "RPC handshake");

    await t.test("health, CORS, invalid input, control authentication and device replacement", async () => {
      const health = await http("/health");
      assert.equal(health.status, 200);
      assert.equal(health.body.ok, true);
      assert.equal((await http("/nonexistent")).status, 404);
      const options = await fetch(origin + "/push", { method: "OPTIONS" });
      assert.equal(options.status, 204);
      assert.ok(options.headers.get("access-control-allow-methods")?.includes("POST"));
      for (const path of ["/devices", "/version", "/ai-health"]) assert.equal((await http(path)).status, 403);
      for (const path of ["/pinclaw/send", "/message", "/notify", "/push"]) {
        assert.equal((await http(path, { message: "test" }, "invalid")).status, 403);
      }
      assert.equal((await http("/message", {}, authToken)).status, 400);
      for (const path of ["/message", "/notify", "/push"]) {
        assert.equal((await fetch(origin + path, {
          method: "POST", body: "null", headers: { authorization: "Bearer " + authToken },
        })).status, 400);
      }
      const bad = await open();
      bad.socket.send("{");
      assert.match((await bad.take("error")).message, /JSON/);
      for (const request of [{ type: "text", content: "sample" }, { type: "device_tools_register", tools: [] }]) {
        bad.send(request);
        assert.match((await bad.take("error")).message, /authenticated/i);
      }
      bad.send({ type: "auth", deviceId: "invalid", token: "wrong" });
      assert.match((await bad.take("error")).message, /token/i);
      assert.equal(await bad.closed, 4003);
      process.env.AI_API_KEY = "provider-key-example";
      process.env.AI_BASE_URL = "https://provider.invalid";
      const first = await connect("same");
      delete process.env.AI_API_KEY;
      delete process.env.AI_BASE_URL;
      const second = await connect("same");
      assert.equal(await first.closed, 1000);
      await second.ping();
      assert.deepEqual(app.listConnectedDevices(), ["same"]);
      assert.deepEqual((await http("/devices", undefined, authToken)).body.devices, ["same"]);
      await second.close();
      await disconnected("same");
      assert.deepEqual(app.listConnectedDevices(), []);
    });

    await t.test("version, RPC replies, empty retry limit, abort, long text and independent request IDs", async () => {
      const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
      assert.equal(app.getPluginVersion(), manifest.version);
      assert.equal(announcedVersion, manifest.version);
      assert.equal((await http("/version", undefined, authToken)).body.plugin_version, manifest.version);
      const peer = await connect("chat");
      peer.send({ type: "get_history" });
      const history = (await peer.take("history_result")).messages;
      assert.equal(history.length, 1);
      assert.deepEqual(history[0].toolCalls, [{ tool: "timer", status: "completed", params: { minutes: 1 } }]);
      for (const content of ["sample-private-text", "long", "delta"]) {
        const before = calls.length;
        peer.send({ type: "text", content });
        assert.equal((await peer.take("ack")).sound, "notifyArrive");
        const frame = await peer.take("agent_message");
        assert.equal(frame.content, content === "long" ? longReply : "reply " + content);
        assert.equal(frame.proactive, false);
        assert.equal(calls.length, before + 1);
        await peer.take("pipeline_complete");
        assert.ok(!peer.frames.some(f => f.type === "agent_message"));
      }
      const before = calls.length;
      peer.send({ type: "text", content: "/pinclaw status" });
      await peer.take("agent_message");
      assert.equal(calls.length, before);
      const message = (content: string) => ({ deviceId: "chat", content });
      const direct = await http("/message", { ...message("one"), token: authToken });
      assert.equal(direct.status, 200);
      assert.equal(direct.body.content, "reply one");
      assert.equal((await http("/message", message("two"), authToken)).body.content, "reply two");
      assert.match((await http("/message", message("empty"), authToken)).body.error, /empty/i);
      assert.equal(calls.filter(c => c.params.message === "empty").length, 2);
      assert.match((await http("/message", message("stop"), authToken)).body.error, /aborted/i);
      assert.equal(calls.filter(c => c.params.message === "stop").length, 1);
      for (const content of ["first", "second", "third"]) peer.send({ type: "text", content });
      const replies: string[] = [];
      for (let i = 0; i < 3; i++) replies.push((await peer.take("agent_message")).content);
      assert.deepEqual(replies.sort(), ["reply first", "reply second", "reply third"]);
      for (const id of ["chat-a", "chat-b"]) {
        peer.send({ type: "gateway_rpc", method: "chat.send", id, params: { message: id } });
        const result = await peer.take("gateway_rpc_result");
        assert.equal(result.id, id);
        assert.equal(result.payload.content, "reply " + id);
      }
      assert.ok(calls.every(c => c.id && c.params.idempotencyKey));
      assert.equal(new Set(calls.map(c => c.id)).size, calls.length);
      assert.equal(new Set(calls.map(c => c.params.idempotencyKey)).size, calls.length);
      await peer.close();
      await disconnected("chat");
    });

    await t.test("attachment sets are complete or rejected before the gateway sees a message", async () => {
      const peer = await connect("media");
      const inline = { mediaType: "text/plain", filename: "sample-note.txt", data: "YWJj" };
      const folders = () => readdirSync(home).filter(name => name.startsWith("pinclaw-media-")).sort();
      const initial = folders();
      const before = calls.length;
      peer.send({ type: "media_message", attachments: [
        inline, { mediaType: "image/png", filename: "image.png", url: "https://unconfigured.example.org/image" },
      ] });
      assert.match((await peer.take("error")).message, /attachments/);
      assert.equal(calls.length, before);
      assert.deepEqual(folders(), initial);
      peer.send({ type: "media_message", attachments: [inline], text: "caption" });
      await peer.take("agent_message");
      await peer.take("pipeline_complete");
      const message = calls[before].params.message;
      assert.match(message, /^MEDIA:.*\.txt\ncaption$/);
      assert.equal(readFileSync(message.split("\n")[0].slice(6), "utf8"), "abc");
      await peer.close();
    });

    await t.test("gateway replies stay on the right device even when the second finishes first", async () => {
      const first = await connect("device-1");
      const second = await connect("device-2");
      first.send({ type: "text", content: "pending-first" });
      await until(() => finishFirst, "first request");
      second.send({ type: "text", content: "pending-second" });
      const left = await first.take("agent_message");
      const right = await second.take("agent_message");
      assert.equal((await second.take("tool_event")).tool, "clock");
      assert.ok(![...first.frames, ...second.frames].some(frame => frame.type === "tool_event"));
      await first.close();
      await second.close();
      assert.equal(left.content, "reply pending-first");
      assert.equal(right.content, "reply pending-second");
    });

    await t.test("proactive messages stay addressed across disconnect and reconnect", async () => {
      const a = await connect("alpha");
      const b = await connect("beta");
      assert.equal((await app.sendToDevice("alpha", "direct")).ok, true);
      const direct = await a.take("agent_message");
      assert.equal(direct.content, "direct");
      assert.equal(direct.proactive, true);
      a.send({ type: "text", content: "addressed-reply" });
      assert.equal((await a.take("agent_message")).content, "reply addressed-reply");
      a.send({ type: "gateway_rpc", id: "owned", method: "chat.send", params: { message: "rpc-owned" } });
      assert.equal((await a.take("gateway_rpc_result")).payload.content, "reply rpc-owned");
      await a.take("pipeline_complete");
      await b.ping();
      assert.ok(!b.frames.some(frame => ["agent_message", "pipeline_status", "pipeline_complete", "tool_event"].includes(frame.type)));
      const push = { deviceId: "alpha", text: "direct-push" };
      const notify = { deviceId: "alpha", message: "direct-notify" };
      assert.equal((await http("/push", push, authToken)).body.ok, true);
      assert.equal((await a.take("agent_message")).content, push.text);
      assert.equal((await http("/notify", notify, authToken)).body.ok, true);
      assert.equal((await a.take("agent_message")).content, notify.message);
      await a.close();
      await disconnected("alpha");
      assert.equal((await app.sendToDevice("alpha", "offline")).ok, false);
      assert.equal((await app.relayToDevice("alpha", "offline")).ok, false);
      for (const result of [await http("/push", push, authToken), await http("/notify", notify, authToken)]) {
        assert.equal(result.status, 200);
        assert.equal(result.body.ok, false);
        assert.ok(!result.body.queued);
      }
      // There is no durable queue in this protocol. Reconnect must not replay a rejected send.
      for (let i = 0; i < 110; i++) assert.equal((await app.sendToDevice("alpha", "offline")).ok, false);
      const again = await connect("alpha");
      await again.ping();
      await b.ping();
      for (const peer of [again, b]) assert.ok(!peer.frames.some(f => f.type === "agent_message"));
      assert.equal((await app.sendToDevice("alpha", "reconnected")).ok, true);
      assert.equal((await again.take("agent_message")).content, "reconnected");
      await again.close();
      await b.close();
      await disconnected("alpha");
      await disconnected("beta");
      assert.deepEqual(await app.sendToDevice("alpha", "none"), { ok: false });
    });

    await t.test("registered tool calls, replies, disconnect cleanup and deadlines stay scoped", async () => {
      const a = await connect("tool-a");
      const b = await connect("tool-b");
      const register = async (peer: typeof a, name: string) => {
        peer.send({ type: "device_tools_register", tools: [{ name, description: "Sample", parameters: {} }] });
        assert.deepEqual((await peer.take("device_tools_registered")).registeredTools, [name]);
      };
      const manager = (app as any).deviceManager;
      const call = (name = "current") => manager.callDeviceTool("tool-a", name, { input: "sample-private-argument" });
      await register(a, "old");
      await register(a, "current");
      assert.deepEqual(app.getDeviceTools("tool-a").map(tool => tool.name), ["current"]);
      await assert.rejects(call("old"), /not registered/i);
      const first = call();
      const request = await a.take("tool_call");
      assert.equal(request.tool, "current");
      assert.equal(request.params.input, "sample-private-argument");
      const result = { type: "tool_result", callId: request.callId, success: true };
      b.send({ ...result, result: "other" });
      await b.ping();
      await b.close();
      await disconnected("tool-b");
      a.send({ ...result, result: "expected" });
      assert.equal((await first).result, "expected");
      const failed = call();
      const second = await a.take("tool_call");
      a.send({ type: "tool_result", callId: second.callId, success: false, error: "declined" });
      assert.equal((await failed).error, "declined");
      const pending = assert.rejects(call(), /disconnect/i);
      await a.take("tool_call");
      const next = await connect("tool-a");
      await pending;
      await register(next, "current");
      const unauthenticated = await open();
      const timedOut = assert.rejects(call(), /timeout/i);
      await next.take("tool_call");
      assert.match((await unauthenticated.take("error", 15_000)).message, /auth timeout/i);
      assert.equal(await unauthenticated.closed, 4001);
      await timedOut;
      await next.close();
      await disconnected("tool-a");
      await until(() => app.getDeviceTools("tool-a").length === 0 || undefined, "tool cleanup");
      await assert.rejects(call(), /not connected/i);
    });
    await t.test("closing a gateway settles incomplete requests without attaching to a later connection", async () => {
      const rpc = (app as any).gatewayRpc;
      const pending = assert.rejects(rpc.chatSend("main", "hold-until-close"), /disconnected/i);
      await until(() => calls.some(c => c.params.message === "hold-until-close") || undefined, "gateway request");
      rpc.close();
      await pending;
      await assert.rejects(rpc.chatSend("main", "while offline"), /not connected/i);
    });

    for (const value of [authToken, gatewayToken, "sample-private-text", "sample-private-argument", "direct-push", "direct-notify", "device-1", "device-2", home]) {
      assert.ok(!logs.join("").includes(value), "Application logs must not include credentials or payloads");
    }
  });
}
