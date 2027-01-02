import { failureKind } from "./host-output.js";
import { WebSocket } from "ws";
import type { Logger } from "./utils.js";
import { sendWs } from "./utils.js";

import { PLUGIN_VERSION } from "./plugin-version.js";
import { versionService } from "../product.js";

export { PLUGIN_VERSION };
const VERSION_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface VersionInfo {
  pluginLatest?: string;
  pluginUpdateType?: string;
  updateCommand?: string;
}

export class VersionChecker {
  private lastCheck = 0;
  private info: VersionInfo = {};
  private log: Logger;

  constructor(log: Logger) {
    this.log = log;
  }

  get versionInfo(): VersionInfo {
    return this.info;
  }

  /** Returns true if the server says this plugin version requires a mandatory update. */
  get isUpdateRequired(): boolean {
    return this.info.pluginUpdateType === "required";
  }

  getPluginVersion(): string {
    return PLUGIN_VERSION;
  }

  /**
   * Check for updates. Returns `true` if a **required** (forced) update is needed.
   * Respects 24h cache for non-required checks; required results bypass the cache
   * on subsequent calls so the server can lift the requirement.
   */
  async checkForUpdates(): Promise<boolean> {
    if (!versionService) return false;
    const now = Date.now();
    // If we already know an update is required, always re-check (server may have lifted it)
    if (
      !this.isUpdateRequired &&
      now - this.lastCheck < VERSION_CHECK_INTERVAL_MS
    ) {
      return this.isUpdateRequired;
    }
    this.lastCheck = now;

    try {
      const url = `${versionService}?plugin_version=${encodeURIComponent(PLUGIN_VERSION)}`;
      const resp = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "error" });
      if (!resp.ok) {
        this.log.warn(`Version check HTTP ${resp.status}`);
        return this.isUpdateRequired;
      }
      const data = (await resp.json()) as any;
      const pluginInfo = data.plugin;
      if (!pluginInfo) return false;

      this.info = {
        pluginLatest: pluginInfo.latest,
        pluginUpdateType: pluginInfo.update_type,
        updateCommand: pluginInfo.update_command,
      };

      if (pluginInfo.update_type === "none") {
        this.log.info(`Plugin is up to date (v${PLUGIN_VERSION})`);
        return false;
      }

      if (pluginInfo.update_type === "required") {
        this.log.error("This channel requires an update. Check the installed package and update instructions.");
        return true;
      }

      this.log.info(
        "Plugin update available",
      );
      return false;
    } catch (err: any) {
      this.log.warn("Version check failed:", failureKind(err));
      return this.isUpdateRequired;
    }
  }

  notifyDevice(ws: WebSocket): void {
    if (!this.info.pluginUpdateType || this.info.pluginUpdateType === "none")
      return;
    sendWs(ws, {
      type: "update_available",
      current: PLUGIN_VERSION,
      latest: this.info.pluginLatest!,
      update_type: this.info.pluginUpdateType as
        | "optional"
        | "recommended"
        | "required",
      update_command:
        this.info.updateCommand ?? "openclaw plugins update pinclaw",
    });
  }

  notifyAllDevices(devices: Map<string, { ws: WebSocket }>): void {
    for (const [, conn] of devices) {
      if (conn.ws.readyState !== WebSocket.OPEN) continue;
      this.notifyDevice(conn.ws);
    }
  }
}
