import { isAcpEngine, isSchedulerChannel, agentEngineMap, DEFAULT_ENGINES } from "./types.js";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { link, mkdir, open, readFile, readdir, rename, rm, lstat, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { acquireServiceLease, claimServiceOwner, preflightServiceDirectory, privateEntry, releaseServiceOwner, type ServiceOwner } from "./ownership.js";
import { ENGINES, type Credential, type Engine, type OwnerBundle, type ServiceState, type WebBundle, isEngine, isRecord } from "./types.js";

export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
export function authenticate(state: Readonly<ServiceState>, token: string): Credential | undefined {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  const hash = Buffer.from(tokenHash(token), "hex");
  return state.credentials.find((credential) => !credential.revokedAt && timingSafeEqual(hash, Buffer.from(credential.tokenHash, "hex")));
}
async function syncDirectory(directory: string): Promise<void> {
  // Windows does not support opening a directory as a Node file handle.
  if (process.platform === "win32") return;
  try {
    const handle = await open(directory, "r");
    try { await handle.sync(); } finally { await handle.close(); }
  } catch (error) {
    if (!["EINVAL", "ENOTSUP", "EBADF"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}
export async function writePrivateJson(file: string, value: unknown, exclusive = false): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  if (exclusive) {
    const handle = await open(file, "wx", 0o600);
    try { await handle.writeFile(JSON.stringify(value, null, 2) + "\n"); await handle.sync(); }
    finally { await handle.close(); }
    return;
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(JSON.stringify(value, null, 2) + "\n"); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, file);
    await syncDirectory(path.dirname(file));
  } finally { await rm(temporary, { force: true }); }
}

export async function readServiceState(directory: string): Promise<ServiceState> {
  const file = path.join(directory, "state.json");
  await assertPrivateDirectory(directory);
  await privateEntry(file, false);
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024 * 1024 || (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) throw new Error("service_state_requires_private_file");
  const value: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!isRecord(value) || value.version !== 1 || typeof value.accountScope !== "string" || !Array.isArray(value.credentials)) throw new Error("invalid_service_state");
  // State is a private, locally administered file. Reject malformed hashes
  // before constant-time authentication rather than treating corruption as empty.
  for (const item of value.credentials) {
    if (!isRecord(item) || typeof item.tokenHash !== "string" || !/^[a-f0-9]{64}$/.test(item.tokenHash)) throw new Error("invalid_service_credentials");
  }
  for (const key of ["peerRevisions", "deviceKeys", "sessionKeys", "operations"]) {
    if (!isRecord(value[key])) throw new Error("invalid_service_state");
  }
  if (!isRecord(value.mediaRevokedAt)) value.mediaRevokedAt = { cc: 0, codex: 0, cursor: 0, grok: 0, scheduler: 0, ...agentEngineMap(() => 0) };
  for (const engine of ENGINES) {
    // Old stores have no grants or key namespace for these adapters.
    if (isSchedulerChannel(engine)) {
      const revisions = value.peerRevisions as Record<string, unknown>;
      const devices = value.deviceKeys as Record<string, unknown>;
      const sessions = value.sessionKeys as Record<string, unknown>;
      const revoked = value.mediaRevokedAt as Record<string, unknown>;
      if (!(engine in revisions)) revisions[engine] = 1;
      if (!(engine in devices)) devices[engine] = {};
      if (!(engine in sessions)) sessions[engine] = {};
      if (!(engine in revoked)) revoked[engine] = 0;
    } else if (isAcpEngine(engine) && !(engine in (value.peerRevisions as Record<string, unknown>)) &&
        !(engine in (value.deviceKeys as Record<string, unknown>)) && !(engine in (value.sessionKeys as Record<string, unknown>))) {
      (value.peerRevisions as Record<string, unknown>)[engine] = 1;
      (value.deviceKeys as Record<string, unknown>)[engine] = {};
      (value.sessionKeys as Record<string, unknown>)[engine] = {};
      (value.mediaRevokedAt as Record<string, unknown>)[engine] = 0;
    }
    if (!Number.isSafeInteger((value.peerRevisions as Record<string, unknown>)[engine]) || !isRecord((value.deviceKeys as Record<string, unknown>)[engine]) || !isRecord((value.sessionKeys as Record<string, unknown>)[engine])) throw new Error("invalid_service_state");
  }
  return value as unknown as ServiceState;
}

export class StateStore {
  private chain: Promise<unknown> = Promise.resolve();
  private failed = false;
  private released = false;
  private closing = false;
  private closePromise?: Promise<void>;
  private constructor(readonly file: string, private current: ServiceState, private owner: ServiceOwner, private releaseLease: () => Promise<void>) {}
  static async load(directory: string): Promise<StateStore> {
    const lease = await acquireServiceLease(directory);
    try {
      // A process can exit between an exclusive link and removal of its
      // staging name. Finish that exact publication under the startup lease.
      const file = path.join(lease.directory, "state.json");
      const info = await lstat(file, { bigint: true });
      if (info.isFile() && info.nlink === 2n) {
        const staging = path.join(lease.directory, ".nexting");
        for (const name of await readdir(staging)) {
          if (!/^initial-state-[a-f0-9-]{36}\.tmp$/.test(name)) continue;
          const staged = path.join(staging, name);
          const entry = await lstat(staged, { bigint: true });
          if (info.dev === entry.dev && info.ino === entry.ino) { await unlink(staged); break; }
        }
      }
      const value = await readServiceState(lease.directory);
      const owner = await claimServiceOwner(lease.directory);
      return new StateStore(path.join(lease.directory, "state.json"), value, owner, lease.release);
    } catch (error) { await lease.release(); throw error; }
  }
  private async reconcile(draft: ServiceState): Promise<"unchanged" | "published" | "diverged"> {
    try {
      // Same normalization as load, so an old store that was upgraded in
      // memory but never rewritten still compares equal.
      const disk = JSON.stringify(await readServiceState(path.dirname(this.file)));
      if (disk === JSON.stringify(this.current)) return "unchanged";
      if (disk === JSON.stringify(draft)) return "published";
    } catch { /* unreadable state cannot be trusted for later writes */ }
    return "diverged";
  }
  get value(): Readonly<ServiceState> { return this.current; }
  get healthy(): boolean { return !this.failed && !this.released && !this.closing; }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    return this.closePromise = (async () => {
      await this.chain.catch(() => undefined);
      await releaseServiceOwner(path.dirname(this.file), this.owner);
      this.released = true;
      await this.releaseLease();
    })();
  }
  async mutate<T>(action: (draft: ServiceState) => T): Promise<T> {
    if (this.closing || this.released) throw new Error("service_storage_unavailable");
    const operation = this.chain.catch(() => undefined).then(async () => {
      // Writes accepted before close finish under the lease. No later write
      // can enter the chain after closing was set synchronously.
      if (this.failed || this.released) throw new Error("service_storage_unavailable");
      const draft = structuredClone(this.current);
      const result = action(draft);
      if (Buffer.byteLength(JSON.stringify(draft)) > 64 * 1024 * 1024) throw new Error("service_state_capacity");
      try { await writePrivateJson(this.file, draft); }
      catch (error) {
        // One failed write rejects only this request. Before accepting more
        // writes, memory must equal what disk holds: the rename may already
        // have published the draft when a later step (directory sync) failed.
        const outcome = await this.reconcile(draft);
        if (outcome === "published") this.current = draft;
        else if (outcome === "diverged") this.failed = true;
        console.error(`service_state_write_failed code=${(error as NodeJS.ErrnoException).code ?? "unknown"} state=${outcome}`);
        throw new Error("service_storage_unavailable");
      }
      this.current = draft;
      return result;
    });
    this.chain = operation;
    return operation;
  }
}

