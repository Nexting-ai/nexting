import type { NativeCommand, NativeEvent, NextingBridge, StreamRef } from "../../electron/shared/ipc-contract";

function bridge(): NextingBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { nexting?: NextingBridge }).nexting;
}

export function isNative(): boolean {
  return bridge() !== undefined;
}

/** Same role as the former native Channel: main pushes frames until it ends the stream. */
export class Channel<T = unknown> {
  readonly id = `s-${crypto.randomUUID()}`;
  onmessage: ((message: T) => void) | undefined;
  private release: (() => void) | undefined;

  constructor() {
    this.release = bridge()?.onStream(this.id, (frame) => {
      if ("end" in frame) {
        this.release?.();
        this.release = undefined;
        return;
      }
      this.onmessage?.(frame.message as T);
    });
  }

  toJSON(): StreamRef {
    return { __nextingStream: this.id };
  }
}

function encodeArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!args) return {};
  return Object.fromEntries(Object.entries(args).map(([key, value]) => [key, value instanceof Channel ? value.toJSON() : value]));
}

/** Rejects with the native error string, exactly like the previous shell. */
export async function invoke<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T> {
  const native = bridge();
  if (!native) throw "native_unavailable";
  const result = await native.invoke(command as NativeCommand, encodeArgs(args));
  if (!result.ok) throw result.error;
  return result.value as T;
}

export async function listen<T = unknown>(event: NativeEvent, handler: (event: { payload: T }) => void): Promise<() => void> {
  const native = bridge();
  if (!native) return () => undefined;
  return native.listen(event, (payload) => handler({ payload: payload as T }));
}
