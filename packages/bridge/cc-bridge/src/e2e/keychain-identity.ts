import { bridgeStateDir } from "../bridge-profile.js";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { generateCEK } from "./crypto.js";
import type { DeviceKeyPair } from "./crypto.js";
import {
  beginPeerSyncGenerationState,
  canonicalPeerSyncPeers,
  canonicalPeerSyncWrapReceipts,
  canonicalPeerSyncWrapEntries,
  clonePeerSyncMetadata,
  completePeerSyncSessionsState,
  recordPeerSyncWrapsState,
  mergePeerSyncWrapReceipts,
  peerSyncFingerprint,
  peerSyncPublicKeyFingerprint,
  peerSyncWrapReceiptsComplete,
  validPeerSyncWrapReceipts,
  type PeerSyncMetadata,
  type PeerSyncPendingGeneration,
  type PeerSyncSessionRequirement,
  type PeerSyncWrapReceipt,
  type IdentityStore,
  type InboundSequenceClaim,
  type SessionKeyEngine,
  isSessionKeyEngine,
  type SessionKeyPersistence,
} from "./key-store.js";
import { stripBom } from "../config-io.js";
import { keychainSubprocessDisabledForTests } from "../keychain-test-seam.js";
import {
  E2EStorageError,
  e2eStorageKey,
  isSealedValue,
  type E2EStorageKey,
} from "./storage-seal.js";
import { logStorageEventOnce } from "./storage-event-log.js";

// Stores the device identity keypair and per-session CEKs (JSON) for E2E. The
// private key and CEKs never leave the machine except as wrapped key material.
//
// - darwin: macOS login keychain via the `security` CLI. Values go through
//   `security -i` on stdin (see writeSecurityItem), never plaintext in argv,
//   and with the App storage key they are sealed (storage-seal.ts).
// - other platforms (Windows / Linux): a 0600 file under ~/.nexting/, since the
//   `security` CLI does not exist there. This is the file fallback the original
//   comment promised but never implemented — on Windows `spawn`ing `security`
//   threw and the bridge could not persist its E2E identity.

const DEFAULT_SERVICE = "pinclaw-bridge-e2e";
const DEFAULT_SESSION_SERVICE = "pinclaw-bridge-e2e-session-keys";

export type KeychainStoreOptions = {
  /** Test/non-darwin seam. Supplying a directory always selects file storage. */
  directory?: string;
  platform?: NodeJS.Platform;
  /** Controlled-executable seam for exercising macOS Keychain subprocess I/O. */
  securityCommand?: string;
  /** Arguments prepended to controlled Keychain commands (tests only). */
  securityCommandArgs?: string[];
  /** Keeps controlled Keychain tests from creating locks in the user home. */
  lockDirectory?: string;
  /** Device identity authority used to remember that sequence state exists. */
  identityStore?: IdentityStore;
  /** Set by restore tooling; local co-located state must be rekeyed before use. */
  restoredFromBackup?: boolean;
  /** App E2E storage key (macOS Keychain items only). `seal` allows writing
   *  sealed values and migrating plaintext; without it items keep their format. */
  storage?: E2EStorageOptions;
  /** Self-hosted opt-in: malformed existing identities must never become absent. */
  strictIdentity?: boolean;
  /** Raw encrypted catalog backing; the independent Keychain sequence anchor stays authoritative. */
  catalogStorage?: CatalogStorage;
  /** Create/validate the initial catalog before declaring self-hosted bootstrap complete. */
  initializeCatalog?: boolean;
  /** Self-hosted opt-in: pruning retains revision floors in the same catalog
   * transaction. Established catalogs without this marker require recovery. */
  preserveRevisionFloors?: boolean;
};

export type E2EStorageOptions = { key: E2EStorageKey; seal: boolean; strict?: boolean };

/** App storage secret → store options. A missing or invalid secret keeps
 *  today's (unsealed, legacy) stores; an invalid one is logged by code only. */
export function resolveE2EStorage(
  secret: string | undefined,
  seal: boolean,
): E2EStorageOptions | undefined {
  if (secret === undefined) return undefined;
  const key = e2eStorageKey(secret);
  if (!key) {
    logStorageEventOnce("e2e_storage_key_invalid");
    return undefined;
  }
  return { key, seal };
}

export type CatalogStorage = {
  load(): string | null;
  save(value: string): void;
};

type SecurityCommand = { command: string; args: string[] };

const LEGACY_CEK_SCRUB_CAP = 1000;

function securityCommandFrom(options: KeychainStoreOptions): SecurityCommand {
  return {
    command: options.securityCommand ?? "security",
    args: options.securityCommandArgs ?? [],
  };
}

/** Runs `security`. `input`, when given, is written to its stdin. */
function runSecurity(
  security: SecurityCommand,
  args: string[],
  input?: string,
): { ok: boolean; notFound: boolean; status: number | null; stdout: string } {
  const result = spawnSync(security.command, [...security.args, ...args], {
    encoding: "utf8",
    ...(input === undefined
      ? { stdio: ["ignore", "pipe", "pipe"] as const }
      : { input, stdio: ["pipe", "pipe", "pipe"] as const }),
  });
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  const ok = result.status === 0 && !result.error;
  return {
    ok,
    notFound: !ok && !result.error && itemNotFound(result.status, stderr),
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
  };
}

function itemNotFound(status: number | null, stderr: string): boolean {
  return (
    status === 44 ||
    /The specified item could not be found in the keychain\.?/i.test(stderr) ||
    /\berrSecItemNotFound\b/.test(stderr) ||
    /(?:^|\D)-25300(?:\D|$)/.test(stderr)
  );
}

/** `security -i` reads each command line into a ~4 KiB buffer. A longer line
 *  is cut, and its remainder runs as a second command (measured on macOS 27:
 *  a 4085-byte line works, a 4165-byte one splits). Stay well inside it. */
const SECURITY_INTERACTIVE_LINE_BYTES = 4000;
/** Item names written bare into the `security -i` line. Ours are constants. */
const SECURITY_ITEM_NAME = /^[A-Za-z0-9._-]+$/;
/** `find-generic-password -w` prints anything else (a newline, UTF-8) as hex,
 *  which no loader decodes, so such a value could never be read back. */
const SECURITY_TEXT_VALUE = /^[\x20-\x7e]+$/;
/** App-sealed ciphertext (storage-seal.ts) and nothing else. */
const SEALED_CIPHERTEXT = /^nexting-e2e-sealed:v1:[0-9a-f]+:[A-Za-z0-9+/]+={0,2}$/;

/**
 * Writes a generic-password item and proves it reads back exactly.
 *
 * Never `add-generic-password … -w` with the value on stdin: `security` then
 * prompts twice ("retype password"), stores an EMPTY password and still exits
 * 0, and its prompt truncates at 128 characters. That silently erased every
 * identity, catalog and anchor it wrote; the next process found an empty item
 * and minted a new identity, orphaning everything keyed by the old one.
 *
 * The command goes through `security -i` on stdin, so the value is in no
 * process argv. Its tokenizer splits commands only at newlines and reads `\\`
 * and `\"` inside double quotes, so the quoted value is exactly one argument.
 * A line that does not fit is never sent through `-i` (its overflow would run
 * as a command). Then only App-sealed ciphertext may go in argv; it is the
 * same bytes any same-user `security find-generic-password` already returns.
 * Plaintext that large is refused (fail closed) rather than exposed.
 */
function writeSecurityItem(
  security: SecurityCommand,
  service: string,
  account: string,
  value: string,
): { ok: boolean; status: number | null } {
  if (
    !SECURITY_ITEM_NAME.test(service) ||
    !SECURITY_ITEM_NAME.test(account) ||
    !SECURITY_TEXT_VALUE.test(value)
  ) {
    logStorageEventOnce("e2e_storage_value_unwritable");
    return { ok: false, status: null };
  }
  const quoted = `"${value.replace(/[\\"]/g, "\\$&")}"`;
  const line = `add-generic-password -U -s ${service} -a ${account} -w ${quoted}\n`;
  let written: ReturnType<typeof runSecurity>;
  if (Buffer.byteLength(line, "utf8") <= SECURITY_INTERACTIVE_LINE_BYTES) {
    written = runSecurity(security, ["-i"], line);
  } else if (SEALED_CIPHERTEXT.test(value)) {
    written = runSecurity(security, [
      "add-generic-password",
      "-U",
      "-s",
      service,
      "-a",
      account,
      "-w",
      value,
    ]);
  } else {
    logStorageEventOnce("e2e_storage_value_too_large");
    return { ok: false, status: null };
  }
  if (!written.ok) return { ok: false, status: written.status };
  const readBack = runSecurity(security, [
    "find-generic-password",
    "-s",
    service,
    "-a",
    account,
    "-w",
  ]);
  if (!readBack.ok) return { ok: false, status: readBack.status };
  // `security` prints the stored value plus one newline; anything else (empty,
  // truncated, hex, another writer's value) is a failed write.
  if (readBack.stdout !== `${value}\n`) {
    logStorageEventOnce("e2e_storage_readback_mismatch");
    return { ok: false, status: written.status };
  }
  return { ok: true, status: written.status };
}

/** Small self-hosted Keychain records share the proven stdin/read-back path.
 * Callers must hold their namespace startup/runtime lock. No secret uses argv. */
export function keychainSecretItem(service: string, options: KeychainStoreOptions = {}): CatalogStorage {
  if (!SECURITY_ITEM_NAME.test(service)) throw new Error("selfhost_storage_service_invalid");
  const security = securityCommandFrom(options);
  return {
    load: () => {
      const result = runSecurity(security, ["find-generic-password", "-s", service, "-a", service, "-w"]);
      if (result.notFound) return null;
      if (!result.ok || !result.stdout.endsWith("\n")) throw new E2EStorageError("e2e_storage_unavailable");
      return result.stdout.slice(0, -1);
    },
    save: value => {
      if (!writeSecurityItem(security, service, service, value).ok) throw new E2EStorageError("e2e_storage_unavailable");
    },
  };
}

type SealedItemStorage = CatalogStorage & {
  /** Rewrites a value last read as plaintext, sealed (only when `seal`). */
  migrate(): void;
};

/**
 * One format wrapper for the identity, catalog and anchor Keychain items.
 * Read: plaintext and our sealed values are used; a value sealed under another
 * key is absent; corrupt or key-less sealed values throw. Write: sealed when
 * allowed or when the item was last read sealed; never plaintext over sealed,
 * and nothing at all over a sealed item without the key.
 */
function sealedItemStorage(
  inner: CatalogStorage,
  service: string,
  account: string,
  storage: E2EStorageOptions | undefined,
): SealedItemStorage {
  let format: "unknown" | "absent" | "plain" | "sealed" = "unknown";
  let plainRaw: string | null = null;
  const unavailable = (): E2EStorageError => {
    logStorageEventOnce("e2e_storage_unavailable");
    return new E2EStorageError("e2e_storage_unavailable");
  };
  const load = (): string | null => {
    plainRaw = null;
    const raw = inner.load();
    if (raw === "" && storage?.strict) throw new E2EStorageError("e2e_storage_corrupt");
    if (raw === null || raw === "") {
      format = "absent";
      return null;
    }
    if (!storage) {
      format = isSealedValue(raw) ? "sealed" : "plain";
      if (format === "sealed") throw unavailable();
      return raw;
    }
    const opened = storage.key.open(raw, service, account);
    switch (opened.kind) {
      case "plain":
        if (storage.strict) throw new E2EStorageError("e2e_storage_corrupt");
        format = "plain";
        plainRaw = raw;
        return raw;
      case "sealed":
        format = "sealed";
        return opened.value;
      case "foreign_key":
        format = "sealed";
        logStorageEventOnce("e2e_storage_key_changed", storage.key.keyId);
        if (storage.strict) throw unavailable();
        return null;
      case "corrupt":
        format = "sealed";
        logStorageEventOnce("e2e_storage_corrupt", storage.key.keyId);
        throw new E2EStorageError("e2e_storage_corrupt");
    }
  };
  const save = (value: string): void => {
    // Learn the current format first; a corrupt or key-less sealed item throws.
    if (format === "unknown" && storage?.seal !== true) load();
    if (format === "sealed" || storage?.seal === true) {
      if (!storage) throw unavailable();
      inner.save(storage.key.seal(value, service, account));
      format = "sealed";
    } else {
      inner.save(value);
      format = "plain";
    }
    plainRaw = null;
  };
  return {
    load,
    save,
    migrate: () => {
      if (storage?.seal !== true || format !== "plain" || plainRaw === null) {
        return;
      }
      save(plainRaw);
      logStorageEventOnce("e2e_storage_migrated", storage.key.keyId);
    },
  };
}

