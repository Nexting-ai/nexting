import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { accountSection } from "./account.js";
import { relayEndpoints } from "./relay-endpoints.js";
import { join } from "node:path";
import { homedir } from "node:os";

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
  const configPath = join(homedir(), ".openclaw", "openclaw.json");
  try {
    const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf-8")) : {};
    const section = config.channels?.pinclaw;
    const account = accountSection(section, "default");
    if (section?.accounts && !account) return { text: "Configure a relay for the selected account in OpenClaw." };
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
}): void {
  const configDir = join(homedir(), ".openclaw");
  const configPath = join(configDir, "openclaw.json");

  // Ensure ~/.openclaw/ directory exists
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
  }

  // Do not erase an existing configuration if it is malformed.
  const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
  const endpoint = relayEndpoints(data.relayUrl);
  if (!endpoint || !data.relayToken.trim()) throw new Error("Relay URL and token required");
  config.plugins ??= {};
  config.plugins.allow ??= [];
  if (!config.plugins.allow.includes("pinclaw")) config.plugins.allow.push("pinclaw");
  config.channels ??= {};
  const channel = config.channels.pinclaw ??= {};
  const id = data.accountId ?? "default";
  const account = accountSection(channel, id);
  if (!account) throw new Error("Unknown account");
  account.enabled = true;
  if (data.pinclawToken && account.authToken && data.pinclawToken !== account.authToken) {
    throw new Error("The local account changed during pairing");
  }
  account.authToken = data.pinclawToken || (account.authToken?.trim() ? account.authToken : randomUUID());
  account.relay = { ...account.relay, enabled: true, url: endpoint.websocket, token: data.relayToken };
  saveConfig(configPath, config);
}

function saveConfig(path: string, config: unknown) {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify(config, null, 2), { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export async function handlePinclawStatus(
  _api: any,
): Promise<{ text: string }> {
  const configPath = join(homedir(), ".openclaw", "openclaw.json");
  try {
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    const relay = accountSection(config.channels?.pinclaw, "default")?.relay;
    if (relay?.enabled && relay?.token) {
      return {
        text: "Nexting relay: configured",
      };
    }
    return { text: "Nexting relay: not configured. Run /pinclaw login" };
  } catch {
    return { text: "Nexting relay: not configured. Run /pinclaw login" };
  }
}

export async function handlePinclawLogout(
  _api: any,
): Promise<{ text: string }> {
  const configPath = join(homedir(), ".openclaw", "openclaw.json");
  try {
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    const account = accountSection(config.channels?.pinclaw, "default");
    if (!account?.relay) return { text: "No saved relay to remove." };
    delete account.relay;
    saveConfig(configPath, config);
    return { text: "Saved relay removed. Unset relay environment variables and restart the gateway." };
  } catch (error) {
    return { text: (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "No saved relay to remove." : "Cannot update OpenClaw configuration." };
  }
}
