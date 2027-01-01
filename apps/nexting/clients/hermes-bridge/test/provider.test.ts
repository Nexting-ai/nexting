import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createServer,
  type Server,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { HermesProvider } from "../src/provider.js";
import { SessionStore } from "../src/session-store.js";

type FixtureRequest = {
  method: string;
  url: string;
  authorization: string | undefined;
  body: string;
};

type Fixture = {
  server: Server;
  baseURL: string;
  port: number;
  requests: FixtureRequest[];
  respond: (req: IncomingMessage, res: ServerResponse, body: string) => void;
};

async function startFixture(
  respond: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<Fixture> {
  const requests: FixtureRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      respond(req, res, Buffer.concat(chunks).toString("utf8"));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    server,
    port,
    baseURL: `http://127.0.0.1:${port}`,
    requests,
    respond,
  };
}

async function stopFixture(fixture: Fixture): Promise<void> {
  await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
}

function json(res: ServerResponse, value: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

const MODELS = { object: "list", data: [{ id: "model-a" }, { id: "model-b" }] };

function chatResponse(content: string) {
  return {
    id: "chatcmpl-1",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
  };
}

// ── Provider probe ──

test("probe selects the first model when no model is configured", async () => {
  const fixture = await startFixture((_req, res) => json(res, MODELS));
  try {
    const provider = new HermesProvider({ baseURL: fixture.baseURL });
    const result = await provider.probe();
    assert.deepEqual(result, { kind: "ready", model: "model-a" });
    assert.equal(fixture.requests[0]?.url, "/v1/models");
    assert.equal(fixture.requests[0]?.method, "GET");
  } finally {
    await stopFixture(fixture);
  }
});

test("probe preserves an explicitly configured model present in the list", async () => {
  const fixture = await startFixture((_req, res) => json(res, MODELS));
  try {
    const provider = new HermesProvider({
      baseURL: fixture.baseURL,
      model: "model-b",
    });
    const result = await provider.probe();
    assert.deepEqual(result, { kind: "ready", model: "model-b" });
  } finally {
    await stopFixture(fixture);
  }
});

test("probe falls back to the first model when the configured model is absent", async () => {
  const fixture = await startFixture((_req, res) => json(res, MODELS));
  try {
    const provider = new HermesProvider({
      baseURL: fixture.baseURL,
      model: "missing-model",
    });
    const result = await provider.probe();
    assert.deepEqual(result, { kind: "ready", model: "model-a" });
  } finally {
    await stopFixture(fixture);
  }
});

test("probe is not ready when the model list is empty", async () => {
  const fixture = await startFixture((_req, res) =>
    json(res, { object: "list", data: [] }),
  );
  try {
    const provider = new HermesProvider({ baseURL: fixture.baseURL });
    const result = await provider.probe();
    assert.deepEqual(result, { kind: "unavailable", reason: "no_model" });
  } finally {
    await stopFixture(fixture);
  }
});

test("probe sends no Authorization header when no api key is configured", async () => {
  const fixture = await startFixture((_req, res) => json(res, MODELS));
  try {
    const provider = new HermesProvider({ baseURL: fixture.baseURL });
    await provider.probe();
    assert.equal(fixture.requests[0]?.authorization, undefined);
  } finally {
    await stopFixture(fixture);
  }
});

test("probe and chat send a bearer header only when an api key exists", async () => {
  const fixture = await startFixture((req, res) => {
    if (req.url === "/v1/models") return json(res, MODELS);
    return json(res, chatResponse("hi"));
  });
  try {
    const provider = new HermesProvider({
      baseURL: fixture.baseURL,
      apiKey: "sk-fixture",
    });
    await provider.probe();
    assert.equal(fixture.requests[0]?.authorization, "Bearer sk-fixture");
    const result = await provider.chat([{ role: "user", content: "hello" }]);
    assert.equal(result.kind, "ok");
    assert.equal(fixture.requests[1]?.authorization, "Bearer sk-fixture");
  } finally {
    await stopFixture(fixture);
  }
});

test("probe reports unreachable when the server is down", async () => {
  const provider = new HermesProvider({ baseURL: "http://127.0.0.1:1" });
  const result = await provider.probe();
  assert.equal(result.kind, "unavailable");
  assert.equal(result.reason, "unreachable");
});

test("probe reports http_error on a 500", async () => {
  const fixture = await startFixture((_req, res) => json(res, {}, 500));
  try {
    const provider = new HermesProvider({ baseURL: fixture.baseURL });
    const result = await provider.probe();
    assert.deepEqual(result, { kind: "unavailable", reason: "http_error" });
  } finally {
    await stopFixture(fixture);
  }
});

test("probe times out when the server hangs", async () => {
  const fixture = await startFixture(() => {
    // never respond
  });
  try {
    const provider = new HermesProvider({
      baseURL: fixture.baseURL,
      probeTimeoutMs: 100,
    });
    const result = await provider.probe();
    assert.deepEqual(result, { kind: "unavailable", reason: "timeout" });
  } finally {
    await stopFixture(fixture);
  }
});

test("probe rejects an oversized model list", async () => {
  const fixture = await startFixture((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "x".repeat(70 * 1024) }] }));
  });
  try {
    const provider = new HermesProvider({ baseURL: fixture.baseURL });
    const result = await provider.probe();
    assert.deepEqual(result, {
      kind: "unavailable",
      reason: "response_too_large",
    });
  } finally {
    await stopFixture(fixture);
  }
});

