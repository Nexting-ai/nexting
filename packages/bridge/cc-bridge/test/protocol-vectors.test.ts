import { sessionOwnership } from "../src/session-ownership.js";
import {
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomUUID,
} from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import vectors from "../../../../tests/test/vectors/e2ee-approval-v1.json";
import {
  openBytes,
  openEnvelope,
  safetyNumber,
  sealBytes,
  sealEnvelope,
  unwrapCEK,
  wrapCEK,
  type DeviceKeyPair,
} from "../src/e2e/crypto.js";
import {
  EnvelopeCodec,
  E2EReplayRejectedError,
  e2eAADv2,
  e2eFrameManifestV2,
  e2eFrameProofAADv2,
} from "../src/e2e/codec.js";
import {
  SessionKeyStore,
  memorySessionKeyPersistence,
  type IdentityStore,
} from "../src/e2e/key-store.js";
import { createSelfHostedE2EStores } from "../src/selfhost/e2e-storage.js";
import { controlledSecurity } from "./helpers/controlled-security.js";
import type { GrokE2EKeys } from "../src/engine/grok/e2e-keys.js";
import {
  SelfHostedGrokChannel,
  SELF_HOSTED_GROK_SESSION,
} from "../src/selfhost/grok-channel.js";
import {
  APPROVED_PHONES_ENV,
  PHONE_APPROVAL_INFO,
  PHONE_BOOTSTRAP_INFO,
  approvalMessage,
  approvedPeers,
  bootstrapAllowed,
  bootstrapMessage,
  macMatches,
  pairingKey,
  pairingMac,
} from "../src/selfhost/phone-approvals.js";
import {
  MAX_SEQUENCE_FLOOR,
  SEQUENCE_RECOVERY,
  parseSequenceFrame,
  sequenceAAD,
  sequenceScopeKey,
  validSequenceFloor,
  type SequenceScope,
} from "../src/selfhost/sequence-protocol.js";
import { SelfHostedSequenceRecovery } from "../src/selfhost/sequence-recovery.js";
import { AcpPermissions } from "../src/selfhost/acp-permissions.js";
import { createAcpSessions } from "../src/selfhost/acp-sessions.js";

function identityStore(pair: DeviceKeyPair): IdentityStore {
  let current: DeviceKeyPair | null = pair;
  return {
    load: () => current,
    save: value => {
      current = value;
    },
  };
}

function makeFixedKeyStore(
  pair: DeviceKeyPair,
  engine: "antigravity" | "grok" | "cc",
  persistence = memorySessionKeyPersistence(),
): SessionKeyStore {
  return new SessionKeyStore(identityStore(pair), {
    accountScope: vectors.sequenceRecoveryV1.scope.accountScope,
    engine,
    persistence,
  });
}

