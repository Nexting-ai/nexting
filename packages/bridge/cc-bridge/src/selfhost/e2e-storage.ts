import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { generateDeviceKeyPair } from "../e2e/crypto.js";
import { e2eStorageKey, isSealedValue } from "../e2e/storage-seal.js";
import { keychainIdentityStore, keychainSessionKeyPersistence, keychainSecretItem, type CatalogStorage, type KeychainStoreOptions } from "../e2e/keychain-identity.js";

const CATALOG = "e2e-session-catalog.sealed";
const HASH = /^[a-f0-9]{64}$/;
const TEMP = /^e2e-session-catalog\.sealed\.[a-f0-9-]{36}\.tmp$/;
type Root = {
  version: 1;
  secret: string;
  initialized: boolean;
  hash: string | null;
  pending: { hash: string; temp: string } | null;
};
function fail(reason: string): never { throw new Error(`selfhost_e2e_${reason}`); }
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");

function parseRoot(value: string): Root {
  try {
    const root = JSON.parse(value) as Root;
    if (!root || root.version !== 1 || typeof root.secret !== "string" || !HASH.test(root.secret) ||
      typeof root.initialized !== "boolean" || (root.hash !== null && (typeof root.hash !== "string" || !HASH.test(root.hash))) ||
      Object.keys(root).sort().join() !== "hash,initialized,pending,secret,version" ||
      (root.pending !== null && (!root.pending || Object.keys(root.pending).sort().join() !== "hash,temp" ||
        typeof root.pending.hash !== "string" || !HASH.test(root.pending.hash) || typeof root.pending.temp !== "string" || !TEMP.test(root.pending.temp)))) fail("root_corrupt");
    if (root.initialized && root.hash === null) fail("root_corrupt");
    return root;
  } catch { return fail("root_corrupt"); }
}

function privateStat(file: string, directory = false): fs.Stats | null {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()) ||
    (stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) fail("file_unsafe");
  return stat;
}

function readPrivate(file: string): string | null {
  if (!privateStat(file)) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) fail("file_unsafe");
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}