/** Deletes the dead legacy `<identity>-session-cek` items (nothing reads
 *  them any more); stops at not-found, on any failure and at the cap. */
function scrubLegacySessionCeks(
  security: SecurityCommand,
  cekService: string,
): void {
  for (let deleted = 0; deleted < LEGACY_CEK_SCRUB_CAP; deleted += 1) {
    const result = runSecurity(security, [
      "delete-generic-password",
      "-s",
      cekService,
    ]);
    if (result.ok) continue;
    if (!result.notFound) logStorageEventOnce("e2e_storage_legacy_scrub_failed");
    return;
  }
  logStorageEventOnce("e2e_storage_legacy_scrub_capped");
}

type StoredKeyState = DeviceKeyPair & {
  sessionCeks?: Record<string, string>;
  sequenceStateEstablished?: true;
};

function parseStoredKeyState(raw: string): StoredKeyState | null {
  try {
    const parsed = JSON.parse(stripBom(raw).trim()) as Record<string, unknown>;
    if (
      typeof parsed.publicKeyB64 !== "string" ||
      typeof parsed.privateKeyB64 !== "string"
    ) {
      return null;
    }
    const sessionCeks =
      parsed.sessionCeks &&
      typeof parsed.sessionCeks === "object" &&
      !Array.isArray(parsed.sessionCeks)
        ? Object.fromEntries(
            Object.entries(parsed.sessionCeks).filter(
              ([sessionId, cek]) =>
                sessionId.length > 0 && typeof cek === "string",
            ),
          )
        : undefined;
    return {
      publicKeyB64: parsed.publicKeyB64,
      privateKeyB64: parsed.privateKeyB64,
      ...(sessionCeks ? { sessionCeks } : {}),
      ...(parsed.sequenceStateEstablished === true
        ? { sequenceStateEstablished: true as const }
        : {}),
    };
  } catch {
    return null;
  }
}

function identityFromState(state: StoredKeyState | null): DeviceKeyPair | null {
  return state
    ? {
        publicKeyB64: state.publicKeyB64,
        privateKeyB64: state.privateKeyB64,
      }
    : null;
}

/** macOS login-keychain identity store (darwin only). */
function macKeychainStore(
  service: string,
  options: KeychainStoreOptions,
): IdentityStore {
  const cekService = `${service}-session-cek`;
  const security = securityCommandFrom(options);
  const storage = options.storage;
  const item = sealedItemStorage(
    {
      load: () => {
        const result = runSecurity(security, [
          "find-generic-password",
          "-s",
          service,
          "-w",
        ]);
        if (result.ok) return options.strictIdentity ? result.stdout.trim() : result.stdout.trim() || null;
        if (result.notFound) return null;
        // Never report a read failure as "no identity": that regenerates it.
        logStorageEventOnce("e2e_storage_unavailable");
        throw new E2EStorageError("e2e_storage_unavailable");
      },
      save: (value) => {
        const result = writeSecurityItem(security, service, service, value);
        if (!result.ok) {
          // A storage failure, like an unreadable item: the readiness
          // barrier backs off (1 s to 60 s) instead of retrying every second
          // with a fresh key pair, and the code is logged once.
          logStorageEventOnce("e2e_storage_write_failed");
          throw new E2EStorageError("e2e_storage_unavailable");
        }
      },
    },
    service,
    service,
    storage,
  );
  let migrated = false;
  const readState = (): StoredKeyState | null => {
    const raw = item.load();
    const state = raw ? parseStoredKeyState(raw) : null;
    if (options.strictIdentity && raw !== null) {
      try {
        if (!state) throw new Error("invalid identity");
        const privateKey = createPrivateKey({ key: Buffer.from(state.privateKeyB64, "base64"), type: "pkcs8", format: "der" });
        const publicKey = createPublicKey(privateKey);
        if (privateKey.asymmetricKeyType !== "x25519" || publicKey.export({ type: "spki", format: "der" }).toString("base64") !== state.publicKeyB64) throw new Error("invalid identity");
      } catch {
        throw new E2EStorageError("e2e_storage_corrupt");
      }
    }
    if (!migrated) {
      migrated = true;
      if (storage?.seal === true) {
        try {
          item.migrate();
        } catch {
          // The plaintext item stays readable; the next start retries.
          logStorageEventOnce("e2e_storage_migration_failed", storage.key.keyId);
        }
        scrubLegacySessionCeks(security, cekService);
      }
    }
    return state;
  };
  const writeState = (state: StoredKeyState): void => {
    item.save(JSON.stringify(state));
  };
  return {
    load(): DeviceKeyPair | null {
      return identityFromState(readState());
    },
    save(kp: DeviceKeyPair): void {
      const current = readState();
      writeState({
        ...kp,
        sessionCeks: current?.sessionCeks,
        ...(current?.sequenceStateEstablished === true
          ? { sequenceStateEstablished: true }
          : {}),
      });
    },
    sequenceStateEstablished: () =>
      readState()?.sequenceStateEstablished === true,
    markSequenceStateEstablished: () => {
      const current = readState();
      if (!current) throw new Error("E2E identity is unavailable");
      writeState({ ...current, sequenceStateEstablished: true });
    },
    loadCek(sessionId: string): string | null {
      const result = runSecurity(security, [
        "find-generic-password",
        "-s",
        cekService,
        "-a",
        sessionId,
        "-w",
      ]);
      const encoded = result.ok ? result.stdout.trim() : "";
      if (encoded) return encoded;
      // One-time compatibility with the briefly-used aggregate state format.
      return readState()?.sessionCeks?.[sessionId] ?? null;
    },
    // No saveCek: per-session CEK items are legacy (no production writer) and
    // only ever put the CEK in argv.
    deleteCek(sessionId: string): void {
      runSecurity(security, [
        "delete-generic-password",
        "-s",
        cekService,
        "-a",
        sessionId,
      ]);
      const state = readState();
      if (!state?.sessionCeks?.[sessionId]) return;
      const sessionCeks = { ...state.sessionCeks };
      delete sessionCeks[sessionId];
      writeState({
        ...state,
        sessionCeks:
          Object.keys(sessionCeks).length > 0 ? sessionCeks : undefined,
      });
    },
  };
}

/** File-backed identity store for non-darwin platforms (Windows / Linux). */
function fileIdentityStore(service: string, directory?: string): IdentityStore {
  const baseDirectory = directory ?? path.join(bridgeStateDir(os.homedir()));
  const file = path.join(baseDirectory, `${service}.json`);
  const cekDir = path.join(baseDirectory, `${service}-session-ceks`);
  const cekFile = (sessionId: string): string =>
    path.join(
      cekDir,
      `${createHash("sha256").update(sessionId).digest("hex")}.key`,
    );
  const writePrivateFile = (target: string, contents: string): void => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tempFile = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tempFile, contents, { mode: 0o600 });
    fs.renameSync(tempFile, target);
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      /* best-effort on platforms without chmod semantics */
    }
  };
  const readState = (): StoredKeyState | null => {
    try {
      return parseStoredKeyState(fs.readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
  const writeState = (state: StoredKeyState): void => {
    // mode 0600: owner-only, matching the secrecy expectation of a keychain
    // item. On Windows the POSIX mode is largely advisory, but the file lands
    // in the per-user home dir, so it is not world-readable.
    writePrivateFile(file, JSON.stringify(state));
  };
  return {
    load(): DeviceKeyPair | null {
      return identityFromState(readState());
    },
    save(kp: DeviceKeyPair): void {
      const current = readState();
      writeState({
        ...kp,
        sessionCeks: current?.sessionCeks,
        ...(current?.sequenceStateEstablished === true
          ? { sequenceStateEstablished: true }
          : {}),
      });
    },
    sequenceStateEstablished: () =>
      readState()?.sequenceStateEstablished === true,
    markSequenceStateEstablished: () => {
      const current = readState();
      if (!current) throw new Error("E2E identity is unavailable");
      writeState({ ...current, sequenceStateEstablished: true });
    },
    loadCek(sessionId: string): string | null {
      try {
        const encoded = stripBom(
          fs.readFileSync(cekFile(sessionId), "utf8"),
        ).trim();
        if (encoded) return encoded;
      } catch {
        /* not written in the per-session store yet */
      }
      // One-time compatibility with the briefly-used aggregate state format.
      return readState()?.sessionCeks?.[sessionId] ?? null;
    },
    saveCek(sessionId: string, encodedCek: string): void {
      writePrivateFile(cekFile(sessionId), encodedCek);
    },
    deleteCek(sessionId: string): void {
      fs.rmSync(cekFile(sessionId), { force: true });
      const state = readState();
      if (!state?.sessionCeks?.[sessionId]) return;
      const sessionCeks = { ...state.sessionCeks };
      delete sessionCeks[sessionId];
      writeState({
        ...state,
        sessionCeks:
          Object.keys(sessionCeks).length > 0 ? sessionCeks : undefined,
      });
    },
  };
}

/** Resolve the device-identity store for the current platform. darwin uses the
 * login Keychain; every other platform uses a 0600 file under ~/.nexting/. */
export function keychainIdentityStore(
  service = DEFAULT_SERVICE,
  options: KeychainStoreOptions = {},
): IdentityStore {
  const platform = options.platform ?? process.platform;
  const directory =
    options.directory ?? (platform === "darwin" ? testKeychainDirectory(options) : undefined);
  return platform === "darwin" && !directory
    ? macKeychainStore(service, options)
    : fileIdentityStore(service, directory);
}

/** vitest only (see keychain-test-seam.ts): file storage under the temp HOME
 *  instead of spawning the real `security`. A controlled `securityCommand`
 *  (tests exercising the Keychain subprocess I/O) keeps its own path. */
function testKeychainDirectory(options: KeychainStoreOptions): string | undefined {
  if (options.securityCommand || !keychainSubprocessDisabledForTests()) return undefined;
  return path.join(bridgeStateDir(os.homedir()), "test-keychain");
}

type PersistedSessionRecord = {
  accountScope: string;
  engine: SessionKeyEngine;
  sessionId: string;
  currentRevision: number;
  revisions: Record<string, string>;
};

type PersistedSessionCatalog = {
  version: 1;
  records: Record<string, PersistedSessionRecord>;
  revisionFloors?: Record<string, number>;
  peerSync: Record<
    string,
    PeerSyncMetadata & {
      accountScope: string;
      engine: SessionKeyEngine;
    }
  >;
  sequenceGeneration: number;
  sequences: Record<string, PersistedSequenceRecord>;
};

type PersistedSequenceRecord = {
  accountScope: string;
  engine: SessionKeyEngine;
  senderDeviceId: string;
  inboundHighWater: number;
  outboundHighWater: number;
};

type PersistedSequenceCatalog = {
  version: 1;
  records: Record<string, PersistedSequenceRecord>;
};

type PersistedInboundWindowRecord = {
  accountScope: string;
  engine: SessionKeyEngine;
  senderDeviceId: string;
  windowId: string;
  start: number;
  end: number;
  acceptedHighWater: number;
};

type PersistedInboundWindowCatalog = {
  version: 1;
  records: Record<string, PersistedInboundWindowRecord>;
};

function parseSequenceCatalog(raw: string | null): PersistedSequenceCatalog {
  if (raw === null) return { version: 1, records: {} };
  const malformed = (): never => {
    throw new Error("E2E sender-sequence catalog is malformed");
  };
  try {
    const parsed = JSON.parse(stripBom(raw).trim()) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return malformed();
    }
    const input = parsed as Record<string, unknown>;
    if (
      input.version !== 1 ||
      typeof input.records !== "object" ||
      input.records === null ||
      Array.isArray(input.records) ||
      Object.keys(input).some((key) => key !== "version" && key !== "records")
    ) {
      return malformed();
    }
    const records: Record<string, PersistedSequenceRecord> = {};
    for (const [key, value] of Object.entries(input.records)) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return malformed();
      }
      const record = value as Record<string, unknown>;
      if (
        Object.keys(record).some(
          (field) =>
            ![
              "accountScope",
              "engine",
              "senderDeviceId",
              "inboundHighWater",
              "outboundHighWater",
            ].includes(field),
        ) ||
        typeof record.accountScope !== "string" ||
        record.accountScope.length === 0 ||
        !isSessionKeyEngine(record.engine) ||
        typeof record.senderDeviceId !== "string" ||
        record.senderDeviceId.length === 0 ||
        !Number.isSafeInteger(record.inboundHighWater) ||
        Number(record.inboundHighWater) < 0 ||
        !Number.isSafeInteger(record.outboundHighWater) ||
        Number(record.outboundHighWater) < 0 ||
        sequenceRecordKey(
          record.accountScope,
          record.engine,
          record.senderDeviceId,
        ) !== key
      ) {
        return malformed();
      }
      records[key] = {
        accountScope: record.accountScope,
        engine: record.engine,
        senderDeviceId: record.senderDeviceId,
        inboundHighWater: Number(record.inboundHighWater),
        outboundHighWater: Number(record.outboundHighWater),
      };
    }
    return { version: 1, records };
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "E2E sender-sequence catalog is malformed"
    ) {
      throw error;
    }
    return malformed();
  }
}

