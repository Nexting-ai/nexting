// Native thread continuation, reconnect single-delivery deduplication, ACP inner-requestId dedupe, and safe CLI checks.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFile, mkdtemp, mkdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { BRIDGE_PATHS, type EngineId } from "../../packages/relay/src/protocol.js";
import { createAgentControlService } from "../../packages/relay/src/server.js";
import { initializeState } from "../../packages/relay/src/state.js";
import { BrowserCodec, createIdentity, unwrap } from "../../apps/web/src/crypto.js";
import { BrowserSequenceRecovery } from "../../apps/web/src/sequence-recovery.js";

const require = createRequire(new URL("../../packages/relay/package.json", import.meta.url));
const { WebSocket } = require("ws") as typeof import("../../packages/relay/node_modules/@types/ws/index.js");
const runFile = promisify(execFile), repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const waitUntil = async <T>(label: string, check: () => T | undefined | false, timeoutMs = 8_000): Promise<T> => {
  for (const deadline = Date.now() + timeoutMs; ; await new Promise(r => setTimeout(r, 15))) {
    const hit = await check(); if (hit) return hit; if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${label}`);
  }
};

async function startPairedHarness(t: TestContext, opts: {
  createdId: string; prefix: string; relayEngine: EngineId; bridgeEngine: "claude" | "codex";
  setupHome: (paths: { root: string; home: string; cwd: string; bin: string }) => Promise<Record<string, string>>;
  codexSpawnForTesting?: import("../../packages/bridge/cc-bridge/src/session-runner.js").SpawnFn; onCleanup?: () => Promise<void> | void;
}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), opts.prefix)));
  const home = path.join(root, "home"), tmp = path.join(root, "tmp"), cwd = path.join(root, "workspace"), bin = path.join(root, "bin"), inertCli = path.join(bin, "inert-cli");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(tmp, { recursive: true }), mkdir(cwd, { recursive: true }), mkdir(bin, { recursive: true })]);
  await Promise.all([writeFile(path.join(bin, "ps"), "#!/bin/sh\nprintf '  PID PPID COMMAND\\n'\n", { mode: 0o700 }), writeFile(inertCli, "#!/bin/sh\nexit 93\n", { mode: 0o700 })]);
  const envOverrides = await opts.setupHome({ root, home, cwd, bin }), savedEnv = { ...process.env };
  t.mock.method(os, "homedir", () => home); t.mock.method(os, "tmpdir", () => tmp); syncBuiltinESMExports();
  Object.assign(process.env, { HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` });
  for (const k of ["NEXTING_CC_CLAUDE_BIN", "NEXTING_CODEX_BIN", "NEXTING_CODEX_QUERY_BIN", "NEXTING_CODEX_STANDALONE_BIN", "NEXTING_CURSOR_AGENT_BIN", "NEXTING_GROK_BIN"]) process.env[k] = inertCli;
  Object.assign(process.env, envOverrides);

  const owner = await initializeState(path.join(root, "service"), "http://127.0.0.1:0", [opts.relayEngine]);
  const service = await createAgentControlService({ dataDirectory: path.join(root, "service"), publicUrl: owner.serverUrl });
  const origin = await service.listen(0), originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    assert.equal(url.origin, origin); return originalFetch(input, { ...init, redirect: "error" });
  });
  let handle: { stop(): void } | undefined; const sockets: InstanceType<typeof WebSocket>[] = [];
  t.after(async () => {
    await opts.onCleanup?.(); handle?.stop(); for (const s of sockets) s.terminate(); await service.close();
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv); t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true });
  });

  const [{ configureSelfHostedEnvironment }, { generateDeviceKeyPair }, { memorySessionKeyPersistence }, { startBridge }] = await Promise.all([
    import("../../packages/bridge/cc-bridge/src/selfhost/config.js"), import("../../packages/bridge/cc-bridge/src/e2e/crypto.js"),
    import("../../packages/bridge/cc-bridge/src/e2e/key-store.js"), import("../../packages/bridge/cc-bridge/src/bridge.js"),
  ]);
  const profile = path.join(root, "profile"); await mkdir(profile, { mode: 0o700 });
  const connection = { ...owner.bridges[opts.relayEngine], serverUrl: origin, accountScope: owner.accountScope };
  configureSelfHostedEnvironment(connection, profile, process.env);
  const { sessionOwnership } = await import("../../packages/bridge/cc-bridge/src/session-ownership.js");
  sessionOwnership(opts.bridgeEngine, connection.accountScope, connection.accountDeviceId, profile).created(opts.createdId);
  const phoneIdentity = await createIdentity();
  assert.equal((await fetch(`${origin}/api/v1/${opts.relayEngine}/device-keys`, { method: "POST", headers: { authorization: `Bearer ${owner.web.token}`, "content-type": "application/json" }, body: JSON.stringify({ deviceId: owner.web.deviceId, deviceKind: "phone", publicKey: phoneIdentity.publicKey }) })).status, 200);

  const bridgeIdentity = generateDeviceKeyPair(), logs: string[] = [], bridgeUrl = origin.replace("http:", "ws:") + BRIDGE_PATHS[opts.relayEngine];
  handle = startBridge({
    url: bridgeUrl, token: connection.token, bridgeId: connection.bridgeId, accountDeviceId: connection.accountDeviceId, home, hardwareDeviceId: null, machineFingerprint: null,
    engine: opts.bridgeEngine, codexSpawnForTesting: opts.codexSpawnForTesting, endpoints: [bridgeUrl], fallbackIps: [], controlPlaneEnv: { NEXTING_CC_PROXY: "", TMPDIR: tmp, TMP: tmp, TEMP: tmp },
    networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} }, harnessSessionsDir: path.join(profile, "harness"), snapshotIntervalMs: 60_000,
    e2eEnabled: true, e2eIdentityStore: { load: () => bridgeIdentity, save() {} }, e2eSessionKeyPersistence: memorySessionKeyPersistence(),
    onLog: line => logs.push(line), timings: { heartbeatIntervalMs: 100, firstAckGraceMs: 5000 }, resolveEngineEgress: name => ({ ok: true, engine: name, category: "direct", source: "direct-default", env: {} }),
  });
  let sequence = 0; const keyCache = new Map<string, Uint8Array>();
  const codec = new BrowserCodec(async (id, revision) => {
    const cacheId = `${id}:${revision}`, hit = keyCache.get(cacheId); if (hit) return hit;
    const res = await fetch(`${origin}/api/v1/${opts.relayEngine}/session-keys?sessionId=${encodeURIComponent(id)}&keyRevision=${revision}`, { headers: { authorization: `Bearer ${owner.web.token}` } });
    assert.equal(res.status, 200); const key = await unwrap((await res.json() as { wrappedCek: string }).wrappedCek, phoneIdentity, id); keyCache.set(cacheId, key); return key;
  }, owner.web.deviceId, async () => ++sequence);
  const openClient = async () => {
    const ws = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin }); sockets.push(ws);
    const frames: Record<string, any>[] = []; let catalogs = 0;
    ws.on("message", raw => { const f = JSON.parse(raw.toString()); frames.push(f); if (f.type === "cc_snapshot") ws.send(JSON.stringify({ type: "selfhost_snapshot_ack", catalog: ++catalogs })); });
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ type: "selfhost_auth", token: owner.web.token, engine: opts.relayEngine, bridgeId: connection.bridgeId, snapshotAcks: 1 }));
    await waitUntil(`${opts.relayEngine} ready`, () => frames.some(f => (f.type === "selfhost_ready" || f.type === "selfhost_status") && f.status === "ready") && frames.some(f => f.type === "cc_hello") && frames.some(f => f.type === "cc_snapshot"));
    const epoch = frames.find(f => f.type === "selfhost_ready")!.epoch as string, bridgeEpoch = String(frames.find(f => f.type === "cc_hello")!.e2eBridgeEpoch);
    const seqReqId = randomUUID(), peerRevision = service.store.value.peerRevisions[opts.relayEngine]; let recoveredFloor = 0;
    const recovery = new BrowserSequenceRecovery({ accountScope: owner.accountScope, engine: opts.relayEngine, bridgeId: connection.bridgeId, sourceDeviceId: connection.accountDeviceId, senderDeviceId: owner.web.deviceId, bridgeEpoch, peerRevision, requestId: seqReqId }, phoneIdentity, bridgeIdentity.publicKeyB64, () => true, async floor => { recoveredFloor = floor; });
    ws.send(JSON.stringify({ type: "selfhost_sequence", epoch, frame: await recovery.begin() }));
    ws.send(JSON.stringify({ type: "selfhost_sequence", epoch, frame: await recovery.receive(await waitUntil("sequence challenge", () => frames.find(f => f.type === "selfhost_sequence_challenge" && f.requestId === seqReqId))) }));
    await recovery.receive(await waitUntil("sequence floor", () => frames.find(f => f.type === "selfhost_sequence_floor" && f.requestId === seqReqId)));
    sequence = recoveredFloor - 1; return { ws, frames, epoch, bridgeEpoch, recoveredFloor };
  };
  const fetchTranscript = async (c: Awaited<ReturnType<typeof openClient>>, bridgeEpoch: string, sessionId: string) => {
    const reqId = randomUUID();
    c.ws.send(JSON.stringify({ type: "selfhost_send", epoch: c.epoch, operationId: randomUUID(), frame: { type: "cc_get_transcript", sessionId, requestId: reqId, historyFormat: 1 } }));
    return codec.decrypt(await waitUntil("transcript", () => c.frames.find(f => f.type === "cc_transcript_result" && f.requestId === reqId)), connection.bridgeId, bridgeEpoch);
  };
  const reconnectAndAssertRelayReplay = async (firstWs: InstanceType<typeof WebSocket>, originalOperationId: string, originalEncryptedSend: Record<string, unknown>) => {
    firstWs.terminate(); const second = await openClient(); assert.ok(second.recoveredFloor >= 2);
    second.ws.send(JSON.stringify({ type: "selfhost_send", epoch: second.epoch, operationId: originalOperationId, frame: originalEncryptedSend }));
    assert.equal((await waitUntil("relay replay rejected", () => second.frames.find(f => f.type === "selfhost_error" && f.operationId === originalOperationId))).code, "outcome_unknown");
    return second;
  };
  const assertBridgeDuplicateReceipt = async (c: Awaited<ReturnType<typeof openClient>>, bridgeEpoch: string, sendPayload: { sessionId: string; requestId: string } & Record<string, unknown>) => {
    for (const k of Object.keys(service.store.value.operations)) service.store.value.operations[k] = {};
    const beforeIdx = c.frames.length, rewrapped = await codec.encrypt(sendPayload, bridgeEpoch, service.store.value.peerRevisions[opts.relayEngine], 1);
    c.ws.send(JSON.stringify({ type: "selfhost_send", epoch: c.epoch, operationId: randomUUID(), frame: rewrapped }));
    const dupRaw = await waitUntil("bridge duplicate receipt", () => c.frames.slice(beforeIdx).find(f => f.type === "cc_event" && f.sessionId === sendPayload.sessionId && f.kind === "send_receipt" && f.payload?.requestId === sendPayload.requestId && f.payload?.duplicate === true));
    const dupDec = await codec.decrypt(dupRaw, connection.bridgeId, bridgeEpoch);
    assert.equal(dupDec.payload.ok, true); assert.equal(dupDec.payload.duplicate, true);
  };
  return { root, home, tmp, cwd, connection, service, codec, logs, openClient, fetchTranscript, reconnectAndAssertRelayReplay, assertBridgeDuplicateReceipt };
}

