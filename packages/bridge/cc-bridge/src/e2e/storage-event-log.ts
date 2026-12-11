// Once-per-process log of E2E storage reason codes. Only codes and the keyId
// are ever logged, never values.
const loggedStorageEvents = new Set<string>();

export function logStorageEventOnce(code: string, keyId?: string): void {
  const line = `[e2e-storage] ${code}${keyId ? ` keyId=${keyId}` : ""}`;
  if (loggedStorageEvents.has(line)) return;
  loggedStorageEvents.add(line);
  console.warn(line);
}

/** Tests only: forget what was logged so log assertions are order-independent. */
export function resetStorageEventLogForTests(): void {
  loggedStorageEvents.clear();
}