function parseInboundWindowCatalog(
  raw: string | null,
): PersistedInboundWindowCatalog {
  if (raw === null) return { version: 1, records: {} };
  const malformed = (): never => {
    throw new Error("E2E inbound sequence window cache is malformed");
  };
  try {
    const parsed = JSON.parse(stripBom(raw).trim()) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return malformed();
    }
    const input = parsed as Record<string, unknown>;
    if (
      input.version !== 1 ||
      typeof input.records !== "object" ||
      input.records === null ||
      Array.isArray(input.records) ||
      Object.keys(input).some((key) => key !== "version" && key !== "records")
    ) {
      return malformed();
    }
    const records: Record<string, PersistedInboundWindowRecord> = {};
    for (const [key, value] of Object.entries(input.records)) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return malformed();
      }
      const record = value as Record<string, unknown>;
      if (
        Object.keys(record).some(
          (field) =>
            ![
              "accountScope",
              "engine",
              "senderDeviceId",
              "windowId",
              "start",
              "end",
              "acceptedHighWater",
            ].includes(field),
        ) ||
        typeof record.accountScope !== "string" ||
        record.accountScope.length === 0 ||
        !isSessionKeyEngine(record.engine) ||
        typeof record.senderDeviceId !== "string" ||
        record.senderDeviceId.length === 0 ||
        typeof record.windowId !== "string" ||
        record.windowId.length === 0 ||
        !Number.isSafeInteger(record.start) ||
        Number(record.start) <= 0 ||
        !Number.isSafeInteger(record.end) ||
        Number(record.end) < Number(record.start) ||
        Number(record.end) - Number(record.start) !== 1_023 ||
        !Number.isSafeInteger(record.acceptedHighWater) ||
        Number(record.acceptedHighWater) < Number(record.start) - 1 ||
        Number(record.acceptedHighWater) > Number(record.end) ||
        sequenceRecordKey(
          record.accountScope,
          record.engine,
          record.senderDeviceId,
        ) !== key
      ) {
        return malformed();
      }
      records[key] = {
        accountScope: record.accountScope,
        engine: record.engine,
        senderDeviceId: record.senderDeviceId,
        windowId: record.windowId,
        start: Number(record.start),
        end: Number(record.end),
        acceptedHighWater: Number(record.acceptedHighWater),
      };
    }
    return { version: 1, records };
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "E2E inbound sequence window cache is malformed"
    ) {
      throw error;
    }
    return malformed();
  }
}

type SequenceAnchor = {
  version: 1;
  generation: number;
  records: Record<string, PersistedSequenceRecord>;
  pending: null | {
    previousGeneration: number;
    previousFingerprint: string;
  };
};

function sequenceFingerprint(
  records: Readonly<Record<string, PersistedSequenceRecord>>,
): string {
  const canonical = Object.fromEntries(
    Object.entries(records).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
  );
  return createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("base64url");
}

function parseSequenceAnchor(raw: string | null): SequenceAnchor | null {
  if (raw === null) return null;
  const malformed = (): never => {
    throw new Error("E2E sender-sequence anchor is malformed");
  };
  try {
    const parsed = JSON.parse(stripBom(raw).trim()) as Record<string, unknown>;
    if (
      !parsed ||
      Array.isArray(parsed) ||
      parsed.version !== 1 ||
      !Number.isSafeInteger(parsed.generation) ||
      Number(parsed.generation) <= 0 ||
      typeof parsed.records !== "object" ||
      parsed.records === null ||
      Array.isArray(parsed.records) ||
      !(
        parsed.pending === null ||
        (typeof parsed.pending === "object" && !Array.isArray(parsed.pending))
      ) ||
      Object.keys(parsed).sort().join("\0") !==
        ["generation", "pending", "records", "version"].join("\0")
    ) {
      return malformed();
    }
    const records = parseSequenceCatalog(
      JSON.stringify({
        version: 1,
        records: parsed.records,
      }),
    ).records;
    let pending: SequenceAnchor["pending"] = null;
    if (parsed.pending !== null) {
      const input = parsed.pending as Record<string, unknown>;
      if (
        Object.keys(input).sort().join("\0") !==
          ["previousFingerprint", "previousGeneration"].join("\0") ||
        !Number.isSafeInteger(input.previousGeneration) ||
        Number(input.previousGeneration) < 0 ||
        Number(input.previousGeneration) >= Number(parsed.generation) ||
        typeof input.previousFingerprint !== "string"
      ) {
        return malformed();
      }
      pending = {
        previousGeneration: Number(input.previousGeneration),
        previousFingerprint: input.previousFingerprint,
      };
    }
    return {
      version: 1,
      generation: Number(parsed.generation),
      records,
      pending,
    };
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "E2E sender-sequence anchor is malformed" ||
        error.message === "E2E sender-sequence catalog is malformed")
    ) {
      throw new Error("E2E sender-sequence anchor is malformed");
    }
    return malformed();
  }
}

function emptyCatalog(): PersistedSessionCatalog {
  return {
    version: 1,
    records: {},
    peerSync: {},
    sequenceGeneration: 0,
    sequences: {},
  };
}

