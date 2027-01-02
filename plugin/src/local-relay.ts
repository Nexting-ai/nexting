import WebSocket, { type RawData } from "ws";
import { relayEndpoints } from "./relay-endpoints.js";

type Channel = { relayWs: WebSocket | null; localWs: WebSocket | null };
type Claim = { userId: string; subdomain: string };

const MAX_BYTES = 25 * 1024 * 1024;
const MAX_PENDING = 64;
const AUTH_TIMEOUT = 10_000;

export function relayConnection(url: string, token: string) {
  const endpoint = relayEndpoints(url);
  if (!endpoint || typeof token !== "string" || !/^[!-~]+$/.test(token)) throw new Error("Invalid relay address or credential.");
  return {
    url: endpoint.websocket + "/relay/connect?channel=plugin",
    options: { headers: { Authorization: "Bearer " + token }, maxPayload: MAX_BYTES },
  };
}

function control(data: RawData, binary: boolean) {
  if (binary) return;
  try {
    return JSON.parse(data.toString());
  } catch {
    return;
  }
}

// Never pass a pairing notice (even a malformed one) through to local tools.
export function handlePairing(data: RawData, binary: boolean, claim?: (result: Claim) => void) {
  const value = control(data, binary);
  if (value?.type !== "pairing_claimed") return false;
  const { userId, subdomain } = value;
  if (typeof userId === "string" && userId.trim() && typeof subdomain === "string" && subdomain.trim()) {
    claim?.({ userId, subdomain });
  }
  return true;
}

type Pending = { payload: RawData | string; current: () => boolean };

/** A local login belongs to exactly one pair of sockets. No frame is retried on a new pair. */
export class LocalRelay {
  private ready = false;
  private pending: Pending[] = [];
  private queuedBytes = 0;
  private deadline?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly channel: Channel,
    private readonly port: number,
    private readonly token: string,
    private readonly onReady?: (ready: boolean) => void,
  ) {}

  close() {
    const socket = this.channel.localWs;
    this.channel.localWs = null;
    clearTimeout(this.deadline);
    this.pending = [];
    this.queuedBytes = 0;
    if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
    if (this.ready) {
      this.ready = false;
      this.onReady?.(false);
    }
  }

  connect() {
    const { localWs: previous, relayWs: relay } = this.channel;
    if (!relay || relay.readyState !== WebSocket.OPEN) return;
    if (previous?.readyState === WebSocket.CONNECTING || previous?.readyState === WebSocket.OPEN) return;
    this.close();
    const local = new WebSocket("ws://127.0.0.1:" + this.port, { maxPayload: MAX_BYTES });
    this.channel.localWs = local;
    const owns = () => this.channel.localWs === local && this.channel.relayWs === relay;
    const end = () => { if (owns()) this.close(); };
    local.on("error", end);
    local.on("close", end);
    this.deadline = setTimeout(end, AUTH_TIMEOUT);
    local.on("open", () => {
      if (owns()) local.send(JSON.stringify({ type: "auth", token: this.token, deviceId: "pinclaw" }));
    });
    local.on("message", (data, binary) => {
      if (!owns() || relay.readyState !== WebSocket.OPEN) return;
      if (control(data, binary)?.type === "auth_ok") {
        if (this.ready) return;
        clearTimeout(this.deadline);
        this.ready = true;
        this.onReady?.(true);
        for (const item of this.pending) {
          if (owns() && item.current() && local.readyState === WebSocket.OPEN) local.send(item.payload);
        }
        this.pending = [];
        this.queuedBytes = 0;
        return;
      }
      if (!this.ready) return;
      relay.send(binary ? data : data.toString());
    });
  }

  forward(data: RawData, binary: boolean, current: () => boolean) {
    if (!current()) return;
    this.connect();
    const { localWs, relayWs } = this.channel;
    if (!localWs || !relayWs || relayWs.readyState !== WebSocket.OPEN) return;
    const payload = binary ? data : data.toString();
    if (this.ready && localWs.readyState === WebSocket.OPEN) {
      localWs.send(payload);
      return;
    }
    const bytes = Array.isArray(data)
      ? data.reduce((n, part) => n + part.byteLength, 0)
      : data.byteLength;
    if (this.pending.length >= MAX_PENDING || this.queuedBytes + bytes > MAX_BYTES) {
      relayWs.close(1013, "Local channel busy");
      this.close();
      return;
    }
    this.pending.push({ payload, current });
    this.queuedBytes += bytes;
  }
}
