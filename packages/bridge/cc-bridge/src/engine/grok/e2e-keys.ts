import { approvedPeers } from "../../selfhost/phone-approvals.js";
import type { AcpEngine, SchedulerChannel } from "../../selfhost/agent-engines.js";
import { selfHostedProfileEnabled, assertSelfHostedAccountScope } from "../../bridge-profile.js";
import { cloudHttpBaseFromWsUrl } from "../../mcp-config.js";
import type { BridgeObserver, PhaseHandle } from "../../bridge-observation.js";
import type { SessionKeyStore } from "../../e2e/key-store.js";

export type GrokHistorySealDecision = "plain" | "seal" | "key_unavailable";

export function grokHistorySealDecision(input: {
  policyEnabled: boolean;
  cek: Buffer | null;
}): GrokHistorySealDecision {
  if (!input.policyEnabled) return "plain";
  if (input.cek && input.cek.length > 0) return "seal";
  return "key_unavailable";
}

/** A history read waits at most this long for session key sync, so the body
 * still reaches the phone before Cloud's history wait ends. A sync that is
 * still running keeps going; this read then reports protected content as
 * unavailable (retryable) instead of hanging. */
export const GROK_HISTORY_KEY_WAIT_MS = 3_000;

export async function ensureGrokSessionKeyWithin(
  keys: Pick<GrokE2EKeys, "ensureSession">,
  sessionId: string,
  timeoutMs = GROK_HISTORY_KEY_WAIT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sync = keys.ensureSession(sessionId);
  sync.catch(() => undefined);
  try {
    await Promise.race([
      sync,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("grok_session_keys_timeout")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type GrokE2EPolicy = {
  enabled: boolean;
  revision: number;
  accountScope: string;
};

type GrokE2EPeer = { deviceId: string; publicKey: string };

export type GrokE2EKeys = {
  observe?: (observer: BridgeObserver) => void;
  enabled: () => boolean;
  /** Current verified peer directory generation, for self-hosted v2 framing. */
  peerRevision?: () => number;
  /** Current authenticated directory. The self-hosted channel additionally
   * requires its own completed control-key barrier before recovery. */
  sequenceRecoveryDirectory?: () => { accountScope: string; engine: "grok" | AcpEngine | SchedulerChannel; peerRevision: number; peers: GrokE2EPeer[] } | null;
  policyRevision?: () => number;
  keyRevision?: (sessionId: string) => number;
  /** Snapshot barrier: one verified directory shared by all session wraps. */
  ensureSessions?: (sessionIds: string[]) => Promise<void>;
  /** True only when this session already has a CEK. Must not mint one. */
  hasSession: (sessionId: string) => boolean;
  cekForSession: (sessionId: string) => Buffer | null;
  syncFromCloud: (signal?: AbortSignal) => Promise<void>;
  ensureSession: (sessionId: string, signal?: AbortSignal) => Promise<void>;
  handleCloudFrame: (msg: Record<string, unknown>) => void;
};

/** History may seal immediately when `blockingPublish` is null. A first mint
 * keeps the sealed body until this publish settles; a timeout drops it. */
export type GrokHistoryKeyGate = {
  cek: Buffer | null;
  blockingPublish: Promise<void> | null;
};

/** Open a history read. An existing CEK returns at once and republishes wraps
 * in the background. A missing CEK is minted here, and the body stays held
 * until that wrap is on Cloud. */
export function beginGrokHistoryKey(
  keys: GrokE2EKeys,
  sessionId: string,
  timeoutMs = GROK_HISTORY_KEY_WAIT_MS,
): GrokHistoryKeyGate {
  if (!keys.enabled() || !sessionId) {
    return { cek: null, blockingPublish: null };
  }
  if (keys.hasSession(sessionId)) {
    void keys.ensureSession(sessionId).catch(() => undefined);
    return { cek: keys.cekForSession(sessionId), blockingPublish: null };
  }
  const cek = keys.cekForSession(sessionId);
  if (!cek) return { cek: null, blockingPublish: null };
  return {
    cek,
    blockingPublish: ensureGrokSessionKeyWithin(keys, sessionId, timeoutMs),
  };
}

/** The read is already in flight. Wait for a first publish before returning
 * its sealed body. If that publish does not finish, drop the body. */
export async function finishGrokHistoryWithKey<T>(input: {
  gate: GrokHistoryKeyGate;
  read: Promise<T>;
  whenUnpublished: () => T;
}): Promise<T> {
  if (!input.gate.blockingPublish) return input.read;
  try {
    await input.gate.blockingPublish;
    return await input.read;
  } catch {
    await input.read.catch(() => undefined);
    return input.whenUnpublished();
  }
}

export type GrokE2EKeysOptions = {
  url: string;
  token: string;
  bridgeId: string;
  keyStore: SessionKeyStore;
  fetchImpl?: typeof fetch;
  hostname?: string;
  selfHostedEngine?: AcpEngine | SchedulerChannel;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function createGrokE2EKeys(opts: GrokE2EKeysOptions): GrokE2EKeys {
  const engine = opts.selfHostedEngine ?? "grok";
  if (opts.selfHostedEngine && !selfHostedProfileEnabled()) throw new Error("selfhost_profile_required");
  let observation: BridgeObserver | undefined;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const cloudBase = cloudHttpBaseFromWsUrl(opts.url);
  const knownSessions = new Set<string>();
  let policy: GrokE2EPolicy | null = null;
  let wrapChain = Promise.resolve();
  let currentPeerRevision = 0;
  let minimumPeerRevision = 0;
  let previousPeers: GrokE2EPeer[] | null = null;
  const selfHostedPreparedSessions = new Set<string>();

  const headers = (): Record<string, string> => ({
    authorization: `Bearer ${opts.token}`,
    "x-bridge-id": opts.bridgeId,
  });

  const applyPolicy = (next: GrokE2EPolicy, phase?: PhaseHandle): void => {
    assertSelfHostedAccountScope(next.accountScope);
    if (selfHostedProfileEnabled() && next.enabled !== true) throw new Error("selfhost_e2e_required");
    policy = next;
    // Preserve policy application, but never attribute an old HTTP response
    // to the replacement connection's diagnostic generation.
    if (!phase || phase.isCurrent()) {
      observation?.set("authentication", "ready", "POLICY_READY");
      observation?.set("e2e", next.enabled ? "not_supported" : "not_applicable", next.enabled ? "E2E_PENDING" : "E2E_READY");
    }
    if (next.enabled && next.accountScope) {
      opts.keyStore.setContext(next.accountScope, engine);
    }
  };

  const enabled = (): boolean => selfHostedProfileEnabled() || policy?.enabled === true;

  const hasSession = (sessionId: string): boolean => {
    if (!enabled() || !sessionId) return false;
    try {
      return opts.keyStore.hasCek(sessionId);
    } catch {
      return false;
    }
  };

  const cekForSession = (sessionId: string): Buffer | null => {
    if (!enabled() || !sessionId) return null;
    try {
      const cek = opts.keyStore.cekFor(sessionId);
      knownSessions.add(sessionId);
      return cek;
    } catch {
      return null;
    }
  };

  const stepSignal = (signal?: AbortSignal): AbortSignal | undefined => {
    if (!selfHostedProfileEnabled()) return signal;
    const timeout = AbortSignal.timeout(10_000);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  };

  const raceSignal = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        value => { signal.removeEventListener("abort", onAbort); resolve(value); },
        err => { signal.removeEventListener("abort", onAbort); reject(err); },
      );
    });
  };

  const readJson = async (
    input: string,
    init?: RequestInit,
  ): Promise<{ ok: boolean; status: number; body: unknown }> => {
    const signal = stepSignal(init?.signal ?? undefined);
    const response = await raceSignal(
      fetchImpl(input, {
        ...init,
        ...(signal ? { signal } : {}),
        ...(selfHostedProfileEnabled() ? { redirect: "error" as const } : {}),
      }),
      signal,
    );
    let body: unknown = null;
    try {
      body = await raceSignal(response.json(), signal);
    } catch {
      if (signal?.aborted) throw (signal.reason ?? new Error("aborted"));
      body = null;
    }
    return { ok: response.ok, status: response.status, body };
  };

  const syncFromCloud = async (signal?: AbortSignal): Promise<void> => {
    signal?.throwIfAborted();
    const phase = observation?.phase("readiness", "policy");
    try {
      const result = await readJson(`${cloudBase}/api/v1/e2e/policy`, {
        headers: headers(),
        ...(signal ? { signal } : {}),
      });
      if (!result.ok || !isRecord(result.body)) {
        phase?.fail("E2E_FAILED");
        if (selfHostedProfileEnabled()) throw new Error("selfhost_policy_unavailable");
        return;
      }
      if (
        typeof result.body.enabled !== "boolean" ||
        !Number.isSafeInteger(result.body.revision) ||
        Number(result.body.revision) < 0 ||
        typeof result.body.accountScope !== "string" ||
        !result.body.accountScope.trim()
      ) {
        phase?.fail("E2E_FAILED");
        if (selfHostedProfileEnabled()) throw new Error("selfhost_policy_invalid");
        return;
      }
      applyPolicy({
        enabled: result.body.enabled,
        revision: Number(result.body.revision),
        accountScope: result.body.accountScope.trim(),
      }, phase);
      phase?.finish("POLICY_READY");
    } catch (error) { phase?.fail("E2E_FAILED"); throw error; }
  };

  const loadPeerDirectory = async (phase?: PhaseHandle, signal?: AbortSignal): Promise<{ peers: GrokE2EPeer[]; revision: number }> => {
    signal?.throwIfAborted();
    if (!policy?.accountScope) throw new Error("grok_policy_unavailable");
    opts.keyStore.setContext(policy.accountScope, engine);
    // Throws E2EStorageError (logged once by the store) before any request,
    // so this session's key publish fails closed and the next call retries.
    const publicKey = opts.keyStore.publicKeyB64();
    const publish = await readJson(`${cloudBase}/api/v1/${engine}/device-keys`, {
      method: "POST",
      headers: { ...headers(), "content-type": "application/json" },
      ...(signal ? { signal } : {}),
      body: JSON.stringify({
        deviceId: opts.bridgeId,
        deviceKind: "bridge",
        publicKey,
        label: opts.hostname ?? "grok-bridge",
      }),
    });
    if (!publish.ok) throw new Error(`grok_device_key_publish_failed_${publish.status}`);

    phase?.step("peer_directory");
    const directory = await readJson(
      `${cloudBase}/api/v1/${engine}/peer-keys?exclude=${encodeURIComponent(opts.bridgeId)}`,
      { headers: headers(), ...(signal ? { signal } : {}) },
    );
    if (!directory.ok || !isRecord(directory.body)) {
      throw new Error(`grok_peer_keys_fetch_failed_${directory.status}`);
    }
    if (
      !Number.isSafeInteger(directory.body.revision) ||
      Number(directory.body.revision) < 0 ||
      !Array.isArray(directory.body.peers)
    ) {
      throw new Error("grok_peer_keys_response_invalid");
    }
    const listed: GrokE2EPeer[] = directory.body.peers.map((candidate) => {
      if (
        !isRecord(candidate) ||
        typeof candidate.deviceId !== "string" ||
        !candidate.deviceId ||
        typeof candidate.publicKey !== "string" ||
        !candidate.publicKey
      ) {
        throw new Error("grok_peer_keys_response_invalid");
      }
      return { deviceId: candidate.deviceId, publicKey: candidate.publicKey };
    });
    // Hosted relay: only phones this computer approved receive session keys.
    signal?.throwIfAborted();
    const peers = approvedPeers(engine, listed);
    const revision = Number(directory.body.revision);
    if (selfHostedProfileEnabled()) {
      if (revision < Math.max(currentPeerRevision, minimumPeerRevision)) throw new Error("selfhost_peer_directory_stale");
      const removed = previousPeers?.some(old => !peers.some(peer => peer.deviceId === old.deviceId && peer.publicKey === old.publicKey));
      if (removed) for (const known of knownSessions) opts.keyStore.rotate(known);
      previousPeers = peers;
    }
    currentPeerRevision = revision;
    return { peers, revision };
  };

  const wrapSession = async (sessionId: string, directory: { peers: GrokE2EPeer[]; revision: number }, phase?: PhaseHandle, signal?: AbortSignal): Promise<void> => {
    signal?.throwIfAborted();
    const { peers, revision } = directory;
    knownSessions.add(sessionId);
    if (selfHostedProfileEnabled()) {
      if (revision < Math.max(currentPeerRevision, minimumPeerRevision)) throw new Error("selfhost_peer_directory_stale");
      // Revocation while offline cannot leave future media on a former peer's
      // key. Outer business protection rotates separately in its channel.
      if (sessionId !== "__grok_control__" && !selfHostedPreparedSessions.has(sessionId)) {
        opts.keyStore.rotate(sessionId);
        selfHostedPreparedSessions.add(sessionId);
      }
    }
    const cekRevision =
      opts.keyStore.currentRevision(sessionId) ||
      opts.keyStore.rotate(sessionId).keyRevision;
    if (peers.length === 0) return;
    phase?.step("wrap_keys");
    const wrapped = opts.keyStore.wrapForDevices(
      sessionId,
      peers.map((peer) => peer.publicKey),
      cekRevision,
    );
    const deviceByKey = new Map(peers.map((peer) => [peer.publicKey, peer.deviceId]));
    const posted = await readJson(`${cloudBase}/api/v1/${engine}/session-keys`, {
      method: "POST",
      headers: { ...headers(), "content-type": "application/json" },
      ...(signal ? { signal } : {}),
      body: JSON.stringify({
        sessionId,
        keyRevision: cekRevision,
        peerRevision: revision,
        keys: wrapped.map((item) => ({
          deviceId: deviceByKey.get(item.deviceKey),
          wrappedCek: item.wrappedCek,
        })),
      }),
    });
    if (!posted.ok) {
      throw new Error(`grok_session_keys_publish_failed_${posted.status}`);
    }
  };

  const publishAndWrap = async (sessionId: string, phase?: PhaseHandle, signal?: AbortSignal): Promise<void> => {
    if (!enabled() || !sessionId || !policy?.accountScope) return;
    const directory = await loadPeerDirectory(phase, signal);
    await wrapSession(sessionId, directory, phase, signal);
  };

  const ensureSession = async (sessionId: string, signal?: AbortSignal): Promise<void> => {
    signal?.throwIfAborted();
    if (!enabled() || !sessionId) return;
    const publish = async () => {
      signal?.throwIfAborted();
      const phase = observation?.phase("key_sync", "device_key");
      phase?.progress({ total: 1, completed: 0 });
      try { await publishAndWrap(sessionId, phase, signal); phase?.progress({ total: 1, completed: 1 }); phase?.finish(); }
      catch (error) { phase?.fail("E2E_FAILED"); throw error; }
    };
    if (signal && selfHostedProfileEnabled()) {
      await publish();
      return;
    }
    const next = wrapChain.then(publish, publish);
    wrapChain = next.catch(() => undefined);
    await next;
  };

  const ensureSessions = async (sessionIds: string[]): Promise<void> => {
    const ids = [...new Set(sessionIds.filter(Boolean))];
    if (!ids.length) return;
    const publish = async () => {
      const directory = await loadPeerDirectory();
      for (const id of ids) await wrapSession(id, directory);
    };
    wrapChain = wrapChain.then(publish, publish);
    await wrapChain;
  };

  const handleCloudFrame = (msg: Record<string, unknown>): void => {
    if (msg.type === "e2e_policy") {
      if (
        typeof msg.enabled !== "boolean" ||
        !Number.isSafeInteger(msg.revision) ||
        Number(msg.revision) < 0
      ) {
        return;
      }
      const accountScope =
        typeof msg.accountScope === "string" && msg.accountScope.trim()
          ? msg.accountScope.trim()
          : policy?.accountScope;
      if (!accountScope) return;
      applyPolicy({
        enabled: msg.enabled,
        revision: Number(msg.revision),
        accountScope,
      });
      return;
    }
    if (msg.type === "e2e_peer_keys_changed") {
      if (selfHostedProfileEnabled()) {
        if (Number.isSafeInteger(msg.revision) && Number(msg.revision) >= 0) minimumPeerRevision = Math.max(minimumPeerRevision, Number(msg.revision));
        return;
      }
      for (const sessionId of knownSessions) {
        void ensureSession(sessionId).catch(() => { /* readiness retry owns recovery */ });
      }
    }
  };

  return {
    observe(observer) { observation = observer; observation.set("e2e", "not_supported"); },
    enabled,
    peerRevision: () => currentPeerRevision,
    sequenceRecoveryDirectory: () => selfHostedProfileEnabled() && policy?.enabled && previousPeers !== null && currentPeerRevision >= minimumPeerRevision
      ? { accountScope: policy.accountScope, engine, peerRevision: currentPeerRevision, peers: previousPeers.map(peer => ({ ...peer })) } : null,
    policyRevision: () => policy?.revision ?? -1,
    keyRevision: sessionId => opts.keyStore.currentRevision(sessionId),
    ensureSessions,
    hasSession,
    cekForSession,
    syncFromCloud,
    ensureSession,
    handleCloudFrame,
  };
}