function parseCatalog(raw: string | null): PersistedSessionCatalog {
  if (raw === null) return emptyCatalog();
  const malformed = (): never => {
    throw new Error("E2E session-key catalog is malformed");
  };
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const isCanonicalCek = (value: unknown): value is string => {
    if (
      typeof value !== "string" ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        value,
      )
    ) {
      return false;
    }
    const decoded = Buffer.from(value, "base64");
    return decoded.length === 32 && decoded.toString("base64") === value;
  };
  try {
    const parsed = JSON.parse(stripBom(raw).trim()) as unknown;
    if (!isObject(parsed)) return malformed();
    if (
      parsed.version !== 1 ||
      !isObject(parsed.records) ||
      (parsed.peerSync !== undefined && !isObject(parsed.peerSync)) ||
      (parsed.sequences !== undefined && !isObject(parsed.sequences)) ||
      (parsed.revisionFloors !== undefined && !isObject(parsed.revisionFloors)) ||
      (parsed.sequenceGeneration !== undefined &&
        (!Number.isSafeInteger(parsed.sequenceGeneration) ||
          Number(parsed.sequenceGeneration) < 0)) ||
      Object.keys(parsed).some(
        (key) =>
          ![
            "version",
            "records",
            "peerSync",
            "sequenceGeneration",
            "sequences",
            "revisionFloors",
          ].includes(key),
      )
    ) {
      return malformed();
    }
    const records: Record<string, PersistedSessionRecord> = {};
    for (const [key, candidate] of Object.entries(parsed.records)) {
      if (!isObject(candidate)) return malformed();
      if (
        Object.keys(candidate).some(
          (field) =>
            ![
              "accountScope",
              "engine",
              "sessionId",
              "currentRevision",
              "revisions",
            ].includes(field),
        ) ||
        typeof candidate.accountScope !== "string" ||
        candidate.accountScope.trim().length === 0 ||
        !isSessionKeyEngine(candidate.engine) ||
        typeof candidate.sessionId !== "string" ||
        candidate.sessionId.length === 0 ||
        !Number.isSafeInteger(candidate.currentRevision) ||
        (candidate.currentRevision as number) < 0 ||
        !isObject(candidate.revisions)
      ) {
        return malformed();
      }
      const accountScope = candidate.accountScope;
      const engine = candidate.engine;
      const sessionId = candidate.sessionId;
      const currentRevision = candidate.currentRevision as number;
      if (sessionRecordKey(accountScope, engine, sessionId) !== key) {
        return malformed();
      }
      const revisions: Record<string, string> = {};
      let maximumRevision = 0;
      for (const [revisionKey, encoded] of Object.entries(
        candidate.revisions,
      )) {
        const revision = Number(revisionKey);
        if (
          !Number.isSafeInteger(revision) ||
          revision <= 0 ||
          String(revision) !== revisionKey ||
          revision > currentRevision ||
          !isCanonicalCek(encoded)
        ) {
          return malformed();
        }
        revisions[revisionKey] = encoded;
        maximumRevision = Math.max(maximumRevision, revision);
      }
      if (
        maximumRevision !== currentRevision ||
        (currentRevision > 0 &&
          revisions[String(currentRevision)] === undefined)
      ) {
        return malformed();
      }
      records[key] = {
        accountScope,
        engine,
        sessionId,
        currentRevision,
        revisions,
      };
    }
    const peerSync: PersistedSessionCatalog["peerSync"] = {};
    for (const [key, candidate] of Object.entries(parsed.peerSync ?? {})) {
      if (!isObject(candidate)) return malformed();
      if (
        Object.keys(candidate).some(
          (field) =>
            ![
              "accountScope",
              "engine",
              "highWaterRevision",
              "fingerprint",
              "peers",
              "wrapReceipts",
              "pending",
            ].includes(field),
        ) ||
        typeof candidate.accountScope !== "string" ||
        candidate.accountScope.trim().length === 0 ||
        !isSessionKeyEngine(candidate.engine) ||
        !Number.isSafeInteger(candidate.highWaterRevision) ||
        (candidate.highWaterRevision as number) < -1 ||
        typeof candidate.fingerprint !== "string" ||
        !Array.isArray(candidate.peers)
      ) {
        return malformed();
      }
      const accountScope = candidate.accountScope;
      const engine = candidate.engine;
      if (peerSyncRecordKey(accountScope, engine) !== key) return malformed();
      let peers;
      try {
        peers = canonicalPeerSyncPeers(candidate.peers as never[]);
      } catch {
        return malformed();
      }
      if (JSON.stringify(peers) !== JSON.stringify(candidate.peers)) {
        return malformed();
      }
      const highWaterRevision = candidate.highWaterRevision as number;
      if (
        highWaterRevision === -1
          ? candidate.fingerprint !== "" || peers.length !== 0
          : candidate.fingerprint !== peerSyncFingerprint(peers)
      ) {
        return malformed();
      }
      let wrapReceipts: PeerSyncWrapReceipt[] = [];
      if (candidate.wrapReceipts !== undefined) {
        if (!Array.isArray(candidate.wrapReceipts)) return malformed();
        try {
          wrapReceipts = canonicalPeerSyncWrapReceipts(
            candidate.wrapReceipts as PeerSyncWrapReceipt[],
          );
        } catch {
          return malformed();
        }
        if (
          JSON.stringify(wrapReceipts) !==
          JSON.stringify(candidate.wrapReceipts)
        ) {
          return malformed();
        }
        const committedPeerKeys = new Map(
          peers.map((peer) => [
            peer.deviceId,
            peerSyncPublicKeyFingerprint(peer.publicKey),
          ]),
        );
        if (
          wrapReceipts.some((receipt) => {
            const record =
              records[
                sessionRecordKey(accountScope, engine, receipt.sessionId)
              ];
            return (
              record?.revisions[String(receipt.keyRevision)] === undefined ||
              committedPeerKeys.get(receipt.deviceId) !==
                receipt.publicKeyFingerprint
            );
          })
        ) {
          return malformed();
        }
      }
      let pending: PeerSyncPendingGeneration | null = null;
      if (candidate.pending !== null) {
        if (!isObject(candidate.pending)) return malformed();
        const input = candidate.pending;
        if (
          Object.keys(input).some(
            (field) =>
              ![
                "targetRevision",
                "fingerprint",
                "peers",
                "removedDeviceIds",
                "requiresRotation",
                "requiredSessionIds",
                "sessions",
                "wrapReceipts",
              ].includes(field),
          ) ||
          !Number.isSafeInteger(input.targetRevision) ||
          (input.targetRevision as number) < highWaterRevision ||
          typeof input.fingerprint !== "string" ||
          !Array.isArray(input.peers) ||
          !Array.isArray(input.removedDeviceIds) ||
          (input.requiresRotation !== undefined &&
            typeof input.requiresRotation !== "boolean") ||
          !Array.isArray(input.requiredSessionIds) ||
          !isObject(input.sessions) ||
          (input.wrapReceipts !== undefined &&
            !Array.isArray(input.wrapReceipts))
        ) {
          return malformed();
        }
        let pendingPeers;
        try {
          pendingPeers = canonicalPeerSyncPeers(input.peers as never[]);
        } catch {
          return malformed();
        }
        const removedDeviceIds = input.removedDeviceIds;
        const requiresRotation =
          input.requiresRotation === undefined ? true : input.requiresRotation;
        const requiredSessionIds = input.requiredSessionIds;
        const canonicalStrings = (values: unknown[]) =>
          values.every(
            (value) => typeof value === "string" && value.length > 0,
          ) &&
          JSON.stringify(values) ===
            JSON.stringify(Array.from(new Set(values)).sort());
        if (
          JSON.stringify(pendingPeers) !== JSON.stringify(input.peers) ||
          input.fingerprint !== peerSyncFingerprint(pendingPeers) ||
          !canonicalStrings(removedDeviceIds) ||
          !canonicalStrings(requiredSessionIds) ||
          Object.keys(input.sessions).sort().join("\0") !==
            [...requiredSessionIds].sort().join("\0")
        ) {
          return malformed();
        }
        if (
          input.targetRevision === highWaterRevision &&
          (input.fingerprint !== candidate.fingerprint ||
            JSON.stringify(pendingPeers) !== JSON.stringify(peers))
        ) {
          return malformed();
        }
        const legacyProgress = input.wrapReceipts === undefined;
        let pendingWrapReceipts: PeerSyncWrapReceipt[] = [];
        if (!legacyProgress) {
          try {
            pendingWrapReceipts = canonicalPeerSyncWrapReceipts(
              input.wrapReceipts as PeerSyncWrapReceipt[],
            );
          } catch {
            return malformed();
          }
          if (
            JSON.stringify(pendingWrapReceipts) !==
            JSON.stringify(input.wrapReceipts)
          ) {
            return malformed();
          }
          const pendingPeerKeys = new Map(
            pendingPeers.map((peer) => [
              peer.deviceId,
              peerSyncPublicKeyFingerprint(peer.publicKey),
            ]),
          );
          if (
            pendingWrapReceipts.some((receipt) => {
              const record =
                records[
                  sessionRecordKey(accountScope, engine, receipt.sessionId)
                ];
              return (
                !requiredSessionIds.includes(receipt.sessionId) ||
                record?.revisions[String(receipt.keyRevision)] === undefined ||
                pendingPeerKeys.get(receipt.deviceId) !==
                  receipt.publicKeyFingerprint
              );
            })
          ) {
            return malformed();
          }
        }
        const sessions: PeerSyncPendingGeneration["sessions"] = {};
        for (const sessionId of requiredSessionIds as string[]) {
          const progress = input.sessions[sessionId];
          const allowedProgressFields = legacyProgress
            ? ["assignedKeyRevision", "wrappedKeyRevisions", "complete"]
            : ["assignedKeyRevision", "complete"];
          if (
            !isObject(progress) ||
            Object.keys(progress).some(
              (field) => !allowedProgressFields.includes(field),
            ) ||
            (progress.assignedKeyRevision !== null &&
              (!Number.isSafeInteger(progress.assignedKeyRevision) ||
                (progress.assignedKeyRevision as number) <= 0)) ||
            (legacyProgress &&
              (!Array.isArray(progress.wrappedKeyRevisions) ||
                !progress.wrappedKeyRevisions.every(
                  (revision) => Number.isSafeInteger(revision) && revision > 0,
                ) ||
                JSON.stringify(progress.wrappedKeyRevisions) !==
                  JSON.stringify(
                    Array.from(new Set(progress.wrappedKeyRevisions)).sort(
                      (left, right) => (left as number) - (right as number),
                    ),
                  ))) ||
            typeof progress.complete !== "boolean"
          ) {
            return malformed();
          }
          sessions[sessionId] = {
            assignedKeyRevision: progress.assignedKeyRevision as number | null,
            complete: legacyProgress ? false : progress.complete,
          };
          const sessionRecord =
            records[sessionRecordKey(accountScope, engine, sessionId)];
          if (
            (sessions[sessionId]!.assignedKeyRevision !== null &&
              sessionRecord?.revisions[
                String(sessions[sessionId]!.assignedKeyRevision)
              ] === undefined) ||
            (legacyProgress &&
              (progress.wrappedKeyRevisions as number[]).some(
                (revision) =>
                  sessionRecord?.revisions[String(revision)] === undefined,
              ))
          ) {
            return malformed();
          }
        }
        const pendingDeviceIds = new Set(
          pendingPeers.map((peer) => peer.deviceId),
        );
        const expectedRemovedDeviceIds =
          highWaterRevision < 0 || input.targetRevision === highWaterRevision
            ? []
            : peers
                .filter((peer) => !pendingDeviceIds.has(peer.deviceId))
                .map((peer) => peer.deviceId)
                .sort();
        if (
          JSON.stringify(removedDeviceIds) !==
            JSON.stringify(expectedRemovedDeviceIds) ||
          (removedDeviceIds.length > 0 && !requiresRotation)
        ) {
          return malformed();
        }
        pending = {
          targetRevision: input.targetRevision as number,
          fingerprint: input.fingerprint,
          peers: pendingPeers,
          removedDeviceIds: removedDeviceIds as string[],
          requiresRotation,
          requiredSessionIds: requiredSessionIds as string[],
          sessions,
          wrapReceipts: pendingWrapReceipts,
        };
      }
      peerSync[key] = {
        accountScope,
        engine,
        highWaterRevision,
        fingerprint: candidate.fingerprint,
        peers,
        wrapReceipts,
        pending,
      };
    }
    const sequenceGeneration = Number(parsed.sequenceGeneration ?? 0);
    const sequences = parseSequenceCatalog(
      JSON.stringify({
        version: 1,
        records: parsed.sequences ?? {},
      }),
    ).records;
    if (sequenceGeneration === 0 && Object.keys(sequences).length > 0) {
      return malformed();
    }
    let revisionFloors: Record<string, number> | undefined;
    if (parsed.revisionFloors !== undefined) {
      revisionFloors = {};
      for (const [key, value] of Object.entries(parsed.revisionFloors as Record<string, unknown>)) {
        const parts: unknown = JSON.parse(key);
        if (!Array.isArray(parts) || parts.length !== 3 ||
            typeof parts[0] !== "string" || !parts[0].trim() || !isSessionKeyEngine(parts[1]) ||
            typeof parts[2] !== "string" || !parts[2].trim() || JSON.stringify(parts) !== key ||
            !Number.isSafeInteger(value) || Number(value) <= 0) return malformed();
        const record = records[sessionRecordKey(parts[0], parts[1], parts[2])];
        if (record && Object.keys(record.revisions).some(revision => Number(revision) <= Number(value))) return malformed();
        revisionFloors[key] = Number(value);
      }
    }
    return { version: 1, records, peerSync, sequenceGeneration, sequences,
      ...(revisionFloors === undefined ? {} : { revisionFloors }) };
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "E2E session-key catalog is malformed"
    ) {
      throw error;
    }
    return malformed();
  }
}

function macCatalogStorage(
  service: string,
  options: KeychainStoreOptions,
): SealedItemStorage {
  const security = securityCommandFrom(options);
  const failure = (operation: "read" | "write", status: number | null) =>
    new Error(
      `E2E Keychain catalog ${operation} failed${
        status === null ? "" : ` (status ${status})`
      }`,
    );
  return sealedItemStorage(
    {
      load: () => {
        const result = runSecurity(security, [
          "find-generic-password",
          "-s",
          service,
          "-a",
          service,
          "-w",
        ]);
        if (result.ok) return result.stdout.trim();
        if (result.notFound) return null;
        throw failure("read", result.status);
      },
      save: (value) => {
        const result = writeSecurityItem(security, service, service, value);
        if (!result.ok) throw failure("write", result.status);
      },
    },
    service,
    service,
    options.storage,
  );
}

/** File stores are not sealed in this batch; migration is a no-op. */
function unsealedItemStorage(inner: CatalogStorage): SealedItemStorage {
  return { ...inner, migrate: () => {} };
}

