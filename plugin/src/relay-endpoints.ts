/** The relay speaks WebSocket and HTTP at the same operator-configured base. */
export type RelayEndpoints = Readonly<{ websocket: string; http: string }>;

export function relayEndpoints(configured?: string): RelayEndpoints | undefined {
  const raw = configured?.trim();
  if (!raw) return undefined;
  // Credentials belong in protocol fields, never the address or a log message.
  const invalid = () => new Error("Use an HTTPS or WSS relay address without credentials, a query or a fragment.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const insecureLocal = local && (url.protocol === "http:" || url.protocol === "ws:");
  if ((!secure && !insecureLocal) || url.username || url.password || /[?#\\]/.test(raw)
      || !/^(?:https?|wss?):\/\//i.test(raw)) throw invalid();
  const base = url.host + url.pathname.replace(/\/+$/, "");
  return {
    websocket: (secure ? "wss://" : "ws://") + base,
    http: (secure ? "https://" : "http://") + base,
  };
}
