/** Official Desktop tasks stay on their App owner. Only managed work may
 * execute through the bridge's existing isolated CODEX_HOME. */
export function canUseManagedCodexAccount(sourceRoute?: "desktop" | "managed"): boolean {
  return sourceRoute === "managed";
}
