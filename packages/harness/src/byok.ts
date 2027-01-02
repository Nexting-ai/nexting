import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BYOK_ENGINES = ["cc", "codex", "cursor", "grok", "kimi", "opencode", "pi", "dsh"] as const;
export type ByokEngine = typeof BYOK_ENGINES[number];

const providers = {
  anthropic: { label: "Anthropic", base: "https://api.anthropic.com", engines: ["cc", "opencode", "pi", "dsh"] },
  openai: { label: "OpenAI", base: "https://api.openai.com/v1", engines: ["codex", "opencode", "pi", "dsh"] },
  cursor: { label: "Cursor", base: null, engines: ["cursor"] },
  xai: { label: "xAI", base: "https://api.x.ai/v1", engines: ["grok", "opencode", "pi", "dsh"] },
  "kimi-code": { label: "Kimi Code", base: "https://api.kimi.com/coding/v1", engines: ["kimi", "opencode", "pi", "dsh"] },
  moonshot: { label: "Moonshot", base: "https://api.moonshot.cn/v1", engines: ["kimi", "opencode", "pi", "dsh"] },
  deepseek: { label: "DeepSeek", base: "https://api.deepseek.com/v1", engines: ["dsh", "opencode", "pi"] },
  google: { label: "Google Gemini", base: "https://generativelanguage.googleapis.com/v1beta", engines: ["opencode", "pi"] },
  openrouter: { label: "OpenRouter", base: "https://openrouter.ai/api/v1", engines: ["opencode", "pi", "dsh"] },
  "anubis-router": { label: "Anubis Router", base: "https://api.anubisrouter.com/v1", engines: ["opencode", "pi", "dsh"] },
  "opencode-go": { label: "OpenCode Go", base: "https://opencode.ai/inference/go/openai/v1", engines: ["opencode", "pi"] },
  compatible: { label: "OpenAI-compatible", base: null, engines: ["opencode", "pi", "dsh"] },
} as const;

export type ByokProvider = keyof typeof providers;
export type ByokAccount = { provider: ByokProvider; name: string; baseUrl: string | null; revision: string };
type ByokBinding = { ref: string; model?: string };
type ByokState = { version: 1; accounts: ByokAccount[]; bindings: Partial<Record<ByokEngine, ByokBinding>> };
export type ByokSelection = ByokBinding & { provider: ByokProvider; name: string; account: ByokAccount | null };
export type BillingRoute =
  | { type: "native" }
  | { type: "byok"; provider: ByokProvider; name: string; scope: string; model?: string; missing?: true };
export type BillingRoutes = Partial<Record<ByokEngine, BillingRoute>>;
export const NATIVE_BILLING_ROUTE: BillingRoute = { type: "native" };

function selectBinding(state: ByokState, engine: ByokEngine): ByokSelection | null {
  const binding = state.bindings[engine];
  return binding ? {
    ...binding,
    ...byokRef(binding.ref),
    account: state.accounts.find(row => accountRef(row) === binding.ref) ?? null,
  } : null;
}

export function isByokEngine(engine: string): engine is ByokEngine {
  return (BYOK_ENGINES as readonly string[]).includes(engine);
}

export function byokProviderLabel(provider: ByokProvider): string {
  return providers[provider].label;
}

function byokRef(ref: string): { provider: ByokProvider; name: string } {
  const [provider, name, extra] = ref.split("/");
  if (extra !== undefined || !Object.hasOwn(providers, provider ?? "") || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/.test(name ?? "")) {
    throw new ByokError("byok_invalid_account");
  }
  return { provider: provider as ByokProvider, name: name! };
}

function allowedEndpoint(provider: ByokProvider, value?: string): string | null {
  const { base } = providers[provider];
  if (!value && provider !== "compatible") return base;
  let url: URL;
  try { url = new URL(value ?? ""); } catch { throw new ByokError("byok_invalid_endpoint"); }
  if (url.username || url.password || url.search || url.hash || value!.length > 512) throw new ByokError("byok_invalid_endpoint");
  const normalized = url.origin + url.pathname.replace(/\/+$/, "");
  if (provider === "compatible") {
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return normalized;
  }
  if (base === normalized) return normalized;
  if (provider === "moonshot" && normalized === "https://api.moonshot.ai/v1") return normalized;
  if (provider === "kimi-code" && normalized === "https://api.kimi.ai/coding/v1") return normalized;
  throw new ByokError("byok_invalid_endpoint");
}

