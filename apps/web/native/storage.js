import { invoke } from "./crypto.js";
export const read = async (key) => invoke("read", key) ?? undefined;
export const write = async (key, value) => invoke("write", key, value);
export const nextSequence = async (scope) => invoke("nextSequence", scope);
export async function advanceSequenceFloor(scope, minimum, current) {
  if (!current() || !Number.isSafeInteger(minimum) || minimum < 1)
    throw new Error("Stale sequence floor");
  invoke("floor", scope, minimum);
}
export const identity = async (scope) => ({
  handle: scope,
  publicKey: invoke("identity", scope),
});
