import type { TranslatedFrame } from "../stream-translate.js";

type RuntimeKind = "managed" | "desktop";

/** Observation follows the execution lease, including idle attached runners.
 * A watcher never chooses a second runtime just because Desktop is installed. */
export function createCodexObservationSource(
  leasedRuntime: (sessionId: string) => RuntimeKind | undefined,
) {
  const lastSource = new Map<string, RuntimeKind>();
  return {
    noteManaged(sessionId: string): void {
      if (leasedRuntime(sessionId) !== "desktop") lastSource.set(sessionId, "managed");
    },
    rekey(oldId: string, newId: string): void {
      const previous = lastSource.get(oldId);
      lastSource.delete(oldId);
      if (previous) lastSource.set(newId, previous);
    },
    followDesktop(sessionId: string): boolean {
      return leasedRuntime(sessionId) !== "managed";
    },
    replayManaged(sessionId: string): boolean {
      return (leasedRuntime(sessionId) ?? lastSource.get(sessionId)) === "managed";
    },
    acceptDesktop(sessionId: string, frames: TranslatedFrame[]): boolean {
      const lease = leasedRuntime(sessionId);
      if (lease === "managed") return false;
      const source = lease ?? lastSource.get(sessionId);
      if (source === "managed") {
        // A released managed runner may hand off to Desktop. Only a real
        // owned snapshot establishes the new generation; reconnecting does not.
        const authoritative = frames.some(frame => frame.type === "event"
          && frame.kind === "codex_observation"
          && frame.payload.observationState === "observing"
          && typeof frame.payload.ownerId === "string");
        if (!authoritative) return false;
      }
      lastSource.set(sessionId, "desktop");
      return true;
    },
    interruptDesktop(sessionId: string): boolean {
      return (leasedRuntime(sessionId) ?? lastSource.get(sessionId)) !== "managed";
    },
  };
}
