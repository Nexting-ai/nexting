/**
 * Push messages between each engine's bridge process and the computer
 * launcher (deploy/computer-push.mjs), which alone decides whether a push
 * gateway is used. The guardian only forwards: it stamps the engine of the
 * child that spoke, routes a reply to the child that asked, and answers
 * "unavailable" itself when no launcher is listening. Messages never leave
 * this computer here and are never logged.
 */
export const PUSH_IPC_CHANNEL = "nexting-push-v1";
type Message = { channel?: unknown; type?: unknown; requestId?: unknown; [key: string]: unknown };
export type IpcEndpoint = {
  send?: (message: never) => boolean;
  connected?: boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
};

const isPush = (value: unknown): value is Message => !!value && typeof value === "object" && (value as Message).channel === PUSH_IPC_CHANNEL;
const REQUEST_ID = /^[0-9a-f-]{36}$/;

export class GuardianPushForwarder {
  private readonly askers = new Map<string, IpcEndpoint>();
  constructor(private readonly parent: IpcEndpoint | undefined) {
    parent?.on("message", message => this.fromParent(message));
  }
  private parentConnected(): boolean { return typeof this.parent?.send === "function" && this.parent.connected === true; }
  private static deliver(target: IpcEndpoint | undefined, message: unknown): void {
    if (typeof target?.send !== "function" || target.connected !== true) return;
    try { (target.send as (value: unknown) => boolean).call(target, message); } catch { /* the asker times out on its own */ }
  }

  attach(engine: string, child: IpcEndpoint): void {
    child.on("message", message => this.fromChild(engine, child, message));
  }

  private fromChild(engine: string, child: IpcEndpoint, message: unknown): void {
    if (!isPush(message)) return;
    // A child speaks only for its own engine.
    const stamped = { ...message, engine };
    if (message.type === "register" || message.type === "unregister") {
      if (typeof message.requestId !== "string" || !REQUEST_ID.test(message.requestId)) return;
      if (!this.parentConnected()) {
        GuardianPushForwarder.deliver(child, { channel: PUSH_IPC_CHANNEL, type: "reply", requestId: message.requestId, state: "unavailable" });
        return;
      }
      this.askers.set(message.requestId, child);
      if (this.askers.size > 64) this.askers.delete(this.askers.keys().next().value!);
      GuardianPushForwarder.deliver(this.parent, stamped);
      return;
    }
    if ((message.type === "signal" || message.type === "revoked") && this.parentConnected()) GuardianPushForwarder.deliver(this.parent, stamped);
  }

  private fromParent(message: unknown): void {
    if (!isPush(message) || message.type !== "reply" || typeof message.requestId !== "string") return;
    const child = this.askers.get(message.requestId);
    this.askers.delete(message.requestId);
    GuardianPushForwarder.deliver(child, message);
  }
}
