import { accountRelay, channelAccounts, DEFAULT_ACCOUNT_ID, runAccount } from "./account.js";
import { getPinclawWsServer, setPinclawWsServer } from "./runtime.js";
import { PinclawWsServer } from "./ws-server.js";
import { RelayClient } from "./relay-client.js";
import { writeRelayConfig } from "./cli-auth.js";
import { deviceOutbound } from "./outbound.js";
import { mediaUploadFor } from "./core/media-upload.js";
import { defaultRelay } from "./product.js";
import type { ResolvedPinclawAccount } from "./types.js";

export const pinclawPlugin = {
  id: "pinclaw" as const,

  meta: {
    id: "pinclaw" as const,
    label: "Nexting",
    selectionLabel: "Nexting Hardware PIN",
    docsPath: "channels/pinclaw",
    blurb:
      "Hardware voice interface for OpenClaw — wearable device with mic, speaker, and button",
    aliases: ["hardware", "pin", "clip"],
  },

  capabilities: {
    chatTypes: ["direct" as const],
  },

  reload: { configPrefixes: ["channels.pinclaw"] },

  // ── Config adapter ──

  config: channelAccounts,

  // ── Outbound adapter (agent → hardware device) ──
  // OpenClaw's announce/cron pipeline calls sendText/sendMedia to deliver messages.

  outbound: deviceOutbound(getPinclawWsServer, "pinclaw", "pinclaw"),

  // ── Status adapter ──

  status: {
    defaultRuntime: {
      accountId: DEFAULT_ACCOUNT_ID,
      running: false,
      lastError: null,
    },

    buildAccountSnapshot: ({ account, runtime }: any) => ({
      accountId: account.accountId,
      enabled: account.enabled,
      configured: Boolean(account.authToken?.trim()),
      running: runtime?.running ?? false,
      lastError: runtime?.lastError ?? null,
    }),
  },

  // ── Security adapter ──

  security: {
    resolveDmPolicy: ({ account }: { account: ResolvedPinclawAccount }) => ({
      policy: "open" as const,
      allowFrom: ["*"],
      allowFromPath: "channels.pinclaw.dm.",
      approveHint: "Nexting hardware device",
    }),
  },

  // ── Gateway adapter (lifecycle) ──

  gateway: {
    startAccount: async (ctx: any): Promise<void> => {
      const account: ResolvedPinclawAccount = ctx.account;
      const gatewayPort = ctx.cfg.gateway?.port ?? 18789;
      const gatewayToken = ctx.cfg.gateway?.auth?.token ?? "";

      if (ctx.abortSignal.aborted) return;
      const env = {
        token: process.env.PINCLAW_RELAY_TOKEN ?? "",
        url: process.env.PINCLAW_RELAY_URL,
      };
      const relay = accountRelay(account, env, defaultRelay);

      const server = new PinclawWsServer({
        port: account.wsPort,
        authToken: account.authToken,
        gatewayUrl: `http://127.0.0.1:${gatewayPort}`,
        gatewayToken,
        accountId: account.accountId,
        relayUrl: relay?.url,
        uploadMedia: mediaUploadFor(account.accountId, relay, env, defaultRelay),
        log: ctx.log
          ? {
              info: (...args: any[]) => ctx.log.info("[pinclaw]", ...args),
              warn: (...args: any[]) => ctx.log.warn("[pinclaw]", ...args),
              error: (...args: any[]) => ctx.log.error("[pinclaw]", ...args),
            }
          : undefined,
      });

      const client = relay && new RelayClient({
        relayToken: relay.token,
        relayUrl: relay.url,
        localPluginPort: account.wsPort,
        localAuthToken: account.authToken,
        log: ctx.log,
        onPairingClaimed: (data) => {
          if (ctx.abortSignal.aborted || getPinclawWsServer(account.accountId) !== server) return;
          try {
            writeRelayConfig({
              relayUrl: relay.url,
              accountId: account.accountId,
              previous: account.config.relay,
              relayToken: relay.token,
              pinclawToken: account.authToken,
              subdomain: data.subdomain,
            });
            ctx.log?.info("Account linked to the configured relay.");
          } catch {
            ctx.log?.error("Failed to save relay configuration.");
          }
        },
      });
      return runAccount(ctx, server, client, getPinclawWsServer, setPinclawWsServer);
    },
  },
};