// ── Provider chat ──

test("chat posts messages and extracts choices[0].message.content", async () => {
  const fixture = await startFixture((req, res) => {
    if (req.url === "/v1/models") return json(res, MODELS);
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.method, "POST");
    return json(res, chatResponse("the answer"));
  });
  try {
    const provider = new HermesProvider({ baseURL: fixture.baseURL });
    await provider.probe();
    const result = await provider.chat([
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2" },
    ]);
    assert.deepEqual(result, { kind: "ok", content: "the answer" });
    const sent = JSON.parse(fixture.requests[1]?.body ?? "{}") as {
      model: string;
      messages: unknown[];
      stream?: boolean;
    };
    assert.equal(sent.model, "model-a");
    assert.equal(sent.messages.length, 3);
    assert.equal(sent.stream, false);
  } finally {
    await stopFixture(fixture);
  }
});

test("chat without a prior probe auto-probes for a model", async () => {
  const fixture = await startFixture((req, res) => {
    if (req.url === "/v1/models") return json(res, MODELS);
    return json(res, chatResponse("auto"));
  });
  try {
    const provider = new HermesProvider({ baseURL: fixture.baseURL });
    const result = await provider.chat([{ role: "user", content: "hi" }]);
    assert.deepEqual(result, { kind: "ok", content: "auto" });
  } finally {
    await stopFixture(fixture);
  }
});

test("chat rejects an oversized assistant response", async () => {
  const fixture = await startFixture((req, res) => {
    if (req.url === "/v1/models") return json(res, MODELS);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(chatResponse("y".repeat(70 * 1024))));
  });
  try {
    const provider = new HermesProvider({ baseURL: fixture.baseURL });
    const result = await provider.chat([{ role: "user", content: "hi" }]);
    assert.deepEqual(result, { kind: "error", reason: "response_too_large" });
  } finally {
    await stopFixture(fixture);
  }
});

test("chat rejects an oversized request body", async () => {
  const fixture = await startFixture((req, res) => {
    if (req.url === "/v1/models") return json(res, MODELS);
    return json(res, chatResponse("unreachable"));
  });
  try {
    const provider = new HermesProvider({ baseURL: fixture.baseURL });
    const result = await provider.chat([
      { role: "user", content: "z".repeat(300 * 1024) },
    ]);
    assert.deepEqual(result, { kind: "error", reason: "request_too_large" });
  } finally {
    await stopFixture(fixture);
  }
});

test("chat times out when completion hangs", async () => {
  const fixture = await startFixture((req, res) => {
    if (req.url === "/v1/models") return json(res, MODELS);
    // hang
  });
  try {
    const provider = new HermesProvider({
      baseURL: fixture.baseURL,
      chatTimeoutMs: 100,
    });
    const result = await provider.chat([{ role: "user", content: "hi" }]);
    assert.deepEqual(result, { kind: "error", reason: "timeout" });
  } finally {
    await stopFixture(fixture);
  }
});