function fileCatalogStorage(
  service: string,
  directory?: string,
): CatalogStorage {
  const file = path.join(
    directory ?? path.join(bridgeStateDir(os.homedir())),
    `${service}.json`,
  );
  return {
    load: () => {
      try {
        return fs.readFileSync(file, "utf8");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return null;
        throw new Error(
          `E2E session-key catalog read failed${code ? ` (${code})` : ""}`,
        );
      }
    },
    save: (value) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      let descriptor: number | null = null;
      try {
        descriptor = fs.openSync(
          temp,
          fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_WRONLY,
          0o600,
        );
        fs.writeFileSync(descriptor, value, "utf8");
        fs.fchmodSync(descriptor, 0o600);
        fs.fsyncSync(descriptor);
        fs.closeSync(descriptor);
        descriptor = null;
        fs.renameSync(temp, file);
        try {
          const directoryDescriptor = fs.openSync(
            path.dirname(file),
            fs.constants.O_RDONLY,
          );
          try {
            fs.fsyncSync(directoryDescriptor);
          } finally {
            fs.closeSync(directoryDescriptor);
          }
        } catch {
          // Directory fsync is unavailable on some Windows filesystems; the
          // atomic rename still prevents a partially-written catalog.
        }
      } finally {
        if (descriptor !== null) {
          try {
            fs.closeSync(descriptor);
          } catch {
            /* already closed */
          }
        }
        try {
          fs.unlinkSync(temp);
        } catch {
          /* rename succeeded or the temp never existed */
        }
      }
    },
  };
}

function sessionRecordKey(
  accountScope: string,
  engine: SessionKeyEngine,
  sessionId: string,
): string {
  return Buffer.from(
    JSON.stringify([accountScope, engine, sessionId]),
    "utf8",
  ).toString("base64url");
}

function peerSyncRecordKey(
  accountScope: string,
  engine: SessionKeyEngine,
): string {
  return Buffer.from(JSON.stringify([accountScope, engine]), "utf8").toString(
    "base64url",
  );
}

function sequenceRecordKey(
  accountScope: string,
  engine: SessionKeyEngine,
  senderDeviceId: string,
): string {
  return Buffer.from(
    JSON.stringify([accountScope, engine, senderDeviceId]),
    "utf8",
  ).toString("base64url");
}

type CatalogLockOwner = {
  version: 1;
  token: string;
  pid: number;
  processStartIdentity: string;
};

type OwnedCatalogLock = {
  directoryStat: fs.Stats;
  ownerFile: string;
  ownerFileStat: fs.Stats;
  owner: CatalogLockOwner;
  ownerRaw: string;
};

const fallbackCurrentProcessStartIdentity = `fallback:${process.platform}:${process.pid}:${Math.floor(
  Date.now() - process.uptime() * 1_000,
)}`;
let cachedCurrentProcessStartIdentity: string | undefined;

function processStartIdentity(pid: number): string | null {
  if (pid === process.pid && cachedCurrentProcessStartIdentity !== undefined) {
    return cachedCurrentProcessStartIdentity;
  }
  try {
    if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const commandEnd = stat.lastIndexOf(")");
      if (commandEnd < 0) return null;
      const fields = stat
        .slice(commandEnd + 1)
        .trim()
        .split(/\s+/);
      const startTime = fields[19];
      if (!startTime) return null;
      let bootId = "unknown-boot";
      try {
        bootId = fs
          .readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
          .trim();
      } catch {
        /* start ticks still distinguish PID reuse within this boot */
      }
      const identity = `linux:${bootId}:${startTime}`;
      if (pid === process.pid) cachedCurrentProcessStartIdentity = identity;
      return identity;
    }
    if (process.platform === "win32") {
      const output = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        ],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 5_000,
          windowsHide: true,
        },
      ).trim();
      if (output) {
        const identity = `win32:${output}`;
        if (pid === process.pid) cachedCurrentProcessStartIdentity = identity;
        return identity;
      }
      if (pid === process.pid) {
        cachedCurrentProcessStartIdentity = fallbackCurrentProcessStartIdentity;
        return cachedCurrentProcessStartIdentity;
      }
      return null;
    }
    const output = execFileSync(
      "/bin/ps",
      ["-o", "lstart=", "-p", String(pid)],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1_000,
      },
    ).trim();
    if (output) {
      const identity = `${process.platform}:${output}`;
      if (pid === process.pid) cachedCurrentProcessStartIdentity = identity;
      return identity;
    }
    if (pid === process.pid) {
      cachedCurrentProcessStartIdentity = fallbackCurrentProcessStartIdentity;
      return cachedCurrentProcessStartIdentity;
    }
    return null;
  } catch {
    if (pid === process.pid) {
      cachedCurrentProcessStartIdentity = fallbackCurrentProcessStartIdentity;
      return cachedCurrentProcessStartIdentity;
    }
    return null;
  }
}

function processIsAlive(pid: number): boolean | null {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return null;
  }
}

function parseCatalogLockOwner(
  raw: string,
  expectedToken: string,
): CatalogLockOwner | null {
  try {
    const parsed = JSON.parse(raw) as Partial<CatalogLockOwner>;
    if (
      !parsed ||
      Object.keys(parsed).sort().join("\0") !==
        ["pid", "processStartIdentity", "token", "version"].join("\0") ||
      parsed.version !== 1 ||
      parsed.token !== expectedToken ||
      typeof parsed.token !== "string" ||
      parsed.token.length === 0 ||
      !Number.isSafeInteger(parsed.pid) ||
      (parsed.pid as number) <= 0 ||
      typeof parsed.processStartIdentity !== "string" ||
      parsed.processStartIdentity.length === 0
    ) {
      return null;
    }
    return parsed as CatalogLockOwner;
  } catch {
    return null;
  }
}

function sameInode(left: fs.Stats, right: fs.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function catalogLockOwnerFile(lockPath: string, token: string): string {
  return path.join(lockPath, `owner-${token}.json`);
}

function removeCandidateLock(candidatePath: string, ownerFile: string): void {
  try {
    fs.unlinkSync(ownerFile);
  } catch {
    /* candidate may not have reached the owner-file step */
  }
  try {
    fs.rmdirSync(candidatePath);
  } catch {
    /* a failed candidate never owns the published lock path */
  }
}

function tryPublishCatalogLock(
  lockPath: string,
  owner: CatalogLockOwner,
): OwnedCatalogLock | null {
  const candidatePath = `${lockPath}.${owner.token}.candidate`;
  const candidateOwnerFile = catalogLockOwnerFile(candidatePath, owner.token);
  const ownerRaw = JSON.stringify(owner);
  try {
    fs.mkdirSync(candidatePath, { mode: 0o700 });
    fs.chmodSync(candidatePath, 0o700);
    fs.writeFileSync(candidateOwnerFile, ownerRaw, {
      flag: "wx",
      mode: 0o600,
    });
    fs.chmodSync(candidateOwnerFile, 0o600);
    const ownerFileStat = fs.lstatSync(candidateOwnerFile);
    // Publishing a fully-written hard link is atomic and, unlike rename on
    // Windows, can never replace an existing lock path.
    fs.linkSync(candidateOwnerFile, lockPath);
    const ownerFile = lockPath;
    removeCandidateLock(candidatePath, candidateOwnerFile);
    return {
      directoryStat: ownerFileStat,
      ownerFile,
      ownerFileStat,
      owner,
      ownerRaw,
    };
  } catch (error) {
    removeCandidateLock(candidatePath, candidateOwnerFile);
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === "EEXIST" ||
      code === "ENOTEMPTY" ||
      code === "ENOTDIR" ||
      ((code === "EPERM" || code === "EACCES") && fs.existsSync(lockPath))
    ) {
      return null;
    }
    throw error;
  }
}

function readPublishedCatalogLock(lockPath: string): OwnedCatalogLock | null {
  try {
    const directoryStat = fs.lstatSync(lockPath);
    if (directoryStat.isFile()) {
      const ownerRaw = fs.readFileSync(lockPath, "utf8");
      const candidate = JSON.parse(ownerRaw) as { token?: unknown };
      if (typeof candidate.token !== "string") return null;
      const owner = parseCatalogLockOwner(ownerRaw, candidate.token);
      return owner
        ? {
            directoryStat,
            ownerFile: lockPath,
            ownerFileStat: directoryStat,
            owner,
            ownerRaw,
          }
        : null;
    }
    if (!directoryStat.isDirectory()) return null;
    const entries = fs.readdirSync(lockPath);
    if (entries.length !== 1) return null;
    const match = /^owner-([0-9a-f-]+)\.json$/i.exec(entries[0]!);
    if (!match) return null;
    const token = match[1]!;
    const ownerFile = path.join(lockPath, entries[0]!);
    const ownerFileStat = fs.lstatSync(ownerFile);
    if (!ownerFileStat.isFile()) return null;
    const ownerRaw = fs.readFileSync(ownerFile, "utf8");
    const owner = parseCatalogLockOwner(ownerRaw, token);
    return owner
      ? { directoryStat, ownerFile, ownerFileStat, owner, ownerRaw }
      : null;
  } catch {
    return null;
  }
}

function tryRecoverStaleCatalogLock(
  lockPath: string,
  currentProcessStartIdentity: string,
): boolean {
  const snapshot = readPublishedCatalogLock(lockPath);
  if (!snapshot) return false;
  const alive = processIsAlive(snapshot.owner.pid);
  if (alive === null) return false;
  if (alive) {
    const currentIdentity =
      snapshot.owner.pid === process.pid
        ? currentProcessStartIdentity
        : processStartIdentity(snapshot.owner.pid);
    if (
      currentIdentity === null ||
      currentIdentity.startsWith("fallback:") ||
      snapshot.owner.processStartIdentity.startsWith("fallback:") ||
      currentIdentity === snapshot.owner.processStartIdentity
    ) {
      return false;
    }
  }
  try {
    const currentDirectoryStat = fs.lstatSync(lockPath);
    const currentOwnerFileStat = fs.lstatSync(snapshot.ownerFile);
    if (
      !sameInode(snapshot.directoryStat, currentDirectoryStat) ||
      !sameInode(snapshot.ownerFileStat, currentOwnerFileStat) ||
      fs.readFileSync(snapshot.ownerFile, "utf8") !== snapshot.ownerRaw
    ) {
      return false;
    }
    fs.unlinkSync(snapshot.ownerFile);
  } catch {
    return false;
  }
  try {
    fs.rmdirSync(lockPath);
  } catch {
    /* a replacement owner makes the directory non-empty */
  }
  return true;
}

function releaseCatalogLock(lockPath: string, owned: OwnedCatalogLock): void {
  try {
    const currentDirectoryStat = fs.lstatSync(lockPath);
    const currentOwnerFileStat = fs.lstatSync(owned.ownerFile);
    if (
      !sameInode(owned.directoryStat, currentDirectoryStat) ||
      !sameInode(owned.ownerFileStat, currentOwnerFileStat) ||
      fs.readFileSync(owned.ownerFile, "utf8") !== owned.ownerRaw
    ) {
      return;
    }
    fs.unlinkSync(owned.ownerFile);
  } catch {
    return;
  }
  try {
    fs.rmdirSync(lockPath);
  } catch {
    /* never remove a non-empty replacement lock directory */
  }
}

/**
 * Session CEK persistence. macOS stores the catalog in the login Keychain;
 * tests and non-darwin platforms use an owner-only file. Revisions are retained
 * so historical ciphertext remains decryptable after a rotation.
 */
