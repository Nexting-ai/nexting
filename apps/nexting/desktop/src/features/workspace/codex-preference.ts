import { useSyncExternalStore } from "react";

const event = "nexting:codex-persistent-entry";
function subscribe(update: () => void) {
  window.addEventListener(event, update);
  window.addEventListener("storage", update);
  return () => {
    window.removeEventListener(event, update);
    window.removeEventListener("storage", update);
  };
}

// Entry visibility only. Never store a selected effort, speed or active turn.
export function useCodexPersistentEntry(account?: string, device?: string) {
  const key = account && device ? "nexting.codex.showPersistent:" + JSON.stringify([account, device]) : "";
  const read = () => {
    try { return !!key && localStorage.getItem(key) === "1"; }
    catch { return false; }
  };
  const enabled = useSyncExternalStore(subscribe, read, () => false);
  function save(next: boolean) {
    if (!key) return false;
    try {
      if (next) localStorage.setItem(key, "1");
      else localStorage.removeItem(key);
      window.dispatchEvent(new Event(event));
      return read() === next;
    } catch { return false; }
  }
  return { enabled, save };
}
