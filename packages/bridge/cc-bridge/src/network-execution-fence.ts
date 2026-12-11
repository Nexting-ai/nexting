// Local-only provenance survives decoded/transformed frames without adding wire
// fields, exposing transport state, or retaining completed messages strongly.
const fences = new WeakMap<object, () => boolean>();

export function getNetworkExecutionFence(
  message: object,
): (() => boolean) | undefined {
  return fences.get(message);
}

export function bindNetworkExecutionFence<T extends object>(
  message: T,
  current: () => boolean,
): T {
  const previous = fences.get(message);
  // A downstream annotation can tighten provenance, never replace an older
  // frame's fence with a newer lease and thereby make stale work executable.
  fences.set(message, previous ? () => previous() && current() : current);
  return message;
}

export function isNetworkExecutionCurrent(message: object): boolean {
  try {
    return fences.get(message)?.() ?? true;
  } catch {
    return false;
  }
}

export function inheritNetworkExecutionFence<T extends object>(
  source: object,
  target: T,
): T {
  const current = fences.get(source);
  if (current) bindNetworkExecutionFence(target, current);
  return target;
}
