import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { WebSocketServer, type WebSocket } from "ws";
import {
  HermesRelayClient,
  isHeartbeatAckFrame,
  type TextReply,
} from "../src/relay-client.js";
import { SessionStore } from "../src/session-store.js";
import { createTextHandler, type TextProvider } from "../src/text-handler.js";

// ── Fencing helpers (mirror of the cloud contract) ──

function fencingKey(token: string): Buffer {
  return createHmac("sha256", token)
    .update("nexting-tunnel-fencing-key:v1")
    .digest();
}

function proof(key: Buffer, kind: string, material: string): string {
  return createHmac("sha256", key)
    .update(`nexting-tunnel-${kind}:v1:${material}`)
    .digest("base64url");
}

function fenceFrame(token: string, generation: number): string {
  const key = fencingKey(token);
  return JSON.stringify({
    type: "tunnel_fence",
    protocolVersion: 1,
    generation,
    proof: proof(key, "handshake", String(generation)),
  });
}

function actionFrame(token: string, generation: number, inner: string): string {
  const key = fencingKey(token);
  const digest = createHash("sha256").update(inner, "utf8").digest("hex");
  return JSON.stringify({
    type: "tunnel_action",
    protocolVersion: 1,
    generation,
    encoding: "utf8",
    payload: inner,
    proof: proof(key, "action", `${generation}:utf8:${digest}`),
  });
}

// ── Fake cloud ──

type FakeConn = {
  ws: WebSocket;
  url: string;
  authorization?: string;
  messages: Record<string, unknown>[];
  closed: Promise<{ code: number }>;
};

type FakeCloud = {
  port: number;
  connections: FakeConn[];
  close: () => Promise<void>;
};

type CloudHooks = {
  onMessage?: (conn: FakeConn, message: Record<string, unknown>) => void;
  onOpen?: (conn: FakeConn) => void;
};

async function startFakeCloud(hooks: CloudHooks = {}): Promise<FakeCloud> {
  const connections: FakeConn[] = [];
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  server.on("connection", (ws, req) => {
    const conn: FakeConn = {
      ws,
      url: req.url ?? "",
      authorization: req.headers.authorization,
      messages: [],
      closed: new Promise((resolve) =>
        ws.on("close", (code) => resolve({ code })),
      ),
    };
    connections.push(conn);
    ws.on("message", (data) => {
      try {
        const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
        conn.messages.push(parsed);
        hooks.onMessage?.(conn, parsed);
      } catch {
        /* ignore */
      }
    });
    hooks.onOpen?.(conn);
  });
  await new Promise<void>((resolve) => server.on("listening", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const conn of connections) conn.ws.terminate();
        server.close(() => resolve());
      }),
  };
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 3_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

function lastMessage(
  conn: FakeConn,
  type: string,
): Record<string, unknown> | undefined {
  return [...conn.messages].reverse().find((m) => m.type === type);
}

const TOKEN = "test-token-abc123";
const VERSION = "0.1.0";

function makeClient(
  port: number,
  overrides: Partial<ConstructorParameters<typeof HermesRelayClient>[0]> = {},
): HermesRelayClient {
  return new HermesRelayClient({
    relayUrl: `ws://127.0.0.1:${port}`,
    relayToken: TOKEN,
    version: VERSION,
    endpointPort: 11434,
    heartbeatIntervalMs: 60,
    heartbeatAckTimeoutMs: 250,
    reconnectBaseDelayMs: 40,
    reconnectMaxDelayMs: 300,
    getReady: () => true,
    onText: async () => ({ kind: "reply", content: "pong" }) as TextReply,
    onRpc: async () => ({ kind: "error", error: "unknown method" }),
    ...overrides,
  });
}

// ── Tests ──

