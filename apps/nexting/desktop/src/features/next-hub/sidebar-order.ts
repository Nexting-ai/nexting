import { useCallback, useMemo, useState } from "react";

const storageListeners = new Map<string, Set<() => void>>();

function notifySidebarStorage(key: string) {
  for (const listener of storageListeners.get(key) ?? []) {
    try {
      listener();
    } catch {
      /* isolate storage subscribers */
    }
  }
}

function readList(key?: string): unknown[] {
  if (!key) return [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(parsed)) return parsed;
  } catch { /* Invalid or unavailable storage starts from the default view. */ }
  return [];
}
const readPlaces = (key?: string): ReadonlyMap<string, string> =>
  new Map(readList(key).filter((entry): entry is [string, string] => Array.isArray(entry) &&
    entry.length === 2 && entry.every(value => typeof value === "string")));

/** Kept on this computer. The change still applies until restart when saving fails. */
function useStored<T extends { size: number } & Iterable<unknown>>(
  key: string | undefined, read: (key?: string) => T, onSaveFailed?: () => void,
) {
  const [edited, setEdited] = useState<{ key?: string; value: T }>();
  const value = useMemo(() => edited && edited.key === key ? edited.value : read(key), [edited, key, read]);
  const save = useCallback((next: T, report = onSaveFailed) => {
    if (next === value) return;
    setEdited({ key, value: next });
    if (!key) return;
    try {
      if (next.size) localStorage.setItem(key, JSON.stringify([...next]));
      else localStorage.removeItem(key);
      notifySidebarStorage(key);
    } catch {
      report?.();
    }
  }, [key, onSaveFailed, value]);
  return useMemo(() => [value, save] as const, [value, save]);
}
/** Which folder lists a conversation when that is not the one it works in. */
export const useStoredPlaces = (key: string | undefined, onSaveFailed?: () => void) =>
  useStored(key, readPlaces, onSaveFailed);
