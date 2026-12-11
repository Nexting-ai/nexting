import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { BRIDGE_PATHS, HELLO } from "../src/protocol.js";
import { createAgentControlService } from "../src/server.js";
import { StateStore, initializeState, readServiceState } from "../src/state.js";
import { SCHEDULER_CHANNEL, usesAgentChannel, type Json } from "../src/types.js";

function publicKey(): string {
  return generateKeyPairSync("x25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
}
function wrappedKey(): string {
  return "wrap:v1:" + Buffer.concat([Buffer.from(publicKey(), "base64"), randomBytes(60)]).toString("base64");
}

class Wire {
  readonly messages: Json[] = [];
  constructor(readonly ws: WebSocket) {
    ws.on("message", data => this.messages.push(JSON.parse(data.toString()) as Json));
  }
  send(frame: Json): void { this.ws.send(JSON.stringify(frame)); }
  async next(type: string): Promise<Json> {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const index = this.messages.findIndex(item => item.type === type);
      if (index >= 0) return this.messages.splice(index, 1)[0]!;
      if (this.ws.readyState === WebSocket.CLOSED) throw new Error(`socket_closed_waiting_${type}`);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error(`timeout_waiting_${type}`);
  }
}

async function connect(url: string, token?: string, origin?: string): Promise<Wire> {
  const ws = new WebSocket(url, {
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    ...(origin ? { origin } : {}),
  });
  const wire = new Wire(ws);
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  return wire;
}

test("scheduler channel authenticates on /scheduler-bridge/connect, exchanges keys, and forwards sealed frames", async (t: TestContext) => {
  assert.equal(usesAgentChannel(SCHEDULER_CHANNEL), true);
  assert.equal(BRIDGE_PATHS.scheduler, "/scheduler-bridge/connect");
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "nac-scheduler-relay-")));
  const owner = await initializeState(directory, "http://127.0.0.1:0", ["scheduler"]);
  const service = await createAgentControlService({ dataDirectory: directory, publicUrl: owner.serverUrl });
  const origin = await service.listen(0);
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }); });

  const api = async (route: string, token: string, body?: unknown) => {
    const res = await fetch(origin + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() as Json };
  };

  const bridgeCred = owner.bridges.scheduler;
  assert.equal((await api("/api/v1/scheduler/device-keys", bridgeCred.token, { deviceId: bridgeCred.bridgeId, publicKey: publicKey(), deviceKind: "bridge" })).status, 200);
  assert.equal((await api("/api/v1/scheduler/device-keys", owner.web.token, { deviceId: owner.web.deviceId, publicKey: publicKey(), deviceKind: "phone" })).status, 200);
  const peers = await api(`/api/v1/scheduler/peer-keys?exclude=${bridgeCred.bridgeId}`, bridgeCred.token);
  assert.equal(peers.status, 200);
  const revision = Number(peers.body.revision);
  const wrappedCek = wrappedKey();
  assert.equal((await api("/api/v1/scheduler/session-keys", bridgeCred.token, {
    sessionId: "__grok_control__", keyRevision: 1, peerRevision: revision, keys: [{ deviceId: owner.web.deviceId, wrappedCek }],
  })).status, 200);
  const fetchedKey = await api("/api/v1/scheduler/session-keys?sessionId=__grok_control__", owner.web.token);
  assert.equal(fetchedKey.status, 200);
  assert.equal(fetchedKey.body.wrappedCek, wrappedCek);

  await assert.rejects(connect(origin.replace("http:", "ws:") + BRIDGE_PATHS.scheduler, owner.bridges.cc.token));
  const bridge = await connect(origin.replace("http:", "ws:") + BRIDGE_PATHS.scheduler, bridgeCred.token);
  const bridgeEpoch = randomUUID();
  bridge.send({ type: HELLO.scheduler, bridgeId: bridgeCred.bridgeId, e2eBridgeEpoch: bridgeEpoch, protectedTransport: "selfhost-grok-v2", controlSessionId: "__grok_control__" });
  await bridge.next("e2e_policy");
  bridge.send({ type: "e2e_policy_ack", enabled: true, revision: 1, snapshotSynchronized: true, e2ePeerRevision: revision });
  await bridge.next("gb_heartbeat_ack");

  const web = await connect(origin.replace("http:", "ws:") + "/selfhost/connect", undefined, origin);
  web.send({ type: "selfhost_auth", token: owner.web.token, engine: "scheduler", bridgeId: bridgeCred.bridgeId });
  const ready = await web.next("selfhost_ready");
  await bridge.next("e2e_peer_keys_changed");
  bridge.send({ type: "e2e_policy_ack", enabled: true, revision: 1, snapshotSynchronized: true, e2ePeerRevision: revision });
  let status: Json;
  do { status = await web.next("selfhost_status"); } while (status.status !== "ready");

  const outbound = {
    type: "selfhost_grok_event", sessionId: "__grok_control__", requestId: randomUUID(),
    e2eAadVersion: 2, e2ePeerRevision: revision, e2eKeyRevision: 1, e2eSenderDeviceId: bridgeCred.bridgeId,
    e2eFrameId: randomUUID(), e2eSequence: 1, e2eBridgeEpoch: bridgeEpoch,
    e2eFrameProof: "e2e:v1:opaque", payload: "e2e:v1:sealed-snapshot",
  };
  bridge.send(outbound);
  assert.deepEqual(await web.next("selfhost_grok_event"), outbound);

  const opId = randomUUID();
  const inbound = {
    type: "selfhost_grok_request", sessionId: "__grok_control__", requestId: opId,
    payload: "e2e:v1:sealed-command", e2eAadVersion: 2, e2eKeyRevision: 1, e2ePeerRevision: revision,
    e2eSenderDeviceId: owner.web.deviceId, e2eFrameId: randomUUID(), e2eSequence: 1,
    e2eFrameProof: "e2e:v1:opaque", e2eBridgeEpoch: bridgeEpoch,
  };
  web.send({ type: "selfhost_send", epoch: ready.epoch, operationId: opId, frame: inbound });
  assert.deepEqual(await bridge.next("selfhost_grok_request"), inbound);
  await web.next("selfhost_forwarded");

  web.send({ type: "selfhost_send", epoch: ready.epoch, operationId: randomUUID(), frame: { ...inbound, payload: "plaintext" } });
  assert.equal((await web.next("selfhost_error")).code, "encrypted_command_required");
  bridge.ws.close();
  web.ws.close();
});