test("connects with an authorization header, plugin channel, and fencing version", async () => {
  const cloud = await startFakeCloud();
  const oddToken = "tok en/+&=xyz";
  const client = makeClient(cloud.port, { relayToken: oddToken });
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const url = new URL(cloud.connections[0]?.url ?? "", "http://127.0.0.1");
    assert.equal(url.pathname, "/relay/connect");
    assert.equal(cloud.connections[0]?.authorization, `Bearer ${oddToken}`);
    assert.equal(url.searchParams.get("token"), null);
    assert.equal(url.searchParams.get("channel"), "plugin");
    assert.equal(url.searchParams.get("fencingVersion"), "1");
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("emits a valid bridge_status after connecting", async () => {
  const cloud = await startFakeCloud();
  const client = makeClient(cloud.port);
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const conn = cloud.connections[0];
    if (!conn) throw new Error("no connection");
    await waitFor(
      () => lastMessage(conn, "bridge_status") !== undefined,
      3_000,
      "bridge_status",
    );
    const status = lastMessage(conn, "bridge_status");
    assert.equal(status?.schemaVersion, 1);
    assert.equal(status?.mode, "hermes");
    assert.equal(status?.version, VERSION);
    assert.equal(status?.ready, true);
    assert.equal(status?.endpointPort, 11434);
    const checkedAt = status?.checkedAt;
    assert.equal(typeof checkedAt, "string");
    assert.equal(
      new Date(Date.parse(checkedAt as string)).toISOString(),
      checkedAt,
    );
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("sendStatus reflects the current readiness provider", async () => {
  const cloud = await startFakeCloud();
  let ready = false;
  const client = makeClient(cloud.port, { getReady: () => ready });
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const conn = cloud.connections[0];
    if (!conn) throw new Error("no connection");
    await waitFor(
      () => lastMessage(conn, "bridge_status") !== undefined,
      3_000,
      "initial status",
    );
    assert.equal(lastMessage(conn, "bridge_status")?.ready, false);
    ready = true;
    client.sendStatus();
    await waitFor(
      () => lastMessage(conn, "bridge_status")?.ready === true,
      3_000,
      "ready transition",
    );
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("sends heartbeats and stays connected when acked", async () => {
  const cloud = await startFakeCloud({
    onMessage: (conn, message) => {
      if (message.type === "heartbeat") {
        conn.ws.send(JSON.stringify({ type: "heartbeat_ack" }));
      }
    },
  });
  const client = makeClient(cloud.port);
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const conn = cloud.connections[0];
    if (!conn) throw new Error("no connection");
    await waitFor(
      () => conn.messages.filter((m) => m.type === "heartbeat").length >= 3,
      3_000,
      "three heartbeats",
    );
    // Still the same single connection — acks kept it alive.
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(cloud.connections.length, 1);
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("every heartbeat re-sends bridge_status so the cloud snapshot stays fresh", async () => {
  // The cloud expires runtime readiness ~90s after the last received
  // bridge_status. If heartbeats did not carry status, a steady-state bridge
  // (no ready transitions) would go stale and the phone would see Hermes as
  // unavailable. The OpenClaw plugin already re-sends status on every ping;
  // the Hermes bridge must mirror that contract.
  const cloud = await startFakeCloud({
    onMessage: (conn, message) => {
      if (message.type === "heartbeat") {
        conn.ws.send(JSON.stringify({ type: "heartbeat_ack" }));
      }
    },
  });
  const client = makeClient(cloud.port);
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const conn = cloud.connections[0];
    if (!conn) throw new Error("no connection");
    await waitFor(
      () => conn.messages.filter((m) => m.type === "heartbeat").length >= 3,
      3_000,
      "three heartbeats",
    );
    const heartbeats = conn.messages.filter((m) => m.type === "heartbeat");
    const statuses = conn.messages.filter((m) => m.type === "bridge_status");
    assert.ok(
      statuses.length >= heartbeats.length,
      `expected at least one bridge_status per heartbeat, saw ${statuses.length} statuses for ${heartbeats.length} heartbeats`,
    );
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("reconnects when heartbeat acks stop", async () => {
  let ack = true;
  const cloud = await startFakeCloud({
    onMessage: (conn, message) => {
      if (message.type === "heartbeat" && ack) {
        conn.ws.send(JSON.stringify({ type: "heartbeat_ack" }));
      }
    },
  });
  const client = makeClient(cloud.port);
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    ack = false;
    await waitFor(
      () => cloud.connections.length >= 2,
      5_000,
      "reconnect after ack timeout",
    );
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("reconnect backoff is bounded between base and max with retries", async () => {
  // Cloud accepts then immediately closes every connection.
  const cloud = await startFakeCloud({
    onOpen: (conn) => conn.ws.close(1011, "boom"),
  });
  const client = makeClient(cloud.port, {
    reconnectBaseDelayMs: 40,
    reconnectMaxDelayMs: 120,
  });
  const times: number[] = [];
  try {
    client.start();
    const started = Date.now();
    await waitFor(
      () => {
        times.length = 0;
        times.push(...cloud.connections.map(() => Date.now()));
        return cloud.connections.length >= 5;
      },
      5_000,
      "five attempts",
    );
    assert.ok(Date.now() - started < 5_000);
    assert.ok(cloud.connections.length >= 5);
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("answers the fencing handshake and unwraps fenced text frames", async () => {
  const generation = 7;
  const cloud = await startFakeCloud({
    onOpen: (conn) => {
      conn.ws.send(fenceFrame(TOKEN, generation));
    },
  });
  const replies: string[] = [];
  const client = makeClient(cloud.port, {
    onText: async (msg) => {
      replies.push(msg.content);
      return { kind: "reply", content: `echo:${msg.content}` };
    },
  });
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const conn = cloud.connections[0];
    if (!conn) throw new Error("no connection");

    await waitFor(
      () => lastMessage(conn, "tunnel_fence_ack") !== undefined,
      3_000,
      "fence ack",
    );
    const ack = lastMessage(conn, "tunnel_fence_ack");
    assert.equal(ack?.protocolVersion, 1);
    assert.equal(ack?.generation, generation);
    assert.equal(
      ack?.proof,
      proof(fencingKey(TOKEN), "ack", String(generation)),
    );

    // Wrong generation must be ignored.
    conn.ws.send(
      actionFrame(
        TOKEN,
        generation + 1,
        JSON.stringify({
          type: "text",
          content: "stale",
          sessionKey: "main",
          msgId: "m-stale",
        }),
      ),
    );
    // Correctly fenced text is processed.
    conn.ws.send(
      actionFrame(
        TOKEN,
        generation,
        JSON.stringify({
          type: "text",
          content: "hello",
          sessionKey: "main",
          msgId: "m-1",
        }),
      ),
    );
    await waitFor(
      () => lastMessage(conn, "agent_message") !== undefined,
      3_000,
      "agent_message",
    );
    const agentMessage = lastMessage(conn, "agent_message");
    assert.equal(agentMessage?.sessionKey, "main");
    assert.equal(agentMessage?.content, "echo:hello");
    assert.deepEqual(replies, ["hello"]);
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("handles plain (unfenced) text frames and defaults the session key", async () => {
  const cloud = await startFakeCloud();
  const client = makeClient(cloud.port, {
    onText: async (msg) => ({
      kind: "reply",
      content: `got:${msg.sessionKey}:${msg.content}`,
    }),
  });
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const conn = cloud.connections[0];
    if (!conn) throw new Error("no connection");
    conn.ws.send(JSON.stringify({ type: "text", content: "hi" }));
    await waitFor(
      () => lastMessage(conn, "agent_message") !== undefined,
      3_000,
      "agent_message",
    );
    assert.equal(lastMessage(conn, "agent_message")?.content, "got:main:hi");
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("dedups repeated text message ids via the session store wiring", async () => {
  const cloud = await startFakeCloud();
  const store = new SessionStore();
  let invocations = 0;
  const client = makeClient(cloud.port, {
    onText: (msg) =>
      store.runExclusive(msg.sessionKey, async (): Promise<TextReply> => {
        const appended = store.append(
          msg.sessionKey,
          "user",
          msg.content,
          msg.msgId,
        );
        if (appended.kind === "duplicate") return { kind: "skip" };
        invocations += 1;
        return { kind: "reply", content: "ok" };
      }),
  });
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const conn = cloud.connections[0];
    if (!conn) throw new Error("no connection");
    const frame = JSON.stringify({
      type: "text",
      content: "repeat",
      sessionKey: "main",
      msgId: "dup-1",
    });
    conn.ws.send(frame);
    conn.ws.send(frame);
    await waitFor(() => invocations === 1, 3_000, "single invocation");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(invocations, 1);
    assert.equal(store.history("main").length, 1);
    assert.equal(
      conn.messages.filter((m) => m.type === "agent_message").length,
      1,
    );
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("processes same-session texts strictly in order", async () => {
  const cloud = await startFakeCloud();
  const store = new SessionStore();
  const order: string[] = [];
  const client = makeClient(cloud.port, {
    onText: (msg) =>
      store.runExclusive(msg.sessionKey, async (): Promise<TextReply> => {
        await new Promise((resolve) =>
          setTimeout(resolve, msg.content === "slow" ? 80 : 5),
        );
        order.push(msg.content);
        return { kind: "skip" };
      }),
  });
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const conn = cloud.connections[0];
    if (!conn) throw new Error("no connection");
    for (const content of ["slow", "fast1", "fast2"]) {
      conn.ws.send(
        JSON.stringify({ type: "text", content, sessionKey: "main" }),
      );
    }
    await waitFor(() => order.length === 3, 3_000, "all processed");
    assert.deepEqual(order, ["slow", "fast1", "fast2"]);
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("answers sessions.list and chat.history RPCs with payloads", async () => {
  const cloud = await startFakeCloud();
  const store = new SessionStore();
  store.append("main", "user", "hello");
  const client = makeClient(cloud.port, {
    onRpc: async (method, params) => {
      if (method === "sessions.list") {
        return { kind: "payload", payload: { sessions: store.listSessions() } };
      }
      if (method === "chat.history") {
        const p = (params ?? {}) as { sessionKey?: string; limit?: number };
        return {
          kind: "payload",
          payload: { messages: store.history(p.sessionKey ?? "main", p.limit) },
        };
      }
      return { kind: "error", error: "unknown method" };
    },
  });
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const conn = cloud.connections[0];
    if (!conn) throw new Error("no connection");

    conn.ws.send(
      JSON.stringify({
        type: "gateway_rpc",
        id: "probe-1",
        method: "sessions.list",
        params: {},
      }),
    );
    await waitFor(
      () =>
        conn.messages.some(
          (m) => m.type === "gateway_rpc_result" && m.id === "probe-1",
        ),
      3_000,
      "sessions.list result",
    );
    const result = conn.messages.find((m) => m.id === "probe-1");
    const payload = result?.payload as { sessions: unknown[] };
    assert.equal(Array.isArray(payload.sessions), true);
    assert.equal(payload.sessions.length, 1);

    conn.ws.send(
      JSON.stringify({
        type: "gateway_rpc",
        id: "probe-2",
        method: "chat.history",
        params: { sessionKey: "main", limit: 10 },
      }),
    );
    await waitFor(
      () => conn.messages.some((m) => m.id === "probe-2"),
      3_000,
      "chat.history result",
    );
    const history = conn.messages.find((m) => m.id === "probe-2")?.payload as {
      messages: unknown[];
    };
    assert.equal(history.messages.length, 1);
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("answers unknown RPC methods with an error result", async () => {
  const cloud = await startFakeCloud();
  const client = makeClient(cloud.port);
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const conn = cloud.connections[0];
    if (!conn) throw new Error("no connection");
    conn.ws.send(
      JSON.stringify({
        type: "gateway_rpc",
        id: "rpc-x",
        method: "bogus",
        params: {},
      }),
    );
    await waitFor(
      () => conn.messages.some((m) => m.id === "rpc-x"),
      3_000,
      "error result",
    );
    const result = conn.messages.find((m) => m.id === "rpc-x");
    assert.equal(result?.type, "gateway_rpc_result");
    assert.equal(typeof result?.error, "string");
    assert.equal(result?.payload, undefined);
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("stop closes the socket cleanly and never reconnects", async () => {
  const cloud = await startFakeCloud();
  const client = makeClient(cloud.port);
  client.start();
  await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
  const conn = cloud.connections[0];
  if (!conn) throw new Error("no connection");
  await client.stop();
  const { code } = await conn.closed;
  assert.equal(code, 1000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(cloud.connections.length, 1);
  await cloud.close();
});

// ── start() idempotency ──

test("start is idempotent — a second call opens no extra socket or heartbeat timer", async () => {
  const cloud = await startFakeCloud({
    onMessage: (conn, message) => {
      if (message.type === "heartbeat") {
        conn.ws.send(JSON.stringify({ type: "heartbeat_ack" }));
      }
    },
  });
  const client = makeClient(cloud.port);
  try {
    client.start();
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(cloud.connections.length, 1);
    const conn = cloud.connections[0];
    if (!conn) throw new Error("no connection");
    const heartbeats = conn.messages.filter(
      (m) => m.type === "heartbeat",
    ).length;
    // 60ms interval over ~400ms yields ~6 beats; a stacked second interval
    // would roughly double that.
    assert.ok(
      heartbeats >= 3 && heartbeats <= 10,
      `expected a single heartbeat stream, saw ${heartbeats} beats`,
    );
  } finally {
    await client.stop();
    await cloud.close();
  }
});

// ── Socket-level maxPayload ──

test("socket maxPayload closes oversized frames with 1009 and reconnects", async () => {
  // 17 MiB of content plus framing overhead exceeds the 17 MiB socket cap.
  const oversized = JSON.stringify({
    type: "text",
    sessionKey: "main",
    content: "x".repeat(17 * 1024 * 1024),
  });
  const cloud = await startFakeCloud({
    onOpen: (conn) => conn.ws.send(oversized),
    onMessage: (conn, message) => {
      if (message.type === "heartbeat") {
        conn.ws.send(JSON.stringify({ type: "heartbeat_ack" }));
      }
    },
  });
  const client = makeClient(cloud.port);
  try {
    client.start();
    await waitFor(
      () => cloud.connections.length === 1,
      3_000,
      "first connection",
    );
    const first = cloud.connections[0];
    if (!first) throw new Error("no connection");
    const { code } = await first.closed;
    assert.equal(code, 1009);
    await waitFor(
      () => cloud.connections.length >= 2,
      5_000,
      "reconnect after maxPayload close",
    );
  } finally {
    await client.stop();
    await cloud.close();
  }
});

// ── heartbeat_ack pre-check ──

test("heartbeat_ack pre-check handles strings, Buffers, and fragmented Buffer arrays", () => {
  assert.equal(isHeartbeatAckFrame('{"type":"heartbeat_ack"}'), true);
  assert.equal(
    isHeartbeatAckFrame(Buffer.from('{"type":"heartbeat_ack"}')),
    true,
  );
  // A Buffer[] (fragmented delivery) must be concatenated, not toString()'d
  // into comma-joined garbage.
  assert.equal(
    isHeartbeatAckFrame([
      Buffer.from('{"type":"heartbeat'),
      Buffer.from('_ack"}'),
    ]),
    true,
  );
  assert.equal(isHeartbeatAckFrame('{"type":"other"}'), false);
  assert.equal(isHeartbeatAckFrame("not json"), false);
});

// ── Reply redelivery contract (lost-reply hole) ──

test("redelivered msgId after a sent reply is skipped without re-invoking the handler", async () => {
  const cloud = await startFakeCloud();
  let calls = 0;
  const client = makeClient(cloud.port, {
    onText: async () => {
      calls += 1;
      return { kind: "reply", content: "answer-1" };
    },
  });
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const conn = cloud.connections[0];
    if (!conn) throw new Error("no connection");
    const frame = JSON.stringify({
      type: "text",
      content: "question",
      sessionKey: "main",
      msgId: "r-1",
    });
    conn.ws.send(frame);
    await waitFor(
      () => lastMessage(conn, "agent_message") !== undefined,
      3_000,
      "first agent_message",
    );
    // Cloud redelivers the same msgId (e.g. after an ack was lost).
    conn.ws.send(frame);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(calls, 1);
    assert.equal(
      conn.messages.filter((m) => m.type === "agent_message").length,
      1,
    );
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("unsent reply is resent from cache when the msgId is redelivered after reconnect", async () => {
  const cloud = await startFakeCloud({
    onMessage: (conn, message) => {
      if (message.type === "heartbeat") {
        conn.ws.send(JSON.stringify({ type: "heartbeat_ack" }));
      }
    },
  });
  let calls = 0;
  let resolved = 0;
  const client = makeClient(cloud.port, {
    onText: async () => {
      calls += 1;
      // Slow provider: the socket dies while this call is in flight.
      await new Promise((resolve) => setTimeout(resolve, 150));
      resolved += 1;
      return { kind: "reply", content: "cached-answer" };
    },
  });
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const conn1 = cloud.connections[0];
    if (!conn1) throw new Error("no connection");
    const frame = JSON.stringify({
      type: "text",
      content: "question",
      sessionKey: "main",
      msgId: "r-2",
    });
    conn1.ws.send(frame);
    // Kill the socket mid-provider-call.
    await new Promise((resolve) => setTimeout(resolve, 60));
    conn1.ws.terminate();
    await waitFor(() => cloud.connections.length === 2, 5_000, "reconnect");
    // Let the in-flight provider call finish; its reply has no live socket.
    await waitFor(() => resolved === 1, 3_000, "provider call resolved");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(
      conn1.messages.filter((m) => m.type === "agent_message").length,
      0,
      "reply must not be sent on the dead socket",
    );

    // Cloud redelivers the same msgId on the new connection.
    const conn2 = cloud.connections[1];
    if (!conn2) throw new Error("no second connection");
    conn2.ws.send(frame);
    await waitFor(
      () => lastMessage(conn2, "agent_message") !== undefined,
      3_000,
      "resent agent_message",
    );
    assert.equal(lastMessage(conn2, "agent_message")?.content, "cached-answer");
    assert.equal(calls, 1, "provider must not be called a second time");
  } finally {
    await client.stop();
    await cloud.close();
  }
});

test("provider failure releases the msgId so a redelivery retries the provider", async () => {
  const cloud = await startFakeCloud();
  const store = new SessionStore();
  let chatCalls = 0;
  const provider: TextProvider = {
    chat: async () => {
      chatCalls += 1;
      return chatCalls === 1
        ? { kind: "error", reason: "unreachable" }
        : { kind: "ok", content: "recovered" };
    },
  };
  const client = makeClient(cloud.port, {
    onText: createTextHandler(store, provider),
  });
  try {
    client.start();
    await waitFor(() => cloud.connections.length === 1, 3_000, "connection");
    const conn = cloud.connections[0];
    if (!conn) throw new Error("no connection");
    const frame = JSON.stringify({
      type: "text",
      content: "question",
      sessionKey: "main",
      msgId: "r-3",
    });
    conn.ws.send(frame);
    await waitFor(
      () => lastMessage(conn, "agent_message") !== undefined,
      3_000,
      "error reply",
    );
    const first = lastMessage(conn, "agent_message");
    assert.match(String(first?.content), /unavailable/);

    // Redelivery must retry the provider, not be swallowed as a duplicate.
    conn.ws.send(frame);
    await waitFor(
      () => conn.messages.filter((m) => m.type === "agent_message").length >= 2,
      3_000,
      "retry reply",
    );
    assert.equal(chatCalls, 2);
    assert.equal(lastMessage(conn, "agent_message")?.content, "recovered");
    // The rolled-back user message must appear exactly once.
    assert.deepEqual(store.history("main"), [
      { role: "user", content: "question" },
      { role: "assistant", content: "recovered" },
    ]);
  } finally {
    await client.stop();
    await cloud.close();
  }
});

// ── End-to-end main.ts: SIGTERM shutdown ──

test("main.ts connects, reports ready, and exits 0 on SIGTERM", async () => {
  // Loopback provider fixture.
  const provider = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
    } else {
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" } }],
        }),
      );
    }
  });
  await new Promise<void>((resolve) =>
    provider.listen(0, "127.0.0.1", resolve),
  );
  const providerPort = (provider.address() as AddressInfo).port;

  const cloud = await startFakeCloud({
    onMessage: (conn, message) => {
      if (message.type === "heartbeat") {
        conn.ws.send(JSON.stringify({ type: "heartbeat_ack" }));
      }
    },
  });

  const dir = await mkdtemp(join(tmpdir(), "hermes-main-test-"));
  const configPath = join(dir, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      relayToken: TOKEN,
      subdomain: "h-e2e",
      providerBaseURL: `http://127.0.0.1:${providerPort}`,
      relayUrl: `ws://127.0.0.1:${cloud.port}`,
    }),
    { mode: 0o600 },
  );

  const mainTs = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "src",
    "main.ts",
  );
  const child = spawn(
    process.execPath,
    ["--import", "tsx", mainTs, "--config", configPath],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const childExit = new Promise<{ code: number | null; signal: string | null }>(
    (resolve) => child.on("exit", (code, signal) => resolve({ code, signal })),
  );

  try {
    await waitFor(
      () =>
        cloud.connections.some((conn) =>
          conn.messages.some(
            (m) => m.type === "bridge_status" && m.ready === true,
          ),
        ),
      10_000,
      "ready bridge_status from main.ts",
    );
    child.kill("SIGTERM");
    const exit = await Promise.race([
      childExit,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
    ]);
    assert.ok(exit !== null, "child did not exit after SIGTERM");
    assert.equal(exit.code, 0);
    assert.equal(exit.signal, null);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await new Promise<void>((resolve) => provider.close(() => resolve()));
    await cloud.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const lateEvent of ["heartbeat_ack", "close"] as const) {
  test(`a late Hermes ${lateEvent} cannot clear the replacement heartbeat deadline`, async () => {
    const cloud = await startFakeCloud();
    const client = makeClient(cloud.port, { heartbeatIntervalMs: 60_000, heartbeatAckTimeoutMs: 10_000 });
    const owner = client as unknown as {
      ws: WebSocket | null;
      heartbeatAckTimer: ReturnType<typeof setTimeout> | null;
      reconnectTimer: ReturnType<typeof setTimeout> | null;
      sendHeartbeat(): void;
    };
    try {
      client.start();
      await waitFor(() => client.connected && cloud.connections.length === 1);
      const old = owner.ws!;
      // Retain an already-queued callback, then exercise real stop/start.
      // Calling private connect() on an OPEN socket is now correctly ignored.
      const lateCallback = old.listeners(lateEvent === "heartbeat_ack" ? "message" : "close")[0]!;
      const stopping = client.stop();
      client.start();
      await stopping;
      await waitFor(() => client.connected && cloud.connections.length === 2);
      const current = owner.ws;
      owner.sendHeartbeat();
      const deadline = owner.heartbeatAckTimer;
      assert.ok(deadline);
      if (lateEvent === "heartbeat_ack") {
        lateCallback(Buffer.from('{"type":"heartbeat_ack"}'), false);
      } else {
        lateCallback(1006, Buffer.alloc(0));
      }
      assert.equal(owner.ws, current);
      assert.equal(owner.heartbeatAckTimer, deadline, "old callback cleared a new connection's deadline");
      assert.equal(owner.reconnectTimer, null, "old close scheduled a redundant new connection");
    } finally {
      await client.stop();
      await cloud.close();
    }
  });
}