test("Claude Code existing thread continuation and reconnect replay deliver strictly once across relay and bridge", { timeout: 30_000 }, async t => {
  const sessionId = "40000000-0000-4000-8000-000000000001";
  let sessionFile = "", invocationsLog = "", releaseGate = "";
  const harness = await startPairedHarness(t, {
    createdId: sessionId, prefix: "nac-cc-cont-dedup-", relayEngine: "cc", bridgeEngine: "claude",
    onCleanup: async () => { if (releaseGate) await writeFile(releaseGate, "done").catch(() => {}); },
    setupHome: async ({ root, home, cwd, bin }) => {
      const bucket = path.join(home, ".claude", "projects", "-synthetic-workspace"); await mkdir(bucket, { recursive: true });
      sessionFile = path.join(bucket, `${sessionId}.jsonl`); invocationsLog = path.join(root, "claude-invocations.jsonl"); releaseGate = path.join(root, "release-claude-turn");
      const t0 = new Date(Date.UTC(2024, 10, 15, 0, 0, 0)).toISOString(), t1 = new Date(Date.UTC(2024, 10, 15, 0, 0, 1)).toISOString();
      await writeFile(sessionFile, [
        { type: "user", uuid: "u-prior-1", sessionId, cwd, timestamp: t0, message: { role: "user", content: "Prior context: remember code ALPHA-7" } },
        { type: "assistant", uuid: "a-prior-1", sessionId, cwd, timestamp: t1, message: { role: "assistant", content: [{ type: "text", text: "Noted prior code ALPHA-7." }] } },
      ].map(r => JSON.stringify(r)).join("\n") + "\n");
      const fakeClaude = path.join(bin, "fake-claude");
      await writeFile(fakeClaude, [
        "#!/usr/bin/env node",
        `const fs = require("node:fs"), a = process.argv.slice(2), ri = a.indexOf("--resume"), resumedId = ri >= 0 ? a[ri + 1] : null;`,
        `const tp = ${JSON.stringify(sessionFile)}, lp = ${JSON.stringify(invocationsLog)}, gp = ${JSON.stringify(releaseGate)}; let buf = ""; process.stdin.on("end", () => process.exit(0));`,
        `process.stdin.on("data", c => { buf += c.toString("utf8"); for (let i; (i = buf.indexOf("\\n")) >= 0; ) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue; const m = JSON.parse(line);`,
        `  if (m.type === "control_request" && m.request?.subtype === "initialize") process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id } }) + "\\n");`,
        `  else if (m.type === "user") { const text = String(m.message?.content ?? ""), sawAlpha = fs.readFileSync(tp, "utf8").includes("ALPHA-7"); fs.appendFileSync(lp, JSON.stringify({ resumedId, text, sawAlpha }) + "\\n");`,
        `    (async () => { while (!fs.existsSync(gp)) await new Promise(r => setTimeout(r, 15)); const ts = new Date().toISOString(), reply = sawAlpha ? "Confirmed prior code ALPHA-7 on resumed thread." : "Missing";`,
        `      fs.appendFileSync(tp, [JSON.stringify({ type: "user", uuid: "u-f1", sessionId: resumedId, cwd: process.cwd(), timestamp: ts, message: { role: "user", content: text } }), JSON.stringify({ type: "assistant", uuid: "a-f1", sessionId: resumedId, cwd: process.cwd(), timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: reply }] } })].join("\\n") + "\\n");`,
        `      for (const f of [{ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } } }, { type: "assistant", uuid: "a-f1", message: { role: "assistant", content: [{ type: "text", text: reply }] } }, { type: "result", subtype: "success", uuid: "r-f1" }]) process.stdout.write(JSON.stringify(f) + "\\n"); })(); } } });`,
      ].join("\n") + "\n", { mode: 0o755 });
      return { NEXTING_CC_CLAUDE_BIN: fakeClaude };
    },
  });
  const firstClient = await harness.openClient();
  const openedSnap = await harness.codec.decrypt(firstClient.frames.find(f => f.type === "cc_snapshot")!, harness.connection.bridgeId, firstClient.bridgeEpoch);
  assert.ok(openedSnap.sessions.some((row: { sessionId: string }) => row.sessionId === sessionId));
  firstClient.ws.send(JSON.stringify({ type: "selfhost_send", epoch: firstClient.epoch, operationId: randomUUID(), frame: { type: "cc_watch", sessionId } }));
  assert.equal((await harness.fetchTranscript(firstClient, firstClient.bridgeEpoch, sessionId)).entries[0].text, "Prior context: remember code ALPHA-7");

  const followUpText = "Confirm the code from earlier", sendPayload = { type: "cc_send", sessionId, requestId: randomUUID(), content: followUpText, cwd: harness.cwd };
  const sendOperationId = randomUUID(), encryptedSend1 = await harness.codec.encrypt(sendPayload, firstClient.bridgeEpoch, harness.service.store.value.peerRevisions.cc, 1);
  firstClient.ws.send(JSON.stringify({ type: "selfhost_send", epoch: firstClient.epoch, operationId: sendOperationId, frame: encryptedSend1 }));
  await waitUntil("fake-claude received resumed turn", async () => { try { return (await readFile(invocationsLog, "utf8")).trim().length > 0; } catch { return false; } });

  const secondClient = await harness.reconnectAndAssertRelayReplay(firstClient.ws, sendOperationId, encryptedSend1);
  secondClient.ws.send(JSON.stringify({ type: "selfhost_send", epoch: secondClient.epoch, operationId: randomUUID(), frame: { type: "cc_watch", sessionId } }));
  await writeFile(releaseGate, "go");
  await waitUntil("resumed CC reply delivered", () => secondClient.frames.some(f => f.type === "cc_event" && f.sessionId === sessionId && (f.kind === "assistant" || f.kind === "transcript_append")));
  await harness.assertBridgeDuplicateReceipt(secondClient, secondClient.bridgeEpoch, sendPayload);

  const transcript2 = await harness.fetchTranscript(secondClient, secondClient.bridgeEpoch, sessionId);
  assert.equal(transcript2.entries.filter((r: { kind?: string; text?: string }) => r.kind === "user_text" && r.text === followUpText).length, 1);
  assert.ok(transcript2.entries.some((r: { text?: string }) => r.text === "Confirmed prior code ALPHA-7 on resumed thread."));
  assert.deepEqual((await readFile(invocationsLog, "utf8")).trim().split("\n").filter(Boolean).map(l => JSON.parse(l)), [{ resumedId: sessionId, text: followUpText, sawAlpha: true }]);
  assert.deepEqual(harness.logs.filter(line => line.includes("e2e outbound blocked")), []);
});

