import assert from "node:assert/strict";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const requireWeb = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const { build } = requireWeb("esbuild");
const requireRelay = createRequire(new URL("../../packages/relay/package.json", import.meta.url));
const { WebSocket } = requireRelay("ws");

const vectors = JSON.parse(
  fs.readFileSync(new URL("./vectors/e2ee-approval-v1.json", import.meta.url), "utf8"),
);

async function bundleModule(entryUrl, extraPlugins = []) {
  const result = await build({
    entryPoints: [fileURLToPath(entryUrl)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    plugins: [
      {
        name: "pure-node-imports",
        setup(b) {
          b.onResolve({ filter: /^node:/ }, args => ({ path: args.path, external: true, sideEffects: false }));
        },
      },
      ...extraPlugins,
    ],
  });
  const dataUrl = "data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text, "utf8").toString("base64");
  return import(dataUrl);
}

async function importWebIdentity(identityRecord) {
  const privateKey = await globalThis.crypto.subtle.importKey(
    "pkcs8",
    Buffer.from(identityRecord.pkcs8DerB64, "base64"),
    "X25519",
    false,
    ["deriveBits"],
  );
  return { publicKey: identityRecord.spkiDerB64, privateKey };
}

test("web crypto, BrowserCodec, and BrowserSequenceRecovery pass all shared E2EE and sequence recovery vectors", async () => {
  const webCrypto = await bundleModule(new URL("../../apps/web/src/crypto.ts", import.meta.url));
  const webSeq = await bundleModule(new URL("../../apps/web/src/sequence-recovery.ts", import.meta.url));

  const { identities, envelopeV1, keyWrapV1, protectedFramesV2, hostedPairingV1, sequenceRecoveryV1, revocationRejectionV1 } = vectors;

  // 1. Envelope v1 text + binary media + strict non-canonical base64 rejection
  const cek = Uint8Array.from(Buffer.from(envelopeV1.text.cekHex, "hex"));
  assert.equal(await webCrypto.open(envelopeV1.text.sealed, cek, envelopeV1.text.aad), envelopeV1.text.plaintextUtf8);
  await assert.rejects(() => webCrypto.open(envelopeV1.text.tamperedTagSealed, cek, envelopeV1.text.aad));
  await assert.rejects(() => webCrypto.open(envelopeV1.text.sealed, cek, envelopeV1.text.wrongAad));
  await assert.rejects(() => webCrypto.open(envelopeV1.text.nonCanonicalBase64Sealed, cek, envelopeV1.text.aad), /Noncanonical base64/);
  await assert.rejects(() => webCrypto.open("plain", cek, envelopeV1.text.aad));

  const mediaCek = Uint8Array.from(Buffer.from(envelopeV1.binaryMedia.cekHex, "hex"));
  const mediaOpened = await webCrypto.openBytes(
    Uint8Array.from(Buffer.from(envelopeV1.binaryMedia.sealedHex, "hex")),
    mediaCek,
    envelopeV1.binaryMedia.aad,
  );
  assert.equal(Buffer.from(mediaOpened).toString("hex"), envelopeV1.binaryMedia.plaintextHex);
  await assert.rejects(() =>
    webCrypto.openBytes(Uint8Array.from(Buffer.from(envelopeV1.binaryMedia.tamperedHex, "hex")), mediaCek, envelopeV1.binaryMedia.aad),
  );
  await assert.rejects(() =>
    webCrypto.openBytes(Uint8Array.from(Buffer.from(envelopeV1.binaryMedia.sealedHex, "hex")), mediaCek, envelopeV1.binaryMedia.wrongAad),
  );

  // 2. Key wrap v1 (exact 104-byte + canonical base64 + wrong recipient + wrong session)
  const approvedId = await importWebIdentity(identities.approvedPhone);
  const revokedId = await importWebIdentity(identities.revokedPhone);
  const unwrapped = await webCrypto.unwrap(keyWrapV1.wrappedCek, approvedId, keyWrapV1.sessionId);
  assert.equal(Buffer.from(unwrapped).toString("hex"), keyWrapV1.cekHex);

  await assert.rejects(() => webCrypto.unwrap(keyWrapV1.wrappedCek, revokedId, keyWrapV1.sessionId));
  await assert.rejects(() => webCrypto.unwrap(keyWrapV1.wrappedCek, approvedId, keyWrapV1.invalidCases.wrongSessionId));
  await assert.rejects(() => webCrypto.unwrap(keyWrapV1.invalidCases.truncatedWrapped, approvedId, keyWrapV1.sessionId), /Invalid wrapped key length/);
  await assert.rejects(() => webCrypto.unwrap(keyWrapV1.invalidCases.shortPayloadWrapped, approvedId, keyWrapV1.sessionId), /Invalid wrapped key length/);
  await assert.rejects(() => webCrypto.unwrap(keyWrapV1.invalidCases.nonCanonicalBase64Wrapped, approvedId, keyWrapV1.sessionId), /Noncanonical base64/);

  // Revoked phone cannot unwrap rotated CEK; approved phone succeeds
  const rotatedCek = await webCrypto.unwrap(
    revocationRejectionV1.rotatedWrappedForApproved,
    approvedId,
    revocationRejectionV1.controlSessionId,
  );
  assert.equal(Buffer.from(rotatedCek).toString("hex"), revocationRejectionV1.rotatedCekHex);
  await assert.rejects(() =>
    webCrypto.unwrap(revocationRejectionV1.rotatedWrappedForApproved, revokedId, revocationRejectionV1.controlSessionId),
  );

  // 3. Hosted pairing MACs via WebCrypto
  assert.equal(
    (await webCrypto.pairingMac(hostedPairingV1.pairingMaterialB64Url, vectors.cryptoSpec.pairingIdInfo, "")).slice(0, 22),
    hostedPairingV1.expectedPairingId,
  );
  assert.equal(
    await webCrypto.pairingMac(
      hostedPairingV1.pairingMaterialB64Url,
      vectors.cryptoSpec.phoneApprovalInfo,
      hostedPairingV1.expectedApprovalMessage,
    ),
    hostedPairingV1.expectedApprovalMac,
  );
  assert.equal(
    await webCrypto.pairingMac(
      hostedPairingV1.pairingMaterialB64Url,
      vectors.cryptoSpec.phoneBootstrapInfo,
      hostedPairingV1.expectedBootstrapMessage,
    ),
    hostedPairingV1.expectedBootstrapMac,
  );

  // 4. BrowserCodec decrypt of v2 outbound frames + replay & tamper rejection
  const controlCek = Uint8Array.from(Buffer.from(protectedFramesV2.controlCekHex, "hex"));
  const ccCek = Uint8Array.from(Buffer.from(protectedFramesV2.ccCekHex, "hex"));
  const keyMap = new Map([
    [`${protectedFramesV2.controlSessionId}:1`, controlCek],
    [`${protectedFramesV2.ccSessionId}:1`, ccCek],
  ]);
  let seqOut = 0;
  const codec = new webCrypto.BrowserCodec(
    async (sessionId, rev) => {
      const hit = keyMap.get(`${sessionId}:${rev}`);
      if (!hit) throw new Error("missing_key");
      return hit;
    },
    identities.approvedPhone.deviceId,
    async () => ++seqOut,
  );

  // Tampered proof/requestId must fail WITHOUT consuming high-water sequence
  const tamperedEvent = structuredClone(protectedFramesV2.selfhostGrokEvent.wireFrame);
  tamperedEvent.requestId = "evt-tampered";
  await assert.rejects(() => codec.decrypt(tamperedEvent, identities.bridge.deviceId, protectedFramesV2.bridgeEpoch));

  const openedEvent = await codec.decrypt(
    structuredClone(protectedFramesV2.selfhostGrokEvent.wireFrame),
    identities.bridge.deviceId,
    protectedFramesV2.bridgeEpoch,
  );
  assert.deepEqual(openedEvent.payload, protectedFramesV2.selfhostGrokEvent.innerPayload);
  // Replay of same sequence rejected
  await assert.rejects(
    () => codec.decrypt(structuredClone(protectedFramesV2.selfhostGrokEvent.wireFrame), identities.bridge.deviceId, protectedFramesV2.bridgeEpoch),
    webCrypto.ReplayRejectedError,
  );

  const openedCc = await codec.decrypt(
    structuredClone(protectedFramesV2.ccControlRequest.wireFrame),
    identities.bridge.deviceId,
    protectedFramesV2.bridgeEpoch,
  );
  assert.equal(openedCc.toolName, protectedFramesV2.ccControlRequest.toolName);
  assert.deepEqual(openedCc.input, protectedFramesV2.ccControlRequest.input);

  // 5. BrowserSequenceRecovery deterministic vector verification + live bridge interop
  const bridgeIdentity = await importWebIdentity(identities.bridge);
  const { scope, frames, stageAads, minimumNextSequence } = sequenceRecoveryV1;
  const clientSecret = await webCrypto.unwrap(frames.begin.payload, bridgeIdentity, stageAads.beginWrap);
  assert.equal(Buffer.from(clientSecret).toString("hex"), sequenceRecoveryV1.clientEphemeralHex);
  const wrappedPeer = await webCrypto.open(frames.challenge.payload, clientSecret, stageAads.challenge);
  const peerSecret = await webCrypto.unwrap(wrappedPeer, approvedId, stageAads.peerWrap);
  assert.equal(Buffer.from(peerSecret).toString("hex"), sequenceRecoveryV1.peerEphemeralHex);
  assert.equal(await webCrypto.open(frames.confirm.payload, peerSecret, stageAads.confirm), vectors.cryptoSpec.sequenceConfirmPlaintext);
  assert.deepEqual(JSON.parse(await webCrypto.open(frames.floor.payload, clientSecret, stageAads.floor)), {
    minimumNextSequence,
  });

  // Live interop between web BrowserSequenceRecovery and compiled bridge SelfHostedSequenceRecovery
  const { SelfHostedSequenceRecovery } = await import("../../packages/bridge/cc-bridge/dist/selfhost/sequence-recovery.js");
  const bridgeRecovery = new SelfHostedSequenceRecovery(
    {
      deviceIdentity: () => ({
        publicKeyB64: identities.bridge.spkiDerB64,
        privateKeyB64: identities.bridge.pkcs8DerB64,
      }),
      sequenceRecoveryFloor: () => sequenceRecoveryV1.restartReservationScenario.expectedFloorAfterRestart,
    },
    () => ({
      accountScope: scope.accountScope,
      engine: scope.engine,
      bridgeId: scope.bridgeId,
      sourceDeviceId: scope.sourceDeviceId,
      bridgeEpoch: scope.bridgeEpoch,
      peerRevision: scope.peerRevision,
      peers: [{ deviceId: identities.approvedPhone.deviceId, publicKey: identities.approvedPhone.spkiDerB64 }],
    }),
  );

  let recordedFloor = 0;
  const browserRecovery = new webSeq.BrowserSequenceRecovery(
    { ...scope, requestId: "seq-interop-web-bridge-1" },
    approvedId,
    identities.bridge.spkiDerB64,
    () => true,
    async floorValue => { recordedFloor = floorValue; },
  );
  const liveBegin = await browserRecovery.begin();
  const liveChallenge = bridgeRecovery.handle(liveBegin);
  const liveConfirm = await browserRecovery.receive(liveChallenge);
  const liveFloor = bridgeRecovery.handle(liveConfirm);
  await browserRecovery.receive(liveFloor);
  assert.equal(browserRecovery.complete, true);
  assert.equal(recordedFloor, sequenceRecoveryV1.restartReservationScenario.expectedFloorAfterRestart);

  // Extra field in sequence floor payload must be rejected by BrowserSequenceRecovery
  const strictBrowser = new webSeq.BrowserSequenceRecovery(
    scope,
    approvedId,
    identities.bridge.spkiDerB64,
    () => true,
    async () => { throw new Error("should_not_advance"); },
  );
  // Inject deterministic client secret and stage to verify extra-field floor rejection
  Object.assign(strictBrowser, { secret: clientSecret, stage: "floor" });
  await assert.rejects(() => strictBrowser.receive(frames.extraFieldFloor), /Invalid sequence floor/);
});

test("apps/web/native crypto shim and nativeApproval pass all shared protocol and approval vectors", async () => {
  // 1. Test apps/web/native/crypto.js with a CryptoKit-equivalent nativeCall/nativeOpenEnvelope bridge
  const nativeCryptoBuild = await build({
    entryPoints: [fileURLToPath(new URL("../../apps/web/native/crypto.js", import.meta.url))],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "NativeCrypto",
  });

  const handles = new Map([
    ["approved-handle", vectors.identities.approvedPhone.pkcs8DerB64],
    ["revoked-handle", vectors.identities.revokedPhone.pkcs8DerB64],
  ]);

  function openEnvelopeNative(sealed, keyB64, aad) {
    try {
      if (typeof sealed !== "string" || !sealed.startsWith("e2e:v1:")) throw new Error("Unencrypted");
      const rawB64 = sealed.slice(7);
      const buf = Buffer.from(rawB64, "base64");
      if (buf.toString("base64") !== rawB64 || buf.length < 28) throw new Error("Invalid envelope");
      const decipher = createDecipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), buf.subarray(0, 12));
      decipher.setAAD(Buffer.from(aad, "utf8"));
      decipher.setAuthTag(buf.subarray(buf.length - 16));
      return { value: decipher.update(buf.subarray(12, buf.length - 16), undefined, "utf8") + decipher.final("utf8") };
    } catch (err) {
      return { error: String(err?.message ?? err) };
    }
  }

  function nativeCall(name, argsJson) {
    try {
      const args = JSON.parse(argsJson);
      if (name === "base64") return JSON.stringify({ value: Buffer.from(args[0]).toString("base64") });
      if (name === "bytes") return JSON.stringify({ value: Array.from(Buffer.from(args[0], "base64")) });
      if (name === "seal") {
        const [plain, keyB64, aad] = args;
        const nonce = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), nonce);
        cipher.setAAD(Buffer.from(aad, "utf8"));
        const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
        return JSON.stringify({ value: "e2e:v1:" + Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString("base64") });
      }
      if (name === "openBytes") {
        const [dataB64, keyB64, aad] = args;
        const buf = Buffer.from(dataB64, "base64");
        const decipher = createDecipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), buf.subarray(0, 12));
        decipher.setAAD(Buffer.from(aad, "utf8"));
        decipher.setAuthTag(buf.subarray(buf.length - 16));
        const out = Buffer.concat([decipher.update(buf.subarray(12, buf.length - 16)), decipher.final()]);
        return JSON.stringify({ value: out.toString("base64") });
      }
      if (name === "unwrap") {
        const [wrapped, handle, context] = args;
        if (typeof wrapped !== "string" || !wrapped.startsWith("wrap:v1:")) throw new Error("Invalid wrapped key");
        const rawB64 = wrapped.slice(8);
        const buf = Buffer.from(rawB64, "base64");
        if (buf.toString("base64") !== rawB64 || buf.length !== 104) throw new Error("Invalid wrapped key length");
        const priv = createPrivateKey({ key: Buffer.from(handles.get(handle), "base64"), format: "der", type: "pkcs8" });
        const ephPub = createPublicKey({ key: buf.subarray(0, 44), format: "der", type: "spki" });
        const shared = Buffer.from(diffieHellman({ privateKey: priv, publicKey: ephPub }));
        const wrapKey = Buffer.from(hkdfSync("sha256", shared, Buffer.from(context, "utf8"), "pinclaw-e2e-cek-wrap", 32));
        const decipher = createDecipheriv("aes-256-gcm", wrapKey, buf.subarray(44, 56));
        decipher.setAuthTag(buf.subarray(88, 104));
        const out = Buffer.concat([decipher.update(buf.subarray(56, 88)), decipher.final()]);
        return JSON.stringify({ value: out.toString("base64") });
      }
      if (name === "pairingMac") {
        const [secretB64Url, info, message] = args;
        const key = Buffer.from(hkdfSync("sha256", Buffer.from(secretB64Url, "base64url"), Buffer.alloc(0), info, 32));
        return JSON.stringify({ value: createHmac("sha256", key).update(message, "utf8").digest("base64url") });
      }
      throw new Error("unknown_native_call:" + name);
    } catch (err) {
      return JSON.stringify({ error: String(err?.message ?? err) });
    }
  }

  const cryptoCtx = { nativeCall, nativeOpenEnvelope: openEnvelopeNative, Uint8Array };
  runInNewContext(nativeCryptoBuild.outputFiles[0].text, cryptoCtx);
  const nc = cryptoCtx.NativeCrypto;

  const { envelopeV1, keyWrapV1, hostedPairingV1 } = vectors;
  const textCek = Uint8Array.from(Buffer.from(envelopeV1.text.cekHex, "hex"));
  assert.equal(await nc.open(envelopeV1.text.sealed, textCek, envelopeV1.text.aad), envelopeV1.text.plaintextUtf8);
  await assert.rejects(() => nc.open(envelopeV1.text.nonCanonicalBase64Sealed, textCek, envelopeV1.text.aad));
  await assert.rejects(() => nc.open(envelopeV1.text.tamperedTagSealed, textCek, envelopeV1.text.aad));

  const unwrapped = await nc.unwrap(keyWrapV1.wrappedCek, { handle: "approved-handle" }, keyWrapV1.sessionId);
  assert.equal(Buffer.from(unwrapped).toString("hex"), keyWrapV1.cekHex);
  await assert.rejects(() => nc.unwrap(keyWrapV1.wrappedCek, { handle: "revoked-handle" }, keyWrapV1.sessionId));
  await assert.rejects(() => nc.unwrap(keyWrapV1.invalidCases.nonCanonicalBase64Wrapped, { handle: "approved-handle" }, keyWrapV1.sessionId));

  const nativeMedia = await nc.openBytes(
    Uint8Array.from(Buffer.from(envelopeV1.binaryMedia.sealedHex, "hex")),
    Uint8Array.from(Buffer.from(envelopeV1.binaryMedia.cekHex, "hex")),
    envelopeV1.binaryMedia.aad,
  );
  assert.equal(Buffer.from(nativeMedia).toString("hex"), envelopeV1.binaryMedia.plaintextHex);

  assert.equal(
    await nc.pairingMac(
      hostedPairingV1.pairingMaterialB64Url,
      vectors.cryptoSpec.phoneApprovalInfo,
      hostedPairingV1.expectedApprovalMessage,
    ),
    hostedPairingV1.expectedApprovalMac,
  );

  // 2. Test apps/web/native/approval.js against all engine approval vectors
  const approvalBuild = await build({
    entryPoints: [fileURLToPath(new URL("../../apps/web/native/approval.js", import.meta.url))],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "NativeApproval",
  });
  const approvalCtx = { crypto: { randomUUID } };
  runInNewContext(approvalBuild.outputFiles[0].text, approvalCtx);
  const { nativeApproval } = approvalCtx.NativeApproval;

  for (const c of vectors.approvalsAndDedupV1.nativeApprovalCases) {
    const card = nativeApproval(c.engine, c.frame, c.row, c.row.capabilityRevision);
    assert.ok(card, `expected card for ${c.name}`);
    assert.equal(card.id, c.expectedId, c.name);
    if (c.expectedTitle) assert.equal(card.title, c.expectedTitle, c.name);
    if (c.expectedHint) assert.equal(card.hint, c.expectedHint, c.name);
    assert.deepEqual(Array.from(card.actions, a => a.label), c.expectedActionLabels, c.name);
    if (c.expectedResponses) {
      assert.deepEqual(JSON.parse(JSON.stringify(Array.from(card.actions, a => a.response()))), c.expectedResponses, c.name);
    }
    if (c.expectedResponseTypes) {
      assert.deepEqual(Array.from(card.actions, a => a.response().type), c.expectedResponseTypes, c.name);
    }
    // Session mismatch must return undefined (fenced to target session)
    assert.equal(nativeApproval(c.engine, { ...c.frame, sessionId: "wrong-session" }, c.row, c.row.capabilityRevision), undefined);
  }
});

