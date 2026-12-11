/** Runtime identity belongs to every conversation, independently of encryption.
 * A failed CEK migration must not strand an App-owned lease on the draft id.
 * Encrypted traffic still passes the codec's normal key/decryption admission.
 */
export function rekeyCodexSession(options: {
  encryptionEnabled: boolean;
  moveRuntime: () => boolean;
  moveKey: () => boolean;
}): { runtimeMoved: boolean; keyMoved: boolean; keyError?: unknown } {
  const runtimeMoved = options.moveRuntime();
  if (!options.encryptionEnabled) return { runtimeMoved, keyMoved: false };
  try {
    return { runtimeMoved, keyMoved: options.moveKey() };
  } catch (keyError) {
    return { runtimeMoved, keyMoved: false, keyError };
  }
}
