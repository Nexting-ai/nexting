import { invoke } from "./crypto.js";
const g = globalThis;
g.TextEncoder = class {
  encode(value) {
    return Uint8Array.from(invoke("utf8", String(value)));
  }
};
g.structuredClone = (value) => JSON.parse(JSON.stringify(value));
g.crypto = {
  randomUUID: () => invoke("uuid"),
  getRandomValues: (array) => {
    array.set(invoke("random", array.byteLength));
    return array;
  },
};
const timers = new Map(),
  requests = new Map(),
  sockets = new Map(),
  locks = new Set();
let counter = 0;
g.setTimeout = (fn, ms) => {
  const id = ++counter;
  timers.set(id, fn);
  invoke("timer", id, ms);
  return id;
};
g.clearTimeout = (id) => timers.delete(id);
g.navigator = {
  locks: {
    request: async (name, _, work) => {
      if (locks.has(name)) return work(null);
      locks.add(name);
      try {
        return await work({ name });
      } finally {
        locks.delete(name);
      }
    },
  },
};
g.AbortSignal = { timeout: (ms) => ({ ms }) };
// The native report store commits synchronously on the protocol queue.
// A cancellation received before that call must still prevent its write.
g.AbortController ??= class {
  signal = { aborted: false };
  abort() { this.signal.aborted = true; }
};
g.URLSearchParams = class {
  constructor(params) {
    this.params = params;
  }
  toString() {
    return Object.entries(this.params)
      .map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v))
      .join("&");
  }
};
g.URL = class {
  constructor(value, base) {
    Object.assign(this, invoke("url", String(value), base || ""));
  }
  get href() {
    return this.protocol + this.tail;
  }
  toString() {
    return this.href;
  }
};
g.fetch = (url, options = {}) =>
  new Promise((resolve, reject) => {
    const id = ++counter;
    requests.set(id, { resolve, reject });
    try {
      invoke(
        "http",
        id,
        String(url),
        options.method || "GET",
        options.headers || {},
        options.body || null,
      );
    } catch (e) {
      requests.delete(id);
      reject(e);
    }
  });
g.WebSocket = class {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  constructor(url) {
    this.id = ++counter;
    this.readyState = 0;
    this.bufferedAmount = 0;
    sockets.set(this.id, this);
    invoke("socket", this.id, String(url));
  }
  send(text) {
    if (this.readyState !== 1) throw Error("Not connected");
    invoke("send", this.id, text);
  }
  close(code = 1000) {
    if (this.readyState < 2) {
      this.readyState = 2;
      invoke("close", this.id, code);
    }
  }
};
g.nativeEvent = (type, id, value) => {
  if (type === "timer") {
    const f = timers.get(id);
    timers.delete(id);
    f?.();
    return;
  }
  if (type === "http") {
    const p = requests.get(id);
    requests.delete(id);
    if (!p) return;
    if (value.error) {
      p.reject(new Error(value.error));
      return;
    }
    p.resolve({
      ok: value.status >= 200 && value.status < 300,
      status: value.status,
      json: async () => JSON.parse(value.body),
    });
    return;
  }
  const socket = sockets.get(id);
  if (!socket) return;
  if (type === "connected") {
    socket.readyState = 1;
    socket.onopen?.();
  }
  if (type === "message") socket.onmessage?.({ data: value });
  if (type === "closed") {
    sockets.delete(id);
    socket.readyState = 3;
    socket.onclose?.({ code: value });
  }
};
