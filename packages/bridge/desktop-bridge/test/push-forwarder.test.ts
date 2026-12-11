import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import { GuardianPushForwarder, PUSH_IPC_CHANNEL } from "../src/push-forwarder.js";

class Endpoint extends EventEmitter {
  connected = true;
  readonly sent: Record<string, unknown>[] = [];
  send(message: unknown): boolean { this.sent.push(message as Record<string, unknown>); return true; }
}
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

it("forwards a child's request to the launcher stamped with that child's engine, and the reply back to the same child only", () => {
  const launcher = new Endpoint(), cc = new Endpoint(), cursor = new Endpoint();
  const forwarder = new GuardianPushForwarder(launcher);
  forwarder.attach("cc", cc); forwarder.attach("cursor", cursor);
  cc.emit("message", { channel: PUSH_IPC_CHANNEL, type: "register", requestId: id(1), engine: "cursor", registration: { deviceId: "p" } });
  expect(launcher.sent).toEqual([{ channel: PUSH_IPC_CHANNEL, type: "register", requestId: id(1), engine: "cc", registration: { deviceId: "p" } }]);
  launcher.emit("message", { channel: PUSH_IPC_CHANNEL, type: "reply", requestId: id(1), state: "registered" });
  expect(cc.sent).toEqual([{ channel: PUSH_IPC_CHANNEL, type: "reply", requestId: id(1), state: "registered" }]);
  expect(cursor.sent).toEqual([]);
  launcher.emit("message", { channel: PUSH_IPC_CHANNEL, type: "reply", requestId: id(1), state: "registered" });
  expect(cc.sent).toHaveLength(1);

  cursor.emit("message", { channel: PUSH_IPC_CHANNEL, type: "signal", engine: "cc", kind: "done", sessionId: "s" });
  cursor.emit("message", { channel: PUSH_IPC_CHANNEL, type: "revoked", engine: "cursor", deviceId: "p" });
  cursor.emit("message", { channel: "other", type: "signal" });
  cursor.emit("message", { channel: PUSH_IPC_CHANNEL, type: "reply", requestId: id(2), state: "registered" });
  expect(launcher.sent.slice(1)).toEqual([
    { channel: PUSH_IPC_CHANNEL, type: "signal", engine: "cursor", kind: "done", sessionId: "s" },
    { channel: PUSH_IPC_CHANNEL, type: "revoked", engine: "cursor", deviceId: "p" },
  ]);
});

it("without a launcher channel a request is answered 'unavailable' and signals go nowhere", () => {
  const cc = new Endpoint();
  const forwarder = new GuardianPushForwarder(undefined);
  forwarder.attach("cc", cc);
  cc.emit("message", { channel: PUSH_IPC_CHANNEL, type: "signal", kind: "done", sessionId: "s" });
  cc.emit("message", { channel: PUSH_IPC_CHANNEL, type: "register", requestId: id(3) });
  expect(cc.sent).toEqual([{ channel: PUSH_IPC_CHANNEL, type: "reply", requestId: id(3), state: "unavailable" }]);
  const launcher = new Endpoint(); launcher.connected = false;
  const other = new GuardianPushForwarder(launcher);
  const codex = new Endpoint(); other.attach("codex", codex);
  codex.emit("message", { channel: PUSH_IPC_CHANNEL, type: "unregister", requestId: id(4), deviceId: "p" });
  expect(codex.sent[0]).toMatchObject({ type: "reply", state: "unavailable" });
  expect(launcher.sent).toEqual([]);
});