test("Codex off-page thread lookup, isolated TMPDIR, continuation, and reconnect replay execute strictly once", { timeout: 30_000 }, async t => {
  const targetThreadId = "50000000-0000-4000-8000-000000000001";
  let rolloutPath = "", spawnedRunners = 0, releaseTurn!: () => void;
  const turnGate = new Promise<void>(resolve => { releaseTurn = resolve; });
  const rpcMethods: string[] = [], resumedThreadIds: string[] = [], startedTurns: string[] = [];
  const { resetCodexSessionPathCacheForTests } = await import("../../packages/bridge/cc-bridge/src/codex-transcript.js");
  resetCodexSessionPathCacheForTests();

  const harness = await startPairedHarness(t, {
    createdId: targetThreadId, prefix: "nac-codex-cont-dedup-", relayEngine: "codex", bridgeEngine: "codex", onCleanup: () => releaseTurn(),
    setupHome: async ({ home, cwd, bin }) => {
      const sessionsDir = path.join(home, ".codex", "sessions", "2024", "11"); await mkdir(sessionsDir, { recursive: true });
      const claims = { exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-account", user_id: "synthetic-user" } };
      const fakeToken = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.invalid-signature`;
      await writeFile(path.join(home, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: fakeToken, account_id: "synthetic-account" } }), { mode: 0o600 });
      await writeFile(path.join(home, ".codex", ".codex-global-state.json"), "{}");
      rolloutPath = path.join(sessionsDir, `rollout-2024-11-15T00-00-00-${targetThreadId}.jsonl`);
      const t0 = new Date(Date.UTC(2024, 10, 15, 0, 0, 0)).toISOString(), t1 = new Date(Date.UTC(2024, 10, 15, 0, 0, 1)).toISOString(), t2 = new Date(Date.UTC(2024, 10, 15, 0, 0, 2)).toISOString();
      await writeFile(rolloutPath, [
        { timestamp: t0, type: "session_meta", payload: { id: targetThreadId, cwd, originator: "codex_cli_rs" } },
        { timestamp: t1, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Prior Codex context: token BRAVO-9" }] } },
        { timestamp: t2, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Stored Codex token BRAVO-9." }] } },
      ].map(r => JSON.stringify(r)).join("\n") + "\n");
      const priorMtime = new Date(Date.now() - 3600_000); await utimes(rolloutPath, priorMtime, priorMtime);
      const fakeCodexQuery = path.join(bin, "fake-codex-query");
      await writeFile(fakeCodexQuery, [
        "#!/usr/bin/env node",
        `const p1 = Array.from({ length: 100 }, (_, i) => ({ id: "50000000-0000-4000-8000-" + String(i + 100).padStart(12, "0"), cwd: ${JSON.stringify(cwd)}, name: "Recent " + i, recencyAt: 10000 - i }));`,
        `const cat = [...p1, { id: ${JSON.stringify(targetThreadId)}, cwd: ${JSON.stringify(cwd)}, name: "Saved BRAVO-9 thread", path: ${JSON.stringify(rolloutPath)}, recencyAt: 500 }]; let buf = ""; process.stdin.on("end", () => process.exit(0));`,
        `process.stdin.on("data", c => { buf += c.toString("utf8"); for (let i; (i = buf.indexOf("\\n")) >= 0; ) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue; const m = JSON.parse(line), reply = result => process.stdout.write(JSON.stringify({ id: m.id, result }) + "\\n");`,
        `  if (m.method === "initialize") reply({ userAgent: "codex/synthetic-query" }); else if (m.method === "thread/list") { if (m.params?.archived) { reply({ data: [], nextCursor: null }); continue; } const off = Number(m.params?.cursor ?? 0), lim = Number(m.params?.limit ?? 100), data = cat.slice(off, off + lim); reply({ data, nextCursor: off + data.length < cat.length ? String(off + data.length) : null }); }`,
        `  else if (m.method === "thread/read") { const hit = cat.find(x => x.id === m.params?.threadId); if (hit) reply({ thread: hit }); else process.stdout.write(JSON.stringify({ id: m.id, error: { code: -32600, message: "not found" } }) + "\\n"); } } });`,
      ].join("\n") + "\n", { mode: 0o755 });
      return { NEXTING_CODEX_QUERY_BIN: fakeCodexQuery };
    },
    codexSpawnForTesting: () => {
      spawnedRunners++;
      const child = new EventEmitter(), stdout = new EventEmitter(); let stopped = false;
      const emit = (frame: Record<string, unknown>) => { if (!stopped) stdout.emit("data", Buffer.from(JSON.stringify(frame) + "\n")); };
      return Object.assign(child, {
        stdout, stderr: new EventEmitter(), kill() { if (!stopped) { stopped = true; child.emit("exit", 0); } return true; },
        stdin: { write(line: string) {
          const msg = JSON.parse(line); rpcMethods.push(String(msg.method));
          if (msg.method === "thread/resume") resumedThreadIds.push(String(msg.params?.threadId));
          if (msg.method === "turn/start") startedTurns.push((msg.params?.input ?? []).map((item: { text?: string }) => item.text ?? "").join(""));
          queueMicrotask(async () => {
            if (msg.method === "initialize") emit({ id: msg.id, result: { userAgent: "codex/synthetic" } });
            else if (msg.method === "account/login/start") emit({ id: msg.id, result: { type: "chatgptAuthTokens" } });
            else if (msg.method === "account/read") emit({ id: msg.id, result: { account: { type: "chatgpt" }, workspaceRouting: { chatgptAccountId: "synthetic-account" } } });
            else if (msg.method === "thread/read" || msg.method === "thread/resume") emit({ id: msg.id, result: { thread: { id: targetThreadId, cwd: harness.cwd } } });
            else if (msg.method === "config/read") emit({ id: msg.id, result: { config: { mcp_servers: {} }, layers: [] } });
            else if (msg.method === "turn/start") {
              emit({ id: msg.id, result: { turn: { id: "resumed-turn-1" } } }); await turnGate;
              const nowIso = new Date().toISOString(), answerText = "Continued Codex thread with token BRAVO-9.";
              await appendFile(rolloutPath, [JSON.stringify({ timestamp: nowIso, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: startedTurns.at(-1) ?? "" }] } }), JSON.stringify({ timestamp: nowIso, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: answerText }] } })].join("\n") + "\n");
              emit({ method: "item/agentMessage/delta", params: { threadId: targetThreadId, turnId: "resumed-turn-1", itemId: "msg-resumed-1", delta: answerText } });
              emit({ method: "turn/completed", params: { threadId: targetThreadId, turn: { id: "resumed-turn-1", status: "completed" } } });
            }
          });
          return true;
        } },
      }) as unknown as import("../../packages/bridge/cc-bridge/src/session-runner.js").ChildLike;
    },
  });

  const { desktopIpcSocketPathCandidates } = await import("../../packages/bridge/cc-bridge/src/engine/codex-desktop-ipc.js");
  assert.ok(desktopIpcSocketPathCandidates().every(candidate => candidate.startsWith(harness.root)));
  const firstClient = await harness.openClient();
  const initialSnap = await harness.codec.decrypt(firstClient.frames.find(f => f.type === "cc_snapshot")!, harness.connection.bridgeId, firstClient.bridgeEpoch);
  assert.equal(initialSnap.sessions.some((row: { sessionId: string }) => row.sessionId === targetThreadId), false);

  const lookupReqId = randomUUID();
  firstClient.ws.send(JSON.stringify({ type: "selfhost_send", epoch: firstClient.epoch, operationId: randomUUID(), frame: { type: "cc_refresh_sessions", requestId: lookupReqId, codexWindow: { includeIds: [targetThreadId] } } }));
  assert.deepEqual((await waitUntil("codex_sidebar_window", () => firstClient.frames.find(f => f.type === "codex_sidebar_window" && f.requestId === lookupReqId))).window.found, [targetThreadId]);

  let decryptedSnapCount = 1;
  const resolvedSnap = await waitUntil("snapshot including off-page Codex thread", async () => {
    for (const snaps = firstClient.frames.filter(f => f.type === "cc_snapshot"); decryptedSnapCount < snaps.length; ) {
      const dec = await harness.codec.decrypt(snaps[decryptedSnapCount++], harness.connection.bridgeId, firstClient.bridgeEpoch);
      if (dec.sessions.some((row: { sessionId: string }) => row.sessionId === targetThreadId)) return dec;
    }
    return false;
  });
  assert.equal(resolvedSnap.sessions.find((row: { sessionId: string }) => row.sessionId === targetThreadId)?.title, "Saved BRAVO-9 thread");
  firstClient.ws.send(JSON.stringify({ type: "selfhost_send", epoch: firstClient.epoch, operationId: randomUUID(), frame: { type: "cc_watch", sessionId: targetThreadId } }));
  assert.ok((await harness.fetchTranscript(firstClient, firstClient.bridgeEpoch, targetThreadId)).entries.some((e: { text?: string }) => e.text === "Prior Codex context: token BRAVO-9"));
  const followUpPrompt = "Continue and repeat the stored token", sendPayload = { type: "cc_send", sessionId: targetThreadId, requestId: randomUUID(), content: followUpPrompt, cwd: harness.cwd };
  const sendOperationId = randomUUID(), encryptedSend1 = await harness.codec.encrypt(sendPayload, firstClient.bridgeEpoch, harness.service.store.value.peerRevisions.codex, 1);
  firstClient.ws.send(JSON.stringify({ type: "selfhost_send", epoch: firstClient.epoch, operationId: sendOperationId, frame: encryptedSend1 }));
  await waitUntil("Codex turn/start entered", () => startedTurns.length === 1);
  const secondClient = await harness.reconnectAndAssertRelayReplay(firstClient.ws, sendOperationId, encryptedSend1); releaseTurn();
  const deltaDecoded = await harness.codec.decrypt(await waitUntil("Codex stream_text_delta", () => secondClient.frames.find(f => f.type === "cc_event" && f.sessionId === targetThreadId && f.kind === "stream_text_delta")), harness.connection.bridgeId, secondClient.bridgeEpoch);
  assert.equal(deltaDecoded.payload.text, "Continued Codex thread with token BRAVO-9.");
  await harness.assertBridgeDuplicateReceipt(secondClient, secondClient.bridgeEpoch, sendPayload);
  assert.equal((await harness.fetchTranscript(secondClient, secondClient.bridgeEpoch, targetThreadId)).entries.filter((e: { kind?: string; text?: string }) => e.kind === "user_text" && e.text === followUpPrompt).length, 1);
  assert.equal(spawnedRunners, 1); assert.deepEqual(resumedThreadIds, [targetThreadId]); assert.equal(rpcMethods.includes("thread/start"), false);
  assert.deepEqual(startedTurns, [followUpPrompt]); assert.deepEqual(harness.logs.filter(line => line.includes("e2e outbound blocked")), []);
});

test("bridge dedupe enforces sender-scoped settlement & cap safety, Codex fence skip release, Claude typed:true eviction, ACP dedupe, and CLI check", { timeout: 25_000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "nac-dedupe-and-check-"))), savedEnv = { ...process.env };
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv); await rm(root, { recursive: true, force: true });
  });
  const [{ createAttachManager }, { bindNetworkExecutionFence }, { e2eFrameManifestV2 }, { createCodexAdapter }] = await Promise.all([
    import("../../packages/bridge/cc-bridge/src/attach-manager.js"), import("../../packages/bridge/cc-bridge/src/network-execution-fence.js"),
    import("../../packages/bridge/cc-bridge/src/e2e/codec.js"), import("../../packages/bridge/cc-bridge/src/engine/codex-adapter.js"),
  ]);
  const receipts: Array<Record<string, any>> = [], rawFrames: Array<Record<string, any>> = [];
  let ptyGateResolve!: (v: { ok: boolean }) => void, holdPty = false, ptyWrites = 0, tuiAttempts = 0;
  const mgr = createAttachManager({
    engine: "claude", ptyTermsForSession: id => (id.startsWith("pty-") ? [`term-${id}`] : []),
    sendPtyInput: async () => { ptyWrites++; return holdPty ? new Promise(resolve => { ptyGateResolve = resolve; }) : { ok: true }; },
    liveHarness: id => (id === "tui-s1" ? { pid: 4242, cwd: root } : null),
    injectLiveTui: async () => { tuiAttempts++; return { status: "miss" as const, reason: "unproven" as const, typed: true }; },
    send: frame => { const ev = frame as Record<string, any>; rawFrames.push(ev); if (ev.kind === "send_receipt") receipts.push(ev.payload); },
  });
  for (const dev of ["phone-A", "phone-B"]) { mgr.handle({ type: "cc_send", sessionId: "pty-1", requestId: "shared-req", e2eSenderDeviceId: dev, content: "hi", cwd: root }); await new Promise(r => setTimeout(r, 15)); }
  assert.equal(ptyWrites, 2);
  holdPty = true;
  mgr.handle({ type: "cc_send", sessionId: "pty-q", requestId: "in-flight-1", e2eSenderDeviceId: "phone-A", content: "first", cwd: root });
  mgr.handle({ type: "cc_send", sessionId: "pty-q", requestId: "queued-2", e2eSenderDeviceId: "phone-A", content: "second", cwd: root });
  await new Promise(r => setTimeout(r, 15)); mgr.stopRemote(); ptyGateResolve({ ok: true }); await new Promise(r => setTimeout(r, 15));
  holdPty = false; const writesBeforeRetry = ptyWrites;
  mgr.handle({ type: "cc_send", sessionId: "pty-q", requestId: "queued-2", e2eSenderDeviceId: "phone-A", content: "second", cwd: root });
  await new Promise(r => setTimeout(r, 15)); assert.equal(ptyWrites, writesBeforeRetry + 1);
  receipts.length = 0; rawFrames.length = 0;
  mgr.handle({ type: "cc_send", sessionId: "tui-s1", requestId: "tui-uncertain-1", e2eSenderDeviceId: "phone-A", content: "maybe typed", cwd: root });
  await waitUntil("Claude TUI uncertain attempt settled", () => tuiAttempts === 1 && rawFrames.some(f => f.kind === "tui_inject"));
  mgr.handle({ type: "cc_send", sessionId: "tui-s1", requestId: "tui-uncertain-1", e2eSenderDeviceId: "phone-A", content: "maybe typed", cwd: root });
  assert.equal(tuiAttempts, 1); assert.deepEqual(receipts, [{ requestId: "tui-uncertain-1", ok: false, state: "unknown", safeToRetry: false, duplicate: true }]);
  assert.doesNotThrow(() => e2eFrameManifestV2(rawFrames.find(f => f.kind === "send_receipt")!));
  holdPty = true; receipts.length = 0;
  for (let i = 0; i < 512; i++) mgr.handle({ type: "cc_send", sessionId: `pty-evict-${i}`, requestId: `ev-${i}`, e2eSenderDeviceId: "phone-A", content: "x", cwd: root });
  assert.deepEqual(receipts, []); mgr.stopAll();

  const capResolvers = new Map<string, (v: { ok: boolean }) => void>(), capReceipts: Array<Record<string, any>> = []; let capDispatches = 0;
  const capMgr = createAttachManager({
    engine: "claude", ptyTermsForSession: id => [`term-${id}`], sendPtyInput: frame => { capDispatches++; return new Promise(r => { capResolvers.set(`${frame.sessionId}:${frame.requestId}:${capDispatches}`, r); }); },
    send: frame => { const ev = frame as Record<string, any>; if (ev.kind === "send_receipt") capReceipts.push(ev.payload); },
  });
  for (let i = 0; i < 512; i++) capMgr.handle({ type: "cc_send", sessionId: `s-${i}`, requestId: `r-${i}`, e2eSenderDeviceId: "phone-A", content: "x", cwd: root });
  await waitUntil("512 pending turns dispatched", () => capDispatches === 512); capReceipts.length = 0;
  capMgr.handle({ type: "cc_send", sessionId: "s-0", requestId: "r-0", e2eSenderDeviceId: "phone-B", content: "collide", cwd: root });
  capMgr.handle({ type: "cc_send", sessionId: "s-0", requestId: "r-0", e2eSenderDeviceId: "phone-A", content: "x", cwd: root });
  assert.deepEqual(capReceipts, [{ requestId: "r-0", ok: false, error: "network_fence_capacity", safeToRetry: true }]); assert.equal(capDispatches, 512);
  capResolvers.get("s-0:r-0:1")!({ ok: true }); await new Promise(r => setTimeout(r, 15)); capReceipts.length = 0;
  capMgr.handle({ type: "cc_send", sessionId: "s-0", requestId: "r-0", e2eSenderDeviceId: "phone-A", content: "x", cwd: root });
  assert.deepEqual(capReceipts, [{ requestId: "r-0", ok: true, duplicate: true }]); capMgr.stopAll();

  // The child is synthetic (spawn below), but the adapter still resolves a Codex
  // program first: point it at an inert file so no installed Codex is needed.
  const inertCodex = path.join(root, "inert-codex");
  await writeFile(inertCodex, "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  process.env.NEXTING_CODEX_BIN = inertCodex;
  const codexSid = "50000000-0000-4000-8000-000000000009";
  let releaseBaseline!: () => void, fenceCurrent = true, codexTurns = 0, baselineWait: Promise<void> | undefined = new Promise<void>(r => { releaseBaseline = r; });
  const codexReceipts: Array<Record<string, any>> = [], codexMgr = createAttachManager({
    engine: "codex", ownership: { owns: id => id === codexSid, created() {} }, adapterFactory: () => createCodexAdapter({ externalRuntimeProbe: async () => "idle" }), onDispatchStarted: () => baselineWait,
    send: frame => { const ev = frame as Record<string, any>; if (ev.kind === "send_receipt") codexReceipts.push(ev.payload); },
    spawn: () => {
      const child = new EventEmitter(), stdout = new EventEmitter(), emit = (m: Record<string, unknown>) => stdout.emit("data", Buffer.from(JSON.stringify(m) + "\n"));
      return Object.assign(child, { stdout, stderr: new EventEmitter(), kill: () => { child.emit("exit", 0); return true; }, stdin: { write(line: string) {
        const m = JSON.parse(line);
        if (m.method === "initialize") queueMicrotask(() => emit({ id: m.id, result: { userAgent: "codex/synthetic" } }));
        else if (m.method === "thread/read" || m.method === "thread/resume") queueMicrotask(() => emit({ id: m.id, result: { thread: { id: codexSid, cwd: root } } }));
        else if (m.method === "config/read") queueMicrotask(() => emit({ id: m.id, result: { config: { mcp_servers: {} }, layers: [] } }));
        else if (m.method === "turn/start") { codexTurns++; queueMicrotask(() => emit({ id: m.id, result: { turn: { id: "t-1" } } })); }
        return true;
      } } }) as any;
    },
  });
  t.after(() => codexMgr.stopAll());
  const fencedMsg: Record<string, any> = { type: "cc_send", sessionId: codexSid, requestId: "fence-req-1", e2eSenderDeviceId: "phone-A", content: "run once", cwd: root };
  bindNetworkExecutionFence(fencedMsg, () => fenceCurrent); codexMgr.handle(fencedMsg as any);
  fenceCurrent = false; releaseBaseline(); await new Promise(r => setTimeout(r, 25)); assert.equal(codexTurns, 0); baselineWait = undefined;
  codexMgr.handle({ type: "cc_send", sessionId: codexSid, requestId: "fence-req-1", e2eSenderDeviceId: "phone-A", content: "run once", cwd: root } as any);
  await waitUntil("retried Codex turn/start receipted", () => codexReceipts.some(r => r.requestId === "fence-req-1" && r.ok === true)); assert.equal(codexTurns, 1);
  codexMgr.handle({ type: "cc_send", sessionId: codexSid, requestId: "fence-req-1", e2eSenderDeviceId: "phone-A", content: "run once", cwd: root } as any);
  assert.equal(codexReceipts.some(r => r.requestId === "fence-req-1" && r.ok === true && r.duplicate === true), true); codexMgr.stopAll();

  // 2. ACP gb_prompt via SelfHostedGrokChannel: fresh outer requestId + same inner encrypted requestId; post-handoff failure -> unknown.
  const acpWork = path.join(root, "acp-work"), fakeKimi = path.join(root, "fake-kimi");
  await mkdir(acpWork, { recursive: true });
  await writeFile(fakeKimi, [
    "#!/usr/bin/env node",
    `let buf = "", calls = 0; const send = m => process.stdout.write(JSON.stringify(m) + "\\n"); process.stdin.on("end", () => process.exit(0));`,
    `process.stdin.on("data", d => { buf += d; for (let i; (i = buf.indexOf("\\n")) >= 0; ) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue; const m = JSON.parse(line), reply = result => send({ jsonrpc: "2.0", id: m.id, result });`,
    `  if (m.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } }); else if (m.method === "session/list") reply({ sessions: [{ sessionId: "s1", cwd: ${JSON.stringify(acpWork)}, title: "ACP" }] }); else if (m.method === "session/load") reply({});`,
    `  else if (m.method === "session/prompt") { calls++; if (m.params?.prompt?.[0]?.text === "fail-after-handoff") send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "upstream died" } }); else { send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "acp-ok-" + calls } } } }); reply({ stopReason: "end_turn" }); } } } });`,
  ].join("\n") + "\n", { mode: 0o755 });
  process.env.NEXTING_KIMI_BIN = fakeKimi;

  const [{ generateDeviceKeyPair }, { SessionKeyStore, memorySessionKeyPersistence }, { SELF_HOSTED_GROK_SESSION, SelfHostedGrokChannel }, { createAcpSessions }] = await Promise.all([
    import("../../packages/bridge/cc-bridge/src/e2e/crypto.js"), import("../../packages/bridge/cc-bridge/src/e2e/key-store.js"),
    import("../../packages/bridge/cc-bridge/src/selfhost/grok-channel.js"), import("../../packages/bridge/cc-bridge/src/selfhost/acp-sessions.js"),
  ]);
  const acpIdentity = generateDeviceKeyPair(), keyStore = new SessionKeyStore({ load: () => acpIdentity, save() {} }, { persistence: memorySessionKeyPersistence(), accountScope: "acp-scope", engine: "kimi" });
  const channel = new SelfHostedGrokChannel({ syncFromCloud: async () => {}, handleCloudFrame() {}, ensureSession: async () => {}, hasSession: id => keyStore.hasCek(id), peerRevision: () => 1, sequenceRecoveryDirectory: () => undefined } as any, keyStore, "bridge-acp", "kimi");
  await channel.synchronize();
  const cek = keyStore.cekFor(SELF_HOSTED_GROK_SESSION), bridgeEpoch = String((channel.hello() as Record<string, unknown>).e2eBridgeEpoch);
  let acpSeq = 0; const acpClientCodec = new BrowserCodec(async () => cek, "phone-A", async () => ++acpSeq), acpEvents: Array<Record<string, any>> = [];
  const { sessionOwnership } = await import("../../packages/bridge/cc-bridge/src/session-ownership.js");
  const ownership = sessionOwnership("kimi", "acp-scope", "synthetic", acpWork);
  ownership.created("s1");
  const acp = createAcpSessions("kimi", f => acpEvents.push(f), () => {}, { log: () => {}, ownership });
  try {
    await acp.list();
    const wrapOuter = async (inner: Record<string, unknown>) => channel.decrypt(await acpClientCodec.encrypt({ type: "selfhost_grok_request", sessionId: SELF_HOSTED_GROK_SESSION, requestId: randomUUID(), payload: inner }, bridgeEpoch, 1, keyStore.currentRevision(SELF_HOSTED_GROK_SESSION)));
    const innerOk = { type: "gb_prompt", sessionId: "s1", requestId: "p-ok", content: "hello" }, opened1 = await wrapOuter(innerOk), opened2 = await wrapOuter(innerOk);
    assert.equal(opened1.e2eSenderDeviceId, "phone-A"); await Promise.all([acp.dispatch(opened1), acp.dispatch(opened2)]);
    assert.ok(acpEvents.findIndex(e => e.kind === "text") < acpEvents.findIndex(e => e.kind === "send_receipt" && e.payload.requestId === "p-ok"));
    const okReceipts = acpEvents.filter(e => e.kind === "send_receipt" && e.payload.requestId === "p-ok").map(e => e.payload);
    assert.equal(okReceipts.length, 2); assert.equal(okReceipts.some(r => r.ok === true && r.duplicate === true), true); assert.equal(acpEvents.filter(e => e.kind === "text").length, 1);
    await acp.dispatch({ ...innerOk, e2eSenderDeviceId: "phone-B" }); assert.equal(acpEvents.filter(e => e.kind === "text").length, 2);
    const innerFail = { type: "gb_prompt", sessionId: "s1", requestId: "p-fail", content: "fail-after-handoff" };
    await acp.dispatch(await wrapOuter(innerFail)); await acp.dispatch(await wrapOuter(innerFail));
    const failReceipts = acpEvents.filter(e => e.kind === "send_receipt" && e.payload.requestId === "p-fail").map(e => e.payload);
    assert.equal(failReceipts[0]?.ok, false); assert.equal(failReceipts[0]?.state, "unknown");
    assert.deepEqual(failReceipts[1], { requestId: "p-fail", ok: false, state: "unknown", safeToRetry: false, duplicate: true });
  } finally { acp.stop(); }

  // 3. Safe deploy/computer.mjs check + inspectCli version probe.
  const fakeHome = path.join(root, "home"), computerHome = path.join(root, "computer-home"), binDir = path.join(root, "bin");
  await Promise.all([mkdir(path.join(fakeHome, ".claude", "projects"), { recursive: true }), mkdir(binDir, { recursive: true })]);
  // The probe follows the account's real login shell (zsh on macOS, usually bash on Linux): both rc files carry the unreadable proxy.
  await Promise.all([writeFile(path.join(fakeHome, ".claude", ".credentials.json"), "{}", { mode: 0o600 }), ...[".zshrc", ".bashrc"].map(rc => writeFile(path.join(fakeHome, rc), 'export HTTPS_PROXY="$(cat /nonexistent)"\n', { mode: 0o600 }))]);
  const stubCli = async (name: string, v: string) => { const f = path.join(binDir, name); await writeFile(f, `#!/bin/sh\nif [ "$1" = "--version" ] || [ "$1" = "--help" ]; then printf '%s\\n' ${JSON.stringify(v)}; exit 0; fi\nexit 93\n`, { mode: 0o755 }); return f; };
  const [claudeBin, codexBin, cursorBin] = await Promise.all([stubCli("claude", "2.1.332 (Claude Code)"), stubCli("codex", "codex-cli 0.171.0-alpha.13.2"), stubCli("cursor-agent", "cursor-agent 2026.10.22-27dcf5f")]);
  // Live programs outrank shell defaults. Keep this child on an empty process
  // table even when a real editor is running on the machine executing the test.
  const fixture = path.join(binDir, "empty-machine.cjs");
  await writeFile(fixture, `
    const cp = require("node:child_process");
    const original = cp.execFileSync;
    cp.execFileSync = (program, ...args) => {
      if (program === "ps") return "";
      if (program === "/usr/bin/security") throw Object.assign(new Error("No test key"), { status: 44 });
      return original(program, ...args);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const { writeEgressChoice } = await import("../../packages/bridge/cc-bridge/src/selfhost/agent-readiness.js");
  for (const [id, egress] of [["cc", "claude"], ["codex", "codex"]] as const) { const stateDir = path.join(computerHome, "bridge-state", "unpaired", id); await mkdir(stateDir, { recursive: true, mode: 0o700 }); writeEgressChoice(stateDir, egress, { direct: true }); }
  const isolatedEnv: NodeJS.ProcessEnv = { PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: fakeHome, SHELL: "/bin/zsh", NEXTING_CC_CLAUDE_BIN: claudeBin, NEXTING_CODEX_BIN: codexBin, NEXTING_CURSOR_AGENT_BIN: cursorBin };
  const { stdout } = await runFile(process.execPath, ["--require", fixture, path.join(repoRoot, "deploy/computer.mjs"), "check", "--self-host", "--home", computerHome, "--engines", "cc,codex,cursor,hermes"], { cwd: repoRoot, env: isolatedEnv, timeout: 10_000 });
  for (const re of [/Claude Code\s+connected/, /Codex\s+not logged in/, /Cursor\s+blocked: network exit unknown/, /Hermes\s+not found/]) assert.match(stdout, re);
  const { inspectCli } = await import("../../packages/bridge/cc-bridge/src/cli-paths.js");
  assert.equal((await inspectCli("claude", { home: fakeHome, env: isolatedEnv, platform: "darwin" })).version, "2.1.332 (Claude Code)");
  assert.equal((await inspectCli("codex", { home: fakeHome, env: isolatedEnv, platform: "darwin" })).version, "codex-cli 0.171.0-alpha.13.2");
  assert.equal((await inspectCli("cursor", { home: fakeHome, env: isolatedEnv, platform: "darwin" })).version, "cursor-agent 2026.10.22-27dcf5f");
  assert.equal((await inspectCli("grok", { home: fakeHome, env: { ...isolatedEnv, NEXTING_GROK_BIN: claudeBin }, platform: "darwin" })).error, "cli_engine_mismatch");
  await assert.rejects(stat(path.join(computerHome, "service", "state.json")), { code: "ENOENT" });
});
