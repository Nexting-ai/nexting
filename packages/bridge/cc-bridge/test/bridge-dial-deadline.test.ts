import { EventEmitter } from "node:events";
import { Agent } from "node:http";
import { spawnSync } from "node:child_process";
import { afterEach, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { boundBridgeDial } from "../src/bridge-dial-deadline.js";

afterEach(() => vi.useRealTimers());

function socketFixture() {
  return Object.assign(new EventEmitter(), { readyState: 0, terminate: vi.fn() });
}

test("a whole-dial deadline retires only its current CONNECTING socket", () => {
  vi.useFakeTimers();
  const socket = socketFixture();
  boundBridgeDial(socket as unknown as WebSocket, () => true);
  vi.advanceTimersByTime(19_999);
  expect(socket.terminate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(socket.terminate).toHaveBeenCalledTimes(1);
  expect(socket.listenerCount("open")).toBe(0);
});

for (const exit of ["open", "close", "error", "cancel", "replaced"] as const) {
  test(`dial deadline cannot affect a socket after ${exit}`, () => {
    vi.useFakeTimers();
    const socket = socketFixture();
    let current = true;
    const cancel = boundBridgeDial(socket as unknown as WebSocket, () => current);
    if (exit === "cancel") cancel();
    else if (exit === "replaced") current = false;
    else socket.emit(exit);
    vi.advanceTimersByTime(30_000);
    expect(socket.terminate).not.toHaveBeenCalled();
    expect(socket.listenerCount("open")).toBe(0);
  });
}

test("real ws handshakeTimeout cannot bound an Agent that never returns its connection", async () => {
  const agent = new Agent();
  // Models a CONNECT/proxy Agent that has accepted a request but never
  // supplies its socket. No external endpoint or user proxy is contacted.
  agent.addRequest = () => {};
  const socket = new WebSocket("ws://127.0.0.1:1", { agent, handshakeTimeout: 10 });
  const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
  socket.on("error", () => {});
  try {
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(socket.readyState).toBe(WebSocket.CONNECTING);
    boundBridgeDial(socket, () => true, 40);
    await closed;
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  } finally { socket.terminate(); agent.destroy(); }
}, 2_000);

test("a worker with no proxy socket stays alive until the finite dial guard can recover", () => {
  const helperUrl = new URL("../src/bridge-dial-deadline.ts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { Agent } from 'node:http';
    import WebSocket from 'ws';
    import { boundBridgeDial } from ${JSON.stringify(helperUrl)};
    const agent = new Agent();
    agent.addRequest = () => {};
    const ws = new WebSocket('ws://127.0.0.1:1', { agent, handshakeTimeout: 10 });
    ws.on('error', () => {});
    ws.on('close', () => { console.log('dial-retired'); agent.destroy(); });
    boundBridgeDial(ws, () => true, 40);
  `], { encoding: "utf8", timeout: 3_000 });
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout).toContain("dial-retired");
});
