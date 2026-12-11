// A computer proves it holds its identity private key before the hosted relay
// creates its tenant (register), confirms it still exists (resume) or issues
// it new credentials (recover). Same shape as Orca's push host challenge: the
// relay sends an ephemeral X25519 public key and a nonce; only the identity
// key holder can derive the HMAC key for the proof. Challenges live 10 s and
// work once; a failed proof never creates anything.
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, jsonBody, requireThat, response } from "../http.js";
import { COMPUTER_ID, PROOF_PURPOSES, computeProof, computerIdFor, proofKey, proofMatches, rawFromKeyObject, rawPublicKey, type ProofPurpose } from "../identity.js";
import { MinuteBudget } from "../admission.js";
import { mintComputerState, rotateComputerCredentials } from "../state.js";
import type { RelayApi, RelayExtension } from "../server.js";
import type { HostedBackend } from "./store.js";
import { placementFor } from "./placement.js";

export const CHALLENGE_TTL_MS = 10_000;
type Challenge = { computerId: string; identityPublicKey: string; serverPublicKey: string; nonce: string; key: Buffer; expiresAt: number };

export function hostedComputerRoutes(backend: HostedBackend): RelayExtension {
  const challenges = new Map<string, Challenge>();
  const registrations = new MinuteBudget(1);
  const purge = (now: number) => { for (const [id, entry] of challenges) if (entry.expiresAt <= now) challenges.delete(id); };

  async function challenge(req: IncomingMessage, res: ServerResponse, api: RelayApi): Promise<void> {
    api.chargeUnauthenticated(req);
    const body = await jsonBody(req, 4096);
    const raw = rawPublicKey(body.identityPublicKey);
    requireThat(body.v === 1 && raw, 400, "identity_public_key_invalid");
    const now = Date.now();
    purge(now);
    requireThat(challenges.size < api.limits.challengesOutstanding, 429, "challenge_capacity");
    const ephemeral = generateKeyPairSync("x25519");
    const nonce = randomBytes(32);
    let key: Buffer;
    try { key = proofKey(ephemeral.privateKey, raw, nonce); } catch { throw new HttpError(400, "identity_public_key_invalid"); }
    const id = randomUUID();
    const entry: Challenge = { computerId: computerIdFor(raw), identityPublicKey: String(body.identityPublicKey), serverPublicKey: rawFromKeyObject(ephemeral.publicKey).toString("base64"),
      nonce: nonce.toString("base64"), key, expiresAt: now + CHALLENGE_TTL_MS };
    challenges.set(id, entry);
    response(res, 201, { v: 1, challengeId: id, computerId: entry.computerId, serverPublicKey: entry.serverPublicKey, nonce: entry.nonce, expiresAt: entry.expiresAt });
  }

  async function prove(req: IncomingMessage, res: ServerResponse, api: RelayApi): Promise<void> {
    api.chargeUnauthenticated(req);
    const body = await jsonBody(req, 4096);
    const purpose = body.purpose as ProofPurpose;
    requireThat(body.v === 1 && typeof body.challengeId === "string" && (PROOF_PURPOSES as readonly unknown[]).includes(purpose), 400, "proof_invalid");
    const entry = challenges.get(body.challengeId);
    challenges.delete(body.challengeId); // One attempt per challenge.
    requireThat(entry && entry.expiresAt > Date.now(), 401, "challenge_unavailable");
    const expected = computeProof(entry.key, { origin: api.origin(), challengeId: body.challengeId, computerId: entry.computerId, identityPublicKey: entry.identityPublicKey,
      serverPublicKey: entry.serverPublicKey, nonce: entry.nonce, purpose });
    if (!proofMatches(expected, body.proof)) { api.log?.("computer_proof_rejected", { computer: entry.computerId }); throw new HttpError(401, "proof_invalid"); }
    const computerId = entry.computerId;
    requireThat(COMPUTER_ID.test(computerId), 400, "proof_invalid");
    if (purpose === "register") {
      requireThat(registrations.take("all", api.limits.registrationsPerMinute), 429, "registration_rate");
      const { state, bundle } = mintComputerState(api.origin(), computerId);
      const created = await backend.createComputer(computerId, entry.identityPublicKey, state);
      requireThat(created, 409, "computer_registered");
      api.log?.("computer_registered", { computer: computerId });
      response(res, 201, bundle);
      return;
    }
    const stored = await backend.computer(computerId);
    requireThat(stored && stored.identityPublicKey === entry.identityPublicKey, 404, "computer_unknown");
    if (purpose === "resume") {
      await backend.touch(computerId);
      api.log?.("computer_resumed", { computer: computerId });
      response(res, 200, { v: 1, computerId, accountScope: stored.accountScope, placement: placementFor(computerId).cell });
      return;
    }
    // recover: same identities, new secrets; phone grants stay valid.
    const tenant = await api.tenant(computerId);
    requireThat(tenant && tenant.store.healthy, 503, "service_storage_unavailable");
    const bundle = await tenant.store.mutate(draft => rotateComputerCredentials(draft, api.origin(), computerId));
    api.disconnect(computerId, credential => credential.role !== "web", 4001, "credentials_rotated");
    api.log?.("computer_recovered", { computer: computerId });
    response(res, 200, bundle);
  }

  return {
    async route(req, url, res, api) {
      if (url.pathname === "/hosted/v1/challenge" && req.method === "POST") { await challenge(req, res, api); return true; }
      if (url.pathname === "/hosted/v1/computers" && req.method === "POST") { await prove(req, res, api); return true; }
      return false;
    },
  };
}
