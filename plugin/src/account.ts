import type { RelayConfig, ResolvedPinclawAccount } from "./types.js";
import { relayEndpoints } from "./relay-endpoints.js";

export const DEFAULT_ACCOUNT_ID = "default";

export function accountSection(section: any, id: string) {
  if (section?.accounts) {
    return Object.hasOwn(section.accounts, id) ? section.accounts[id] : undefined;
  }
  return id === DEFAULT_ACCOUNT_ID ? section : undefined;
}

export const channelAccounts = {
  listAccountIds(cfg: any): string[] {
    const section = cfg.channels?.pinclaw;
    if (!section || section.enabled === false) return [];
    return section.accounts ? Object.keys(section.accounts) : [DEFAULT_ACCOUNT_ID];
  },

  resolveAccount(cfg: any, accountId?: string | null): ResolvedPinclawAccount {
    const id = accountId ?? DEFAULT_ACCOUNT_ID;
    const section = cfg.channels?.pinclaw;
    const source = accountSection(section, id);
    return {
      accountId: id,
      enabled: !!source && source.enabled !== false && section.enabled !== false,
      wsPort: source?.wsPort ?? 18790,
      authToken: source?.authToken ?? "",
      config: source ?? {},
    };
  },

  defaultAccountId: () => DEFAULT_ACCOUNT_ID,
  isConfigured: (account: ResolvedPinclawAccount) => Boolean(account.authToken?.trim()),
  isEnabled: (account: ResolvedPinclawAccount) => account.enabled && Boolean(account.authToken?.trim()),
  describeAccount: (account: ResolvedPinclawAccount) => ({
    accountId: account.accountId,
    enabled: account.enabled,
    configured: Boolean(account.authToken?.trim()),
  }),
};

// A process-wide credential only belongs to the default account. Never pair
// an environment URL with a token read from another configuration source.
export function accountRelay(
  account: ResolvedPinclawAccount, env: Pick<RelayConfig, "url" | "token">, fallback?: string,
) {
  const configured = account.config.relay;
  const relay = configured ?? (account.accountId === DEFAULT_ACCOUNT_ID && env.token
    ? { enabled: true, ...env } : undefined);
  if (!relay?.enabled) return;
  const target = relayEndpoints(relay.url ?? fallback);
  if (!target || !relay.token?.trim()) throw new Error("Configure the relay URL with its token, or disable relay.");
  return { token: relay.token, url: target.websocket };
}

interface Service {
  start(): Promise<void>;
  stop(): void;
}

// Startup can be cancelled during discovery or relay initialization. A late
// cleanup must never remove the server that subsequently claimed the account.
export async function runAccount<S extends Service>(
  ctx: { account: ResolvedPinclawAccount; abortSignal: AbortSignal;
    setStatus(state: {accountId: string; running: boolean}): void },
  server: S,
  relay: Service | undefined,
  get: (accountId: string) => S | null,
  set: (server: S | null, accountId: string) => void,
) {
  const { abortSignal: signal, account: { accountId } } = ctx;
  if (signal.aborted) return;
  try {
    await server.start();
    if (signal.aborted) return;
    await relay?.start();
    if (signal.aborted) return;
    set(server, accountId);
    ctx.setStatus({ accountId, running: true });
    if (!signal.aborted) {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
  } finally {
    try {
      relay?.stop();
    } finally {
      server.stop();
      if (get(accountId) === server) {
        set(null, accountId);
        ctx.setStatus({ accountId, running: false });
      }
    }
  }
}