test("legacy state.json without scheduler keys upgrades cleanly and supports /selfhost/add-engine", async (t: TestContext) => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "nac-scheduler-legacy-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const owner = await initializeState(directory, "http://127.0.0.1:0", ["cc"]);
  const stateFile = path.join(directory, "state.json");
  const legacy = JSON.parse(await readFile(stateFile, "utf8"));
  legacy.credentials = legacy.credentials.filter((c: { deviceId: string }) => c.deviceId !== owner.bridges.scheduler.bridgeId);
  delete legacy.peerRevisions.scheduler;
  delete legacy.mediaRevokedAt.scheduler;
  delete legacy.deviceKeys.scheduler;
  delete legacy.sessionKeys.scheduler;
  await writeFile(stateFile, JSON.stringify(legacy), { mode: 0o600 });

  const upgraded = await readServiceState(directory);
  assert.equal(upgraded.peerRevisions.scheduler, 1);
  assert.equal(upgraded.mediaRevokedAt.scheduler, 0);
  assert.deepEqual(upgraded.deviceKeys.scheduler, {});
  assert.deepEqual(upgraded.sessionKeys.scheduler, {});

  const service = await createAgentControlService({ dataDirectory: directory, publicUrl: owner.serverUrl });
  try {
    const origin = await service.listen(0);
    const provisioned = await fetch(origin + "/selfhost/add-engine", {
      method: "POST",
      headers: { authorization: `Bearer ${owner.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ engine: "scheduler", accountScope: owner.accountScope }),
    });
    assert.equal(provisioned.status, 200);
    const body = await provisioned.json() as Json;
    assert.equal(body.engine, "scheduler");
  } finally {
    await service.close();
  }

  const corrupt = JSON.parse(await readFile(stateFile, "utf8"));
  corrupt.peerRevisions.scheduler = "bad";
  await writeFile(stateFile, JSON.stringify(corrupt), { mode: 0o600 });
  await assert.rejects(StateStore.load(directory), /invalid_service_state/);
});
