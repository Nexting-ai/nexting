// Bootstrap service: gives a computer that runs its own relay one stable
// public hostname and a Cloudflare Tunnel to it. It never carries phone or
// computer traffic; the tunnel goes from Cloudflare straight to the computer.
//
//   POST /connect/v1/challenge  {v:1, identityPublicKey}            -> 201 challenge (10 s, single use)
//   POST /connect/v1/tunnel     {v:1, challengeId, proof}           -> 200 {v, computerId, hostname, origin, localPort, tunnelToken}
//
// Calling /tunnel again with a new proof returns the same hostname and tunnel
// (repairing ingress or DNS if they drifted) and counts as a check-in. A
// tunnel not checked in for `idleDays` is deleted with its DNS record.
import { CloudflareError, type CloudflareApi, type Ingress } from "./cloudflare.ts";
import { PROOF_PURPOSE, computerIdFor, hostLabel, newServerEphemeral, rawPublicKey, verifyProof } from "./proof.ts";

/** The subset of D1 used here (also satisfied by a node:sqlite adapter). */
export interface Db {
  first<T>(sql: string, ...params: unknown[]): Promise<T | null>;
  run(sql: string, ...params: unknown[]): Promise<{ changes: number }>;
}

export type Config = {
  origin: string;            // this service's public origin, bound into proofs
  tunnelZone: string;        // e.g. "example.net"
  hostPrefix: string;        // prepended to the label, e.g. "" or "nac-"
  localPort: number;         // the relay port the tunnel points at on the computer
  maxTunnels: number;        // global cap (Cloudflare's default account limit is 1000)
  idleDays: number;          // reap after this many days without a check-in
  limits: { challengesPerMinutePerSource: number; newComputersPerHourPerSource: number; checkInsPerHourPerComputer: number };
};
export const DEFAULT_LIMITS: Config["limits"] = { challengesPerMinutePerSource: 30, newComputersPerHourPerSource: 5, checkInsPerHourPerComputer: 30 };
const CHALLENGE_MS = 10_000;

type Row = { computer_id: string; hostname: string; tunnel_id: string | null; dns_record_id: string | null; created_at: number; last_seen: number };
export type Reply = { status: number; body: Record<string, unknown> };
const fail = (status: number, error: string): Reply => ({ status, body: { error } });

export function hostnameFor(config: Config, computerId: string): string {
  return `${config.hostPrefix}${hostLabel(computerId)}.${config.tunnelZone}`.toLowerCase();
}
export function ingressFor(config: Config, hostname: string): Ingress[] {
  // Only this computer's own relay port; the caller cannot choose the target.
  return [{ hostname, service: `http://localhost:${config.localPort}` }, { service: "http_status:404" }];
}
const cnameTarget = (tunnelId: string) => `${tunnelId}.cfargotunnel.com`;

/** Fixed-window counter; true while under `limit`. */
async function allow(db: Db, bucket: string, windowMs: number, limit: number, now: number): Promise<boolean> {
  const start = Math.floor(now / windowMs) * windowMs;
  await db.run("INSERT INTO rate_windows (bucket, window_start, count) VALUES (?, ?, 1) ON CONFLICT (bucket, window_start) DO UPDATE SET count = count + 1", bucket, start);
  const row = await db.first<{ count: number }>("SELECT count FROM rate_windows WHERE bucket = ? AND window_start = ?", bucket, start);
  return (row?.count ?? 0) <= limit;
}