test("relay deduplicates operationId/requestId/intentId/e2eFrameId and enforces device revocation rejection", async t => {
  const { initializeState } = await import("../../packages/relay/dist/state.js");
  const { createAgentControlService } = await import("../../packages/relay/dist/server.js");
  const { BRIDGE_PATHS, HELLO } = await import("../../packages/relay/dist/protocol.js");

  const dir = await mkdtemp(path.join(os.tmpdir(), "kr2-relay-vectors-"));
  const engine = vectors.approvalsAndDedupV1.duplicateIdentifiers.relayEngine;
  const owner = await initializeState(dir, "http://127.0.0.1:0", [engine]);
  const service = await createAgentControlService({ dataDirectory: dir, publicUrl: owner.serverUrl });
  const origin = await service.listen(0);
  const sockets = [];
  t.after(async () => {
    for (const s of sockets) s.terminate();
    await service.close();
    await rm(dir, { recursive: true, force: true });
  });

  const api = async (route, token, body, method = body === undefined ? "GET" : "POST") => {
    const res = await fetch(origin + route, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  // Pair a second phone so we can verify revocation isolation
  const secondPhone = (
    await api("/selfhost/pair", owner.adminToken, { label: "Revocable Phone", engines: [engine] })
  ).body;
  const bridgeToken = owner.bridges[engine].token;
  const bridgeId = owner.bridges[engine].bridgeId;

  // Register device keys from deterministic vector identities
  const regBridge = await api(`/api/v1/${engine}/device-keys`, bridgeToken, {
    deviceId: bridgeId,
    deviceKind: "bridge",
    publicKey: vectors.identities.bridge.spkiDerB64,
  });
  assert.equal(regBridge.status, 200);
  const regApproved = await api(`/api/v1/${engine}/device-keys`, owner.web.token, {
    deviceId: owner.web.deviceId,
    deviceKind: "phone",
    publicKey: vectors.identities.approvedPhone.spkiDerB64,
  });
  assert.equal(regApproved.status, 200);
  const regRevoked = await api(`/api/v1/${engine}/device-keys`, secondPhone.token, {
    deviceId: secondPhone.deviceId,
    deviceKind: "phone",
    publicKey: vectors.identities.revokedPhone.spkiDerB64,
  });
  assert.equal(regRevoked.status, 200);

  // Upload __grok_control__ session key for approved phone so relay admits selfhost_send
  const peerDir = (await api(`/api/v1/${engine}/peer-keys?exclude=${bridgeId}`, bridgeToken)).body;
  const uploadControl = await api(`/api/v1/${engine}/session-keys`, bridgeToken, {
    sessionId: "__grok_control__",
    keyRevision: 1,
    peerRevision: peerDir.revision,
    keys: [
      { deviceId: owner.web.deviceId, wrappedCek: vectors.keyWrapV1.wrappedCek },
      { deviceId: secondPhone.deviceId, wrappedCek: vectors.keyWrapV1.wrappedCek },
    ],
  });
  assert.equal(uploadControl.status, 200);

  // Connect bridge, approved phone, and revocable phone WS
  const openWire = async (url, opts) => {
    const ws = new WebSocket(url, opts);
    sockets.push(ws);
    const queue = [];
    const waiters = [];
    ws.on("message", raw => {
      const msg = JSON.parse(raw.toString());
      const idx = waiters.findIndex(w => w.pred(msg));
      if (idx >= 0) waiters.splice(idx, 1)[0].resolve(msg);
      else queue.push(msg);
    });
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    const next = (pred, label = "message") => {
      const idx = queue.findIndex(pred);
      if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout_waiting_" + label)), 3000);
        waiters.push({ pred, resolve: msg => { clearTimeout(timer); resolve(msg); } });
      });
    };
    return { ws, next };
  };

  const bridgeWire = await openWire(origin.replace("http:", "ws:") + BRIDGE_PATHS[engine], {
    headers: { authorization: `Bearer ${bridgeToken}` },
  });
  bridgeWire.ws.send(JSON.stringify({
    type: HELLO[engine],
    bridgeId,
    e2eBridgeEpoch: vectors.protectedFramesV2.bridgeEpoch,
    protectedTransport: "selfhost-grok-v2",
    controlSessionId: "__grok_control__",
    e2eEnabled: true,
  }));
  await bridgeWire.next(m => m.type === "e2e_policy", "e2e_policy");
  bridgeWire.ws.send(JSON.stringify({
    type: "e2e_policy_ack",
    enabled: true,
    revision: 1,
    snapshotSynchronized: true,
    e2ePeerRevision: peerDir.revision,
  }));

  const approvedWire = await openWire(origin.replace("http:", "ws:") + "/selfhost/connect", { origin });
  approvedWire.ws.send(JSON.stringify({ type: "selfhost_auth", token: owner.web.token, engine, bridgeId }));
  const approvedReady = await approvedWire.next(m => m.type === "selfhost_ready", "selfhost_ready");

  const revokedWire = await openWire(origin.replace("http:", "ws:") + "/selfhost/connect", { origin });
  const closePromise = new Promise(resolve => revokedWire.ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  revokedWire.ws.send(JSON.stringify({ type: "selfhost_auth", token: secondPhone.token, engine, bridgeId }));
  await revokedWire.next(m => m.type === "selfhost_ready", "revoked_selfhost_ready");

  // Re-acknowledge synchronized snapshot after all phones have attached (agent channel resets snapshotAck on attach)
  bridgeWire.ws.send(JSON.stringify({
    type: "e2e_policy_ack",
    enabled: true,
    revision: 1,
    snapshotSynchronized: true,
    e2ePeerRevision: peerDir.revision,
  }));
  await approvedWire.next(m => m.type === "selfhost_status" && m.status === "ready", "selfhost_status_ready");

  // Duplicate operationId / requestId / intentId / e2eFrameId deduplication on relay selfhost_send
  const dedup = vectors.approvalsAndDedupV1.duplicateIdentifiers;
  const baseWriteFrame = {
    type: "selfhost_grok_request",
    sessionId: "__grok_control__",
    requestId: dedup.requestId,
    intentId: dedup.intentId,
    e2eFrameId: dedup.e2eFrameId,
    e2ePeerRevision: peerDir.revision,
    e2eKeyRevision: 1,
    e2eAadVersion: 2,
    e2eSenderDeviceId: owner.web.deviceId,
    e2eSequence: 1,
    e2eBridgeEpoch: vectors.protectedFramesV2.bridgeEpoch,
    payload: vectors.protectedFramesV2.selfhostGrokRequest.wireFrame.payload,
    e2eFrameProof: vectors.protectedFramesV2.selfhostGrokRequest.wireFrame.e2eFrameProof,
  };

  approvedWire.ws.send(JSON.stringify({
    type: "selfhost_send",
    operationId: dedup.operationId,
    epoch: approvedReady.epoch,
    frame: baseWriteFrame,
  }));
  const firstAck = await approvedWire.next(
    m => m.type === "selfhost_forwarded" || m.type === "selfhost_error",
    "selfhost_forwarded",
  );
  assert.equal(firstAck.type, "selfhost_forwarded", JSON.stringify(firstAck));
  assert.equal(firstAck.operationId, dedup.operationId);

  // Replaying with same operationId, same requestId, same intentId, or same e2eFrameId must return outcome_unknown
  const variants = [
    { operationId: dedup.operationId, frame: { ...baseWriteFrame, requestId: "req-alt-1", intentId: "int-alt-1", e2eFrameId: randomUUID(), e2eSequence: 2 } },
    { operationId: "op-alt-2", frame: { ...baseWriteFrame, intentId: "int-alt-2", e2eFrameId: randomUUID(), e2eSequence: 3 } },
    { operationId: "op-alt-3", frame: { ...baseWriteFrame, requestId: "req-alt-3", e2eFrameId: randomUUID(), e2eSequence: 4 } },
    { operationId: "op-alt-4", frame: { ...baseWriteFrame, requestId: "req-alt-4", intentId: "int-alt-4", e2eSequence: 5 } },
  ];
  for (const variant of variants) {
    approvedWire.ws.send(JSON.stringify({
      type: "selfhost_send",
      operationId: variant.operationId,
      epoch: approvedReady.epoch,
      frame: variant.frame,
    }));
    const errMsg = await approvedWire.next(m => m.type === "selfhost_error", "selfhost_error");
    assert.equal(errMsg.code, dedup.expectedRelayDuplicateError);
  }

  // Device revocation: terminates WS with 4001, rejects HTTP with 401, bumps peerRevision, blocks wrap for revoked peer
  const revokeRes = await api(`/selfhost/devices/${secondPhone.deviceId}`, owner.adminToken, undefined, "DELETE");
  assert.equal(revokeRes.status, 200);
  const closed = await closePromise;
  assert.equal(closed.code, 4001);

  const revokedApi = await api(`/api/v1/${engine}/peer-keys?exclude=${secondPhone.deviceId}`, secondPhone.token);
  assert.equal(revokedApi.status, 401);

  const updatedDir = (await api(`/api/v1/${engine}/peer-keys?exclude=${bridgeId}`, bridgeToken)).body;
  assert.ok(updatedDir.revision > peerDir.revision);
  assert.deepEqual(updatedDir.peers.map(p => p.deviceId), [owner.web.deviceId]);

  // Bridge attempting to upload a wrapped CEK for revoked device must be rejected with 403 peer_denied
  const uploadRevoked = await api(`/api/v1/${engine}/session-keys`, bridgeToken, {
    sessionId: "__grok_control__",
    keyRevision: 2,
    peerRevision: updatedDir.revision,
    keys: [{ deviceId: secondPhone.deviceId, wrappedCek: vectors.keyWrapV1.wrappedCek }],
  });
  assert.equal(uploadRevoked.status, 403);
  assert.equal(uploadRevoked.body.error, "peer_denied");
});