test("chat reports invalid_response for malformed completions", async () => {
  const fixture = await startFixture((req, res) => {
    if (req.url === "/v1/models") return json(res, MODELS);
    return json(res, { choices: [] });
  });
  try {
    const provider = new HermesProvider({ baseURL: fixture.baseURL });
    const result = await provider.chat([{ role: "user", content: "hi" }]);
    assert.deepEqual(result, { kind: "error", reason: "invalid_response" });
  } finally {
    await stopFixture(fixture);
  }
});

// ── Session store ──

test("session store appends and returns bounded history", () => {
  const store = new SessionStore();
  store.append("main", "user", "hello");
  store.append("main", "assistant", "hi there");
  const history = store.history("main");
  assert.deepEqual(history, [
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi there" },
  ]);
});

test("session store defaults unknown session history to empty", () => {
  const store = new SessionStore();
  assert.deepEqual(store.history("nope"), []);
});

test("session store respects the history limit", () => {
  const store = new SessionStore();
  for (let i = 0; i < 10; i++) store.append("main", "user", `m${i}`);
  const history = store.history("main", 3);
  assert.deepEqual(
    history.map((m) => m.content),
    ["m7", "m8", "m9"],
  );
});

test("session store keeps at most 40 messages per session", () => {
  const store = new SessionStore();
  for (let i = 0; i < 50; i++) store.append("main", "user", `m${i}`);
  const history = store.history("main", 100);
  assert.equal(history.length, 40);
  assert.equal(history[0]?.content, "m10");
});

test("session store keeps at most 50 sessions and evicts the oldest", () => {
  const store = new SessionStore();
  for (let i = 0; i < 55; i++) store.append(`s${i}`, "user", "x");
  const sessions = store.listSessions();
  assert.equal(sessions.length, 50);
  assert.ok(!sessions.some((s) => s.sessionKey === "s0"));
  assert.ok(sessions.some((s) => s.sessionKey === "s54"));
});

test("session store dedups repeated message ids", () => {
  const store = new SessionStore();
  const first = store.append("main", "user", "hello", "id-1");
  const dup = store.append("main", "user", "hello", "id-1");
  assert.deepEqual(first, { kind: "appended" });
  assert.deepEqual(dup, { kind: "duplicate" });
  assert.equal(store.history("main").length, 1);
});

test("session store dedups message ids independently per session", () => {
  const store = new SessionStore();
  store.append("a", "user", "hello", "id-1");
  const other = store.append("b", "user", "hello", "id-1");
  assert.deepEqual(other, { kind: "appended" });
});

test("session store rejects content over 64 KiB with a safe reason", () => {
  const store = new SessionStore();
  const result = store.append("main", "user", "x".repeat(64 * 1024 + 1));
  assert.deepEqual(result, { kind: "rejected", reason: "content_too_large" });
});

test("session store rejects invalid session keys safely", () => {
  const store = new SessionStore();
  const result = store.append("", "user", "x");
  assert.deepEqual(result, { kind: "rejected", reason: "invalid" });
});

test("session store serializes operations per session", async () => {
  const store = new SessionStore();
  const order: string[] = [];
  const run = (label: string, delayMs: number) =>
    store.runExclusive("main", async () => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      order.push(label);
    });
  await Promise.all([run("first", 30), run("second", 5), run("third", 1)]);
  assert.deepEqual(order, ["first", "second", "third"]);
});

test("session store allows different sessions to run concurrently", async () => {
  const store = new SessionStore();
  const started: string[] = [];
  const run = (key: string) =>
    store.runExclusive(key, async () => {
      started.push(key);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  await Promise.all([run("a"), run("b")]);
  assert.deepEqual(started, ["a", "b"]);
});

test("session store serialization survives a failing operation", async () => {
  const store = new SessionStore();
  await assert.rejects(
    store.runExclusive("main", async () => {
      throw new Error("boom");
    }),
  );
  const value = await store.runExclusive("main", async () => "recovered");
  assert.equal(value, "recovered");
});

test("listSessions returns safe summaries", () => {
  const store = new SessionStore();
  store.append("main", "user", "secret content");
  const sessions = store.listSessions();
  assert.equal(sessions.length, 1);
  const summary = sessions[0];
  assert.equal(summary?.sessionKey, "main");
  assert.equal(summary?.messageCount, 1);
  assert.match(summary?.updatedAt ?? "", /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(!JSON.stringify(sessions).includes("secret content"));
});
