import WebSocket from "ws";
import { handlePairing, LocalRelay, relayConnection } from "./local-relay.js";

export interface RelayClientOptions {
  relayToken: string;
  relayUrl: string; // Normalized WebSocket endpoint configured for this token.
  localPluginPort: number; // e.g. 18790
  localAuthToken: string; // authToken for local Plugin WS at :18790
  log?: {
    info: (...args: any[]) => void;
    warn: (...args: any[]) => void;
    error: (...args: any[]) => void;
  };
  /** Called when a user claims this instance via pairing code on the website */
  onPairingClaimed?: (data: { userId: string; subdomain: string }) => void;
}

interface ChannelState {
  relayWs: WebSocket | null;
  localWs: WebSocket | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempts: number;
  stopped: boolean;
}

const MAX_RECONNECT_DELAY_MS = 60_000;
const BASE_RECONNECT_DELAY_MS = 3_000;
const PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;

export class RelayClient {
  private readonly connection: ReturnType<typeof relayConnection>;
  private readonly link: LocalRelay;
  private log: {
    info: (...args: any[]) => void;
    warn: (...args: any[]) => void;
    error: (...args: any[]) => void;
  };

  private plugin: ChannelState;
  private pingInterval: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private onPairingClaimed?: (data: {
    userId: string;
    subdomain: string;
  }) => void;

  constructor(opts: RelayClientOptions) {
    this.connection = relayConnection(opts.relayUrl, opts.relayToken);
    this.onPairingClaimed = opts.onPairingClaimed;
    this.log = opts.log ?? {
      info: (...args: any[]) => console.log("[relay]", ...args),
      warn: (...args: any[]) => console.warn("[relay]", ...args),
      error: (...args: any[]) => console.error("[relay]", ...args),
    };

    this.plugin = this.createChannelState();
    this.link = new LocalRelay(this.plugin, opts.localPluginPort, opts.localAuthToken);
  }

  private createChannelState(): ChannelState {
    return {
      relayWs: null,
      localWs: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
      stopped: false,
    };
  }

  async start(): Promise<void> {
    if (this.pingInterval) return;
    this.stopped = false;
    this.plugin.stopped = false;
    this.log.info("Starting configured relay client");
    this.connectChannel();

    // Periodic ping to keep relay connection alive
    this.pingInterval = setInterval(() => {
      this.sendPing(this.plugin);
    }, PING_INTERVAL_MS);
  }

  stop(): void {
    this.stopped = true;
    this.plugin.stopped = true;

    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }

    this.closeChannel(this.plugin);

    this.log.info("Relay client stopped");
  }

  private closeChannel(ch: ChannelState): void {
    if (ch.reconnectTimer) {
      clearTimeout(ch.reconnectTimer);
      ch.reconnectTimer = null;
    }
    if (ch.relayWs) {
      ch.relayWs.removeAllListeners();
      ch.relayWs.on("error", () => this.log.warn("Relay closed during connection"));
      ch.relayWs.close(1000, "Client stopping");
      ch.relayWs = null;
    }
    this.link.close();
  }

  private sendPing(ch: ChannelState): void {
    const ws = ch.relayWs;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.pongTimer) return;
    ws.ping();
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      if (ch.relayWs === ws) ws.terminate();
    }, PONG_TIMEOUT_MS);
  }

  private connectChannel(): void {
    const ch = this.plugin;
    if (ch.stopped || this.stopped) return;

    const { url, options } = this.connection;
    const ws = new WebSocket(url, { ...options, handshakeTimeout: 10_000 });
    ch.relayWs = ws;
    const current = () => !this.stopped && ch.relayWs === ws;
    ws.on("open", () => {
      if (!current()) return;
      this.log.info("Relay plugin connected");
      ch.reconnectAttempts = 0;
      this.link.connect();
    });

    ws.on("message", (data, binary) => {
      if (!current() || handlePairing(data, binary, this.onPairingClaimed)) return;
      this.link.forward(data, binary, current);
    });

    ws.on("close", code => {
      if (!current()) return;
      this.log.warn(`Relay plugin closed: ${code}`);
      if (this.pongTimer) clearTimeout(this.pongTimer);
      this.pongTimer = null;
      ch.relayWs = null;
      this.link.close();
      this.scheduleReconnect();
    });

    ws.on("error", () => {
      this.log.error("Relay connection failed");
      // The close event will fire after this
    });

    ws.on("pong", () => {
      // Cloud responded to our ping — connection is alive, cancel timeout
      if (this.pongTimer) {
        clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
    });
  }

  private scheduleReconnect(): void {
    const ch = this.plugin;
    if (ch.stopped || this.stopped) {
      this.log.warn(
        `Reconnect skipped: client.stopped=${this.stopped}, channel.stopped=${ch.stopped}`,
      );
      return;
    }

    const delay = Math.min(
      BASE_RECONNECT_DELAY_MS * Math.pow(2, ch.reconnectAttempts),
      MAX_RECONNECT_DELAY_MS,
    );
    // Add jitter: ±25%
    const jitter = delay * (0.75 + Math.random() * 0.5);
    ch.reconnectAttempts++;

    this.log.info(
      `Reconnecting relay plugin in ${Math.round(jitter / 1000)}s (attempt ${ch.reconnectAttempts})`,
    );

    ch.reconnectTimer = setTimeout(() => {
      ch.reconnectTimer = null;
      this.connectChannel();
    }, jitter);
  }
}