function seedKeyStoreCek(store: SessionKeyStore, sessionId: string, cek: Buffer, revision = 1): void {
  store.setCek(sessionId, cek, revision);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("cross-language E2EE and approval protocol vectors (bridge)", () => {
  it("matches envelope v1 text and binary media vectors and rejects tampering", () => {
    expect(vectors.schemaVersion).toBe(1);
    const { text, binaryMedia } = vectors.envelopeV1;
    const cek = Buffer.from(text.cekHex, "hex");
    expect(openEnvelope(text.sealed, cek, text.aad)).toBe(text.plaintextUtf8);
    expect(() => openEnvelope(text.tamperedTagSealed, cek, text.aad)).toThrow();
    expect(() => openEnvelope(text.sealed, cek, text.wrongAad)).toThrow();
    expect(() => openEnvelope("plaintext", cek, text.aad)).toThrow();

    const roundTrip = sealEnvelope(text.plaintextUtf8, cek, text.aad);
    expect(openEnvelope(roundTrip, cek, text.aad)).toBe(text.plaintextUtf8);

    const mediaCek = Buffer.from(binaryMedia.cekHex, "hex");
    const mediaSealed = Buffer.from(binaryMedia.sealedHex, "hex");
    const mediaPlain = Buffer.from(binaryMedia.plaintextHex, "hex");
    expect(openBytes(mediaSealed, mediaCek, binaryMedia.aad).equals(mediaPlain)).toBe(true);
    expect(() => openBytes(Buffer.from(binaryMedia.tamperedHex, "hex"), mediaCek, binaryMedia.aad)).toThrow();
    expect(() => openBytes(mediaSealed, mediaCek, binaryMedia.wrongAad)).toThrow();
    expect(openBytes(sealBytes(mediaPlain, mediaCek, binaryMedia.aad), mediaCek, binaryMedia.aad).equals(mediaPlain)).toBe(true);
  });

  it("matches X25519 key wrap v1 derivation, unwrap, safety number, and invalid rejections", () => {
    const { identities, keyWrapV1, cryptoSpec } = vectors;
    expect(keyWrapV1.rawLength).toBe(cryptoSpec.wrapRawBytes);

    const ephPriv = createPrivateKey({
      key: Buffer.from(identities.ephemeralSessionWrap.pkcs8DerB64, "base64"),
      format: "der",
      type: "pkcs8",
    });
    const recipientPub = createPublicKey({
      key: Buffer.from(identities.approvedPhone.spkiDerB64, "base64"),
      format: "der",
      type: "spki",
    });
    const shared = Buffer.from(diffieHellman({ privateKey: ephPriv, publicKey: recipientPub }));
    expect(shared.toString("hex")).toBe(keyWrapV1.sharedHex);

    const wrapKey = Buffer.from(
      hkdfSync("sha256", shared, Buffer.from(keyWrapV1.sessionId, "utf8"), cryptoSpec.cekWrapInfo, 32),
    );
    expect(wrapKey.toString("hex")).toBe(keyWrapV1.wrapKeyHex);

    const unwrapped = unwrapCEK(
      keyWrapV1.wrappedCek,
      identities.approvedPhone.pkcs8DerB64,
      keyWrapV1.sessionId,
    );
    expect(unwrapped.toString("hex")).toBe(keyWrapV1.cekHex);

    expect(() =>
      unwrapCEK(keyWrapV1.wrappedCek, identities.revokedPhone.pkcs8DerB64, keyWrapV1.sessionId),
    ).toThrow();
    expect(() =>
      unwrapCEK(keyWrapV1.wrappedCek, identities.approvedPhone.pkcs8DerB64, keyWrapV1.invalidCases.wrongSessionId),
    ).toThrow();
    expect(() =>
      unwrapCEK(keyWrapV1.invalidCases.truncatedWrapped, identities.approvedPhone.pkcs8DerB64, keyWrapV1.sessionId),
    ).toThrow();

    const freshWrapped = wrapCEK(unwrapped, identities.approvedPhone.spkiDerB64, keyWrapV1.sessionId);
    expect(Buffer.from(freshWrapped.slice("wrap:v1:".length), "base64").length).toBe(104);
    expect(unwrapCEK(freshWrapped, identities.approvedPhone.pkcs8DerB64, keyWrapV1.sessionId).equals(unwrapped)).toBe(true);

    expect(safetyNumber(identities.bridge.spkiDerB64, identities.approvedPhone.spkiDerB64)).toBe(
      identities.expectedSafetyNumber,
    );
    expect(safetyNumber(identities.approvedPhone.spkiDerB64, identities.bridge.spkiDerB64)).toBe(
      identities.expectedSafetyNumber,
    );
  });

  it("matches v2 protected frame manifests, AADs, authenticated sender binding, and tamper rejection", async () => {
    const { identities, protectedFramesV2 } = vectors;
    const { selfhostGrokRequest, selfhostGrokEvent, ccControlRequest, ccAnswer } = protectedFramesV2;

    expect(e2eFrameManifestV2(selfhostGrokRequest.wireFrame)).toBe(selfhostGrokRequest.manifest);
    expect(e2eAADv2(selfhostGrokRequest.wireFrame, ["payload"], protectedFramesV2.controlSessionId)).toBe(
      selfhostGrokRequest.payloadAad,
    );
    expect(e2eFrameProofAADv2(selfhostGrokRequest.wireFrame, protectedFramesV2.controlSessionId)).toBe(
      selfhostGrokRequest.frameProofAad,
    );

    expect(e2eFrameManifestV2(selfhostGrokEvent.wireFrame)).toBe(selfhostGrokEvent.manifest);
    expect(e2eAADv2(selfhostGrokEvent.wireFrame, ["payload"], protectedFramesV2.controlSessionId)).toBe(
      selfhostGrokEvent.payloadAad,
    );
    expect(e2eFrameProofAADv2(selfhostGrokEvent.wireFrame, protectedFramesV2.controlSessionId)).toBe(
      selfhostGrokEvent.frameProofAad,
    );

    expect(e2eFrameManifestV2(ccControlRequest.wireFrame)).toBe(ccControlRequest.manifest);
    expect(e2eAADv2(ccControlRequest.wireFrame, ["toolName"], protectedFramesV2.ccSessionId)).toBe(
      ccControlRequest.toolNameAad,
    );
    expect(e2eAADv2(ccControlRequest.wireFrame, ["input"], protectedFramesV2.ccSessionId)).toBe(
      ccControlRequest.inputAad,
    );
    expect(e2eFrameProofAADv2(ccControlRequest.wireFrame, protectedFramesV2.ccSessionId)).toBe(
      ccControlRequest.frameProofAad,
    );

    expect(e2eFrameManifestV2(ccAnswer.wireFrame)).toBe(ccAnswer.manifest);
    expect(e2eAADv2(ccAnswer.wireFrame, ["updatedInput"], protectedFramesV2.ccSessionId)).toBe(
      ccAnswer.updatedInputAad,
    );
    expect(e2eFrameProofAADv2(ccAnswer.wireFrame, protectedFramesV2.ccSessionId)).toBe(
      ccAnswer.frameProofAad,
    );

    const bridgePair: DeviceKeyPair = {
      publicKeyB64: identities.bridge.spkiDerB64,
      privateKeyB64: identities.bridge.pkcs8DerB64,
    };
    const keyStore = makeFixedKeyStore(bridgePair, "antigravity");
    const controlCek = Buffer.from(protectedFramesV2.controlCekHex, "hex");
    seedKeyStoreCek(keyStore, SELF_HOSTED_GROK_SESSION, controlCek, 1);
    const ccKeyStore = makeFixedKeyStore(bridgePair, "cc");
    const ccCek = Buffer.from(protectedFramesV2.ccCekHex, "hex");
    seedKeyStoreCek(ccKeyStore, protectedFramesV2.ccSessionId, ccCek, 1);

    const codec = new EnvelopeCodec(keyStore, () => true, identities.bridge.deviceId, protectedFramesV2.bridgeEpoch);
    expect(codec.decryptOutbound(structuredClone(selfhostGrokEvent.wireFrame))).toMatchObject({
      payload: selfhostGrokEvent.innerPayload,
    });
    const ccCodec = new EnvelopeCodec(ccKeyStore, () => true, identities.bridge.deviceId, protectedFramesV2.bridgeEpoch);
    expect(ccCodec.decryptOutbound(structuredClone(ccControlRequest.wireFrame))).toMatchObject({
      toolName: ccControlRequest.toolName,
      input: ccControlRequest.input,
    });
    expect(ccCodec.decryptInbound(structuredClone(ccAnswer.wireFrame))).toMatchObject({
      updatedInput: ccAnswer.updatedInput,
    });
    expect(() => ccCodec.decryptInbound(structuredClone(ccAnswer.wireFrame))).toThrow(E2EReplayRejectedError);

    // SelfHostedGrokChannel verification with matching epoch and peer revision
    const channelKeys: GrokE2EKeys = {
      enabled: () => true,
      peerRevision: () => 1,
      policyRevision: () => 1,
      hasSession: id => keyStore.hasCek(id),
      cekForSession: id => keyStore.cekFor(id),
      syncFromCloud: async () => {},
      ensureSession: async () => {},
      handleCloudFrame() {},
    };
    const channel = new SelfHostedGrokChannel(channelKeys, keyStore, identities.bridge.deviceId, "antigravity");
    // Align process epoch and control key with deterministic vector fixture
    (channel as unknown as { newProcess: boolean; codec: EnvelopeCodec }).newProcess = false;
    (channel as unknown as { codec: EnvelopeCodec }).codec = new EnvelopeCodec(
      keyStore,
      () => true,
      identities.bridge.deviceId,
      protectedFramesV2.bridgeEpoch,
    );
    await channel.synchronize();

    const wire = structuredClone(selfhostGrokRequest.wireFrame) as Record<string, unknown>;
    const mutations = selfhostGrokRequest.tamperMutations;
    expect(() => channel.decrypt({ ...wire, requestId: mutations.alteredRequestId })).toThrow();
    expect(() => channel.decrypt({ ...wire, e2eBridgeEpoch: mutations.alteredBridgeEpoch })).toThrow();
    expect(() => channel.decrypt({ ...wire, e2ePeerRevision: mutations.alteredPeerRevision })).toThrow();
    expect(() => channel.decrypt({ ...wire, type: "selfhost_grok_event" })).toThrow();
    expect(() => channel.decrypt({ ...wire, payload: selfhostGrokRequest.innerPayload })).toThrow();

    expect(channel.decrypt(wire)).toEqual(selfhostGrokRequest.expectedDecrypted);
    expect(() => channel.decrypt(wire)).toThrow();

    // Inner spoofed sender device ID must be overwritten by authenticated outer sender
    const spoofed = structuredClone(selfhostGrokRequest.spoofedInnerWireFrame) as Record<string, unknown>;
    expect(channel.decrypt(spoofed)).toEqual(selfhostGrokRequest.spoofedExpectedDecrypted);
  });

  it("matches hosted pairing MACs, approval filtering, and bootstrap verification", () => {
    const hp = vectors.hostedPairingV1;
    const secret = Buffer.from(hp.pairingMaterialB64Url, "base64url");
    expect(pairingMac(pairingKey(secret, vectors.cryptoSpec.pairingIdInfo), "").slice(0, 22)).toBe(
      hp.expectedPairingId,
    );
    const msg = approvalMessage(hp.computerId, hp.approvedDeviceId, hp.engine, hp.approvedPublicKey);
    expect(msg).toBe(hp.expectedApprovalMessage);
    const mac = pairingMac(pairingKey(secret, PHONE_APPROVAL_INFO), msg);
    expect(mac).toBe(hp.expectedApprovalMac);
    expect(macMatches(hp.expectedApprovalMac, mac)).toBe(true);

    const wrongSecret = Buffer.from(hp.wrongPairingMaterialB64Url, "base64url");
    expect(macMatches(hp.expectedApprovalMac, pairingMac(pairingKey(wrongSecret, PHONE_APPROVAL_INFO), msg))).toBe(false);

    const bootKey = pairingKey(secret, PHONE_BOOTSTRAP_INFO);
    expect(bootKey.toString("base64url")).toBe(hp.bootstrapKeyB64Url);
    const bootMsg = bootstrapMessage(
      hp.computerId,
      hp.engine,
      hp.approvedDeviceId,
      hp.bootstrapSessionId,
      hp.bootstrapKeyEpoch,
      hp.bootstrapWrappedCek,
    );
    expect(bootMsg).toBe(hp.expectedBootstrapMessage);
    expect(pairingMac(bootKey, bootMsg)).toBe(hp.expectedBootstrapMac);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kr2-approved-phones-"));
    try {
      const approvedFile = path.join(dir, "approved-phones.json");
      fs.writeFileSync(
        approvedFile,
        JSON.stringify({
          version: 1,
          computerId: hp.computerId,
          devices: {
            [hp.approvedDeviceId]: {
              pairingId: hp.expectedPairingId,
              bootstrapKey: hp.bootstrapKeyB64Url,
              engines: { [hp.engine]: hp.approvedPublicKey },
              approvedAt: 1,
            },
          },
        }),
      );
      const env = { [APPROVED_PHONES_ENV]: approvedFile };
      const kept = approvedPeers(
        hp.engine,
        [
          { deviceId: hp.approvedDeviceId, publicKey: hp.approvedPublicKey },
          { deviceId: hp.revokedDeviceId, publicKey: hp.revokedPublicKey },
        ],
        () => {},
        env,
      );
      expect(kept).toEqual([{ deviceId: hp.approvedDeviceId, publicKey: hp.approvedPublicKey }]);

      const validBootFrame = {
        e2eSenderDeviceId: hp.approvedDeviceId,
        provisionalSessionId: hp.bootstrapSessionId,
        keyEpoch: hp.bootstrapKeyEpoch,
        wrappedCek: hp.bootstrapWrappedCek,
        e2eBootstrapAuth: hp.expectedBootstrapMac,
      };
      expect(bootstrapAllowed(hp.engine, validBootFrame, env)).toBe(true);
      expect(bootstrapAllowed(hp.engine, { ...validBootFrame, e2eSenderDeviceId: hp.revokedDeviceId }, env)).toBe(false);
      expect(bootstrapAllowed(hp.engine, { ...validBootFrame, keyEpoch: hp.bootstrapKeyEpoch + 1 }, env)).toBe(false);
      expect(bootstrapAllowed(hp.engine, { ...validBootFrame, wrappedCek: "wrap:v1:tampered" }, env)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches sequence recovery v1 wire vectors, 1024-block restart floor burn, and single-use/revocation rejection", () => {
    const { identities, sequenceRecoveryV1 } = vectors;
    const scope = sequenceRecoveryV1.scope as SequenceScope;
    expect(SEQUENCE_RECOVERY).toBe(vectors.cryptoSpec.sequenceRecoveryProtocol);
    expect(sequenceScopeKey(scope)).toBe(sequenceRecoveryV1.expectedScopeKey);
    expect(sequenceAAD(scope, "begin-wrap")).toBe(sequenceRecoveryV1.stageAads.beginWrap);
    expect(sequenceAAD(scope, "peer-wrap")).toBe(sequenceRecoveryV1.stageAads.peerWrap);
    expect(sequenceAAD(scope, "challenge")).toBe(sequenceRecoveryV1.stageAads.challenge);
    expect(sequenceAAD(scope, "confirm")).toBe(sequenceRecoveryV1.stageAads.confirm);
    expect(sequenceAAD(scope, "floor")).toBe(sequenceRecoveryV1.stageAads.floor);

    for (const badFloor of sequenceRecoveryV1.invalidFloors) {
      expect(validSequenceFloor(badFloor)).toBe(false);
    }
    expect(validSequenceFloor(1)).toBe(true);
    expect(validSequenceFloor(MAX_SEQUENCE_FLOOR)).toBe(true);

    // Deterministic frame cryptogram check across all 4 stages
    const begin = parseSequenceFrame(sequenceRecoveryV1.frames.begin);
    const challenge = parseSequenceFrame(sequenceRecoveryV1.frames.challenge);
    const confirm = parseSequenceFrame(sequenceRecoveryV1.frames.confirm);
    const floor = parseSequenceFrame(sequenceRecoveryV1.frames.floor);

    const unwrappedClient = unwrapCEK(begin.payload, identities.bridge.pkcs8DerB64, sequenceAAD(scope, "begin-wrap"));
    expect(unwrappedClient.toString("hex")).toBe(sequenceRecoveryV1.clientEphemeralHex);
    const wrappedPeer = openEnvelope(challenge.payload, unwrappedClient, sequenceAAD(scope, "challenge"));
    const unwrappedPeer = unwrapCEK(wrappedPeer, identities.approvedPhone.pkcs8DerB64, sequenceAAD(scope, "peer-wrap"));
    expect(unwrappedPeer.toString("hex")).toBe(sequenceRecoveryV1.peerEphemeralHex);
    expect(openEnvelope(confirm.payload, unwrappedPeer, sequenceAAD(scope, "confirm"))).toBe(
      vectors.cryptoSpec.sequenceConfirmPlaintext,
    );
    expect(JSON.parse(openEnvelope(floor.payload, unwrappedClient, sequenceAAD(scope, "floor")))).toEqual({
      minimumNextSequence: sequenceRecoveryV1.minimumNextSequence,
    });

    // Bridge 1024-block inbound reservation burn across trusted storage restart
    const scenario = sequenceRecoveryV1.restartReservationScenario;
    const seqDir = fs.mkdtempSync(path.join(os.tmpdir(), "kr2-seq-restart-"));
    try {
      const profile = path.join(seqDir, "profile");
      fs.mkdirSync(profile, { mode: 0o700 });
      const security = controlledSecurity(seqDir);
      const openTrusted = () => {
        const stores = createSelfHostedE2EStores(
          "ai.nexting.selfhost.0123456789abcdef01234567.antigravity",
          profile,
          { platform: "darwin", securityCommand: security.command, securityCommandArgs: security.commandArgs },
        );
        return new SessionKeyStore(stores.identity, {
          accountScope: scope.accountScope,
          engine: "antigravity",
          persistence: stores.persistence,
        });
      };
      const store1 = openTrusted();
      for (const seq of scenario.initialAcceptedSequences) {
        expect(store1.claimInboundSequenceWithMinimum(identities.approvedPhone.deviceId, seq).accepted).toBe(true);
      }
      const store2 = openTrusted();
      expect(store2.sequenceRecoveryFloor(identities.approvedPhone.deviceId)).toBe(scenario.expectedFloorAfterRestart);
      for (const rejected of scenario.rejectedAfterRestart) {
        expect(store2.claimInboundSequenceWithMinimum(identities.approvedPhone.deviceId, rejected)).toEqual({
          accepted: false,
          minimumNextSequence: scenario.expectedFloorAfterRestart,
        });
      }
      expect(
        store2.claimInboundSequenceWithMinimum(identities.approvedPhone.deviceId, scenario.acceptedAfterRestart),
      ).toEqual({
        accepted: true,
        minimumNextSequence: scenario.acceptedAfterRestart + 1,
      });
    } finally {
      fs.rmSync(seqDir, { recursive: true, force: true });
    }

    // Live SelfHostedSequenceRecovery execution + single-use confirm replay + revocation checks
    const bridgePair: DeviceKeyPair = {
      publicKeyB64: identities.bridge.spkiDerB64,
      privateKeyB64: identities.bridge.pkcs8DerB64,
    };
    let activePeers = [
      { deviceId: identities.approvedPhone.deviceId, publicKey: identities.approvedPhone.spkiDerB64 },
    ];
    let peerRevision = 1;
    const recovery = new SelfHostedSequenceRecovery(
      {
        deviceIdentity: () => bridgePair,
        sequenceRecoveryFloor: () => scenario.expectedFloorAfterRestart,
      },
      () => ({
        accountScope: scope.accountScope,
        engine: scope.engine,
        bridgeId: scope.bridgeId,
        sourceDeviceId: scope.sourceDeviceId,
        bridgeEpoch: scope.bridgeEpoch,
        peerRevision,
        peers: activePeers,
      }),
    );

    const liveChallenge = recovery.handle(begin);
    const liveWrappedPeer = openEnvelope(liveChallenge.payload, unwrappedClient, sequenceAAD(scope, "challenge"));
    const livePeerSecret = unwrapCEK(liveWrappedPeer, identities.approvedPhone.pkcs8DerB64, sequenceAAD(scope, "peer-wrap"));
    const liveConfirm = {
      ...confirm,
      payload: sealEnvelope("selfhost-sequence-confirm:v1", livePeerSecret, sequenceAAD(scope, "confirm")),
    };
    const liveFloor = recovery.handle(liveConfirm);
    expect(JSON.parse(openEnvelope(liveFloor.payload, unwrappedClient, sequenceAAD(scope, "floor")))).toEqual({
      minimumNextSequence: scenario.expectedFloorAfterRestart,
    });
    // Single-use confirm replay must fail
    expect(() => recovery.handle(liveConfirm)).toThrow("selfhost_sequence_recovery_rejected");

    // Stale peerRevision / wrong bridgeEpoch / revoked sender must fail
    expect(() => recovery.handle({ ...begin, peerRevision: 2 })).toThrow("selfhost_sequence_recovery_rejected");
    expect(() => recovery.handle({ ...begin, bridgeEpoch: "wrong-epoch" })).toThrow("selfhost_sequence_recovery_rejected");
    expect(() => recovery.handle({ ...begin, senderDeviceId: identities.revokedPhone.deviceId })).toThrow(
      "selfhost_sequence_recovery_rejected",
    );

    // Mid-flight revocation between begin and confirm must reject confirm
    const inflightScope: SequenceScope = { ...scope, requestId: "seq-req-vec-revoke-midflight" };
    const inflightClient = Buffer.alloc(32, 0x42);
    const inflightBegin = {
      ...inflightScope,
      type: "selfhost_sequence_begin" as const,
      version: 1 as const,
      payload: wrapCEK(inflightClient, identities.bridge.spkiDerB64, sequenceAAD(inflightScope, "begin-wrap")),
    };
    const inflightChallenge = recovery.handle(inflightBegin);
    const inflightPeerSecret = unwrapCEK(
      openEnvelope(inflightChallenge.payload, inflightClient, sequenceAAD(inflightScope, "challenge")),
      identities.approvedPhone.pkcs8DerB64,
      sequenceAAD(inflightScope, "peer-wrap"),
    );
    const inflightConfirm = {
      ...inflightScope,
      type: "selfhost_sequence_confirm" as const,
      version: 1 as const,
      payload: sealEnvelope("selfhost-sequence-confirm:v1", inflightPeerSecret, sequenceAAD(inflightScope, "confirm")),
    };
    activePeers = [];
    peerRevision = 2;
    expect(() => recovery.handle(inflightConfirm)).toThrow("selfhost_sequence_recovery_rejected");
  });

  it("matches ACP permission settlement and duplicate requestId deduplication vectors", async () => {
    const { acpPermissionSettlement, duplicateIdentifiers } = vectors.approvalsAndDedupV1;
    const events: Array<{ sessionId: string; kind: string; payload: Record<string, unknown> }> = [];
    const marks: Array<{ toolCallId: string; mark: unknown }> = [];
    const permissions = new AcpPermissions((sessionId, kind, payload) => {
      events.push({ sessionId, kind, payload });
    });

    const pendingPromise = permissions.ask(
      {
        sessionId: acpPermissionSettlement.sessionId,
        toolCall: acpPermissionSettlement.toolCall,
        options: acpPermissionSettlement.options,
      } as never,
      undefined,
      (toolCallId, mark) => marks.push({ toolCallId, mark }),
    );

    const shown = events.find(e => e.kind === "control_request");
    expect(shown).toBeDefined();
    const promptId = String(shown!.payload.promptId);

    // Mismatched allow + reject option and missing optionId on allow must fail without settling
    permissions.answer({
      sessionId: acpPermissionSettlement.sessionId,
      promptId,
      ...acpPermissionSettlement.mismatchedAllowPayload,
    });
    expect(events.at(-1)?.payload).toMatchObject({ promptId, ok: false, reason: "no_matching_option" });

    permissions.answer({
      sessionId: acpPermissionSettlement.sessionId,
      promptId,
      ...acpPermissionSettlement.missingOptionAllowPayload,
    });
    expect(events.at(-1)?.payload).toMatchObject({ promptId, ok: false, reason: "no_matching_option" });

    // Valid allow settles once
    permissions.answer({
      sessionId: acpPermissionSettlement.sessionId,
      promptId,
      ...acpPermissionSettlement.validAllowPayload,
    });
    await expect(pendingPromise).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "opt-allow-once" },
    });
    expect(events.at(-1)?.payload).toMatchObject({ promptId, ok: true });

    // Duplicate answer returns alreadyAnswered: true
    permissions.answer({
      sessionId: acpPermissionSettlement.sessionId,
      promptId,
      ...acpPermissionSettlement.validAllowPayload,
    });
    expect(events.at(-1)?.payload).toMatchObject({ promptId, ok: true, alreadyAnswered: true });

    // Unknown promptId returns stale
    permissions.answer({
      sessionId: acpPermissionSettlement.sessionId,
      promptId: acpPermissionSettlement.stalePromptId,
      allow: false,
    });
    expect(events.at(-1)?.payload).toMatchObject({
      promptId: acpPermissionSettlement.stalePromptId,
      ok: true,
      reason: "stale",
    });

    // Default deny without optionId picks reject_once
    const denyPromise = permissions.ask(
      {
        sessionId: acpPermissionSettlement.sessionId,
        toolCall: acpPermissionSettlement.toolCall,
        options: acpPermissionSettlement.options,
      } as never,
      undefined,
      () => {},
    );
    const denyPromptId = String(events.filter(e => e.kind === "control_request").at(-1)!.payload.promptId);
    permissions.answer({
      sessionId: acpPermissionSettlement.sessionId,
      promptId: denyPromptId,
      ...acpPermissionSettlement.defaultDenyPayload,
    });
    await expect(denyPromise).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "opt-reject-once" },
    });

    // Bridge ACP promptDedupe with a synthetic antigravity ACP stub
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kr2-acp-dedupe-"));
    const fakeBin = path.join(dir, "fake-agy.mjs");
    const countFile = path.join(dir, "prompt-count.txt");
    fs.writeFileSync(countFile, "0");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
if (process.argv.includes("--version")) { console.log("antigravity 1.0.0-stub"); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Stub", version: "1.0.0" }, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } } });
  } else if (req.method === "session/list") {
    send({ jsonrpc: "2.0", id: req.id, result: { sessions: [{ sessionId: ${JSON.stringify(duplicateIdentifiers.acpPromptSessionId)}, cwd: ${JSON.stringify(dir)}, title: "Dedup" }] } });
  } else if (req.method === "session/load") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "session/prompt") {
    const n = Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) + 1;
    fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
    const text = req.params?.prompt?.[0]?.text ?? "";
    if (text === "FAIL_AFTER_HANDOFF") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "simulated_turn_failure" } });
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-" + n } } } });
    send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
  }
});
`,
      { mode: 0o755 },
    );
    vi.stubEnv("NEXTING_ANTIGRAVITY_BIN", fakeBin);
    const bridgeEvents: Array<Record<string, unknown>> = [];
    const ownership = sessionOwnership("antigravity", "test", "test", dir);
    ownership.created(duplicateIdentifiers.acpPromptSessionId);
    const sessions = createAcpSessions("antigravity", frame => bridgeEvents.push(frame), undefined, { ownership });
    try {
      const listed = await sessions.list();
      expect(listed.map(r => r.sessionId)).toContain(duplicateIdentifiers.acpPromptSessionId);

      // First prompt accepted
      await sessions.dispatch({
        type: "gb_prompt",
        sessionId: duplicateIdentifiers.acpPromptSessionId,
        requestId: duplicateIdentifiers.acpPromptRequestId,
        e2eSenderDeviceId: duplicateIdentifiers.acpPromptSenderA,
        content: "hello once",
      });
      // Replay same (senderA, session, requestId) must return duplicate: true without re-executing
      await sessions.dispatch({
        type: "gb_prompt",
        sessionId: duplicateIdentifiers.acpPromptSessionId,
        requestId: duplicateIdentifiers.acpPromptRequestId,
        e2eSenderDeviceId: duplicateIdentifiers.acpPromptSenderA,
        content: "hello once",
      });
      const receiptsA = bridgeEvents.filter(
        e => e.kind === "send_receipt" && (e.payload as Record<string, unknown>)?.requestId === duplicateIdentifiers.acpPromptRequestId,
      );
      expect(receiptsA).toHaveLength(2);
      expect(receiptsA[0]!.payload).toMatchObject({ ok: true });
      expect(receiptsA[1]!.payload).toMatchObject({ ok: true, duplicate: true });
      expect(Number(fs.readFileSync(countFile, "utf8"))).toBe(1);

      // Different sender with same requestId is NOT conflated
      await sessions.dispatch({
        type: "gb_prompt",
        sessionId: duplicateIdentifiers.acpPromptSessionId,
        requestId: duplicateIdentifiers.acpPromptRequestId,
        e2eSenderDeviceId: duplicateIdentifiers.acpPromptSenderB,
        content: "hello from sender B",
      });
      expect(Number(fs.readFileSync(countFile, "utf8"))).toBe(2);

      // Post-handoff failure caches unknown outcome; replay refuses safeToRetry
      await sessions.dispatch({
        type: "gb_prompt",
        sessionId: duplicateIdentifiers.acpPromptSessionId,
        requestId: duplicateIdentifiers.acpFailedRequestId,
        e2eSenderDeviceId: duplicateIdentifiers.acpPromptSenderA,
        content: "FAIL_AFTER_HANDOFF",
      });
      await sessions.dispatch({
        type: "gb_prompt",
        sessionId: duplicateIdentifiers.acpPromptSessionId,
        requestId: duplicateIdentifiers.acpFailedRequestId,
        e2eSenderDeviceId: duplicateIdentifiers.acpPromptSenderA,
        content: "FAIL_AFTER_HANDOFF",
      });
      const failedReceipts = bridgeEvents.filter(
        e => e.kind === "send_receipt" && (e.payload as Record<string, unknown>)?.requestId === duplicateIdentifiers.acpFailedRequestId,
      );
      expect(failedReceipts.at(-1)?.payload).toMatchObject({
        ok: false,
        state: "unknown",
        safeToRetry: false,
        duplicate: true,
      });
      expect(Number(fs.readFileSync(countFile, "utf8"))).toBe(3);
    } finally {
      sessions.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches revocation rejection and rotated key isolation vectors", async () => {
    const { identities, revocationRejectionV1, protectedFramesV2 } = vectors;
    const rotatedCek = Buffer.from(revocationRejectionV1.rotatedCekHex, "hex");
    expect(
      unwrapCEK(
        revocationRejectionV1.rotatedWrappedForApproved,
        identities.approvedPhone.pkcs8DerB64,
        revocationRejectionV1.controlSessionId,
      ).equals(rotatedCek),
    ).toBe(true);
    expect(() =>
      unwrapCEK(
        revocationRejectionV1.rotatedWrappedForApproved,
        identities.revokedPhone.pkcs8DerB64,
        revocationRejectionV1.controlSessionId,
      ),
    ).toThrow();

    const bridgePair: DeviceKeyPair = {
      publicKeyB64: identities.bridge.spkiDerB64,
      privateKeyB64: identities.bridge.pkcs8DerB64,
    };
    const keyStore = makeFixedKeyStore(bridgePair, "antigravity");
    seedKeyStoreCek(keyStore, SELF_HOSTED_GROK_SESSION, Buffer.from(protectedFramesV2.controlCekHex, "hex"), 1);
    seedKeyStoreCek(keyStore, SELF_HOSTED_GROK_SESSION, rotatedCek, revocationRejectionV1.rotatedKeyRevision);

    const keys: GrokE2EKeys = {
      enabled: () => true,
      peerRevision: () => revocationRejectionV1.revokedPeerRevision,
      policyRevision: () => 1,
      hasSession: id => keyStore.hasCek(id),
      cekForSession: id => keyStore.cekFor(id),
      syncFromCloud: async () => {},
      ensureSession: async () => {},
      handleCloudFrame() {},
    };
    const channel = new SelfHostedGrokChannel(keys, keyStore, identities.bridge.deviceId, "antigravity");
    (channel as unknown as { newProcess: boolean; codec: EnvelopeCodec }).newProcess = false;
    (channel as unknown as { codec: EnvelopeCodec }).codec = new EnvelopeCodec(
      keyStore,
      () => true,
      identities.bridge.deviceId,
      protectedFramesV2.bridgeEpoch,
    );
    await channel.synchronize();

    expect(() => channel.decrypt(structuredClone(revocationRejectionV1.stalePeerRevisionWireFrame))).toThrow(
      "selfhost_grok_frame_rejected",
    );
    expect(randomUUID()).toBeTruthy();
  });
});