export function mintCredential(state: ServiceState, role: Credential["role"], deviceId: string, bridges: Partial<Record<Engine, string>>, label: string): { credential: Credential; token: string } {
  const token = randomBytes(32).toString("base64url");
  const credential: Credential = { id: randomUUID(), role, deviceId, bridges, label, tokenHash: tokenHash(token) };
  state.credentials.push(credential);
  return { credential, token };
}
export function mintWeb(state: ServiceState, serverUrl: string, bridges: Partial<Record<Engine, string>>, label: string): WebBundle {
  const deviceId = randomUUID();
  const { token } = mintCredential(state, "web", deviceId, bridges, label);
  return { version: 1, accountScope: state.accountScope, serverUrl, deviceId, token, bridges };
}
/** Empty per-engine namespaces of a new computer. */
export function emptyServiceState(accountScope: string = randomUUID()): ServiceState {
  return {
    version: 1, accountScope, credentials: [],
    peerRevisions: { cc: 1, codex: 1, cursor: 1, grok: 1, scheduler: 1, ...agentEngineMap(() => 1) },
    mediaRevokedAt: { cc: 0, codex: 0, cursor: 0, grok: 0, scheduler: 0, ...agentEngineMap(() => 0) },
    deviceKeys: { cc: {}, codex: {}, cursor: {}, grok: {}, scheduler: {}, ...agentEngineMap(() => ({})) },
    sessionKeys: { cc: {}, codex: {}, cursor: {}, grok: {}, scheduler: {}, ...agentEngineMap(() => ({})) }, operations: {},
  };
}
/** The computer-side credentials of a hosted computer: like `init`, an
 * administrator and one bridge per engine, but no first browser (phones pair
 * by invitation). Returned once; only hashes are kept. */