export async function challenge(db: Db, config: Config, body: unknown, source: string, now = Date.now()): Promise<Reply> {
  const b = body as { v?: unknown; identityPublicKey?: unknown } | null;
  if (!b || b.v !== 1) return fail(400, "bad_request");
  const raw = rawPublicKey(b.identityPublicKey);
  if (!raw) return fail(400, "identity_public_key_invalid");
  if (!await allow(db, `challenge:${source}`, 60_000, config.limits.challengesPerMinutePerSource, now)) return fail(429, "rate_limited");
  const computerId = await computerIdFor(raw);
  const server = await newServerEphemeral();
  const nonce = new Uint8Array(32); crypto.getRandomValues(nonce);
  const challengeId = crypto.randomUUID();
  const nonceText = btoa(String.fromCharCode(...nonce));
  await db.run("INSERT INTO challenges (challenge_id, computer_id, identity_public_key, server_private_key, server_public_key, nonce, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    challengeId, computerId, b.identityPublicKey as string, server.privateKey, server.publicKey, nonceText, now + CHALLENGE_MS);
  return { status: 201, body: { v: 1, challengeId, computerId, serverPublicKey: server.publicKey, nonce: nonceText, expiresAt: now + CHALLENGE_MS } };
}

export async function tunnel(db: Db, cf: CloudflareApi, config: Config, body: unknown, source: string, now = Date.now()): Promise<Reply> {
  const b = body as { v?: unknown; challengeId?: unknown; proof?: unknown } | null;
  if (!b || b.v !== 1 || typeof b.challengeId !== "string") return fail(400, "bad_request");
  const c = await db.first<{ challenge_id: string; computer_id: string; identity_public_key: string; server_private_key: string; server_public_key: string; nonce: string; expires_at: number }>(
    "SELECT * FROM challenges WHERE challenge_id = ?", b.challengeId);
  // Single use: consumed whether or not the proof is right.
  if (c) await db.run("DELETE FROM challenges WHERE challenge_id = ?", b.challengeId);
  if (!c || c.expires_at < now) return fail(401, "challenge_invalid");
  const ok = await verifyProof(c.server_private_key, { origin: config.origin, challengeId: c.challenge_id, computerId: c.computer_id,
    identityPublicKey: c.identity_public_key, serverPublicKey: c.server_public_key, nonce: c.nonce, purpose: PROOF_PURPOSE }, b.proof);
  if (!ok) return fail(401, "proof_invalid");
  const computerId = c.computer_id;

  let row = await db.first<Row>("SELECT * FROM computers WHERE computer_id = ?", computerId);
  if (row) {
    if (!await allow(db, `checkin:${computerId}`, 3_600_000, config.limits.checkInsPerHourPerComputer, now)) return fail(429, "rate_limited");
  } else {
    if (!await allow(db, `new:${source}`, 3_600_000, config.limits.newComputersPerHourPerSource, now)) return fail(429, "rate_limited");
    const count = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM computers");
    if ((count?.n ?? 0) >= config.maxTunnels) return fail(503, "capacity_reached");
    await db.run("INSERT INTO computers (computer_id, hostname, created_at, last_seen) VALUES (?, ?, ?, ?) ON CONFLICT (computer_id) DO NOTHING",
      computerId, hostnameFor(config, computerId), now, now);
    row = (await db.first<Row>("SELECT * FROM computers WHERE computer_id = ?", computerId))!;
  }
  try {
    const ensured = await ensureTunnel(db, cf, config, row);
    await db.run("UPDATE computers SET last_seen = ? WHERE computer_id = ?", now, computerId);
    return { status: 200, body: { v: 1, computerId, hostname: row.hostname, origin: `https://${row.hostname}`, localPort: config.localPort,
      tunnelId: ensured.tunnelId, tunnelToken: ensured.token, checkInWithinMs: 24 * 3_600_000 } };
  } catch (error) {
    // Cloudflare refused or timed out; the computer retries with a new proof.
    if (error instanceof CloudflareError) return fail(502, error.message);
    throw error;
  }
}

/** Create or repair this computer's tunnel, ingress and DNS. Idempotent:
 * the tunnel name is derived from the hostname, so a lost row or a race
 * finds the existing tunnel instead of creating a second one. */
export async function ensureTunnel(db: Db, cf: CloudflareApi, config: Config, row: Row): Promise<{ tunnelId: string; token: string }> {
  const name = row.hostname.split(".")[0]!;
  let tunnelId = row.tunnel_id;
  if (tunnelId) {
    const existing = await cf.getTunnel(tunnelId);
    if (!existing || existing.deleted || existing.name !== name) tunnelId = null;
  }
  if (!tunnelId) {
    tunnelId = (await cf.findTunnel(name) ?? await cf.createTunnel(name)).id;
    await db.run("UPDATE computers SET tunnel_id = ? WHERE computer_id = ?", tunnelId, row.computer_id);
  }
  const wanted = ingressFor(config, row.hostname);
  const current = await cf.getIngress(tunnelId);
  if (JSON.stringify(current?.map(rule => ({ ...(rule.hostname ? { hostname: rule.hostname } : {}), service: rule.service }))) !== JSON.stringify(wanted)) {
    await cf.putIngress(tunnelId, wanted);
  }
  const records = await cf.findDns(row.hostname);
  const target = cnameTarget(tunnelId);
  const foreign = records.filter(record => record.type !== "CNAME");
  if (foreign.length) throw new CloudflareError(409, "dns_name_taken", []);
  const cname = records[0];
  let recordId: string;
  if (!cname) recordId = (await cf.createCname(row.hostname, target)).id;
  else if (cname.content !== target || !cname.proxied) recordId = (await cf.updateCname(cname.id, row.hostname, target)).id;
  else recordId = cname.id;
  if (recordId !== row.dns_record_id) await db.run("UPDATE computers SET dns_record_id = ? WHERE computer_id = ?", recordId, row.computer_id);
  return { tunnelId, token: await cf.tunnelToken(tunnelId) };
}

/** Daily: delete tunnels and DNS of computers idle for `idleDays`, expired
 * challenges and old rate windows. */
export async function reap(db: Db, cf: CloudflareApi, config: Config, now = Date.now(), batch = 50): Promise<{ removed: number; failed: number }> {
  await db.run("DELETE FROM challenges WHERE expires_at < ?", now);
  await db.run("DELETE FROM rate_windows WHERE window_start < ?", now - 2 * 3_600_000);
  let removed = 0, failed = 0;
  for (let i = 0; i < batch; i++) {
    const row = await db.first<Row>("SELECT * FROM computers WHERE last_seen < ? ORDER BY last_seen LIMIT 1 OFFSET ?", now - config.idleDays * 86_400_000, failed);
    if (!row) break;
    try {
      for (const record of await cf.findDns(row.hostname)) {
        // Only the record this service made for this tunnel.
        if (record.type === "CNAME" && row.tunnel_id && record.content === cnameTarget(row.tunnel_id)) await cf.deleteDns(record.id);
      }
      if (row.tunnel_id) await cf.deleteTunnel(row.tunnel_id);
      await db.run("DELETE FROM computers WHERE computer_id = ? AND last_seen = ?", row.computer_id, row.last_seen);
      removed++;
    } catch {
      failed++;
    }
  }
  return { removed, failed };
}