function checkBinding(engine: ByokEngine, ref: string, model?: string): ByokBinding {
  const { provider } = byokRef(ref);
  if (!(providers[provider].engines as readonly string[]).includes(engine)) {
    throw new ByokError("byok_provider_unsupported");
  }
  if ((model !== undefined && !/^[a-zA-Z0-9@][a-zA-Z0-9._:/@+~-]{0,191}$/.test(model)) ||
      (["kimi", "opencode", "pi", "dsh"].includes(engine) && !model)) {
    throw new ByokError("byok_model_required");
  }
  return { ref, ...(model ? { model } : {}) };
}

export class ByokError extends Error {}

// The stored value is an ASCII envelope. The account ID and revision contain no key material.
export type ByokVault = {
  readonly available: boolean;
  read(id: string): string | null;
  write(id: string, value: string): void;
  remove(id: string): void;
};

const keychainService = "ai.nexting.agent-control.scheduler.byok.v1";

export function macByokVault(options: { platform?: NodeJS.Platform; keychain?: string; spawnImpl?: typeof spawnSync } = {}): ByokVault {
  const available = (options.platform ?? process.platform) === "darwin";
  const keychain = options.keychain ?? path.join(os.homedir(), "Library", "Keychains", "login.keychain-db");
  const spawn = options.spawnImpl ?? spawnSync;
  const call = (args: string[], input?: string) => {
    if (!available) throw new ByokError("byok_keychain_unsupported");
    const out = spawn("/usr/bin/security", args, { input, encoding: "utf8", timeout: 10_000, maxBuffer: 16_384 });
    const missing = out.status === 44 || /item could not be found|specified item.*not.*found/i.test(String(out.stderr ?? ""));
    if (out.error || (out.status !== 0 && !missing)) throw new ByokError("byok_keychain_unavailable");
    return missing ? null : String(out.stdout ?? "");
  };
  const selector = (id: string) => ["-s", keychainService, "-a", id];
  const read = (id: string) => call(["find-generic-password", ...selector(id), "-w", keychain])?.trimEnd() ?? null;
  const quote = (value: string) => '"' + value.replace(/["\\]/g, "\\$&") + '"';
  return {
    available,
    read,
    write(id, value) {
      // security -i reads the command on stdin. Passing -w on the outer argv
      // would expose the key to concurrent process inspection.
      call(["-i"], ["add-generic-password", "-U", ...selector(id), "-w", value, keychain].map(quote).join(" ") + "\n");
      if (read(id) !== value) throw new ByokError("byok_keychain_unavailable");
    },
    remove(id) { call(["delete-generic-password", ...selector(id), keychain]); },
  };
}

const emptyState = (): ByokState => ({ version: 1, accounts: [], bindings: {} });
const isRevision = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
const isKey = (value: string) => /^[!-~]{8,4096}$/.test(value);
const keyId = (ref: string) => createHash("sha256").update(ref).digest("hex");
const accountRef = ({ provider, name }: ByokAccount) => provider + "/" + name;

export class ByokStore {
  readonly #directory: string;
  readonly #file: string;
  readonly #vault: ByokVault;

  constructor(options: { directory?: string; vault?: ByokVault } = {}) {
    this.#directory = options.directory ?? path.join(os.homedir(), ".nexting-harness", "byok");
    this.#file = path.join(this.#directory, "accounts.json");
    this.#vault = options.vault ?? macByokVault();
  }

  get available(): boolean { return this.#vault.available; }

  list(): { accounts: Omit<ByokAccount, "revision">[]; bindings: ByokState["bindings"] } {
    const { accounts, bindings } = this.#read();
    return { accounts: accounts.map(({ provider, name, baseUrl }) => ({ provider, name, baseUrl })), bindings };
  }

  account(ref: string): ByokAccount | null {
    byokRef(ref);
    return this.#read().accounts.find(row => accountRef(row) === ref) ?? null;
  }

  selection(engine: string): ByokSelection | null {
    if (!isByokEngine(engine)) return null;
    return selectBinding(this.#read(), engine);
  }

  billingRoutes(): BillingRoutes {
    const state = this.#read();
    return Object.fromEntries(BYOK_ENGINES.map(engine => [engine, byokBillingRoute(selectBinding(state, engine))]));
  }

  key(account: ByokAccount): string {
    const ref = accountRef(account);
    const stored = this.#vault.read(keyId(ref));
    if (!stored) throw new ByokError("byok_key_missing");
    const separator = stored.indexOf(":");
    const revision = stored.slice(0, separator);
    if (revision !== account.revision || this.account(ref)?.revision !== account.revision) {
      throw new ByokError("byok_account_changed");
    }
    const value = Buffer.from(stored.slice(separator + 1), "base64").toString("utf8");
    if (!isKey(value)) throw new ByokError("byok_keychain_unavailable");
    return value;
  }

  set(ref: string, key: string, endpoint?: string): void {
    const identity = byokRef(ref);
    if (!isKey(key)) throw new ByokError("byok_invalid_key");
    this.#change(state => {
      const old = state.accounts.find(row => accountRef(row) === ref);
      const baseUrl = allowedEndpoint(identity.provider, endpoint ?? old?.baseUrl ?? undefined);
      const revision = randomUUID();
      this.#vault.write(keyId(ref), revision + ":" + Buffer.from(key, "utf8").toString("base64"));
      state.accounts = [...state.accounts.filter(row => accountRef(row) !== ref), { ...identity, baseUrl, revision }];
    });
  }

  remove(ref: string): void {
    byokRef(ref);
    this.#change(state => {
      this.#vault.remove(keyId(ref));
      state.accounts = state.accounts.filter(row => accountRef(row) !== ref);
      // A binding to a removed account stays explicit until the user changes it.
    });
  }

  bind(engine: string, ref: string, model?: string): void {
    if (!isByokEngine(engine)) throw new ByokError("byok_invalid_engine");
    const binding = checkBinding(engine, ref, model);
    this.#change(state => {
      if (!state.accounts.some(row => accountRef(row) === ref)) throw new ByokError("byok_key_missing");
      state.bindings[engine] = binding;
    });
  }

  unbind(engine: string): void {
    if (!isByokEngine(engine)) throw new ByokError("byok_invalid_engine");
    this.#change(state => { delete state.bindings[engine]; });
  }

  watch(onChange: () => void): () => void {
    if (!this.available) return () => {};
    try {
      fs.mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
      const watcher = fs.watch(this.#directory, { persistent: false }, (_event, file) => {
        if (!file || file === "accounts.json") onChange();
      });
      watcher.on("error", () => watcher.close());
      return () => watcher.close();
    } catch { return () => {}; }
  }

  #read(): ByokState {
    let raw: string;
    try { raw = fs.readFileSync(this.#file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw new ByokError("byok_state_unavailable");
    }
    try {
      const state = JSON.parse(raw) as ByokState;
      if (state.version !== 1 || !Array.isArray(state.accounts) || !state.bindings || Array.isArray(state.bindings)) throw new Error();
      const accounts = state.accounts.map(row => {
        const identity = byokRef(accountRef(row));
        if (!isRevision(row.revision) || allowedEndpoint(identity.provider, row.baseUrl ?? undefined) !== row.baseUrl) throw new Error();
        return { ...identity, baseUrl: row.baseUrl, revision: row.revision };
      });
      const bindings: ByokState["bindings"] = {};
      for (const [engine, binding] of Object.entries(state.bindings)) {
        if (!isByokEngine(engine)) throw new Error();
        bindings[engine] = checkBinding(engine, binding.ref, binding.model);
      }
      return { version: 1, accounts, bindings };
    } catch { throw new ByokError("byok_state_unavailable"); }
  }

  #change(apply: (state: ByokState) => void): void {
    if (!this.available) throw new ByokError("byok_keychain_unsupported");
    fs.mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
    const lock = path.join(this.#directory, "write.lock");
    let fd: number;
    try { fd = fs.openSync(lock, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ByokError("byok_state_busy");
      throw new ByokError("byok_state_unavailable");
    }
    const tmp = this.#file + "." + randomUUID();
    try {
      const state = this.#read();
      apply(state);
      fs.writeFileSync(tmp, JSON.stringify(state) + "\n", { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, this.#file);
    } catch (error) {
      if (error instanceof ByokError) throw error;
      throw new ByokError("byok_state_unavailable");
    } finally {
      fs.closeSync(fd);
      fs.rmSync(lock, { force: true });
      fs.rmSync(tmp, { force: true });
    }
  }
}

export function byokScope(selection: ByokSelection): string {
  return createHash("sha256").update("managed-byok\0" + selection.ref + "\0" + (selection.account?.revision ?? "missing")).digest("hex");
}

export function byokBillingRoute(selection: ByokSelection | null): BillingRoute {
  if (!selection) return NATIVE_BILLING_ROUTE;
  return {
    type: "byok", provider: selection.provider, name: selection.name, scope: byokScope(selection),
    ...(selection.model ? { model: selection.model } : {}),
    ...(!selection.account ? { missing: true } : {}),
  };
}

export function sameBillingRoute(left?: BillingRoute, right?: BillingRoute): boolean {
  if (!left || !right) return false;
  if (left.type === "native") return right.type === "native";
  return right.type === "byok" && left.scope === right.scope && left.model === right.model;
}

export function byokRedactor(secret: string): (text: string) => string {
  const encodings = new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1),
    Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("base64url")]);
  return text => {
    for (const value of encodings) text = text.replaceAll(value, "[redacted]");
    return text;
  };
}
