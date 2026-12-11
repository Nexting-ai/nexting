import { generateKeyPairSync, type KeyObject } from "node:crypto";
import type { AddressInfo } from "node:net";
import { ApnsClient, type ApnsRequest, type ApnsResponse } from "../src/apns.js";
import { answerChallenge, rawPublicKey, type ChallengeResponse } from "../src/challenge.js";
import { DEFAULT_LIMITS, type PushLimits } from "../src/limits.js";
import { PushObservability } from "../src/observability.js";
import { createPushServer } from "../src/server.js";
import { MemoryStore, type PushStore } from "../src/store.js";

export const ORIGIN = "http://127.0.0.1:1";

export function computerKey(): { privateKey: KeyObject; publicKeyB64: string } {
  const pair = generateKeyPairSync("x25519");
  return { privateKey: pair.privateKey, publicKeyB64: rawPublicKey(pair.publicKey).toString("base64") };
}
export function apnsKeyPem(): string {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
}

/** Records every APNs request; answers from a queue (default 200). */
export class FakeApns {
  readonly requests: ApnsRequest[] = [];
  readonly answers: (ApnsResponse | Error)[] = [];
  transport = async (request: ApnsRequest): Promise<ApnsResponse> => {
    this.requests.push(request);
    const next = this.answers.shift() ?? { status: 200, body: "" };
    if (next instanceof Error) throw next;
    return next;
  };
}

export async function startGateway(overrides: Partial<PushLimits> = {}, store: PushStore = new MemoryStore()) {
  let clock = 1_800_000_000_000;
  const lines: string[] = [];
  const observability = new PushObservability(line => lines.push(line));
  const apns = new FakeApns();
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  const server = createPushServer({ store, apns: new ApnsClient({ keyPem: apnsKeyPem(), keyId: "ABCDEFGHIJ", teamId: "KLMNOPQRST" }, apns.transport, () => clock),
    limits, publicOrigin: ORIGIN, observability, now: () => clock });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, pathname: string, body?: unknown, token?: string) => {
    const response = await fetch(base + pathname, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
  };
  const login = async (key = computerKey()) => {
    const challenge = await call("POST", "/v1/host/challenge", { v: 1, hostPublicKeyB64: key.publicKeyB64 });
    if (challenge.status !== 200) throw new Error("challenge " + challenge.status);
    const proofB64 = answerChallenge(challenge.body as ChallengeResponse, key, ORIGIN, clock);
    const session = await call("POST", "/v1/host/session", { v: 1, challengeId: challenge.body.challengeId, proofB64 });
    if (session.status !== 200) throw new Error("session " + session.status);
    return { key, token: String(session.body.sessionToken), computerId: String(session.body.computerId) };
  };
  return {
    base, call, login, apns, lines, observability, store,
    advance(ms: number) { clock += ms; }, now: () => clock,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

export const TOKEN_A = "a1".repeat(32);
export const TOKEN_B = "b2".repeat(32);
export const registration = (deviceId: string, token = TOKEN_A, apnsEnvironment = "sandbox") =>
  ({ v: 1, deviceId, platform: "ios", token, apnsEnvironment });