export function keychainSessionKeyPersistence(
  options: KeychainStoreOptions & { service?: string } = {},
): SessionKeyPersistence {
  const service = options.service ?? DEFAULT_SESSION_SERVICE;
  const platform = options.platform ?? process.platform;
  const testDirectory =
    options.directory || platform !== "darwin" ? undefined : testKeychainDirectory(options);
  if (testDirectory) options = { ...options, directory: testDirectory };
  const hasTrustedSequenceAnchor = platform === "darwin" && !options.directory;
  const restoredFromBackup =
    options.restoredFromBackup ||
    process.env.NEXTING_E2E_RESTORED_FROM_BACKUP === "1";
  if (restoredFromBackup && !hasTrustedSequenceAnchor) {
    throw new Error("E2E restored local state requires rekey/reset");
  }
  const identityStore = options.identityStore;
  // Read lazily: a sealed identity without the key must fail E2E operations,
  // not the construction of this persistence.
  let identityMarked: boolean | null = null;
  const isIdentityMarked = (): boolean =>
    (identityMarked ??= identityStore?.sequenceStateEstablished?.() ?? false);
  const ensureIdentityMarked = () => {
    if (isIdentityMarked() || !identityStore?.markSequenceStateEstablished) {
      return;
    }
    identityStore.markSequenceStateEstablished();
    identityMarked = true;
  };
  if (options.catalogStorage && (!hasTrustedSequenceAnchor || !options.storage?.seal || !options.storage.strict)) throw new Error("selfhost_catalog_storage_requires_trusted_keychain");
  const storage = options.catalogStorage
    ? sealedItemStorage(options.catalogStorage, service, service, options.storage)
    : hasTrustedSequenceAnchor
    ? macCatalogStorage(service, options)
    : unsealedItemStorage(fileCatalogStorage(service, options.directory));
  const parseCurrentCatalog = (raw: string | null): PersistedSessionCatalog => {
    const catalog = parseCatalog(raw);
    if (options.preserveRevisionFloors && catalog.revisionFloors === undefined) {
      if (raw !== null) throw new Error("selfhost_e2e_revision_floors_missing_restore_or_pair_again");
      catalog.revisionFloors = {};
    }
    return catalog;
  };
  const revisionFloor = (catalog: PersistedSessionCatalog, accountScope: string, engine: SessionKeyEngine, sessionId: string): number =>
    options.preserveRevisionFloors ? catalog.revisionFloors![JSON.stringify([accountScope, engine, sessionId])] ?? 0 : 0;
  const nextKeyRevision = (catalog: PersistedSessionCatalog, accountScope: string, engine: SessionKeyEngine, sessionId: string, current: number): number => {
    const next = Math.max(current, revisionFloor(catalog, accountScope, engine, sessionId)) + 1;
    if (options.preserveRevisionFloors && !Number.isSafeInteger(next)) throw new Error("E2E session key revision exhausted");
    return next;
  };
  const preserveFloor = (catalog: PersistedSessionCatalog, record: PersistedSessionRecord): void => {
    if (!options.preserveRevisionFloors || record.currentRevision === 0) return;
    const key = JSON.stringify([record.accountScope, record.engine, record.sessionId]);
    catalog.revisionFloors![key] = Math.max(catalog.revisionFloors![key] ?? 0, record.currentRevision);
  };
  const lockDirectory =
    options.lockDirectory ??
    options.directory ??
    path.join(bridgeStateDir(os.homedir()));
  const lockFile = path.join(
    lockDirectory,
    `${Buffer.from(service, "utf8").toString("base64url")}.lock`,
  );
  // The anchor is authoritative and lives in Keychain on macOS. The sequence
  // copy in the session catalog is a crash-recovery cache and must exactly
  // match this independently stored generation before it can be used.
  const sequenceAnchorStorage = hasTrustedSequenceAnchor
    ? macCatalogStorage(`${service}.sender-sequence-anchor`, options)
    : unsealedItemStorage(
        fileCatalogStorage(
          `${service}.sender-sequence-anchor`,
          options.directory ?? lockDirectory,
        ),
      );
  // Read-only migration source for releases that stored sequence authority in
  // a rollbackable standalone file. It is never written by the new format.
  const legacySequenceStorage = fileCatalogStorage(
    `${Buffer.from(service, "utf8").toString("base64url")}.sender-sequences`,
    lockDirectory,
  );
  const inboundWindowStorage = fileCatalogStorage(
    `${Buffer.from(service, "utf8").toString("base64url")}.inbound-sequence-windows`,
    lockDirectory,
  );
  const inboundWindows = new Map<
    string,
    { windowId: string; start: number; end: number; acceptedHighWater: number }
  >();
  const observedGenerations = new Map<
    string,
    { fingerprint: string; requiredSessionIds: string[] }
  >();
  const observedGenerationKey = (
    accountScope: string,
    engine: SessionKeyEngine,
    targetRevision: number,
  ) => JSON.stringify([accountScope, engine, targetRevision]);
  const currentProcessStartIdentity = processStartIdentity(process.pid);
  const withCatalogLock = <T>(work: () => T): T => {
    fs.mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });
    fs.chmodSync(lockDirectory, 0o700);
    if (platform === "darwin") {
      let descriptor: number | null = null;
      const flags =
        fs.constants.O_CREAT |
        fs.constants.O_RDWR |
        fs.constants.O_NONBLOCK |
        0x20; // Darwin O_EXLOCK.
      for (let attempt = 0; attempt < 200; attempt += 1) {
        try {
          descriptor = fs.openSync(lockFile, flags, 0o600);
          fs.fchmodSync(descriptor, 0o600);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "EAGAIN" && code !== "EWOULDBLOCK") throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      if (descriptor === null) throw new Error("E2E Keychain catalog is busy");
      try {
        return work();
      } finally {
        fs.closeSync(descriptor);
      }
    }

    if (currentProcessStartIdentity === null) {
      throw new Error("E2E Keychain catalog owner identity is unavailable");
    }
    const owner: CatalogLockOwner = {
      version: 1,
      token: randomUUID(),
      pid: process.pid,
      processStartIdentity: currentProcessStartIdentity,
    };
    let owned: OwnedCatalogLock | null = null;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      owned = tryPublishCatalogLock(lockFile, owner);
      if (owned) break;
      tryRecoverStaleCatalogLock(lockFile, currentProcessStartIdentity);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    if (!owned) throw new Error("E2E Keychain catalog is busy");
    try {
      return work();
    } finally {
      releaseCatalogLock(lockFile, owned);
    }
  };
  // Under the catalog lock: after the journal checks pass, a value read as
  // plaintext is rewritten sealed, anchor first (the journal's order).
  const checkedCatalog = (): PersistedSessionCatalog => {
    const catalog = checkedCatalogUnmigrated();
    sequenceAnchorStorage.migrate();
    storage.migrate();
    return catalog;
  };
  const checkedCatalogUnmigrated = (): PersistedSessionCatalog => {
    const raw = storage.load();
    const catalog = parseCurrentCatalog(raw);
    const anchor = parseSequenceAnchor(sequenceAnchorStorage.load());
    if (!anchor) {
      if (
        catalog.sequenceGeneration > 0 ||
        Object.keys(catalog.sequences).length > 0
      ) {
        throw new Error(
          "E2E sender sequence anchor missing after establishment",
        );
      }
      if (isIdentityMarked()) {
        throw new Error(
          "E2E sender sequence anchor missing after establishment",
        );
      }
      return catalog;
    }
    const catalogFingerprint = sequenceFingerprint(catalog.sequences);
    const anchorFingerprint = sequenceFingerprint(anchor.records);
    if (anchor.pending) {
      const isCompletedCache =
        catalog.sequenceGeneration === anchor.generation &&
        catalogFingerprint === anchorFingerprint;
      const isPreviousCache =
        catalog.sequenceGeneration === anchor.pending.previousGeneration &&
        catalogFingerprint === anchor.pending.previousFingerprint;
      if (!isCompletedCache && !isPreviousCache) {
        throw new Error("E2E sender sequence rolled back");
      }
      if (isPreviousCache) {
        catalog.sequenceGeneration = anchor.generation;
        catalog.sequences = structuredClone(anchor.records);
        storage.save(JSON.stringify(catalog));
      }
      sequenceAnchorStorage.save(JSON.stringify({ ...anchor, pending: null }));
      ensureIdentityMarked();
      return catalog;
    }
    if (raw === null) {
      throw new Error(
        "E2E sender sequence catalog missing after establishment",
      );
    }
    if (
      catalog.sequenceGeneration !== anchor.generation ||
      catalogFingerprint !== anchorFingerprint
    ) {
      throw new Error("E2E sender sequence rolled back");
    }
    ensureIdentityMarked();
    return catalog;
  };
  const update = <T>(mutate: (catalog: PersistedSessionCatalog) => T): T => {
    return withCatalogLock(() => {
      const catalog = checkedCatalog();
      const result = mutate(catalog);
      storage.save(JSON.stringify(catalog));
      return result;
    });
  };
  const updateSequencesLocked = <T>(
    mutate: (records: Record<string, PersistedSequenceRecord>) => {
      result: T;
      changed: boolean;
    },
  ): T => {
    const catalog = checkedCatalog();
    let migratingLegacy = false;
    if (
      catalog.sequenceGeneration === 0 &&
      Object.keys(catalog.sequences).length === 0
    ) {
      const legacy = parseSequenceCatalog(legacySequenceStorage.load());
      if (Object.keys(legacy.records).length > 0) {
        catalog.sequences = legacy.records;
        migratingLegacy = true;
      }
    }
    const previousGeneration = catalog.sequenceGeneration;
    const previousFingerprint = sequenceFingerprint(catalog.sequences);
    const outcome = mutate(catalog.sequences);
    if (!outcome.changed && !migratingLegacy) return outcome.result;
    const generation = previousGeneration + 1;
    if (!Number.isSafeInteger(generation))
      throw new Error("E2E sender sequence exhausted");
    const anchor: SequenceAnchor = {
      version: 1,
      generation,
      records: structuredClone(catalog.sequences),
      pending: { previousGeneration, previousFingerprint },
    };
    // Authority first: after this succeeds no crash can authorize reuse. A
    // pending anchor is either completed from the old cache or finalized from
    // the new cache by checkedCatalog() on restart.
    sequenceAnchorStorage.save(JSON.stringify(anchor));
    catalog.sequenceGeneration = generation;
    storage.save(JSON.stringify(catalog));
    sequenceAnchorStorage.save(JSON.stringify({ ...anchor, pending: null }));
    ensureIdentityMarked();
    return outcome.result;
  };
  const updateSequences = <T>(
    mutate: (records: Record<string, PersistedSequenceRecord>) => {
      result: T;
      changed: boolean;
    },
  ): T => withCatalogLock(() => updateSequencesLocked(mutate));
  const getRecord = (
    accountScope: string,
    engine: SessionKeyEngine,
    sessionId: string,
  ) => {
    const catalog = parseCurrentCatalog(storage.load());
    return catalog.records[sessionRecordKey(accountScope, engine, sessionId)];
  };
  const getPeerSyncMetadata = (
    accountScope: string,
    engine: SessionKeyEngine,
  ): PeerSyncMetadata | null => {
    const catalog = parseCurrentCatalog(storage.load());
    const record = catalog.peerSync[peerSyncRecordKey(accountScope, engine)];
    return record ? clonePeerSyncMetadata(record) : null;
  };
  const pendingProgress = (
    catalog: PersistedSessionCatalog,
    accountScope: string,
    engine: SessionKeyEngine,
    targetRevision: number,
    sessionId: string,
  ) => {
    const metadata = catalog.peerSync[peerSyncRecordKey(accountScope, engine)];
    const pending = metadata?.pending;
    if (!metadata || !pending || pending.targetRevision !== targetRevision) {
      throw new Error("E2E peer-sync generation is unavailable");
    }
    const progress = pending.sessions[sessionId];
    if (!progress) throw new Error("E2E peer-sync session is not required");
    return { metadata, pending, progress };
  };
  const rotateSessionKey = (
    catalog: PersistedSessionCatalog, accountScope: string, engine: SessionKeyEngine,
    targetRevision: number, sessionId: string,
  ) => {
    const { progress } = pendingProgress(
      catalog,
      accountScope,
      engine,
      targetRevision,
      sessionId,
    );
    const key = sessionRecordKey(accountScope, engine, sessionId);
    const record = catalog.records[key] ?? {
      accountScope,
      engine,
      sessionId,
      currentRevision: 0,
      revisions: {},
    };
    if (progress.assignedKeyRevision !== null) {
      const encoded =
        record.revisions[String(progress.assignedKeyRevision)];
      if (!encoded)
        throw new Error("E2E peer-sync assigned CEK is missing");
      return {
        keyRevision: progress.assignedKeyRevision,
        cek: Buffer.from(encoded, "base64"),
      };
    }
    const keyRevision = nextKeyRevision(catalog, accountScope, engine, sessionId, record.currentRevision);
    const cek = generateCEK();
    record.revisions[String(keyRevision)] = cek.toString("base64");
    record.currentRevision = keyRevision;
    catalog.records[key] = record;
    progress.assignedKeyRevision = keyRevision;
    return { keyRevision, cek: Buffer.from(cek) };
  };
  const sessionRequirements = (
    catalog: PersistedSessionCatalog,
    accountScope: string,
    engine: SessionKeyEngine,
    sessionIds: readonly string[],
  ): PeerSyncSessionRequirement[] =>
    Array.from(new Set(sessionIds))
      .sort()
      .map((sessionId) => {
        const record =
          catalog.records[sessionRecordKey(accountScope, engine, sessionId)];
        return {
          sessionId,
          keyRevisions: record
            ? Object.keys(record.revisions)
                .map(Number)
                .sort((left, right) => left - right)
            : [],
        };
      });
  const save = (
    accountScope: string,
    engine: SessionKeyEngine,
    sessionId: string,
    keyRevision: number,
    cek: Buffer,
  ) => {
    update((catalog) => {
      if (options.preserveRevisionFloors &&
          (!Number.isSafeInteger(keyRevision) || keyRevision <= revisionFloor(catalog, accountScope, engine, sessionId))) {
        throw new Error("E2E session key revision conflicts with floor");
      }
      const key = sessionRecordKey(accountScope, engine, sessionId);
      const record = catalog.records[key] ?? {
        accountScope,
        engine,
        sessionId,
        currentRevision: 0,
        revisions: {},
      };
      record.revisions[String(keyRevision)] = cek.toString("base64");
      record.currentRevision = Math.max(record.currentRevision, keyRevision);
      catalog.records[key] = record;
    });
  };
  const pruneSessions = (accountScope: string, engine: SessionKeyEngine, sessionIds: readonly string[]): void => {
    if (typeof accountScope !== "string" || !accountScope.trim() || !isSessionKeyEngine(engine) ||
        !Array.isArray(sessionIds) || sessionIds.some(id => typeof id !== "string" || !id.trim())) {
      throw new Error("E2E session pruning request is malformed");
    }
    if (sessionIds.length === 0) return;
    update(catalog => {
      const removed = new Set(sessionIds);
      const metadata = catalog.peerSync[peerSyncRecordKey(accountScope, engine)];
      if (metadata?.pending?.requiredSessionIds.some(sessionId => removed.has(sessionId))) {
        throw new Error("E2E session pruning conflicts with pending peer sync");
      }
      // Retiring a CEK also retires its old committed wrap receipts. Keep the
      // strict parser's missing-key checks, and never prune an in-flight peer
      // generation's required keys or modify another account/engine's proof.
      if (metadata) metadata.wrapReceipts = metadata.wrapReceipts.filter(receipt => !removed.has(receipt.sessionId));
      for (const sessionId of removed) {
        const key = sessionRecordKey(accountScope, engine, sessionId);
        const record = catalog.records[key];
        if (record) preserveFloor(catalog, record);
        delete catalog.records[key];
      }
    });
  };
  const claimInboundSequenceWithMinimum = (
    accountScope: string,
    engine: SessionKeyEngine,
    senderDeviceId: string,
    sequence: number,
  ): InboundSequenceClaim => {
    if (!Number.isSafeInteger(sequence) || sequence <= 0) {
      return { accepted: false, minimumNextSequence: 1 };
    }
    const key = sequenceRecordKey(accountScope, engine, senderDeviceId);
    return withCatalogLock(() => {
      const windows = parseInboundWindowCatalog(inboundWindowStorage.load());
      const localWindow = inboundWindows.get(key);
      const active = windows.records[key];
      if (localWindow && active?.windowId === localWindow.windowId) {
        if (
          active.start !== localWindow.start ||
          active.end !== localWindow.end
        ) {
          throw new Error(
            "E2E inbound sequence window cache mismatches trusted reservation",
          );
        }
        if (active.acceptedHighWater !== localWindow.acceptedHighWater) {
          throw new Error(
            "E2E inbound sequence window cache high-water regressed",
          );
        }
        const minimumNextSequence = active.acceptedHighWater + 1;
        if (sequence < minimumNextSequence) {
          return { accepted: false, minimumNextSequence };
        }
        if (sequence <= active.end) {
          active.acceptedHighWater = sequence;
          windows.records[key] = active;
          inboundWindowStorage.save(JSON.stringify(windows));
          localWindow.acceptedHighWater = sequence;
          return { accepted: true, minimumNextSequence: sequence + 1 };
        }
      }

      type Reservation =
        | { reserved: false; minimumNextSequence: number }
        | { reserved: true; start: number; end: number };
      const reservation = updateSequencesLocked<Reservation>((records) => {
        const record = records[key] ?? {
          accountScope,
          engine,
          senderDeviceId,
          inboundHighWater: 0,
          outboundHighWater: 0,
        };
        if (sequence <= record.inboundHighWater) {
          return {
            result: {
              reserved: false as const,
              minimumNextSequence: record.inboundHighWater + 1,
            },
            changed: false,
          };
        }
        const start = sequence;
        const end = start + 1_023;
        if (!Number.isSafeInteger(end)) {
          throw new Error("E2E sender sequence exhausted");
        }
        record.inboundHighWater = end;
        records[key] = record;
        return {
          result: { reserved: true as const, start, end },
          changed: true,
        };
      });
      if (!reservation.reserved) {
        inboundWindows.delete(key);
        return {
          accepted: false,
          minimumNextSequence: reservation.minimumNextSequence,
        };
      }

      const windowId = randomUUID();
      windows.records[key] = {
        accountScope,
        engine,
        senderDeviceId,
        windowId,
        start: reservation.start,
        end: reservation.end,
        acceptedHighWater: sequence,
      };
      inboundWindowStorage.save(JSON.stringify(windows));
      inboundWindows.set(key, {
        windowId,
        start: reservation.start,
        end: reservation.end,
        acceptedHighWater: sequence,
      });
      return { accepted: true, minimumNextSequence: sequence + 1 };
    });
  };
  if (options.initializeCatalog) withCatalogLock(() => {
    const catalog = checkedCatalog();
    if (storage.load() === null) storage.save(JSON.stringify(catalog));
  });
  return {
    sequencePersistenceCapability: () =>
      hasTrustedSequenceAnchor
        ? {
            restoreProtection: "trusted_anchor" as const,
            requiresExplicitRekeyAfterRestore: false,
          }
        : {
            restoreProtection: "crash_safe_local_only" as const,
            requiresExplicitRekeyAfterRestore: true,
          },
    load: (accountScope, engine, sessionId, keyRevision) => {
      const encoded = getRecord(accountScope, engine, sessionId)?.revisions[
        String(keyRevision)
      ];
      return encoded ? Buffer.from(encoded, "base64") : null;
    },
    loadSessions: (accountScope, engine, sessionIds) => {
      // Read the validated catalog once, rather than spawn Keychain reads for
      // every session/revision. Do not retain this snapshot across attempts.
      const catalog = parseCurrentCatalog(storage.load());
      return Array.from(new Set(sessionIds), (sessionId) => {
        const record = catalog.records[sessionRecordKey(accountScope, engine, sessionId)];
        return {
          sessionId,
          currentRevision: record?.currentRevision ?? 0,
          revisions: Object.entries(record?.revisions ?? {}).map(([revision, encoded]) => ({
            keyRevision: Number(revision), cek: Buffer.from(encoded, "base64"),
          })),
        };
      });
    },
    prepareSessions: (accountScope, engine, requests) => {
      if (typeof accountScope !== "string" || !accountScope.trim() ||
          !isSessionKeyEngine(engine) || !Array.isArray(requests)) {
        throw new Error("E2E session key batch is malformed");
      }
      const minimums = new Map<string, number>();
      // Validate the complete input before taking the lock or touching durable
      // state. Duplicate ids must never lower a caller's prune revision floor.
      for (const request of requests) {
        if (!request || typeof request.sessionId !== "string" || !request.sessionId.trim() ||
            !Number.isSafeInteger(request.minRevision) || request.minRevision <= 0) {
          throw new Error("E2E session key batch is malformed");
        }
        minimums.set(request.sessionId, Math.max(minimums.get(request.sessionId) ?? 0, request.minRevision));
      }
      if (minimums.size === 0) return [];
      return withCatalogLock(() => {
        const catalog = checkedCatalog();
        for (const [sessionId, minimum] of minimums) {
          const floor = revisionFloor(catalog, accountScope, engine, sessionId);
          if (floor === Number.MAX_SAFE_INTEGER) throw new Error("E2E session key revision exhausted");
          minimums.set(sessionId, Math.max(minimum, floor + 1));
        }
        // Existing keys are immutable here: rotation belongs to the separate
        // peer-generation transaction, and damaged records must fail closed.
        for (const [sessionId, minimum] of minimums) {
          const record = catalog.records[sessionRecordKey(accountScope, engine, sessionId)];
          if (record && record.currentRevision > 0) {
            if (record.currentRevision < minimum) throw new Error("E2E session key batch revision conflicts with floor");
            if (!record.revisions[String(record.currentRevision)]) throw new Error("E2E session key batch current CEK is missing");
          }
        }
        let changed = false;
        for (const [sessionId, minimum] of minimums) {
          const key = sessionRecordKey(accountScope, engine, sessionId);
          if ((catalog.records[key]?.currentRevision ?? 0) > 0) continue;
          catalog.records[key] = {
            accountScope, engine, sessionId, currentRevision: minimum,
            revisions: { [String(minimum)]: generateCEK().toString("base64") },
          };
          changed = true;
        }
        // Self-hosted storage.save completes the existing sealed catalog and
        // trusted hash journal under this same lock. Nothing leaves this call
        // until that durable commit succeeds; no root or catalog is cached.
        if (changed) storage.save(JSON.stringify(catalog));
        return Array.from(minimums.keys(), sessionId => {
          const record = catalog.records[sessionRecordKey(accountScope, engine, sessionId)]!;
          return { sessionId, keyRevision: record.currentRevision,
            cek: Buffer.from(record.revisions[String(record.currentRevision)]!, "base64") };
        });
      });
    },
    save,
    currentRevision: (accountScope, engine, sessionId) =>
      getRecord(accountScope, engine, sessionId)?.currentRevision ?? 0,
    rotate: (accountScope, engine, sessionId) =>
      update((catalog) => {
        const key = sessionRecordKey(accountScope, engine, sessionId);
        const record = catalog.records[key] ?? {
          accountScope,
          engine,
          sessionId,
          currentRevision: 0,
          revisions: {},
        };
        const keyRevision = nextKeyRevision(catalog, accountScope, engine, sessionId, record.currentRevision);
        const cek = generateCEK();
        record.revisions[String(keyRevision)] = cek.toString("base64");
        record.currentRevision = keyRevision;
        catalog.records[key] = record;
        return { keyRevision, cek: Buffer.from(cek) };
      }),
    removeSession: (accountScope, engine, sessionId) => {
      if (options.preserveRevisionFloors) return pruneSessions(accountScope, engine, [sessionId]);
      update((catalog) => {
        delete catalog.records[
          sessionRecordKey(accountScope, engine, sessionId)
        ];
      });
    },
    removeSessions: (accountScope, engine, sessionIds) => {
      if (options.preserveRevisionFloors) return pruneSessions(accountScope, engine, sessionIds);
      if (sessionIds.length === 0) return;
      update((catalog) => {
        for (const sessionId of sessionIds) {
          delete catalog.records[sessionRecordKey(accountScope, engine, sessionId)];
        }
      });
    },
    ...(options.preserveRevisionFloors ? { pruneSessions } : {}),
    reserveOutboundSequenceRange: (
      accountScope,
      engine,
      senderDeviceId,
      count,
    ) => {
      if (!Number.isSafeInteger(count) || count <= 0) {
        throw new Error("E2E sender sequence reservation is malformed");
      }
      return updateSequences((records) => {
        const key = sequenceRecordKey(accountScope, engine, senderDeviceId);
        const record = records[key] ?? {
          accountScope,
          engine,
          senderDeviceId,
          inboundHighWater: 0,
          outboundHighWater: 0,
        };
        const start = record.outboundHighWater + 1;
        const end = start + count - 1;
        if (!Number.isSafeInteger(end)) {
          throw new Error("E2E sender sequence exhausted");
        }
        record.outboundHighWater = end;
        records[key] = record;
        return { result: { start, end }, changed: true };
      });
    },
    claimInboundSequence: (accountScope, engine, senderDeviceId, sequence) =>
      claimInboundSequenceWithMinimum(
        accountScope,
        engine,
        senderDeviceId,
        sequence,
      ).accepted,
    claimInboundSequenceWithMinimum,
    loadInboundSequenceHighWater: (accountScope, engine, senderDeviceId) =>
      withCatalogLock(() => {
        const catalog = checkedCatalog();
        return (
          catalog.sequences[
            sequenceRecordKey(accountScope, engine, senderDeviceId)
          ]?.inboundHighWater ?? 0
        );
      }),
    listSessionIds: (accountScope, engine) => {
      const catalog = parseCurrentCatalog(storage.load());
      return Object.values(catalog.records)
        .filter(
          (record) =>
            record.accountScope === accountScope && record.engine === engine,
        )
        .map((record) => record.sessionId)
        .sort();
    },
    loadPeerSyncMetadata: getPeerSyncMetadata,
    beginPeerSyncGeneration: (
      accountScope,
      engine,
      directory,
      requiredSessionIds,
    ) => {
      const result = update((catalog) => {
        const key = peerSyncRecordKey(accountScope, engine);
        const current = catalog.peerSync[key] ?? null;
        const result = beginPeerSyncGenerationState(
          current,
          directory,
          sessionRequirements(
            catalog,
            accountScope,
            engine,
            requiredSessionIds,
          ),
        );
        if (result.disposition === "pending") {
          catalog.peerSync[key] = {
            accountScope,
            engine,
            ...result.state,
          };
        }
        return result;
      });
      observedGenerations.set(
        observedGenerationKey(accountScope, engine, directory.revision),
        {
          fingerprint:
            result.disposition === "pending"
              ? result.state.pending.fingerprint
              : result.committed.fingerprint,
          requiredSessionIds:
            result.disposition === "pending"
              ? [...result.state.pending.requiredSessionIds]
              : Array.from(new Set(requiredSessionIds)).sort(),
        },
      );
      return result;
    },
    ensurePeerSyncRotation: (accountScope, engine, targetRevision, sessionId) =>
      update(catalog => rotateSessionKey(catalog, accountScope, engine, targetRevision, sessionId)),
    ensurePeerSyncRotations: (accountScope, engine, targetRevision, sessionIds) =>
      update(catalog => sessionIds.map(sessionId => ({
        sessionId, ...rotateSessionKey(catalog, accountScope, engine, targetRevision, sessionId),
      }))),
    recordPeerSyncWrap: (
      accountScope,
      engine,
      targetRevision,
      sessionId,
      keyRevision,
      recipients,
    ) => {
      update((catalog) => {
        const record =
          catalog.records[sessionRecordKey(accountScope, engine, sessionId)];
        if (!record?.revisions[String(keyRevision)]) {
          throw new Error("E2E peer-sync wrapped CEK is missing");
        }
        const canonicalRecipients = canonicalPeerSyncPeers(recipients);
        const metadata =
          catalog.peerSync[peerSyncRecordKey(accountScope, engine)];
        const pending = metadata?.pending;
        if (
          !metadata ||
          !pending ||
          pending.targetRevision !== targetRevision
        ) {
          const observed = observedGenerations.get(
            observedGenerationKey(accountScope, engine, targetRevision),
          );
          if (
            !metadata ||
            metadata.highWaterRevision !== targetRevision ||
            metadata.fingerprint !== observed?.fingerprint
          ) {
            throw new Error("E2E peer-sync generation is unavailable");
          }
          const committedPeerKeys = new Map(
            metadata.peers.map((peer) => [peer.deviceId, peer.publicKey]),
          );
          if (
            canonicalRecipients.some(
              (peer) => committedPeerKeys.get(peer.deviceId) !== peer.publicKey,
            )
          ) {
            throw new Error("E2E peer-sync wrap recipients are unavailable");
          }
          if (
            canonicalRecipients.every((peer) =>
              metadata.wrapReceipts.some(
                (receipt) =>
                  receipt.sessionId === sessionId &&
                  receipt.keyRevision === keyRevision &&
                  receipt.deviceId === peer.deviceId &&
                  receipt.publicKeyFingerprint ===
                    peerSyncPublicKeyFingerprint(peer.publicKey),
              ),
            )
          ) {
            return;
          }
          throw new Error("E2E peer-sync generation is unavailable");
        }
        if (!pending.sessions[sessionId]) {
          throw new Error("E2E peer-sync session is not required");
        }
        const activePeerKeys = new Map(
          pending.peers.map((peer) => [peer.deviceId, peer.publicKey]),
        );
        if (
          canonicalRecipients.some(
            (peer) => activePeerKeys.get(peer.deviceId) !== peer.publicKey,
          )
        ) {
          throw new Error("E2E peer-sync wrap recipients are unavailable");
        }
        pending.wrapReceipts = mergePeerSyncWrapReceipts(
          pending.wrapReceipts,
          canonicalRecipients.map((peer) => ({
            sessionId,
            keyRevision,
            deviceId: peer.deviceId,
            publicKeyFingerprint: peerSyncPublicKeyFingerprint(peer.publicKey),
          })),
        );
      });
    },
    recordPeerSyncWraps: (accountScope, engine, targetRevision, entries) => {
      const batch = canonicalPeerSyncWrapEntries(entries);
      if (batch.length === 0) return;
      update(catalog => recordPeerSyncWrapsState(
        catalog.peerSync[peerSyncRecordKey(accountScope, engine)], targetRevision, batch,
        sessionRequirements(catalog, accountScope, engine, batch.map(entry => entry.sessionId)),
        observedGenerations.get(observedGenerationKey(accountScope, engine, targetRevision)),
      ));
    },
    completePeerSyncSessions: (accountScope, engine, targetRevision, sessionIds) => {
      if (sessionIds.length === 0) return;
      update(catalog => completePeerSyncSessionsState(
        catalog.peerSync[peerSyncRecordKey(accountScope, engine)], targetRevision,
        sessionRequirements(catalog, accountScope, engine, sessionIds),
        observedGenerations.get(observedGenerationKey(accountScope, engine, targetRevision)),
      ));
    },
    completePeerSyncSession: (
      accountScope,
      engine,
      targetRevision,
      sessionId,
    ) => {
      update((catalog) => {
        const metadata =
          catalog.peerSync[peerSyncRecordKey(accountScope, engine)];
        const pending = metadata?.pending;
        if (pending?.targetRevision === targetRevision) {
          const progress = pending.sessions[sessionId];
          if (!progress) {
            throw new Error("E2E peer-sync session is not required");
          }
          progress.complete = true;
          return;
        }
        const observed = observedGenerations.get(
          observedGenerationKey(accountScope, engine, targetRevision),
        );
        if (
          !metadata ||
          metadata.highWaterRevision !== targetRevision ||
          metadata.fingerprint !== observed?.fingerprint
        ) {
          throw new Error("E2E peer-sync generation is unavailable");
        }
        if (!observed.requiredSessionIds.includes(sessionId)) {
          throw new Error("E2E peer-sync session is not required");
        }
        if (
          !peerSyncWrapReceiptsComplete(
            sessionRequirements(catalog, accountScope, engine, [sessionId]),
            metadata.peers,
            metadata.wrapReceipts,
          )
        ) {
          throw new Error("E2E peer-sync generation is incomplete");
        }
      });
    },
    commitPeerSyncGeneration: (accountScope, engine, targetRevision) => {
      update((catalog) => {
        const metadata =
          catalog.peerSync[peerSyncRecordKey(accountScope, engine)];
        const pending = metadata?.pending;
        if (
          !metadata ||
          !pending ||
          pending.targetRevision !== targetRevision
        ) {
          const observed = observedGenerations.get(
            observedGenerationKey(accountScope, engine, targetRevision),
          );
          if (
            !metadata ||
            metadata.highWaterRevision !== targetRevision ||
            metadata.fingerprint !== observed?.fingerprint
          ) {
            throw new Error("E2E peer-sync generation is unavailable");
          }
          if (
            !peerSyncWrapReceiptsComplete(
              sessionRequirements(
                catalog,
                accountScope,
                engine,
                observed.requiredSessionIds,
              ),
              metadata.peers,
              metadata.wrapReceipts,
            )
          ) {
            throw new Error("E2E peer-sync generation is incomplete");
          }
          return;
        }
        if (
          pending.requiredSessionIds.some(
            (sessionId) => !pending.sessions[sessionId]?.complete,
          )
        ) {
          throw new Error("E2E peer-sync generation is incomplete");
        }
        const requirements = sessionRequirements(
          catalog,
          accountScope,
          engine,
          pending.requiredSessionIds,
        );
        if (
          !peerSyncWrapReceiptsComplete(
            requirements,
            pending.peers,
            pending.wrapReceipts,
          )
        ) {
          throw new Error("E2E peer-sync generation is incomplete");
        }
        metadata.highWaterRevision = pending.targetRevision;
        metadata.fingerprint = pending.fingerprint;
        metadata.peers = pending.peers.map((peer) => ({ ...peer }));
        metadata.wrapReceipts = validPeerSyncWrapReceipts(
          requirements,
          pending.peers,
          pending.wrapReceipts,
        );
        metadata.pending = null;
      });
    },
    removeAccount: (accountScope) => {
      update((catalog) => {
        for (const [key, record] of Object.entries(catalog.records)) {
          if (record.accountScope === accountScope) {
            preserveFloor(catalog, record);
            delete catalog.records[key];
          }
        }
        for (const [key, metadata] of Object.entries(catalog.peerSync)) {
          if (metadata.accountScope === accountScope)
            delete catalog.peerSync[key];
        }
      });
      updateSequences((records) => {
        let changed = false;
        for (const [key, sequence] of Object.entries(records)) {
          if (sequence.accountScope === accountScope) {
            delete records[key];
            changed = true;
          }
        }
        return { result: undefined, changed };
      });
      withCatalogLock(() => {
        const windows = parseInboundWindowCatalog(inboundWindowStorage.load());
        let changed = false;
        for (const [key, window] of Object.entries(windows.records)) {
          if (window.accountScope === accountScope) {
            delete windows.records[key];
            inboundWindows.delete(key);
            changed = true;
          }
        }
        if (changed) inboundWindowStorage.save(JSON.stringify(windows));
      });
    },
  };
}
