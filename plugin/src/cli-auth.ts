import { relayEndpoints } from "./relay-endpoints.js";
import { defaultOpenClawConfigPath, readConfig, savedAccount, savePair } from "./relay-config.js";
import type { RelayConfig } from "./types.js";

export { handlePinclawLogout, handlePinclawStatus } from "./relay-config.js";

let loginInProgress = false;

/**
 * /pinclaw login — bootstrap a relay instance and show pairing code.
 *
 * Flow:
 * 1. Call /api/v1/relay/bootstrap to create a pending relay instance + pairing code
 * 2. Display QR code + 6-digit code in terminal
 * 3. User opens the configured relay account page or scans the code.
 * 4. Cloud binds instance to user, sends pairing_claimed via relay WS
 * 5. Plugin writes relay config to ~/.openclaw/openclaw.json
 * 6. User restarts gateway to connect
 */
export async function handlePinclawLogin(_api: any): Promise<{ text: string }> {
  if (loginInProgress) {
    return { text: "Login already in progress." };
  }

  // Check if already configured
  try {
    const config = readConfig(defaultOpenClawConfigPath());
    const account = savedAccount(config);
    if (!account && (config.channels as any)?.pinclaw?.accounts) {
      return { text: "Configure a relay for the selected account in OpenClaw." };
    }
    if (account?.relay?.token) {
      return {
        text: "Already connected. Run /pinclaw logout first to reconfigure.",
      };
    }
  } catch {
    return { text: "Cannot read OpenClaw configuration. No changes made." };
  }

  loginInProgress = true;

  try {
    const target = relayEndpoints(process.env.PINCLAW_RELAY_URL);
    if (!target) {
      loginInProgress = false;
      return { text: "Set PINCLAW_RELAY_URL to your relay before pairing." };
    }
    const resp = await fetch(`${target.http}/api/v1/relay/bootstrap`, {
      redirect: "error",
      method: "POST",
      signal: AbortSignal.timeout(10_000),
    });

    if (!resp.ok) {
      loginInProgress = false;
      return {
        text: `Failed to create relay instance: ${resp.status}`,
      };
    }

    const data = (await resp.json()) as {
      code: string;
      relayToken: string;
      subdomain: string;
      expiresIn: number;
    };

    // 2. Show QR code + pairing code in terminal
    if (typeof data?.code !== "string" || !data.code.trim() || typeof data.relayToken !== "string" || !data.relayToken.trim()) {
      throw new Error("Invalid pairing response");
    }
    const pairUrl = target.http + "/account/pair?code=" + encodeURIComponent(data.code);
    const lines: string[] = [];

    lines.push("");
    lines.push("========================================");

    // Try to show QR code
    try {
      const qr = await import("qrcode-terminal");
      lines.push("  Scan this QR code to link your OpenClaw:");
      lines.push("");
      const qrPromise = new Promise<string>((resolve) => {
        qr.default.generate(pairUrl, { small: true }, resolve);
      });
      const qrText = await qrPromise;
      for (const line of qrText.split("\n")) {
        lines.push(`  ${line}`);
      }
    } catch {
      // qrcode-terminal not available
    }

    lines.push("");
    lines.push(`  Link URL: ${pairUrl}`);
    lines.push("");
    lines.push(`  Or enter code manually: ${data.code}`);
    lines.push(`  Expires in ${Math.floor(data.expiresIn / 60)} minutes`);
    lines.push("");
    lines.push("  Go to " + target.http + "/account to enter the code.");
    lines.push("========================================");
    lines.push("");

    // 3. Write relay config immediately (so gateway can connect on restart)
    // The relay instance is already created, just not yet bound to a user account
    try {
      writeRelayConfig({
        relayToken: data.relayToken,
        relayUrl: target.websocket,
        pinclawToken: "",
        subdomain: data.subdomain,
      });
    } catch (err: any) {
      loginInProgress = false;
      return { text: "Failed to write OpenClaw configuration." };
    }

    lines.push("Relay config saved. After linking your account,");
    lines.push("restart the gateway: openclaw gateway run");

    loginInProgress = false;
    return { text: lines.join("\n") };
  } catch (err: any) {
    loginInProgress = false;
    return { text: "Login failed. Check PINCLAW_RELAY_URL and the relay response." };
  }
}

export function writeRelayConfig(data: {
  relayToken: string;
  pinclawToken: string;
  subdomain: string;
  relayUrl: string;
  accountId?: string;
  previous?: RelayConfig;
}): void {
  savePair(defaultOpenClawConfigPath(), {
    enabled: true,
    token: data.relayToken,
    url: data.relayUrl,
  }, data.accountId, data.pinclawToken, data.previous);
}