export type ComputerBundle = Omit<OwnerBundle, "web"> & { computerId: string };
export function mintComputerState(serverUrl: string, computerId: string): { state: ServiceState; bundle: ComputerBundle } {
  const state = emptyServiceState();
  const { token: adminToken } = mintCredential(state, "admin", randomUUID(), {}, "Computer administrator");
  const bridges = {} as OwnerBundle["bridges"];
  for (const engine of ENGINES) {
    const bridgeId = randomUUID();
    const { token } = mintCredential(state, "bridge", bridgeId, { [engine]: bridgeId }, `${engine} bridge`);
    bridges[engine] = { engine, token, bridgeId, accountDeviceId: bridgeId };
  }
  return { state, bundle: { version: 1, serverUrl, accountScope: state.accountScope, adminToken, bridges, computerId } };
}
/** New secrets for the administrator and every bridge, same identities: phone
 * grants (which name bridge ids) and published keys stay valid. Used when the
 * computer proves its identity key but lost its credential file. */
export function rotateComputerCredentials(draft: ServiceState, serverUrl: string, computerId: string): ComputerBundle {
  let adminToken = "";
  const bridges = {} as OwnerBundle["bridges"];
  for (const credential of draft.credentials) {
    if (credential.revokedAt || credential.role === "web") continue;
    const token = randomBytes(32).toString("base64url");
    credential.tokenHash = tokenHash(token);
    if (credential.role === "admin") { adminToken = token; continue; }
    for (const engine of ENGINES) {
      const bridgeId = credential.bridges[engine];
      if (bridgeId) bridges[engine] = { engine, token, bridgeId, accountDeviceId: credential.deviceId };
    }
  }
  if (!adminToken) throw new Error("computer_administrator_missing");
  return { version: 1, serverUrl, accountScope: draft.accountScope, adminToken, bridges, computerId };
}
export async function assertPrivateDirectory(directory: string): Promise<void> {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) throw new Error("service_state_requires_private_directory");
}
type InitialOutputs = { ownerOutput: string; webOutput: string };
type CreatedFile = { file: string; handle: FileHandle };
async function stillOwnsFile({ file, handle }: CreatedFile): Promise<boolean> {
  const expected = await handle.stat({ bigint: true });
  try {
    const entry = await lstat(file, { bigint: true });
    return expected.dev === entry.dev && expected.ino === entry.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
async function requireAbsent(file: string, message: string): Promise<void> {
  try { await lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  throw Object.assign(new Error(message), { code: "EEXIST" });
}
async function validateInitialOutputs(directory: string, outputs: InitialOutputs): Promise<InitialOutputs> {
  const canonical = async (file: string) => {
    await requireAbsent(file, "output_exists");
    const resolved = await preflightServiceDirectory(file);
    const first = path.relative(directory, resolved).split(path.sep)[0]!.toLowerCase();
    if (!first || ["state.json", "service.lock", ".nexting", "media"].includes(first) || first.startsWith("recovered-lock-")) {
      throw new Error("credential_output_overlaps_service_storage");
    }
    return resolved;
  };
  const ownerOutput = await canonical(outputs.ownerOutput);
  const webOutput = await canonical(outputs.webOutput);
  if (ownerOutput === webOutput || ownerOutput.startsWith(webOutput + path.sep) || webOutput.startsWith(ownerOutput + path.sep)) {
    throw new Error("owner_and_web_outputs_must_differ");
  }
  return { ownerOutput, webOutput };
}
export async function initializeState(directory: string, serverUrl: string, firstBrowserEngines: readonly string[] = DEFAULT_ENGINES, outputs?: InitialOutputs): Promise<OwnerBundle> {
  if (!firstBrowserEngines.length || !firstBrowserEngines.every(isEngine) || new Set(firstBrowserEngines).size !== firstBrowserEngines.length) {
    throw new Error("Choose one or more distinct engines from cc,codex,cursor,grok");
  }
  const selectedEngines = new Set(firstBrowserEngines);
  await preflightServiceDirectory(directory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await assertPrivateDirectory(directory);
  await requireAbsent(path.join(directory, "state.json"), "service_state_exists");
  const lease = await acquireServiceLease(directory);
  try {
    try { await lstat(path.join(lease.directory, "service.lock")); throw new Error("service_state_in_use_or_unclean_shutdown"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await requireAbsent(path.join(lease.directory, "state.json"), "service_state_exists");
    const files = outputs && await validateInitialOutputs(lease.directory, outputs);
    return await initializeLockedState(lease.directory, serverUrl, selectedEngines, files);
  } finally { await lease.release(); }
}
async function initializeLockedState(directory: string, serverUrl: string, firstBrowserEngines: ReadonlySet<Engine>, outputs?: InitialOutputs): Promise<OwnerBundle> {
  const state: ServiceState = {
    version: 1, accountScope: randomUUID(), credentials: [],
    peerRevisions: { cc: 1, codex: 1, cursor: 1, grok: 1, scheduler: 1, ...agentEngineMap(() => 1) },
    mediaRevokedAt: { cc: 0, codex: 0, cursor: 0, grok: 0, scheduler: 0, ...agentEngineMap(() => 0) },
    deviceKeys: { cc: {}, codex: {}, cursor: {}, grok: {}, scheduler: {}, ...agentEngineMap(() => ({})) },
    sessionKeys: { cc: {}, codex: {}, cursor: {}, grok: {}, scheduler: {}, ...agentEngineMap(() => ({})) }, operations: {},
  };
  const { token: adminToken } = mintCredential(state, "admin", randomUUID(), {}, "Local administrator");
  const bridges = {} as OwnerBundle["bridges"];
  const grants: Partial<Record<Engine, string>> = {};
  for (const engine of ENGINES) {
    const bridgeId = randomUUID();
    const { token } = mintCredential(state, "bridge", bridgeId, { [engine]: bridgeId }, `${engine} bridge`);
    bridges[engine] = { engine, token, bridgeId, accountDeviceId: bridgeId };
    if (firstBrowserEngines.has(engine)) grants[engine] = bridgeId;
  }
  const web = mintWeb(state, serverUrl, grants, "Initial browser");
  const bundle: OwnerBundle = { version: 1, serverUrl, accountScope: state.accountScope, adminToken, bridges, web };
  const staged = path.join(directory, ".nexting", `initial-state-${state.accountScope}.tmp`);
  const files: CreatedFile[] = [];
  let published = false;
  try {
    // Hold each inode until cleanup. A partial write may be removed only if
    // this invocation created the file and its directory entry still matches.
    const prepare = async (file: string, value: unknown) => {
      const parent = path.dirname(file);
      const created = await mkdir(parent, { recursive: true, mode: 0o700 });
      const handle = await open(file, "wx", 0o600);
      files.push({ file, handle });
      await handle.writeFile(JSON.stringify(value, null, 2) + "\n");
      await handle.sync();
      await syncDirectory(parent);
      if (created) {
        // Persist newly created ancestors as well as the file's own entry.
        let current = parent;
        while (current !== path.dirname(created)) {
          current = path.dirname(current);
          await syncDirectory(current);
        }
      }
    };
    if (outputs) {
      await prepare(outputs.ownerOutput, bundle);
      await prepare(outputs.webOutput, web);
    }
    await prepare(staged, state);
    for (const file of files) if (!await stillOwnsFile(file)) throw new Error("initialization_file_changed");
    // Atomic, exclusive publication: an existing state can never be
    // replaced, and every committed identity already has complete bundles.
    await link(staged, path.join(directory, "state.json"));
    published = true;
    await syncDirectory(directory);
    return bundle;
  } finally {
    const results = await Promise.allSettled(files.map(async entry => {
      try {
        if ((!published || entry.file === staged) && await stillOwnsFile(entry)) {
          await unlink(entry.file);
        }
      } finally { await entry.handle.close(); }
    }));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
}
