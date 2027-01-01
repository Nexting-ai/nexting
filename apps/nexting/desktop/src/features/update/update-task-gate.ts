import { useSyncExternalStore } from "react";

// There is one main-window provider. Read its most recent decision at the
// submission boundary, even inside a callback captured before a file upload.
// Existing operations, receipt reads, responses and stops do not use this gate.
let paused = false;
const listeners = new Set<() => void>();

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => { listeners.delete(onChange); };
}

/** Only re-render creation controls when the pause changes, never on every byte of progress. */
export function useNewTasksPaused(): boolean {
  return useSyncExternalStore(subscribe, newTasksPaused, newTasksPaused);
}

export function newTasksPaused(): boolean {
  return paused;
}