function syncDirectory(directory: string): void {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Called only while the self-hosted runtime owns its logical namespace lock.
 * The root record is small; only ciphertext goes to the profile directory.
 * Its trusted hash journal prevents both sequence and CEK catalog rollback. */
export function createSelfHostedE2EStores(service: string, state: string, options: KeychainStoreOptions = {}) {
  if (!/^ai\.nexting\.selfhost\.[a-f0-9]{24}\.(cc|codex|cursor|grok|opencode|kimi|hermes|openclaw|dsh|pi|antigravity|scheduler)$/.test(service)) fail("namespace_invalid");
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    const fileOptions = { directory: state, lockDirectory: state, platform, preserveRevisionFloors: true, initializeCatalog: true };
    const identity = keychainIdentityStore(`${service}.identity`, fileOptions);
    return { identity, persistence: keychainSessionKeyPersistence({ ...fileOptions, service: `${service}.sessions`, identityStore: identity }) };
  }
  if (!path.isAbsolute(state) || !privateStat(state, true)) fail("directory_unsafe");
  // directory would opt out of Keychain entirely; this path must retain its
  // trusted anchor. Test callers inject only a controlled security executable.
  if (options.directory) fail("keychain_required");
  const keychainOptions = { ...options, platform, lockDirectory: state };
  const rootItem = keychainSecretItem(`${service}.storage-root`, keychainOptions);
  const identityItem = keychainSecretItem(`${service}.identity`, keychainOptions);
  const legacyCatalog = keychainSecretItem(`${service}.sessions`, keychainOptions);
  const anchorItem = keychainSecretItem(`${service}.sessions.sender-sequence-anchor`, keychainOptions);
  const file = path.join(state, CATALOG);
  let rootRaw = rootItem.load();
  if (rootRaw === null) {
    const encodedService = Buffer.from(`${service}.sessions`).toString("base64url");
    const hasFiles = fs.readdirSync(state).some(name => name === CATALOG || name.startsWith(`${CATALOG}.`) || name.startsWith(encodedService));
    if (identityItem.load() !== null || legacyCatalog.load() !== null || anchorItem.load() !== null || hasFiles) fail("root_missing_restore_or_pair_again");
    rootRaw = JSON.stringify({ version: 1, secret: randomBytes(32).toString("hex"), initialized: false, hash: null, pending: null } satisfies Root);
    rootItem.save(rootRaw);
  }
  const initial = parseRoot(rootRaw);
  const storageKey = e2eStorageKey(initial.secret)!;
  const readRoot = (): Root => {
    const raw = rootItem.load();
    if (raw === null) return fail("root_missing_restore_or_pair_again");
    const root = parseRoot(raw);
    if (root.secret !== initial.secret) fail("root_changed_restore_or_pair_again");
    return root;
  };
  const saveRoot = (root: Root): void => rootItem.save(JSON.stringify(root));
  const validateCipher = (value: string): void => {
    if (!isSealedValue(value) || storageKey.open(value, `${service}.sessions`, `${service}.sessions`).kind !== "sealed") fail("catalog_corrupt_or_wrong_key");
  };
  const recover = (root: Root): Root => {
    if (!root.pending) return root;
    const pending = root.pending;
    const current = readPrivate(file);
    if (current !== null && hash(current) === pending.hash) {
      validateCipher(current);
    } else {
      if ((current === null && root.hash !== null) || (current !== null && hash(current) !== root.hash)) fail("catalog_rollback_or_corrupt");
      const temporary = path.join(state, pending.temp);
      const saved = readPrivate(temporary);
      if (saved === null || hash(saved) !== pending.hash) fail("catalog_recovery_incomplete");
      validateCipher(saved);
      fs.renameSync(temporary, file);
    }
    syncDirectory(state);
    const committed = { ...root, hash: pending.hash, pending: null };
    saveRoot(committed);
    return committed;
  };
  const rawCatalog: CatalogStorage = {
    load: () => {
      const root = recover(readRoot());
      const value = readPrivate(file);
      if (value === null) {
        if (root.initialized || root.hash !== null) fail("catalog_missing_restore_or_pair_again");
        return null;
      }
      if (root.hash === null || hash(value) !== root.hash) fail("catalog_rollback_or_corrupt");
      validateCipher(value);
      return value;
    },
    save: value => {
      validateCipher(value);
      rawCatalog.load(); // Prove the preimage before advancing trusted state.
      const root = readRoot();
      const name = `${CATALOG}.${randomUUID()}.tmp`;
      const temporary = path.join(state, name);
      const fd = fs.openSync(temporary, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
      try { fs.writeFileSync(fd, value, "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      syncDirectory(state);
      const nextHash = hash(value);
      // Leave the durable temp in place on any uncertain Keychain failure:
      // read-back failure can follow a successful write of the pending marker.
      saveRoot({ ...root, pending: { hash: nextHash, temp: name } });
      fs.renameSync(temporary, file);
      syncDirectory(state);
      saveRoot({ ...root, hash: nextHash, pending: null });
    },
  };
  const current = recover(readRoot());
  if (legacyCatalog.load() !== null) fail("legacy_state_requires_explicit_recovery");
  const priorIdentity = identityItem.load();
  const priorAnchor = anchorItem.load();
  if ((priorIdentity !== null && !isSealedValue(priorIdentity)) || (priorAnchor !== null && !isSealedValue(priorAnchor))) fail("legacy_state_requires_explicit_recovery");
  if (current.initialized && priorIdentity === null) fail("identity_missing_restore_or_pair_again");
  if (!current.initialized && priorIdentity === null && (current.hash !== null || priorAnchor !== null)) fail("bootstrap_inconsistent");
  rawCatalog.load();
  const sealedOptions: KeychainStoreOptions = { ...keychainOptions, strictIdentity: true, storage: { key: storageKey, seal: true, strict: true } };
  const identity = keychainIdentityStore(`${service}.identity`, sealedOptions);
  if (identity.load() === null) {
    if (current.initialized) fail("identity_missing_restore_or_pair_again");
    identity.save(generateDeviceKeyPair());
  }
  const persistence = keychainSessionKeyPersistence({ ...sealedOptions, service: `${service}.sessions`, identityStore: identity, catalogStorage: rawCatalog, initializeCatalog: true, preserveRevisionFloors: true });
  const complete = readRoot();
  if (!complete.initialized) saveRoot({ ...complete, initialized: true });
  // A missing identity after bootstrap must also fail during a running process.
  const strictIdentity = { ...identity, load: () => identity.load() ?? fail("identity_missing_restore_or_pair_again") };
  return { identity: strictIdentity, persistence };
}
