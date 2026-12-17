import { isPlainDataObject, type PortableRawUsageBreakdown, type PortableTokenReceipt } from "./contracts-v2.js";
type Raw = PortableRawUsageBreakdown;

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const nat = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
function validRaw(raw: Raw | null): raw is Raw {
  return !!raw && isPlainDataObject(raw) && [raw.uncachedInput, raw.cacheRead, raw.cacheWrite, raw.output].every(nat) &&
    (!("reasoning" in raw) || nat(raw.reasoning)) && typeof raw.reasoningIncludedInOutput === "boolean" &&
    (!raw.reasoningIncludedInOutput || (raw.reasoning ?? 0) <= raw.output) &&
    ["cumulative_thread_delta", "message_or_turn_delta", "raw_event"].includes(raw.dedupStrategy) &&
    nat(raw.uncachedInput + raw.cacheRead + raw.cacheWrite) && nat(effectiveOutput(raw));
}

function effectiveOutput(raw: Raw) {
  return raw.output + (raw.reasoningIncludedInOutput ? 0 : raw.reasoning ?? 0);
}

export function computeExpected1xAnd8xFromRaw(engine: PortableTokenReceipt["engine"], raw: Raw) {
  ensure(validRaw(raw), "invalid_raw_usage");
  const base = raw.uncachedInput + 0.1 * raw.cacheRead + raw.cacheWrite;
  const output = effectiveOutput(raw);
  const expected1x = Math.round(base + output);
  const expected8x = engine === "codex" ? Math.round(base + 8 * output) : null;
  ensure(nat(expected1x) && (expected8x === null || nat(expected8x)), "usage_overflow");
  return { expected1x, expected8x };
}
